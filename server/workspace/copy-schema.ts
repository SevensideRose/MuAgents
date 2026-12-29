// 迁移 5。私有 Git、冻结快照及执行目录分别登记，不将宿主机绝对路径写入可见实体。
export const workspaceSchema = `
CREATE TABLE snapshot_refs (
  snapshot_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, root_id TEXT NOT NULL,
  manifest_hash TEXT NOT NULL, source_workspace TEXT, repo_id TEXT NOT NULL UNIQUE, git_commit TEXT NOT NULL,
  FOREIGN KEY(session_id,root_id) REFERENCES records(session_id,id),
  FOREIGN KEY(session_id,source_workspace) REFERENCES records(session_id,id)
) STRICT;
CREATE TABLE copy_refs (
  workspace_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, root_id TEXT NOT NULL, task_id TEXT NOT NULL,
  base_snapshot TEXT NOT NULL REFERENCES snapshot_refs(snapshot_id), storage_ref TEXT NOT NULL UNIQUE,
  directory_identity TEXT NOT NULL,
  FOREIGN KEY(session_id,workspace_id) REFERENCES records(session_id,id),
  FOREIGN KEY(session_id,root_id) REFERENCES records(session_id,id),
  FOREIGN KEY(session_id,task_id) REFERENCES records(session_id,id)
) STRICT;
CREATE TABLE workspace_locks (
  workspace_id TEXT PRIMARY KEY REFERENCES copy_refs(workspace_id), token TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK(purpose IN ('container','files','freeze'))
) STRICT;
`
