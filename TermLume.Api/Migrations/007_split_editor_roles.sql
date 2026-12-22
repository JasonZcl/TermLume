-- 旧角色及邀请保持有效。两种专项编辑者都能读取团队配置，仅能维护获授权的资产。
ALTER TABLE termlume.workspace_members
 DROP CONSTRAINT workspace_members_role_check,
 ADD CONSTRAINT workspace_members_role_check CHECK(role IN ('owner','admin','editor','hostEditor','snippetEditor','viewer'));
ALTER TABLE termlume.workspace_invites
 DROP CONSTRAINT workspace_invites_role_check,
 ADD CONSTRAINT workspace_invites_role_check CHECK(role IN ('admin','editor','hostEditor','snippetEditor','viewer'));

-- 保留 can_write 的完整编辑语义，避免其他引用它的操作被隐式放宽。
CREATE FUNCTION termlume.can_edit_hosts(w uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT termlume.can_write(w) OR COALESCE(termlume.workspace_role(w)='hostEditor',false)
$$;
CREATE FUNCTION termlume.can_edit_snippets(w uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT termlume.can_write(w) OR COALESCE(termlume.workspace_role(w)='snippetEditor',false)
$$;
REVOKE ALL ON FUNCTION termlume.can_edit_hosts(uuid), termlume.can_edit_snippets(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION termlume.can_edit_hosts(uuid), termlume.can_edit_snippets(uuid) TO termlume_app;

ALTER POLICY groups_write ON termlume.host_groups
 USING(termlume.can_edit_hosts(workspace_id)) WITH CHECK(termlume.can_edit_hosts(workspace_id));
ALTER POLICY hosts_write ON termlume.hosts
 USING(termlume.can_edit_hosts(workspace_id)) WITH CHECK(termlume.can_edit_hosts(workspace_id));
ALTER POLICY trash_writers ON termlume.host_trash
 USING(termlume.can_edit_hosts(workspace_id)) WITH CHECK(termlume.can_edit_hosts(workspace_id));
ALTER POLICY snippets_write ON termlume.snippets
 USING(termlume.can_edit_snippets(workspace_id)) WITH CHECK(termlume.can_edit_snippets(workspace_id));

-- 保留原有历史读取和完整编辑策略。专项编辑者只能为当前修订追加快照，不能改写已有版本。
CREATE POLICY history_append_scoped ON termlume.workspace_history FOR INSERT
 WITH CHECK(termlume.workspace_role(workspace_id) IN ('hostEditor','snippetEditor')
   AND EXISTS(SELECT 1 FROM termlume.workspaces w
     WHERE w.id=workspace_history.workspace_id AND w.revision=workspace_history.revision));

-- 与 API 的最近 50 项保留规则一致。通过调用者的读取权限计算，不绕过已有的历史读取策略。
CREATE FUNCTION termlume.history_expired(w uuid, r bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM termlume.workspace_history
   WHERE workspace_id=w AND revision>r LIMIT 1 OFFSET 49)
$$;
REVOKE ALL ON FUNCTION termlume.history_expired(uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION termlume.history_expired(uuid,bigint) TO termlume_app;
CREATE POLICY history_expire_scoped ON termlume.workspace_history FOR DELETE
 USING(termlume.workspace_role(workspace_id) IN ('hostEditor','snippetEditor')
   AND termlume.history_expired(workspace_id,revision));
