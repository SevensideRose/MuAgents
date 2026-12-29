// 迁移 7。引用用唯一凭据逐个释放，任务、容器等隐式引用从当前实体重算。
export const retentionSchema = `
CREATE TABLE copy_holds (
  token TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES copy_refs(workspace_id),
  purpose TEXT NOT NULL CHECK(purpose IN ('review','recovery','verification','dispatch'))
) STRICT;
CREATE INDEX holds_by_workspace ON copy_holds(workspace_id);
CREATE TABLE copy_removals (
  workspace_id TEXT PRIMARY KEY REFERENCES copy_refs(workspace_id),
  manifest TEXT NOT NULL CHECK(json_valid(manifest))
) STRICT;
`
