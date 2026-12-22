-- 不把升级前已存在的设备误报为新登录。新设备及已撤销设备重新授权时生成新事件。
ALTER TABLE termlume.devices
 ADD COLUMN login_event uuid,
 ADD COLUMN login_at timestamptz,
 ADD COLUMN reauthorized boolean NOT NULL DEFAULT false,
 ADD COLUMN reviewed_logins jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 删除令牌只保存摘要，绑定已通过 IAM 验证的用户、设备和当前授权。
ALTER TABLE termlume.device_grants
 ADD COLUMN erase_digest text,
 ADD COLUMN erase_until timestamptz;

-- 删除账户后阻止已绑定授权触发自动开户。只保留无法直接还原身份的授权摘要。
CREATE TABLE termlume.erased_grants (
 digest bytea PRIMARY KEY CHECK (octet_length(digest)=32)
);
ALTER TABLE termlume.erased_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON termlume.erased_grants FROM PUBLIC,termlume_app;

CREATE FUNCTION termlume.grant_digest(g text) RETURNS bytea LANGUAGE sql STABLE
SET search_path=pg_catalog,termlume AS $$
 SELECT sha256(convert_to(json_build_array(current_setting('termlume.issuer',true),
                 current_setting('termlume.subject',true),g)::text,'UTF8'))
$$;
CREATE FUNCTION termlume.grant_erased(g text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,termlume AS $$
 SELECT EXISTS(SELECT FROM termlume.erased_grants WHERE digest=termlume.grant_digest(g))
$$;

-- 即使与转让团队并发，也不能级联删除用户拥有的共享工作区。
ALTER TABLE termlume.workspaces
 DROP CONSTRAINT workspaces_owner_id_fkey,
 ADD CONSTRAINT workspaces_owner_id_fkey FOREIGN KEY(owner_id) REFERENCES termlume.app_users(id) ON DELETE RESTRICT;
ALTER TABLE termlume.audit_events ALTER COLUMN actor_id DROP NOT NULL;
REVOKE DELETE ON termlume.app_users FROM termlume_app;
CREATE FUNCTION termlume.erase_personal_account(d uuid,g text,proof text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,termlume AS $$
DECLARE u uuid;
BEGIN
 u=termlume.current_user_id();
 IF u IS NULL THEN RETURN false; END IF;
 PERFORM 1 FROM termlume.app_users WHERE id=u FOR UPDATE;
 IF NOT FOUND OR EXISTS(SELECT FROM termlume.workspaces WHERE owner_id=u AND kind='shared')
    OR NOT EXISTS(SELECT FROM termlume.device_grants
       WHERE user_id=u AND device_id=d AND grant_id=g AND NOT revoked
         AND erase_digest=proof AND erase_until>clock_timestamp())
 THEN RETURN false; END IF;

 INSERT INTO termlume.erased_grants(digest)
 SELECT termlume.grant_digest(grant_id) FROM termlume.device_grants WHERE user_id=u
 ON CONFLICT DO NOTHING;
 -- used_by 的 SET NULL 不应让已经用过的邀请码重新有效。
 UPDATE termlume.workspace_invites SET revoked=true WHERE used_by=u AND NOT revoked;
 -- 保留团队的操作审计和原有保留期限，清除操作人的关联与姓名。
 UPDATE termlume.audit_events SET actor_id=NULL,actor_name=''
 WHERE actor_id=u AND workspace_id IN (SELECT id FROM termlume.workspaces WHERE kind='shared');
 DELETE FROM termlume.workspaces WHERE owner_id=u AND kind='personal';
 DELETE FROM termlume.app_users WHERE id=u;
 RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION termlume.grant_digest(text),termlume.grant_erased(text),
 termlume.erase_personal_account(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION termlume.grant_erased(text),
 termlume.erase_personal_account(uuid,text,text) TO termlume_app;
