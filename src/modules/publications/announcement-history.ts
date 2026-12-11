import { z } from 'zod';

export const snowflake = z
  .string()
  .regex(/^\d{16,20}$/)
  .pipe(z.string().refine((id) => BigInt(id) <= 18_446_744_073_709_551_615n));
const identity = z.object({
  id: snowflake,
  channel_id: snowflake,
  author: z.object({ id: snowflake }),
  timestamp: z.iso.datetime({ offset: true }),
});
const metadata = z.object({
  embeds: z.array(z.object({ footer: z.object({ text: z.string() }).optional() })),
  thread: z.object({ id: snowflake }).optional(),
  flags: z.number().int().optional(),
  components: z.array(z.unknown()).optional(),
});

// Match only the dedicated disabled footer button, never user-authored text.
const componentEnvelope = z.object({
  type: z.number(),
  components: z.array(z.unknown()).optional(),
});
const markerButton = z.object({
  type: z.literal(2),
  style: z.literal(2),
  disabled: z.literal(true),
  custom_id: z.string(),
});

function componentMarker(components: unknown[], marker: string): boolean | null {
  let matched = false;
  for (const raw of components) {
    const container = componentEnvelope.safeParse(raw);
    if (!container.success) return null;
    if (container.data.type !== 17) continue;
    if (container.data.components === undefined) return null;
    for (const child of container.data.components) {
      const row = componentEnvelope.safeParse(child);
      if (!row.success) return null;
      if (row.data.type !== 1) continue;
      if (row.data.components === undefined) return null;
      for (const button of row.data.components) {
        if (!componentEnvelope.safeParse(button).success) return null;
        const parsed = markerButton.safeParse(button);
        if (parsed.success && parsed.data.custom_id === marker) matched = true;
      }
    }
  }
  return matched;
}

/** Verify legacy footer or Components V2 marker and Discord message identity. */
export function readPublication(raw: unknown, channel: string, bot: string, marker: string) {
  const envelope = identity.safeParse(raw);
  if (!envelope.success) return { kind: 'unreadable' } as const;
  const message = envelope.data;
  if (message.channel_id !== channel || message.author.id !== bot)
    return { kind: 'foreign' } as const;
  const body = metadata.safeParse(raw);
  if (!body.success) return { kind: 'unreadable' } as const;
  const legacyMatch = body.data.embeds.some(({ footer }) => footer?.text === marker);
  let componentMatch = false;
  if (((body.data.flags ?? 0) & 32768) !== 0) {
    if (body.data.components === undefined) return { kind: 'unreadable' } as const;
    const match = componentMarker(body.data.components, marker);
    if (match === null) return { kind: 'unreadable' } as const;
    componentMatch = match;
  }
  if (!legacyMatch && !componentMatch) return { kind: 'different' } as const;
  return { kind: 'match', message, threadId: body.data.thread?.id ?? null } as const;
}

/**
 * One page of channel history. `exhausted` is authoritative completion
 * evidence from the adapter (a short final page); a full page never
 * proves absence, however many pages were read.
 */
export interface HistoryPage {
  messages: readonly unknown[];
  exhausted: boolean;
}

export type HistoryResult =
  | { kind: 'found'; messageId: string; threadId: string | null; publishedAt: number }
  | { kind: 'absent' }
  | { kind: 'uncertain'; reason: string };

// Date.parse supplies floor milliseconds. Retain the remaining fraction for
// ordering and comparisons against integer bounds, including offset timestamps.
function timestamp(value: string): { ms: number; remaining: string } {
  return {
    ms: Date.parse(value),
    remaining: (/\.(\d+)/.exec(value)?.[1] ?? '').slice(3).replace(/0+$/, ''),
  };
}

/** Search a frozen interval and prove uniqueness before adopting a match. */
export async function searchAnnouncement(options: {
  channel: string;
  bot: string;
  marker: string;
  createdAt: number;
  upper: number;
  fetch(before: string | undefined): Promise<HistoryPage>;
}): Promise<HistoryResult> {
  const lower = options.createdAt - 5 * 60_000;
  let before: string | undefined;
  let previous = { ms: Infinity, remaining: '' };
  let match: Extract<HistoryResult, { kind: 'found' }> | undefined;
  for (let i = 0; i < 10; i += 1) {
    const page = await options.fetch(before);
    let crossed = false;
    if (page.messages.length > 100) return { kind: 'uncertain', reason: 'invalid-page-size' };
    for (const raw of page.messages) {
      const header = identity.safeParse(raw);
      if (!header.success) return { kind: 'uncertain', reason: 'unreadable-message' };
      const message = header.data;
      if (message.channel_id !== options.channel)
        return { kind: 'uncertain', reason: 'unexpected-channel' };
      const at = timestamp(message.timestamp);
      if (
        !Number.isFinite(at.ms) ||
        at.ms > previous.ms ||
        (at.ms === previous.ms && at.remaining > previous.remaining) ||
        (before !== undefined && BigInt(message.id) >= BigInt(before))
      )
        return { kind: 'uncertain', reason: 'invalid-page-order' };
      previous = at;
      before = message.id;
      if (at.ms < lower) crossed = true;
      if (
        at.ms < lower ||
        at.ms > options.upper ||
        (at.ms === options.upper && at.remaining !== '')
      )
        continue;
      const evidence = readPublication(raw, options.channel, options.bot, options.marker);
      if (evidence.kind === 'unreadable')
        return { kind: 'uncertain', reason: 'unreadable-metadata' };
      if (evidence.kind !== 'match') continue;
      if (match !== undefined) return { kind: 'uncertain', reason: 'duplicate-marker' };
      match = {
        kind: 'found',
        messageId: message.id,
        threadId: evidence.threadId,
        publishedAt: at.ms,
      };
    }
    if (crossed || page.exhausted === true) return match ?? { kind: 'absent' };
    if (page.messages.length === 0) return { kind: 'uncertain', reason: 'empty-incomplete-page' };
  }
  return { kind: 'uncertain', reason: 'page-limit' };
}
