import { z } from 'zod';

const instant = z.iso.datetime().transform((value) => Date.parse(value));
const metadata = z.object({
  message_type: z.literal('notification'),
  message_id: z.string().min(1).max(128),
  message_timestamp: z.iso.datetime().transform((value) => ({
    ms: Date.parse(value),
    subMs: Number((value.split('.')[1]?.slice(0, -1) ?? '').padEnd(9, '0').slice(3, 9)),
  })),
  subscription_type: z.enum(['stream.online', 'stream.offline', 'channel.update']),
  subscription_version: z.string(),
});
const notification = z.object({
  metadata,
  payload: z.object({
    subscription: z.object({ type: z.string(), version: z.string() }),
    event: z.unknown(),
  }),
});
const subject = z.object({ broadcaster_user_id: z.string() });
const online = subject.extend({ id: z.string().min(1).max(128), started_at: instant });
const channel = subject.extend({
  title: z.string().max(1000),
  category_id: z.string().max(128),
  category_name: z.string().max(1000),
});

export type StreamEvent = { id: string; at: number; subMs: number } & (
  | { type: 'stream.online'; streamId: string; startedAt: number }
  | { type: 'stream.offline' }
  | { type: 'channel.update'; title: string; categoryId: string | null; categoryName: string }
);

/** Parse the documented EventSub shape without retaining arbitrary provider fields. */
export function readStreamEvent(raw: unknown, broadcasterId: string): StreamEvent | undefined {
  const parsed = notification.safeParse(raw);
  if (!parsed.success) return undefined;
  const { metadata: header, payload } = parsed.data;
  const type = header.subscription_type;
  const version = type === 'channel.update' ? '2' : '1';
  if (
    payload.subscription.type !== type ||
    payload.subscription.version !== version ||
    header.subscription_version !== version
  )
    return undefined;
  const eventSubject = subject.safeParse(payload.event);
  if (!eventSubject.success || eventSubject.data.broadcaster_user_id !== broadcasterId)
    return undefined;
  const base = {
    id: header.message_id,
    at: header.message_timestamp.ms,
    subMs: header.message_timestamp.subMs,
  };
  switch (type) {
    case 'stream.online': {
      const event = online.safeParse(payload.event);
      if (!event.success || event.data.started_at > base.at) return undefined;
      return { ...base, type, streamId: event.data.id, startedAt: event.data.started_at };
    }
    case 'stream.offline':
      return { ...base, type };
    case 'channel.update': {
      const event = channel.safeParse(payload.event);
      if (!event.success) return undefined;
      return {
        ...base,
        type,
        title: event.data.title,
        categoryId: event.data.category_id || null,
        categoryName: event.data.category_name,
      };
    }
  }
}
