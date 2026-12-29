import { workspaceSchema } from '../workspace/copy-schema.ts'
import { retentionSchema } from '../workspace/retention-schema.ts'
import { runtimeSchema } from '../sandbox/runtime-schema.ts'

// 只在末尾增加迁移。不可变事件流、决策和待处理操作与当前实体同库提交。
export const migrations = [`
CREATE TABLE records (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES records(id) DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK(kind IN ('session','task','change','approval','workspace')),
  body TEXT NOT NULL CHECK(json_valid(body)),
  version INTEGER GENERATED ALWAYS AS (body ->> 'version') STORED NOT NULL,
  root_id TEXT GENERATED ALWAYS AS (body ->> 'rootId') STORED,
  state TEXT GENERATED ALWAYS AS (body ->> 'state') STORED NOT NULL,
  UNIQUE(session_id,id),
  FOREIGN KEY(session_id,root_id) REFERENCES records(session_id,id) DEFERRABLE INITIALLY DEFERRED,
  CHECK(id = (body ->> 'id')),
  CHECK((kind='session' AND session_id=id) OR (kind!='session' AND session_id=(body ->> 'sessionId')))
) STRICT;
CREATE UNIQUE INDEX active_root ON records(session_id)
  WHERE kind='task' AND root_id=id AND state NOT IN ('cancelled','succeeded','failed','interrupted');
CREATE UNIQUE INDEX change_revision ON records(root_id, (body ->> 'revision')) WHERE kind='change';

CREATE TABLE events (
  session_id TEXT NOT NULL REFERENCES records(id),
  seq INTEGER NOT NULL CHECK(seq > 0),
  body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(session_id,seq)
) STRICT;
CREATE TRIGGER immutable_event BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER keep_event BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE UNIQUE INDEX usage_call ON events((body ->> '$.payload.callId')) WHERE body ->> 'type' = 'usage.recorded';
CREATE UNIQUE INDEX tool_once ON events((body ->> 'taskId'),(body ->> '$.payload.toolCallId'),(body ->> 'type'))
  WHERE body ->> 'type' IN ('tool.started','tool.finished');

CREATE TABLE decisions (
  target_id TEXT NOT NULL REFERENCES records(id), target_version INTEGER NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)), PRIMARY KEY(target_id,target_version)
) STRICT;
CREATE TABLE write_jobs (
  operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, change_id TEXT UNIQUE NOT NULL,
  FOREIGN KEY(session_id,change_id) REFERENCES records(session_id,id)
) STRICT;
CREATE TABLE requests (
  principal TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, key TEXT NOT NULL,
  digest TEXT NOT NULL, status INTEGER NOT NULL, response TEXT NOT NULL CHECK(json_valid(response)),
  PRIMARY KEY(principal,method,path,key)
) STRICT;
`, `
CREATE TABLE models (
  id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(id,version)
) STRICT;
CREATE TABLE revoked_keys (ref TEXT PRIMARY KEY) STRICT;
`, `
CREATE TABLE team_members (
  session_id TEXT NOT NULL REFERENCES records(id),
  team_version INTEGER NOT NULL CHECK(team_version>0),
  position INTEGER NOT NULL CHECK(position>=0),
  body TEXT NOT NULL CHECK(json_valid(body)),
  agent_id TEXT GENERATED ALWAYS AS (body ->> 'id') STORED NOT NULL,
  model_id TEXT GENERATED ALWAYS AS (body ->> 'modelProfileId') STORED NOT NULL,
  model_version INTEGER GENERATED ALWAYS AS (body ->> 'modelProfileVersion') STORED NOT NULL,
  PRIMARY KEY(session_id,team_version,position),
  UNIQUE(session_id,team_version,agent_id),
  FOREIGN KEY(model_id,model_version) REFERENCES models(id,version),
  CHECK((body ->> 'state')='retired' OR
    (position=0 AND (body ->> 'kind')='main') OR (position>0 AND (body ->> 'kind')='member'))
) STRICT;
CREATE INDEX agent_history ON team_members(session_id,agent_id,team_version DESC);
`, `
CREATE TABLE projects (
  project_id TEXT PRIMARY KEY, canonical_path TEXT NOT NULL, identity_hash TEXT NOT NULL
) STRICT;
CREATE TABLE baselines (
  session_id TEXT NOT NULL, root_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL UNIQUE,
  manifest_hash TEXT NOT NULL, excluded TEXT NOT NULL CHECK(json_valid(excluded)),
  FOREIGN KEY(session_id,root_id) REFERENCES records(session_id,id)
) STRICT;
`, workspaceSchema, `
CREATE TABLE messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, root_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  FOREIGN KEY(session_id,root_id) REFERENCES records(session_id,id),
  CHECK(id=(body ->> 'id') AND session_id=(body ->> 'sessionId') AND root_id=(body ->> 'rootId'))
) STRICT;
CREATE UNIQUE INDEX user_message ON messages(root_id) WHERE body ->> 'author'='user';
CREATE UNIQUE INDEX main_call ON messages((body ->> 'callId')) WHERE body ->> 'author'='main';
CREATE INDEX history ON messages(session_id);
`, retentionSchema, `
CREATE TABLE lineage (
  snapshot_id TEXT PRIMARY KEY REFERENCES snapshot_refs(snapshot_id),
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE TABLE integrations (
  session_id TEXT NOT NULL, root_id TEXT NOT NULL, task_id TEXT PRIMARY KEY,
  body TEXT NOT NULL CHECK(json_valid(body)),
  FOREIGN KEY(session_id,root_id) REFERENCES records(session_id,id),
  FOREIGN KEY(session_id,task_id) REFERENCES records(session_id,id)
) STRICT;
CREATE TABLE rewrites (
  workspace_id TEXT NOT NULL REFERENCES copy_refs(workspace_id), path TEXT NOT NULL,
  PRIMARY KEY(workspace_id,path)
) STRICT;
`, `
CREATE TABLE history_roots (
  resource_id TEXT PRIMARY KEY, directory_identity TEXT NOT NULL UNIQUE
) STRICT;
`, `
CREATE TABLE member_outputs (
  call_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  FOREIGN KEY(session_id,task_id) REFERENCES records(session_id,id)
) STRICT;
CREATE INDEX outputs_for_session ON member_outputs(session_id,task_id);
CREATE TABLE evidence (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  FOREIGN KEY(session_id,task_id) REFERENCES records(session_id,id)
) STRICT;
CREATE INDEX evidence_for_task ON evidence(session_id,task_id);
CREATE INDEX events_by_task ON events(session_id,(body ->> 'taskId'),(body ->> 'type'));
`, runtimeSchema, `
CREATE TABLE call_reservations (
  call_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, root_id TEXT NOT NULL, task_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch >= 0), request_id TEXT NOT NULL,
  released INTEGER NOT NULL DEFAULT 0 CHECK(released IN (0,1)),
  FOREIGN KEY(session_id,root_id) REFERENCES records(session_id,id),
  FOREIGN KEY(session_id,task_id) REFERENCES records(session_id,id)
) STRICT;
`, `
-- 旧占位没有可验证的开始时刻和终止原因，保留空值。
ALTER TABLE call_reservations ADD COLUMN model_id TEXT;
ALTER TABLE call_reservations ADD COLUMN model_version INTEGER CHECK(model_version > 0);
ALTER TABLE call_reservations ADD COLUMN started_at TEXT;
ALTER TABLE call_reservations ADD COLUMN ended_at TEXT;
ALTER TABLE call_reservations ADD COLUMN outcome TEXT CHECK(outcome IS NULL OR json_valid(outcome));
`, `
CREATE TABLE write_logs (
  operation_id TEXT PRIMARY KEY REFERENCES write_jobs(operation_id),
  body TEXT NOT NULL CHECK(json_valid(body)), mac TEXT NOT NULL,
  CHECK(operation_id=(body ->> 'operationId'))
) STRICT;
`, `
ALTER TABLE write_jobs ADD COLUMN started INTEGER NOT NULL DEFAULT 0 CHECK(started IN (0,1));
UPDATE write_jobs SET started=1 WHERE operation_id IN (SELECT operation_id FROM write_logs);
`]
