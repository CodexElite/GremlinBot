import type Database from 'better-sqlite3';
import type { SettingsService } from '../config/settings-service.js';
import type { Clock } from '../core/clock.js';
import type { OutboxRepository } from '../db/repositories/outbox-repository.js';
import type { DashboardLiveState } from '../modules/dashboard/payload.js';
import type { HelixArchive, HelixClient, HelixStream } from './helix.js';
import { runTwitchOperation } from './operation.js';
import { readStreamEvent, type StreamEvent } from './stream-event.js';

interface StreamRow {
  id: number;
  twitch_stream_id: string;
  started_at: number | null;
  ended_at: number | null;
  title: string | null;
  is_recovered: number;
}
interface Category {
  category_id: string | null;
  category_name: string;
  observed_at_utc: number;
}
interface Snapshot {
  live: HelixStream | null;
  observedAt: number;
  requestedAt: number;
  archives: HelixArchive[] | undefined;
}
interface StreamStateOptions {
  db: Database.Database;
  clock: Clock;
  settings: SettingsService;
  outbox: OutboxRepository;
  helix: HelixClient;
  guildId: string;
  /** Same publisher/restore/purge gate used by the simulated composition. */
  permitted(): boolean;
  privacyGeneration(): number;
  privacyBoundary(): number | null;
  scrubProviderText(value: string): string;
}

type OnlineEvent = Extract<StreamEvent, { type: 'stream.online' }>;
const onlineRetryMs = 2_000;
const onlineRetryWindow = 30_000;
const archiveRequestTimeoutMs = 2_000;
const archiveRetryMs = 30_000;
const archiveLookback = 30 * 24 * 60 * 60_000;

/** Single-broadcaster stream state. Only committed evidence can produce publication intent. */
export class TwitchStreamState {
  // An unended row is historical evidence, not proof that a stream is still live.
  private liveId: string | null | undefined;
  private archiveFloor: number | undefined;
  private archiveCandidates = new Map<string, HelixArchive | null>();
  private nextArchiveCheck = Infinity;
  // `confirmed` marks evidence whose Helix match was already verified but
  // whose commit rolled back (Issue #26); unlike lag-pending evidence it
  // must not block a redelivery from completing the commit.
  private onlineRetry:
    | { event: OnlineEvent; due: number; expires: number; confirmed?: boolean }
    | undefined;
  private metadataOrder: { id: number; ms: number; subMs: number } | undefined;
  private revision = 0;

  private generation: number;
  private privacyFloor: number | null;

  constructor(private readonly options: StreamStateOptions) {
    this.generation = options.privacyGeneration();
    this.privacyFloor = options.privacyBoundary();
    if (this.privacyFloor !== -Infinity) this.archiveFloor = this.privacyFloor ?? undefined;
  }

  private syncPrivacy(): void {
    const generation = this.options.privacyGeneration();
    if (generation === this.generation) return;
    this.generation = generation;
    this.revision += 1;
    this.liveId = undefined;
    this.onlineRetry = undefined;
    this.metadataOrder = undefined;
    this.archiveCandidates.clear();
    this.privacyFloor = this.options.privacyBoundary();
    this.archiveFloor = this.privacyFloor ?? undefined;
    this.nextArchiveCheck = Infinity;
  }

  /** Secret-free status for the Twitch-only history gate. */
  get historyDegraded(): boolean {
    this.syncPrivacy();
    return this.privacyFloor === null;
  }

  private afterPrivacyBoundary(at: number): boolean {
    return this.privacyFloor !== null && at > this.privacyFloor;
  }

  /** A fresh dispatch-time view, exposed only after transport reconciliation. */
  readLive(): DashboardLiveState | null {
    return !this.historyDegraded && this.options.permitted() ? this.project(this.liveId) : null;
  }

  private project(id: string | null | undefined): DashboardLiveState | null {
    if (id == null) return null;
    const row = this.stream(id);
    if (row === undefined || row.started_at === null || row.ended_at !== null) return null;
    return {
      title: row.title ? this.options.scrubProviderText(row.title) : 'Twitch stream',
      category: this.options.scrubProviderText(this.category(row.id)?.category_name ?? '') || null,
      startedAtUtcMs: row.started_at,
      ...(row.is_recovered ? { recovered: true } : {}),
    };
  }

  private stream(id: string): StreamRow | undefined {
    return this.options.db.prepare('SELECT * FROM streams WHERE twitch_stream_id = ?').get(id) as
      | StreamRow
      | undefined;
  }

  private category(id: number): Category | undefined {
    return this.options.db
      .prepare(
        'SELECT category_id, category_name, observed_at_utc FROM stream_category_history WHERE stream_id = ? ORDER BY observed_at_utc DESC, id DESC LIMIT 1',
      )
      .get(id) as Category | undefined;
  }

  private allowed(signal: AbortSignal): boolean {
    return !signal.aborted && !this.historyDegraded && this.options.permitted();
  }

  private received(eventId: string): boolean {
    return (
      this.options.db.prepare('SELECT 1 FROM processed_events WHERE event_id = ?').get(eventId) !==
      undefined
    );
  }

  /** Buffering is owned by EventSub. Aborted or displaced observations cannot open its barrier. */
  async reconcile(signal: AbortSignal): Promise<void> {
    if (!this.allowed(signal)) throw new Error('Twitch reconciliation blocked');
    const revision = ++this.revision;
    const now = this.options.clock.now();
    const earliestKnownStart = this.options.db
      .prepare('SELECT min(started_at) FROM streams WHERE started_at >= ? AND started_at <= ?')
      .pluck()
      .get(now - archiveLookback, now) as number | null;
    const floor = this.archiveFloor ?? earliestKnownStart;
    const horizon = floor === null ? null : Math.max(floor, now - archiveLookback);
    const snapshot = await this.observe(
      signal,
      (horizon !== null && Number.isFinite(horizon)) || this.hasUnendedStream(),
    );
    if (!this.allowed(signal) || revision !== this.revision)
      throw new Error('Twitch reconciliation became stale');
    const retry = this.onlineRetry;
    const waiting =
      retry !== undefined && this.options.clock.now() < retry.expires ? retry.event : undefined;
    const archived = waiting === undefined ? undefined : this.matchArchive(waiting, snapshot);
    const confirmedLive =
      waiting !== undefined &&
      snapshot.live?.id === waiting.streamId &&
      snapshot.live.startedAt === waiting.startedAt;
    const confirmed = confirmedLive || archived !== undefined ? waiting : undefined;
    this.apply(signal, confirmed, () => {
      if (waiting !== undefined && archived !== undefined) this.recordHistorical(waiting, archived);
      return this.applySnapshot(snapshot, horizon, confirmedLive ? 'observed' : 'recovered');
    });
    if (confirmed !== undefined) this.onlineRetry = undefined;
    // A bounded Get Videos batch cannot prove completeness. Live snapshots
    // and unrelated receipts cannot close the archive window.
    this.archiveFloor = floor ?? snapshot.requestedAt;
    this.nextArchiveCheck = this.options.clock.now() + archiveRetryMs;
  }

  /** Retry a pending online delivery and periodically read bounded archive evidence. */
  async poll(signal: AbortSignal): Promise<void> {
    if (!this.allowed(signal)) return;
    const now = this.options.clock.now();
    const retry = this.onlineRetry;
    if (retry !== undefined && now >= retry.expires) {
      const start = this.projectedStart();
      if (
        start !== undefined &&
        retry.event.streamId !== this.liveId &&
        retry.event.startedAt > start
      )
        this.apply(signal, undefined, () => null);
      this.onlineRetry = undefined;
    } else if (retry !== undefined && now >= retry.due) {
      retry.due = now + onlineRetryMs;
      await this.ingestOnline(retry.event, signal, retry.expires);
    }
    if (this.allowed(signal) && this.options.clock.now() >= this.nextArchiveCheck) {
      await this.reconcile(signal);
    }
  }

  /** Readiness changes enqueue even when the durable stream row is unchanged. */
  enqueueVisibilityEdit(): void {
    const { db, outbox, guildId, clock } = this.options;
    this.syncPrivacy();
    if (!this.options.permitted()) return;
    db.transaction(() =>
      outbox.enqueueDashboardEdit(guildId, 'twitch-session-visibility', clock.now()),
    )();
  }

  /** Receive validated EventSub evidence. A malformed or foreign delivery cannot change state. */
  async ingest(raw: unknown, signal: AbortSignal): Promise<void> {
    const event = readStreamEvent(raw, this.options.helix.broadcasterId);
    if (
      event === undefined ||
      !this.allowed(signal) ||
      this.received(event.id) ||
      !this.afterPrivacyBoundary(event.at) ||
      event.at > this.options.clock.now()
    )
      return;
    if (event.type === 'channel.update') {
      const pending = this.onlineRetry?.event;
      const start = this.projectedStart();
      if (
        pending !== undefined &&
        pending.streamId !== this.liveId &&
        start !== undefined &&
        pending.startedAt >= start &&
        event.at >= pending.startedAt
      )
        return;
      this.apply(signal, event, () => {
        const active = this.liveId == null ? undefined : this.stream(this.liveId);
        if (
          active !== undefined &&
          active.ended_at === null &&
          active.started_at !== null &&
          event.at >= active.started_at
        ) {
          this.updateMetadata(
            active,
            event.title,
            event.categoryId,
            event.categoryName,
            event.at,
            event.subMs,
          );
        }
        return this.liveId;
      });
      return;
    }
    if (event.type === 'stream.online') {
      const retry = this.onlineRetry;
      if (
        retry?.event.streamId === event.streamId &&
        !retry.confirmed &&
        this.options.clock.now() < retry.expires
      )
        return;
      await this.ingestOnline(event, signal);
      return;
    }
    const revision = ++this.revision;
    const snapshot = await this.observe(signal, true);
    if (!this.allowed(signal) || revision !== this.revision) return;
    this.apply(signal, event, () => this.applySnapshot(snapshot, null, 'recovered'));
  }

  private projectedStart(): number | undefined {
    return this.liveId == null ? undefined : (this.stream(this.liveId)?.started_at ?? undefined);
  }

  private async ingestOnline(
    event: OnlineEvent,
    signal: AbortSignal,
    expires = Infinity,
  ): Promise<void> {
    const known = this.stream(event.streamId);
    if (known?.ended_at != null || (known?.started_at != null && this.liveId === event.streamId)) {
      this.apply(signal, event, () => this.liveId);
      if (this.onlineRetry?.event.streamId === event.streamId) this.onlineRetry = undefined;
      return;
    }
    const revision = ++this.revision;
    const snapshot = await this.observe(
      signal,
      this.hasUnendedStream() ||
        this.archiveCandidates.has(event.streamId) ||
        (expires !== Infinity &&
          event.startedAt >= (this.archiveFloor ?? Infinity) &&
          event.startedAt >= this.options.clock.now() - archiveLookback),
    );
    if (!this.allowed(signal) || revision !== this.revision) return;
    if (this.options.clock.now() >= expires) return;
    if (snapshot.live?.id !== event.streamId || snapshot.live.startedAt !== event.startedAt) {
      const archive = this.matchArchive(event, snapshot);
      if (archive !== undefined) {
        this.apply(signal, event, () => {
          this.recordHistorical(event, archive);
          return this.liveId;
        });
        if (this.onlineRetry?.event.streamId === event.streamId) this.onlineRetry = undefined;
        return;
      }
      const now = this.options.clock.now();
      const retry = this.onlineRetry;
      if (
        expires === Infinity &&
        (retry === undefined || retry.expires <= now || event.startedAt > retry.event.startedAt)
      ) {
        this.onlineRetry = { event, due: now + onlineRetryMs, expires: now + onlineRetryWindow };
      }
      return;
    }
    try {
      this.apply(signal, event, () => this.applySnapshot(snapshot, null, 'observed'));
    } catch (error) {
      // The Helix match is trustworthy observed evidence, but the commit
      // rolled back (Issue #26). Preserve the event in the bounded retry
      // slot so a same-process poll or reconnect reconciliation classifies
      // the stream as observed instead of recovered. The evidence is
      // in-memory only: restart loses it, a privacy transition clears it
      // (syncPrivacy), and the retry window bounds its validity. Retrying
      // the same event keeps the original deadline; only a genuinely newer
      // observation earns a fresh window.
      const now = this.options.clock.now();
      const retry = this.onlineRetry;
      if (
        retry !== undefined &&
        retry.event.streamId === event.streamId &&
        retry.event.startedAt === event.startedAt &&
        now < retry.expires
      ) {
        retry.due = now + onlineRetryMs;
        retry.confirmed = true;
      } else if (
        retry === undefined ||
        retry.expires <= now ||
        event.startedAt >= retry.event.startedAt
      ) {
        this.onlineRetry = {
          event,
          due: now + onlineRetryMs,
          expires: now + onlineRetryWindow,
          confirmed: true,
        };
      }
      throw error;
    }
    if (this.onlineRetry?.event.streamId === event.streamId) this.onlineRetry = undefined;
  }

  private matchArchive(event: OnlineEvent, snapshot: Snapshot): HelixArchive | undefined {
    if (snapshot.archives === undefined || snapshot.live?.id === event.streamId) return undefined;
    const known = this.stream(event.streamId);
    if (known?.started_at != null && known.started_at !== event.startedAt) return undefined;
    const cached = this.archiveCandidates.get(event.streamId);
    if (cached === null) return undefined;
    let archive = cached;
    for (const current of snapshot.archives) {
      if (current.id !== event.streamId) continue;
      if (archive !== undefined && !this.sameTiming(archive, current)) {
        this.archiveCandidates.set(event.streamId, null);
        return undefined;
      }
      archive = current;
    }
    if (
      archive !== undefined &&
      archive.createdAt === event.startedAt &&
      this.afterPrivacyBoundary(archive.createdAt) &&
      (known !== undefined || archive.createdAt >= (this.archiveFloor ?? Infinity)) &&
      archive.createdAt >= snapshot.observedAt - archiveLookback &&
      event.startedAt + archive.durationMs <= (snapshot.live?.startedAt ?? snapshot.observedAt)
    )
      return archive;
    return undefined;
  }

  private recordHistorical(event: OnlineEvent, archive: HelixArchive): void {
    this.options.db
      .prepare(
        `INSERT INTO streams (twitch_stream_id, started_at, ended_at, title, is_recovered)
         VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(twitch_stream_id) DO UPDATE SET ended_at = excluded.ended_at, is_recovered = 1
         WHERE streams.ended_at IS NULL AND streams.started_at = excluded.started_at`,
      )
      .run(
        event.streamId,
        event.startedAt,
        event.startedAt + archive.durationMs,
        this.options.scrubProviderText(archive.title),
      );
    this.archiveCandidates.delete(event.streamId);
  }

  private sameTiming(left: HelixArchive, right: HelixArchive): boolean {
    return left.createdAt === right.createdAt && left.durationMs === right.durationMs;
  }

  private hasUnendedStream(): boolean {
    return (
      this.options.db
        .prepare('SELECT 1 FROM streams WHERE ended_at IS NULL AND started_at IS NOT NULL LIMIT 1')
        .get() !== undefined
    );
  }

  private async observe(signal: AbortSignal, includeArchives: boolean): Promise<Snapshot> {
    if (!this.allowed(signal)) throw new Error('Twitch observation blocked');
    const requestedAt = this.options.clock.now();
    const reportedLive = await this.options.helix.getStreams(signal);
    if (!this.allowed(signal)) throw new Error('Twitch observation invalidated');
    const live =
      reportedLive !== null &&
      !this.afterPrivacyBoundary(reportedLive.startedAt) &&
      this.stream(reportedLive.id) === undefined
        ? null
        : reportedLive;
    const observedAt = this.options.clock.now();
    if (live !== null && live.startedAt > observedAt) throw new Error('Invalid Helix start time');
    let archives: HelixArchive[] | undefined;
    if (includeArchives) {
      try {
        archives = await runTwitchOperation(
          (cancel) => this.options.helix.getArchives(cancel),
          archiveRequestTimeoutMs,
          signal,
        );
      } catch {
        if (!this.allowed(signal)) throw new Error('Twitch observation invalidated');
      }
    }
    return { live, observedAt, requestedAt, archives };
  }

  private apply(
    signal: AbortSignal,
    event: StreamEvent | undefined,
    update: () => string | null | undefined,
  ): void {
    if (!this.allowed(signal)) throw new Error('Twitch state write blocked');
    const { db, clock, outbox, guildId } = this.options;
    const now = clock.now();
    const previousOrder = this.metadataOrder;
    const previousArchives = new Map(this.archiveCandidates);
    const next = db.transaction(() => {
      if (event !== undefined) {
        const receipt = db
          .prepare(
            'INSERT INTO processed_events (event_id, type, received_at) VALUES (?, ?, ?) ON CONFLICT(event_id) DO NOTHING',
          )
          .run(event.id, event.type, now);
        if (receipt.changes === 0) return { applied: false as const };
      }
      const previousView = this.project(this.liveId);
      const liveId = update();
      if (
        (this.liveId === undefined && liveId !== undefined) ||
        JSON.stringify(previousView) !== JSON.stringify(this.project(liveId))
      ) {
        outbox.enqueueDashboardEdit(guildId, 'twitch-stream-state', now);
      }
      return { applied: true as const, liveId };
    });
    let committed: ReturnType<typeof next>;
    try {
      committed = next();
    } catch (error) {
      this.metadataOrder = previousOrder;
      this.archiveCandidates = previousArchives;
      throw error;
    }
    if (committed.applied) {
      this.liveId = committed.liveId;
      this.revision += 1;
    }
  }

  private applySnapshot(
    snapshot: Snapshot,
    horizon: number | null,
    source: 'observed' | 'recovered',
  ): string | null {
    const { db, clock } = this.options;
    const { live, observedAt, requestedAt, archives } = snapshot;
    const bound = live?.startedAt ?? observedAt;
    // Conflicting archive timings are not sufficient evidence to set an end.
    const evidence = new Map<string, HelixArchive | null>();
    for (const archive of archives ?? []) {
      const prev = evidence.get(archive.id);
      evidence.set(
        archive.id,
        prev === null ||
          (prev !== undefined &&
            (prev.createdAt !== archive.createdAt || prev.durationMs !== archive.durationMs))
          ? null
          : archive,
      );
    }
    if (horizon !== null) {
      for (const [id, archive] of this.archiveCandidates) {
        if (archive !== null && archive.createdAt < horizon) this.archiveCandidates.delete(id);
      }
    }
    for (const [id, archive] of evidence) {
      if (id === live?.id) continue;
      if (archive === null) {
        if (this.archiveCandidates.has(id)) this.archiveCandidates.set(id, null);
        continue;
      }
      if (archive.createdAt > bound || !this.afterPrivacyBoundary(archive.createdAt)) continue;
      const cached = this.archiveCandidates.get(id);
      if (cached === null || (cached !== undefined && !this.sameTiming(cached, archive))) {
        this.archiveCandidates.set(id, null);
        continue;
      }
      const row = this.stream(id);
      if (row === undefined && horizon !== null && archive.createdAt >= horizon) {
        // Archive creation is useful for candidate discovery only. Do not
        // persist an untimed row that the stream retention rule cannot age.
        const prior = this.archiveCandidates.get(id);
        this.archiveCandidates.set(
          id,
          prior === null ||
            (prior !== undefined &&
              (prior.createdAt !== archive.createdAt || prior.durationMs !== archive.durationMs))
            ? null
            : archive,
        );
        if (this.archiveCandidates.size > 100) {
          const first = this.archiveCandidates.keys().next();
          if (!first.done) this.archiveCandidates.delete(first.value);
        }
      } else if (
        row?.ended_at === null &&
        row.started_at !== null &&
        row.started_at === archive.createdAt
      ) {
        const end = row.started_at + archive.durationMs;
        if (end <= bound)
          db.prepare('UPDATE streams SET ended_at = ?, is_recovered = 1 WHERE id = ?').run(
            end,
            row.id,
          );
      }
    }
    if (live === null) return null;
    const title = this.options.scrubProviderText(live.title);
    const existing = this.stream(live.id);
    if (
      existing?.ended_at != null ||
      (existing?.started_at != null && existing.started_at !== live.startedAt)
    )
      return null;
    if (existing?.started_at != null) {
      this.updateMetadata(
        existing,
        live.title,
        live.categoryId,
        live.categoryName,
        requestedAt,
        -1,
      );
    } else {
      let streamId: number;
      if (existing === undefined) {
        const result = db
          .prepare(
            'INSERT INTO streams (twitch_stream_id, started_at, title, is_recovered) VALUES (?, ?, ?, ?)',
          )
          .run(live.id, live.startedAt, title, source === 'recovered' ? 1 : 0);
        streamId = Number(result.lastInsertRowid);
      } else {
        streamId = existing.id;
        db.prepare('UPDATE streams SET started_at = ?, title = ? WHERE id = ?').run(
          live.startedAt,
          title,
          streamId,
        );
      }
      this.recordCategory(streamId, live.categoryId, live.categoryName, requestedAt, -1);
      this.reserveAnnouncement(
        streamId,
        live.id,
        source === 'recovered' || existing !== undefined,
        clock.now(),
      );
    }
    return live.id;
  }

  private updateMetadata(
    row: StreamRow,
    title: string,
    categoryId: string | null,
    name: string,
    at: number,
    subMs: number,
  ): void {
    const previous = this.category(row.id);
    if (previous !== undefined) {
      const order = this.metadataOrder;
      // Persistent observations only carry milliseconds. After restart the
      // previous same-millisecond order is unknown, so preserve stored data.
      const priorSubMs =
        order?.id === row.id && order.ms === previous.observed_at_utc ? order.subMs : 999_999;
      if (at < previous.observed_at_utc || (at === previous.observed_at_utc && subMs <= priorSubMs))
        return;
    }
    const safeTitle = this.options.scrubProviderText(title);
    if (safeTitle !== row.title)
      this.options.db.prepare('UPDATE streams SET title = ? WHERE id = ?').run(safeTitle, row.id);
    // Record ordered observations even if the category did not change. This
    // persists the channel metadata watermark without a schema change.
    this.recordCategory(row.id, categoryId, name, at, subMs);
  }

  private recordCategory(
    id: number,
    categoryId: string | null,
    name: string,
    at: number,
    subMs: number,
  ): void {
    this.options.db
      .prepare(
        'INSERT INTO stream_category_history (stream_id, category_id, category_name, observed_at_utc) VALUES (?, ?, ?, ?)',
      )
      .run(
        id,
        categoryId === null || this.options.scrubProviderText(categoryId) !== categoryId
          ? null
          : categoryId,
        this.options.scrubProviderText(name),
        at,
      );
    this.metadataOrder = { id, ms: at, subMs };
  }

  private reserveAnnouncement(
    streamId: number,
    twitchId: string,
    recovered: boolean,
    now: number,
  ): void {
    const { db, settings, guildId } = this.options;
    const late = settings.get('late_announce_enabled');
    const channelId = settings.get('announcements_channel_id');
    if (
      settings.get('live_announce_enabled') !== 'true' ||
      (recovered && late !== undefined && late !== 'true') ||
      channelId === undefined ||
      !/^\d{16,20}$/.test(channelId)
    )
      return;
    const key = `announce:stream:${twitchId}`;
    db.prepare(
      "INSERT INTO publications (type, stream_id, channel_id, idempotency_key) VALUES ('announcement', ?, ?, ?)",
    ).run(streamId, channelId, key);
    db.prepare(
      "INSERT INTO outbox_jobs (idempotency_key, kind, payload, created_at, updated_at) VALUES (?, 'announce', ?, ?, ?)",
    ).run(
      key,
      JSON.stringify({
        guildId,
        channelId,
        streamId,
        marker: key,
        recovered,
        ...(recovered ? { label: 'Live now (recovered)' } : {}),
      }),
      now,
      now,
    );
  }
}
