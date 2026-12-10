import { z } from 'zod';
import type { Clock } from '../core/clock.js';
import { runTwitchOperation } from './operation.js';

/** Bounded rate-limit horizon: never trust a reset further than this. */
export const MAX_HELIX_RATE_LIMIT_MS = 15 * 60_000;

/** Provider rate limit with a bounded retry horizon (epoch ms). */
export class HelixRateLimitedError extends Error {
  constructor(readonly retryAt: number) {
    super('Helix rate-limited');
    this.name = 'HelixRateLimitedError';
  }
}

export class HelixUnauthorizedError extends Error {
  constructor() {
    super('Helix authorization rejected');
    this.name = 'HelixUnauthorizedError';
  }
}
const instant = z.iso.datetime().transform((value) => Date.parse(value));
const streamSchema = z.object({
  id: z.string().min(1).max(128),
  user_id: z.string(),
  type: z.literal('live'),
  started_at: instant,
  title: z.string().max(1000),
  game_id: z.string().max(128),
  game_name: z.string().max(1000),
});
const videoSchema = z.object({
  stream_id: z.string().min(1).max(128).nullable(),
  user_id: z.string(),
  type: z.enum(['archive', 'highlight', 'upload']),
  title: z.string().max(1000),
  created_at: instant,
  duration: z.string().max(32),
});

/** A current snapshot scoped to the configured broadcaster. */
export interface HelixStream {
  id: string;
  startedAt: number;
  title: string;
  categoryId: string | null;
  categoryName: string;
}

/** Archive timing evidence. Slice 2 consumes no video link or recap metadata. */
export interface HelixArchive {
  id: string;
  createdAt: number;
  durationMs: number;
  title: string;
}

/** Helix response transport port. Production adapter: helix-adapter.ts. */
export interface HelixProvider {
  getStreams(broadcasterId: string, token: string, signal: AbortSignal): Promise<unknown>;
  getVideos(broadcasterId: string, token: string, signal: AbortSignal): Promise<unknown>;
}

function durationMs(value: string): number | undefined {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (match === null || value === '') return undefined;
  const duration =
    (Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000;
  return Number.isSafeInteger(duration) && duration > 0 ? duration : undefined;
}

/** Validate provider evidence and never treat a malformed or failed response as offline. */
export class HelixClient {
  constructor(
    readonly broadcasterId: string,
    private readonly provider: HelixProvider,
    private readonly access: (signal: AbortSignal) => Promise<string | undefined>,
    private readonly permitted: () => boolean,
    private readonly refreshAccess?: (
      signal: AbortSignal,
      rejectedToken: string,
    ) => Promise<string | undefined>,
    private readonly clock?: Clock,
  ) {}

  private rateLimitedUntil = 0;
  private read(kind: 'getStreams' | 'getVideos', cancel: AbortSignal): Promise<unknown> {
    // A known rate-limit horizon suppresses further provider reads
    // (including per-tick Get Streams retries) until it passes.
    if (this.clock !== undefined && this.clock.now() < this.rateLimitedUntil)
      return Promise.reject(new HelixRateLimitedError(this.rateLimitedUntil));
    return runTwitchOperation(
      async (signal) => {
        if (!this.permitted()) {
          throw new Error('Helix observation blocked');
        }

        const token = await this.access(signal);

        if (token === undefined || signal.aborted || !this.permitted()) {
          throw new Error('Helix observation blocked');
        }

        let result: unknown;

        try {
          result = await this.callProvider(kind, token, signal);
        } catch (error) {
          if (
            !(error instanceof HelixUnauthorizedError) ||
            this.refreshAccess === undefined ||
            signal.aborted ||
            !this.permitted()
          ) {
            throw error;
          }

          const refreshedToken = await this.refreshAccess(signal, token);

          if (refreshedToken === undefined || signal.aborted || !this.permitted()) {
            throw new Error('Helix refresh recovery blocked');
          }

          result = await this.callProvider(kind, refreshedToken, signal);
        }

        if (signal.aborted || !this.permitted()) {
          throw new Error('Helix observation invalidated');
        }

        return result;
      },
      10_000,
      cancel,
    );
  }
  private async callProvider(
    kind: 'getStreams' | 'getVideos',
    token: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      return await this.provider[kind](this.broadcasterId, token, signal);
    } catch (error) {
      if (error instanceof HelixRateLimitedError && this.clock !== undefined) {
        const cap = this.clock.now() + MAX_HELIX_RATE_LIMIT_MS;
        this.rateLimitedUntil = Math.min(Math.max(error.retryAt, this.rateLimitedUntil), cap);
      }
      throw error;
    }
  }

  /** A successful, valid empty response is authoritative absence for this snapshot. */
  async getStreams(signal: AbortSignal): Promise<HelixStream | null> {
    const result = z
      .object({ data: z.array(streamSchema).max(1) })
      .safeParse(await this.read('getStreams', signal));
    if (!result.success) throw new Error('Invalid Helix stream snapshot');
    const row = result.data.data[0];
    if (row === undefined) return null;
    if (row.user_id !== this.broadcasterId) throw new Error('Helix broadcaster mismatch');
    return {
      id: row.id,
      startedAt: row.started_at,
      title: row.title,
      categoryId: row.game_id || null,
      categoryName: row.game_name,
    };
  }

  /** Read one provider archive batch. Absence in that batch is not proof of an end time. */
  async getArchives(signal: AbortSignal): Promise<HelixArchive[]> {
    const result = z
      .object({ data: z.array(videoSchema).max(100) })
      .safeParse(await this.read('getVideos', signal));
    if (!result.success) throw new Error('Invalid Helix archive evidence');
    const resultRows: HelixArchive[] = [];
    for (const row of result.data.data) {
      if (row.user_id !== this.broadcasterId) throw new Error('Helix broadcaster mismatch');
      const milliseconds = durationMs(row.duration);
      if (row.type !== 'archive' || row.stream_id === null || milliseconds === undefined) continue;
      resultRows.push({
        id: row.stream_id,
        createdAt: row.created_at,
        durationMs: milliseconds,
        title: row.title,
      });
    }
    return resultRows;
  }
}
