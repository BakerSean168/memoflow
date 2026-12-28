import { z } from 'zod';
import { replySchema } from '../web/src/local/protocol.ts';
import { endpoint, kinds, profiles, projects } from './config.js';
import { cleanUrl } from './url.js';

export { endpoint, kinds, profiles, projects };

const id = z.uuid();
const source = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      return cleanUrl(value) === value;
    } catch {
      return false;
    }
  });
const name = z
  .string()
  .min(1)
  .max(160)
  .refine((value) => !!value.trim());
const project = z.enum(projects);
const target = z.enum(profiles);
export const page = z.strictObject({ name, source });
export const payload = z
  .discriminatedUnion('type', [
    z.strictObject({
      type: z.enum(['task', 'bookmark', 'excerpt', 'knowledge']),
      project,
      ...page.shape,
      description: z.string().max(8000),
    }),
    z.strictObject({
      type: z.literal('group'),
      project,
      name,
      pages: z.array(page).min(1).max(50),
    }),
  ])
  .refine((item) => item.type !== 'excerpt' || !!item.description.trim());

const base = { client: id, requestId: id, version: z.int(), profile: target };
const auth = { ...base, session: id };
export const request = z.discriminatedUnion('method', [
  z.strictObject({ ...base, method: z.literal('confirm') }),
  z.strictObject({ ...base, method: z.literal('exchange'), ticket: id }),
  z.strictObject({ ...auth, method: z.literal('disconnect') }),
  z.strictObject({ ...auth, method: z.literal('captures.list') }),
  z.strictObject({ ...auth, method: z.literal('captures.get'), key: id }),
  z.strictObject({ ...auth, method: z.literal('captures.create'), key: id, data: payload }),
  z.strictObject({
    ...auth,
    method: z.literal('fixture.fail'),
    fault: z.enum(['locked', 'denied']),
  }),
]);
const summary = z.strictObject({
  key: id,
  project,
  type: z.enum(['task', 'bookmark', 'excerpt', 'knowledge', 'group']),
  name,
  source: source.optional(),
});

export const response = z.union([
  replySchema,
  z.strictObject({
    kind: z.literal('index'),
    requestId: id,
    items: z.array(summary),
    knowledge: z.array(project),
  }),
  z.strictObject({
    kind: z.literal('receipt'),
    requestId: id,
    key: id,
    data: payload.nullable(),
    link: z.string().max(2048).nullable(),
  }),
]);
export type Result = z.infer<typeof response>;
export type Capture = z.infer<typeof payload>;
