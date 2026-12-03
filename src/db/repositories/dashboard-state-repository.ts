import type Database from 'better-sqlite3';

/** One row of `dashboard_state`: the persistent anchor for a guild's single dashboard message. Nullable fields mean "no dashboard yet" (channel/message) or "never rendered" (hash/timestamp). */
export interface DashboardStateRow {
  guild_id: string;
  channel_id: string | null;
  message_id: string | null;
  last_payload_hash: string | null;
  last_rendered_at: number | null;
}

/**
 * Partial update for `upsert`. Only the fields present are written;
 * absent fields keep their stored value — and so does an explicit
 * `null`, because the upsert keeps the stored value when the new one
 * is null (COALESCE). A field can only be cleared by `clearMessage`,
 * which is the safe way to drop the message identity.
 */
export interface DashboardStateUpdate {
  channelId?: string | null;
  messageId?: string | null;
  lastPayloadHash?: string | null;
  lastRenderedAt?: number | null;
}

/** Repository for the persistent dashboard anchor (`dashboard_state`, one
 * row per guild). Slice 1 needs only get/upsert; the lifecycle (Slice 3)
 * reads and writes through this repository. */
export class DashboardStateRepository {
  constructor(private readonly db: Database.Database) {}

  /** Read a guild's dashboard anchor. Returns undefined when the guild has never had a dashboard. */
  get(guildId: string): DashboardStateRow | undefined {
    return this.db.prepare('SELECT * FROM dashboard_state WHERE guild_id = ?').get(guildId) as
      | DashboardStateRow
      | undefined;
  }

  /** Upsert, keeping any field the caller does not provide. */
  upsert(guildId: string, update: DashboardStateUpdate): void {
    this.db
      .prepare(
        `INSERT INTO dashboard_state (guild_id, channel_id, message_id, last_payload_hash, last_rendered_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET
           channel_id = COALESCE(excluded.channel_id, dashboard_state.channel_id),
           message_id = COALESCE(excluded.message_id, dashboard_state.message_id),
           last_payload_hash = COALESCE(excluded.last_payload_hash, dashboard_state.last_payload_hash),
           last_rendered_at = COALESCE(excluded.last_rendered_at, dashboard_state.last_rendered_at)`,
      )
      .run(
        guildId,
        update.channelId ?? null,
        update.messageId ?? null,
        update.lastPayloadHash ?? null,
        update.lastRenderedAt ?? null,
      );
  }

  /**
   * Clear the stored message identity (rebuild, Slice 3): the old
   * message is confirmed deleted, so the stored ID and hash must not
   * outlive it — otherwise the next cycle would fetch a deleted ID
   * instead of recovering. The channel is kept as a record of where
   * the dashboard was.
   */
  clearMessage(guildId: string): void {
    this.db
      .prepare(
        `UPDATE dashboard_state
         SET message_id = NULL, last_payload_hash = NULL, last_rendered_at = NULL
         WHERE guild_id = ?`,
      )
      .run(guildId);
  }

  /**
   * Guild purge (P1-27): delete the guild's dashboard state row.
   * The live Discord message is NOT deleted by this — it contains
   * no identifiers, and deleting it is a Discord-side operation
   * owned by the lifecycle (see the purge service). Returns true
   * when a row was deleted.
   */
  deleteGuild(guildId: string): boolean {
    const result = this.db.prepare('DELETE FROM dashboard_state WHERE guild_id = ?').run(guildId);
    return result.changes === 1;
  }
}
