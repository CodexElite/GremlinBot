import type Database from 'better-sqlite3';
import type { SettingsService } from '../config/settings-service.js';
import type { Clock } from '../core/clock.js';
import type { OutboxRepository } from '../db/repositories/outbox-repository.js';
import type { DashboardLiveState } from '../modules/dashboard/payload.js';
import type { HelixArchive, HelixClient, HelixStream } from './helix.js';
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
  archives: HelixArchive[];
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
}

/** Single-broadcaster stream state. Only committed evidence can produce publication intent. */
export class TwitchStreamState {
  // An unended row is historical evidence, not proof that a stream is still live.
  private liveId: string | null | undefined;
  private observedAt: number | undefined;
  private revision = 0;

  constructor(private readonly options: StreamStateOptions) {}

  /** A fresh dispatch-time view, exposed only after transport reconciliation. */
  readLive(): DashboardLiveState | null {
    return this.options.permitted() ? this.project(this.liveId) : null;
  }

  private project(id: string | null | undefined): DashboardLiveState | null {
    if (id == null) return null;
    const row = this.stream(id);
    if (row === undefined || row.started_at === null || row.ended_at !== null) return null;
    return {
      title: row.title || 'Twitch stream',
      category: this.category(row.id)?.category_name || null,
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
    return !signal.aborted && this.options.permitted();
  }

  private received(eventId: string): boolean {
    return (
      this.options.db.prepare('SELECT 1 FROM processed_events WHERE event_id = ?').get(eventId) !==
      undefined
    );
  }

  /** Buffering is owned by EventSub. Aborted or displaced observations cannot open its barrier. */
  async reconcile(signal: AbortSignal): Promise<void> {
    const revision = ++this.revision;
    const lastReceipt = this.options.db
      .prepare('SELECT max(received_at) FROM processed_events')
      .pluck()
      .get() as number | null;
    const horizon = Math.max(this.observedAt ?? 0, lastReceipt ?? 0) || null;
    const snapshot = await this.observe(signal, horizon !== null || this.hasUnendedStream());
    if (!this.allowed(signal) || revision !== this.revision)
      throw new Error('Twitch reconciliation became stale');
    this.apply(signal, undefined, () => this.applySnapshot(snapshot, horizon, 'recovered'));
    this.observedAt = snapshot.observedAt;
  }

  /** Receive validated EventSub evidence. A malformed or foreign delivery cannot change state. */
  async ingest(raw: unknown, signal: AbortSignal): Promise<void> {
    const event = readStreamEvent(raw, this.options.helix.broadcasterId);
    if (
      event === undefined ||
      !this.allowed(signal) ||
      this.received(event.id) ||
      event.at > this.options.clock.now()
    )
      return;
    if (event.type === 'channel.update') {
      this.apply(signal, event, () => {
        const active = this.liveId == null ? undefined : this.stream(this.liveId);
        if (
          active !== undefined &&
          active.ended_at === null &&
          active.started_at !== null &&
          event.at >= active.started_at
        ) {
          this.updateMetadata(active, event.title, event.categoryId, event.categoryName, event.at);
        }
        return this.liveId;
      });
      return;
    }
    if (event.type === 'stream.online' && this.stream(event.streamId) !== undefined) {
      this.apply(signal, event, () => this.liveId);
      return;
    }
    const revision = ++this.revision;
    const snapshot = await this.observe(
      signal,
      event.type === 'stream.offline' || this.hasUnendedStream(),
    );
    if (!this.allowed(signal) || revision !== this.revision) return;
    this.apply(signal, event, () => {
      if (event.type === 'stream.online') {
        // A late online notification alone cannot prove liveness or supply a title.
        if (snapshot.live?.id !== event.streamId || snapshot.live.startedAt !== event.startedAt)
          return this.liveId;
        return this.applySnapshot(snapshot, null, 'observed');
      }
      // Offline notifications do not identify a stream. Helix identifies any
      // surviving broadcast and archives establish closure, never the packet alone.
      return this.applySnapshot(snapshot, null, 'recovered');
    });
  }

  private hasUnendedStream(): boolean {
    return (
      this.options.db.prepare('SELECT 1 FROM streams WHERE ended_at IS NULL LIMIT 1').get() !==
      undefined
    );
  }

  private async observe(signal: AbortSignal, includeArchives: boolean): Promise<Snapshot> {
    if (!this.allowed(signal)) throw new Error('Twitch observation blocked');
    const live = await this.options.helix.getStreams(signal);
    const observedAt = this.options.clock.now();
    if (live !== null && live.startedAt > observedAt) throw new Error('Invalid Helix start time');
    if (!this.allowed(signal)) throw new Error('Twitch observation invalidated');
    const archives = includeArchives ? await this.options.helix.getArchives(signal) : [];
    return { live, observedAt, archives };
  }

  private apply(
    signal: AbortSignal,
    event: StreamEvent | undefined,
    update: () => string | null | undefined,
  ): void {
    if (!this.allowed(signal)) throw new Error('Twitch state write blocked');
    const { db, clock, outbox, guildId } = this.options;
    const now = clock.now();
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
    })();
    if (next.applied) {
      this.liveId = next.liveId;
      this.revision += 1;
    }
  }

  private applySnapshot(
    snapshot: Snapshot,
    horizon: number | null,
    source: 'observed' | 'recovered',
  ): string | null {
    const { db, clock } = this.options;
    const { live, observedAt, archives } = snapshot;
    const bound = live?.startedAt ?? observedAt;
    // Conflicting archive timings are not sufficient evidence to set an end.
    const evidence = new Map<string, HelixArchive | null>();
    for (const archive of archives) {
      const prev = evidence.get(archive.id);
      evidence.set(
        archive.id,
        prev === null ||
          (prev !== undefined &&
            (prev.startedAt !== archive.startedAt || prev.endedAt !== archive.endedAt))
          ? null
          : archive,
      );
    }
    for (const archive of evidence.values()) {
      if (archive === null || archive.id === live?.id || archive.endedAt > bound) continue;
      const row = this.stream(archive.id);
      if (row?.ended_at === null && (row.started_at === null || row.started_at < archive.endedAt)) {
        db.prepare('UPDATE streams SET ended_at = ?, is_recovered = 1 WHERE id = ?').run(
          archive.endedAt,
          row.id,
        );
      } else if (row === undefined && horizon !== null && archive.startedAt >= horizon) {
        db.prepare(
          'INSERT INTO streams (twitch_stream_id, started_at, ended_at, title, is_recovered) VALUES (?, ?, ?, ?, 1)',
        ).run(archive.id, archive.startedAt, archive.endedAt, archive.title);
      }
    }
    if (live === null) return null;
    const existing = this.stream(live.id);
    if (existing !== undefined) {
      if (existing.ended_at !== null || existing.started_at !== live.startedAt) return null;
      this.updateMetadata(existing, live.title, live.categoryId, live.categoryName, observedAt);
    } else {
      const result = db
        .prepare(
          'INSERT INTO streams (twitch_stream_id, started_at, title, is_recovered) VALUES (?, ?, ?, ?)',
        )
        .run(live.id, live.startedAt, live.title, source === 'recovered' ? 1 : 0);
      const streamId = Number(result.lastInsertRowid);
      this.recordCategory(streamId, live.categoryId, live.categoryName, observedAt);
      this.reserveAnnouncement(streamId, live.id, source === 'recovered', clock.now());
    }
    return live.id;
  }

  private updateMetadata(
    row: StreamRow,
    title: string,
    categoryId: string | null,
    name: string,
    at: number,
  ): void {
    const previous = this.category(row.id);
    if (previous !== undefined && at <= previous.observed_at_utc) return;
    if (title !== row.title)
      this.options.db.prepare('UPDATE streams SET title = ? WHERE id = ?').run(title, row.id);
    // Record ordered observations even if the category did not change. This
    // persists the channel metadata watermark without a schema change.
    this.recordCategory(row.id, categoryId, name, at);
  }

  private recordCategory(id: number, categoryId: string | null, name: string, at: number): void {
    this.options.db
      .prepare(
        'INSERT INTO stream_category_history (stream_id, category_id, category_name, observed_at_utc) VALUES (?, ?, ?, ?)',
      )
      .run(id, categoryId, name, at);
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
