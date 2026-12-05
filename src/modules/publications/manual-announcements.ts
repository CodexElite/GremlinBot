import type Database from 'better-sqlite3';
import type { Clock } from '../../core/clock.js';
import type { SettingsService } from '../../config/settings-service.js';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { TombstoneStore } from '../../core/tombstones.js';
import { NotAuthorizedError, ValidationError } from '../../core/errors.js';
import { snowflake } from './announcement-history.js';

interface Options {
  db: Database.Database;
  settings: SettingsService;
  audit: AuditRepository;
  clock: Clock;
  tombstones: Pick<TombstoneStore, 'canPublish' | 'scrubProviderText'>;
  guildId: string;
  verifyOwnership(): boolean;
  runExclusive<T>(work: () => Promise<T>): Promise<T>;
}

/**
 * Reserve manual announcements in the same outbox as automatic announcements.
 *
 * Collection is gated on the owner-only `announcement_collection_enabled`
 * setting, unset by default. Until live integration is authorized there is
 * no consumer that delivers queued announcements, and retention only ages
 * out delivered jobs — so accepting text before then would strand it in
 * local storage with no delivery or automatic cleanup owner. The gate is
 * checked inside the reservation transaction, after the replay check: a
 * replay of an already-queued interaction still deduplicates, but no new
 * text is collected while the gate is closed.
 */
export class ManualAnnouncements {
  constructor(private readonly options: Options) {}

  /** An authorized interaction replay does not overwrite its original reservation. */
  enqueue(
    actor: { id: string; tier: string },
    interactionId: string,
    message: string,
  ): Promise<'queued' | 'already-queued'> {
    const { audit, clock, db, settings, tombstones, guildId } = this.options;
    if (actor.tier !== 'owner' && actor.tier !== 'moderator') {
      audit.record(
        {
          actorId: actor.id,
          action: 'commands.denied',
          detail: { command: 'announce', reason: 'insufficient-tier' },
        },
        clock.now(),
      );
      throw new NotAuthorizedError();
    }
    const text = message.trim();
    if (!snowflake.safeParse(interactionId).success || text.length < 1 || text.length > 2000)
      throw new ValidationError('Enter an announcement of 1–2,000 characters.');
    const marker = `announce:manual:${interactionId}`;
    return this.options.runExclusive(async () => {
      if (!this.options.verifyOwnership() || !tombstones.canPublish())
        throw new ValidationError('Announcement queueing is temporarily unavailable.');
      return db.transaction(() => {
        if (
          db.prepare('SELECT 1 FROM outbox_jobs WHERE idempotency_key = ?').get(marker) !==
          undefined
        )
          return 'already-queued' as const;
        if (settings.get('announcement_collection_enabled') !== 'true')
          throw new ValidationError(
            'Announcement collection is not enabled. Live integration must be authorized before announcements can be queued.',
          );
        const channel = snowflake.safeParse(settings.get('announcements_channel_id'));
        if (!channel.success)
          throw new ValidationError('Configure the announcements channel first.');
        const now = clock.now();
        const clean = tombstones.scrubProviderText(text);
        db.prepare(
          "INSERT INTO publications(type, channel_id, idempotency_key) VALUES ('announcement', ?, ?)",
        ).run(channel.data, marker);
        db.prepare(
          "INSERT INTO outbox_jobs(idempotency_key, kind, payload, created_at, updated_at) VALUES (?, 'announce', ?, ?, ?)",
        ).run(
          marker,
          JSON.stringify({
            guildId,
            channelId: channel.data,
            streamId: null,
            marker,
            recovered: false,
            manualText: clean,
          }),
          now,
          now,
        );
        audit.record(
          {
            actorId: actor.id,
            action: 'announcement.manual.queued',
            detail: { command: 'announce' },
          },
          now,
        );
        return 'queued' as const;
      })();
    });
  }
}
