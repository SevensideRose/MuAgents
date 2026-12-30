import { z } from 'zod'
import { Hash, Id, UInt } from '../../shared/base.ts'

// 不持久化命令、工作路径或输出。旧字段 imageId、containerId 分别保存环境指纹与随机作业标识。
export const CommandRecord = z.strictObject({
  commandId: Id, sessionId: Id, taskId: Id, rootId: Id, epoch: UInt, workspaceId: Id, lockToken: Id,
  backend: z.literal('appcontainer').optional(), temporaryIdentity: z.string().regex(/^win32:[a-f0-9]{48}$/).optional(),
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/), containerId: Hash.nullable(),
  state: z.enum(['creating', 'started', 'cleaned']),
}).refine(row => row.state !== 'started' || row.containerId !== null)
export type CommandRecord = z.infer<typeof CommandRecord>

export const runtimeSchema = `
CREATE TABLE command_runs (
  command_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  FOREIGN KEY(session_id,task_id) REFERENCES records(session_id,id),
  FOREIGN KEY(session_id,workspace_id) REFERENCES records(session_id,id),
  CHECK(command_id=(body ->> 'commandId') AND session_id=(body ->> 'sessionId')
    AND task_id=(body ->> 'taskId') AND workspace_id=(body ->> 'workspaceId'))
) STRICT;
CREATE UNIQUE INDEX active_container ON command_runs(workspace_id) WHERE body ->> 'state' != 'cleaned';
CREATE INDEX commands_for_session ON command_runs(session_id,task_id);
`
