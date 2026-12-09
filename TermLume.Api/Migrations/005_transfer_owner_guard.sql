-- Reject missing identities before acquiring the workspace row lock.
CREATE OR REPLACE FUNCTION termlume.transfer_workspace(w uuid, successor uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,termlume AS $$
DECLARE actor uuid := termlume.current_user_id();
BEGIN
 IF actor IS NULL OR successor IS NULL OR actor=successor THEN RETURN false; END IF;
 PERFORM 1 FROM termlume.workspaces WHERE id=w AND kind='shared' AND owner_id=actor FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT FROM termlume.workspace_members WHERE workspace_id=w AND user_id=successor) THEN
  RETURN false;
 END IF;
 UPDATE termlume.workspaces SET owner_id=successor WHERE id=w;
 UPDATE termlume.workspace_members SET role=CASE WHEN user_id=successor THEN 'owner' ELSE 'admin' END
 WHERE workspace_id=w AND user_id IN(actor,successor);
 RETURN true;
END $$;
