import type { ChatInputCommandInteraction } from 'discord.js';
import { ValidationError } from '../../core/errors.js';
import type { AgeOutInfo, PurgeResult } from '../privacy/purge-service.js';
import type { AdminActor, AdminCommandContext } from './commands.js';

/**
 * `/owner purge` handlers (Phase 1, Slice 5; P1-11, P1-12, P1-26).
 *
 * Two invocations per deletion, by design: the first previews
 * (counts + confirmation code), the second — with the matching
 * code — executes. The code is a random single-use value that
 * expires 15 minutes after issue (P1-R24, D-P1-46), stored in the
 * confirmation-code store and bound to the tombstone hash: a code
 * copied from another preview cannot confirm this one, and a code
 * found later is dead. Destructive work never runs on a single
 * invocation, and the preview is what the owner checks before
 * committing — especially for a guild purge, which deletes every
 * guild row and leaves the bot with no configuration at all.
 *
 * Replies carry the tombstone hash and counts only — never the raw
 * identifier (the audit entry, log line, and tombstone itself
 * follow the same rule). The owner typed the identifier, so the
 * hash is the receipt they correlate with the audit log.
 */

/**
 * Describe the backup age-out for a purge reply. The date is
 * always a PREDICTION (P1-R23 follow-up, D-P1-57): it says when
 * the data SHOULD be gone if rotation runs normally from here.
 * Verified expiry — the recorded files actually being gone — is
 * a different fact, proven only by `verifyBackupExpiry` against
 * the pre-purge snapshot and reported by the monthly check. The
 * reply must never present the prediction as a guarantee.
 */
function formatAgeOut(ageOut: AgeOutInfo): string {
  if (ageOut.inventory === 'unknown') {
    return (
      'The backup inventory could not be read, so the predicted age-out date is UNKNOWN — ' +
      'the bot cannot prove which backups could contain this data. Fix backup access first; ' +
      'no predicted age-out date is promised until the inventory can be read.'
    );
  }
  if (ageOut.ageOutAt === null) {
    if (ageOut.backupCount > 0)
      return 'Restore files still exist in the data directory. Their expiry date is unknown; verify removal after recovery.';
    return 'No local backups exist, so there is nothing local to age out.';
  }
  const date = new Date(ageOut.ageOutAt).toISOString().slice(0, 10);
  if (ageOut.predictionAssured) {
    return (
      `Backups that could contain this data are predicted to age out on ${date}. ` +
      'That is a prediction, not a verification — the monthly check confirms the recorded ' +
      'files are actually gone.'
    );
  }
  return (
    `Backups that could contain this data are predicted to age out on ${date}, ` +
    `but that prediction is NOT assured — no successful backup has run in over 48 hours, ` +
    `so rotation may be stalled. Fix backups first; the predicted date holds only once they run normally again.`
  );
}

const HONEST_LIMITS =
  'Limits: the bot writes no log files of its own — logs go to stdout and are captured by Docker, ' +
  'which the bot cannot rewrite — and off-host backup copies age out under the operator’s off-host ' +
  'retention, not the bot’s rotation. Neither is promised as deleted.';

const MAX_REPLY_LENGTH = 2000;

function formatCounts(counts: Record<string, number>): string {
  const parts = Object.entries(counts)
    .filter(([, value]) => value > 0)
    .map(([key, value]) => `${key}: ${value}`);
  return parts.length > 0 ? parts.join(', ') : 'none';
}

/**
 * Format a purge result without losing manual cleanup instructions
 * to Discord's reply limit. Overflow locations remain in the durable
 * inventory, which the reply directs the operator to inspect.
 */
export function formatPurgeResult(result: PurgeResult, kind: 'person' | 'guild'): string {
  const lines = [`Tombstone: ${result.hash}`];
  if (result.completed && result.alreadyCompleted) {
    lines.push('This deletion was already completed and verified — nothing further was removed.');
  } else if (result.completed) {
    lines.push(
      `Deletion complete and verified (post-purge search returned zero). Removed — ${formatCounts(result.counts)}.`,
    );
  } else {
    lines.push(
      `Deletion did NOT complete (${result.error ?? 'unknown'}). Removed so far — ${formatCounts(result.counts)}. ` +
        `Still present — ${formatCounts(result.remaining)}. ` +
        (result.error === 'announcement-outcome-unresolved'
          ? 'Resolve the outstanding announcement outcome before requesting a fresh purge confirmation.'
          : 'Re-run the purge to resume it; nothing was reported as complete that was not.'),
    );
  }
  lines.push(formatAgeOut(result.ageOut));
  if (kind === 'person' && result.completed && !result.alreadyCompleted) {
    // The live dashboard still shows the pre-purge render until
    // the re-render edit lands (P1-R22): say whether it was
    // queued, never imply the Discord-visible content is already
    // scrubbed.
    lines.push(
      result.dashboardRefreshQueued
        ? 'The live dashboard will re-render from the scrubbed data (refresh queued — the visible message updates on the next dispatch).'
        : 'The live dashboard refresh could NOT be queued — the visible message still shows the pre-purge render until the next 5-minute tick re-renders it.',
    );
  }
  if (kind === 'guild' && result.completed) {
    lines.push(
      'The guild’s stored data is gone, including all settings — the bot now holds no configuration and must be set up again.',
    );
  }
  if (result.dashboardCleanupUnavailable) {
    lines.push(
      'The dashboard cleanup inventory is unavailable, so purge completion is NOT verified and no successful purge is reported.',
    );
  }
  const manualLocations = [
    ...(result.dashboardCleanupManualDeletes ?? []),
    ...(result.dashboardMessageManualDelete === undefined
      ? []
      : [{ guildId: '', ...result.dashboardMessageManualDelete }]),
  ];
  const uniqueManualLocations = [
    ...new Map(
      manualLocations.map((location) => [`${location.channelId}:${location.messageId}`, location]),
    ).values(),
  ];
  if (uniqueManualLocations.length > 0) {
    const header =
      `Tracked dashboard cleanup still requires manual removal (${uniqueManualLocations.length} messages). ` +
      'Delete the listed channel/message IDs:';
    const details = uniqueManualLocations.map(
      (location) => `channel ${location.channelId}, message ${location.messageId}`,
    );
    const included: string[] = [];
    for (const detail of details) {
      const remaining = details.length - included.length - 1;
      const overflow =
        remaining > 0
          ? `\n${remaining} additional locations are retained in dashboard-cleanups.json beside the database; remove each manually.`
          : '';
      const candidate = [
        ...lines,
        header,
        ...included,
        detail,
        ...(overflow === '' ? [] : [overflow.trimStart()]),
        HONEST_LIMITS,
      ].join('\n');
      if (candidate.length > MAX_REPLY_LENGTH) break;
      included.push(detail);
    }
    const omitted = details.length - included.length;
    lines.push(header, ...included);
    if (omitted > 0) {
      lines.push(
        `${omitted} additional locations are retained in dashboard-cleanups.json beside the database; remove each manually.`,
      );
    }
  }
  lines.push(HONEST_LIMITS);
  const content = lines.join('\n');
  if (content.length > MAX_REPLY_LENGTH) {
    return [
      `Tombstone: ${result.hash}`,
      'Dashboard cleanup remains unresolved. Inspect dashboard-cleanups.json beside the database for all locations to remove manually; no successful purge is reported until they are resolved.',
    ].join('\n');
  }
  return content;
}

/**
 * `/owner purge user`: preview on the first invocation, execute on
 * the second (with the confirmation code from the preview). The
 * tombstone key must be configured or the preview itself fails
 * closed (`TombstoneKeyError` → the ConfigError branch of the
 * router's error mapping, which shows the plain-language message).
 */
export async function handleOwnerPurgeUser(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): Promise<string> {
  const userId = interaction.options.getString('user_id', true);
  const confirm = interaction.options.getString('confirm');
  if (confirm === null) {
    const preview = ctx.purge.previewPerson(userId);
    if (preview.alreadyCompleted) {
      return (
        `This person’s data was already deleted and verified.\nTombstone: ${preview.hash}\n` +
        `${formatAgeOut(preview.ageOut)}\n${HONEST_LIMITS}`
      );
    }
    if (preview.total === 0) {
      return (
        `No stored data names this person.\nTombstone: ${preview.hash}\n` +
        `Confirmation code: ${preview.confirmCode} (single use, expires in 15 minutes)\n` +
        'Re-run with that code to record the deletion anyway (it protects against data coming back in a restore), ' +
        'or do nothing — there is nothing to delete.\n' +
        `${formatAgeOut(preview.ageOut)}\n${HONEST_LIMITS}`
      );
    }
    return (
      `Deletion preview — ${preview.total} stored row(s) name this person: ${formatCounts(preview.counts)}.\n` +
      `Audit entries and schedule entries are anonymized (ID replaced with deleted-user); ` +
      `person-only queued jobs are cancelled; shared jobs are scrubbed.\n` +
      `Confirmation code: ${preview.confirmCode} (single use, expires in 15 minutes)\n` +
      'Re-run /owner purge user with this user ID and that confirmation code to delete. ' +
      'The purge writes its tombstone first, then deletes, then verifies the search returns zero before reporting completion.\n' +
      `${formatAgeOut(preview.ageOut)}\n${HONEST_LIMITS}`
    );
  }
  const result = await ctx.purge.executePerson(userId, confirm, actor.id);
  return formatPurgeResult(result, 'person');
}

/**
 * `/owner purge guild`: preview on the first invocation, execute on
 * the second. Gated by `guild_purge_enabled` — the preview refuses
 * outright while it is off, so the counts are never even shown.
 */
export async function handleOwnerPurgeGuild(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): Promise<string> {
  const confirm = interaction.options.getString('confirm');
  if (confirm !== null) {
    // Execute path: do NOT preview first — a preview issues a new
    // single-use code (P1-R24, D-P1-46) and would invalidate the
    // code the owner is presenting. The enabled gate is checked
    // directly instead.
    if (!ctx.purge.guildPurgeEnabled()) {
      throw new ValidationError(
        'Guild purge is disabled. An owner must set guild_purge_enabled to true first.',
      );
    }
    const result = await ctx.purge.executeGuild(confirm, actor.id);
    return formatPurgeResult(result, 'guild');
  }
  const preview = ctx.purge.previewGuild();
  if (!preview.enabled) {
    throw new ValidationError(
      'Guild purge is disabled. An owner must set guild_purge_enabled to true first.',
    );
  }
  if (preview.alreadyCompleted) {
    return (
      `This guild’s data was already deleted and verified.\nTombstone: ${preview.hash}\n` +
      `${formatAgeOut(preview.ageOut)}\n${HONEST_LIMITS}`
    );
  }
  return (
    `GUILD PURGE preview — this deletes ALL of the guild’s stored data (${preview.total} row(s)): ${formatCounts(preview.counts)}.\n` +
    'Settings, schedule templates and broadcasts, stream records, publications, dashboard state, queued jobs, ' +
    'processed events, the audit log, and Twitch tokens are all deleted. The live dashboard message is deleted from Discord too. ' +
    'Afterwards the bot holds no configuration and must be set up again.\n' +
    `Confirmation code: ${preview.confirmCode} (single use, expires in 15 minutes)\n` +
    'Re-run /owner purge guild with that confirmation code to delete. There is no undo.\n' +
    `${formatAgeOut(preview.ageOut)}\n${HONEST_LIMITS}`
  );
}
