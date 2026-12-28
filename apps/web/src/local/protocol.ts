import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import { z } from 'zod';

export const endpoint = '/local/api/fixture';
export const profile = '旅行计划 · 示例';
export const device = '本机 · 模拟工作站';
export const faults = {
  stopped: ['服务未启动', '请先启动本机演示服务，再重试。'],
  locked: ['已锁定', '请在宿主解锁 Profile。演示会在 10 秒后自动解锁。'],
  denied: ['权限失效', '请核对目标，重新授权此标签页。'],
  incompatible: ['版本不兼容', '请更新到匹配的客户端与服务版本，再重试。'],
  interrupted: ['连接中断', '请检查本机服务，重新连接后核对保存结果。'],
} as const;
export type Fault = keyof typeof faults;

const id = z.uuid();
const base = { requestId: id, client: id, version: z.number().int() };
const authorized = { ...base, session: id };
export const requestSchema = z.discriminatedUnion('method', [
  z.strictObject({ ...base, method: z.literal('confirm'), profile: z.literal(profile) }),
  z.strictObject({ ...base, method: z.literal('exchange'), ticket: id }),
  z.strictObject({ ...authorized, method: z.literal('tasks.list'), receipt: id.optional() }),
  z.strictObject({
    ...authorized,
    method: z.literal('tasks.rename'),
    key: id,
    task: id,
    name: z.string().trim().min(1).max(100),
    expectedVersion: z.number().int().positive(),
  }),
  z.strictObject({ ...authorized, method: z.literal('disconnect') }),
  // Test controls, never forwarded to a business host.
  z.strictObject({
    ...authorized,
    method: z.literal('fixture.fail'),
    fault: z.enum(['locked', 'denied', 'stopped', 'incompatible', 'interrupted']),
  }),
]);
export type Request = z.infer<typeof requestSchema>;
export type Task = Pick<TaskPlanClientDTO, 'name' | 'version'> & { id: string };
export type Write = Pick<
  Extract<Request, { method: 'tasks.rename' }>,
  'key' | 'task' | 'name' | 'expectedVersion'
>;

export const replySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ticket'), requestId: id, ticket: id }),
  z.strictObject({ kind: z.literal('session'), requestId: id, session: id }),
  z.strictObject({
    kind: z.literal('snapshot'),
    requestId: id,
    tasks: z.array(z.strictObject({ id, name: z.string(), version: z.number() })),
    committed: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('disconnected'), requestId: id }),
  z.strictObject({
    kind: z.literal('error'),
    requestId: id,
    code: z.enum([
      'stopped',
      'locked',
      'denied',
      'incompatible',
      'interrupted',
      'invalid',
      'conflict',
    ]),
    retryable: z.boolean(),
    hint: z.string(),
  }),
]);
export type Reply = z.infer<typeof replySchema>;
export type Failure = Extract<Reply, { kind: 'error' }>;
export function failure(requestId: string, code: Failure['code']): Failure {
  const hint =
    code === 'invalid'
      ? '请求无效，请检查任务名称。'
      : code === 'conflict'
        ? '任务已更改或写入键冲突，请核对最新版本。'
        : faults[code][1];
  return {
    kind: 'error',
    requestId,
    code,
    hint,
    retryable: code === 'interrupted' || code === 'stopped',
  };
}
export interface LocalTransport {
  send(request: Request): Promise<Reply>;
}
