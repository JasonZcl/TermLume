-- 空字符串表示未分组。已有片段无需回填，旧服务写入时仍可使用默认值。
ALTER TABLE termlume.snippets ADD COLUMN group_name text NOT NULL DEFAULT ''
 CHECK(length(group_name) <= 80);

-- 删除时只保留共享主机字段，个人收藏、最近连接仍由原有外键级联删除。
CREATE TABLE termlume.host_trash (
 workspace_id uuid NOT NULL REFERENCES termlume.workspaces(id) ON DELETE CASCADE,
 id uuid NOT NULL,
 name text NOT NULL, address text NOT NULL, port integer NOT NULL, username text NOT NULL,
 group_name text NOT NULL, auth_type text NOT NULL, color text NOT NULL, note text NOT NULL,
 deleted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 PRIMARY KEY(workspace_id,id)
);
CREATE INDEX host_trash_listing ON termlume.host_trash(workspace_id,deleted_at DESC,id);
CREATE INDEX host_trash_expiry ON termlume.host_trash(deleted_at);
ALTER TABLE termlume.host_trash ENABLE ROW LEVEL SECURITY;
CREATE POLICY trash_writers ON termlume.host_trash FOR ALL
 USING(termlume.can_write(workspace_id)) WITH CHECK(termlume.can_write(workspace_id));
GRANT SELECT,INSERT,UPDATE,DELETE ON termlume.host_trash TO termlume_app;

-- 查询和物理清理均按服务端时钟计算 30 天，避免跨越夏令时产生偏差。
CREATE FUNCTION termlume.host_trash_cutoff() RETURNS timestamptz
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT statement_timestamp()-interval '720 hours'
$$;
CREATE FUNCTION termlume.prune_host_trash() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,termlume AS $$
BEGIN
 IF NOT pg_try_advisory_xact_lock(732861043) THEN RETURN; END IF;
 DELETE FROM termlume.host_trash WHERE deleted_at<=termlume.host_trash_cutoff();
END $$;
REVOKE ALL ON FUNCTION termlume.host_trash_cutoff(),termlume.prune_host_trash() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION termlume.host_trash_cutoff(),termlume.prune_host_trash() TO termlume_app;

-- 独立修订号。清空后保留修订号，避免旧设备以版本 0 静默覆盖。
-- 离开工作区时同步删除该成员数据，即使再次受邀加入也无法取回。
CREATE TABLE termlume.personal_settings (
 workspace_id uuid NOT NULL, user_id uuid NOT NULL,
 revision bigint NOT NULL CHECK(revision > 0),
 settings jsonb CHECK(jsonb_typeof(settings)='object'),
 PRIMARY KEY(workspace_id,user_id),
 FOREIGN KEY(workspace_id,user_id) REFERENCES termlume.workspace_members(workspace_id,user_id) ON DELETE CASCADE
);
ALTER TABLE termlume.personal_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY settings_own ON termlume.personal_settings FOR ALL
 USING(user_id=termlume.current_user_id() AND termlume.can_read(workspace_id))
 WITH CHECK(user_id=termlume.current_user_id() AND termlume.can_read(workspace_id));
GRANT SELECT,INSERT,UPDATE ON termlume.personal_settings TO termlume_app;

-- 真实删除主机时，同时移除所有成员对其的引用。仅处理 DELETE 的旧行集，
-- 编辑、收藏以及历史恢复中仍保留的 ID 不受影响。重用旧 ID 也不会取回先前的路由。
-- 触发器没有参数和返回数据，不为运行角色开放跨成员设置的读写权限。
CREATE FUNCTION termlume.prune_deleted_host_references() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,termlume,pg_temp AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM removed_hosts) THEN RETURN NULL; END IF;
 WITH removed AS (
   SELECT workspace_id,jsonb_object_agg(replace(id::text,'-',''),true) AS ids
   FROM removed_hosts GROUP BY workspace_id
 ), cleaned AS MATERIALIZED (
   SELECT p.workspace_id,p.user_id,(
     SELECT jsonb_object_agg(category,
       CASE WHEN category IN ('routes','sftp','forwards') AND jsonb_typeof(items)='array' THEN
         COALESCE((
           SELECT jsonb_agg(item ORDER BY entry_order)
           FROM jsonb_array_elements(items) WITH ORDINALITY AS entries(item,entry_order)
           WHERE NOT (r.ids ? lower(COALESCE(item->>'hostId',''))
                   OR r.ids ? lower(COALESCE(item->>'jumpHostId','')))
         ),'[]'::jsonb)
       ELSE items END)
     FROM jsonb_each(p.settings) AS categories(category,items)
   ) AS settings
   FROM termlume.personal_settings p JOIN removed r USING(workspace_id)
   WHERE p.settings IS NOT NULL AND p.settings <> '{}'::jsonb FOR UPDATE OF p
 )
 UPDATE termlume.personal_settings p SET settings=c.settings,revision=p.revision+1
 FROM cleaned c WHERE p.workspace_id=c.workspace_id AND p.user_id=c.user_id
   AND p.settings IS DISTINCT FROM c.settings;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION termlume.prune_deleted_host_references() FROM PUBLIC;
CREATE TRIGGER prune_deleted_host_references AFTER DELETE ON termlume.hosts
 REFERENCING OLD TABLE AS removed_hosts FOR EACH STATEMENT
 EXECUTE FUNCTION termlume.prune_deleted_host_references();
