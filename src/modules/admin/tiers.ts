/**
 * Tier resolution for admin command invocations (Slice 4, P1-02).
 *
 * The command layer resolves the actor's tier from the Discord
 * interaction; the service layer re-enforces it (P1-28). Resolution
 * here never grants anything by itself — a handler that forgot to
 * check would still be stopped by the service, and a service that
 * forgot to check would still be stopped by the handler gate.
 *
 * Mapping (D-P1-15, verified against Spec §7): the guild owner is
 * the owner tier. A member holding the configured `admin_role_id` OR
 * the configured `moderator_role_id` is the moderator tier — Spec §7's
 * role table puts both roles in one "Admin / Moderator" row limited
 * to routine operations, and reserves security configuration for the
 * server owner. No Discord permission (Administrator, Manage Guild,
 * …) grants a tier for admin commands: the configured roles are the
 * control, unlike `/status`, whose operator check deliberately does
 * not consult registry roles. `privileged_role_ids` has no defined
 * meaning in Spec v0.2 and is ignored here; Rune to correct if it
 * was meant to confer a tier.
 *
 * Non-guild interactions (DMs, `member` null) resolve to `member` and
 * are denied by the handler gate, exactly like an ordinary member.
 */
import type { ChatInputCommandInteraction } from 'discord.js';
import type { SettingsService } from '../../config/settings-service.js';
import type { ActorTier } from '../../config/settings.js';

/**
 * Minimal actor identity extracted from a Discord interaction, in a
 * form the pure resolver can consume without discord.js. A null
 * `guildOwnerId` means the interaction is not in a guild.
 * `memberPresent` is false when `interaction.member` is null: the
 * interaction arrived with no guild member behind it, so no
 * membership — including the guild owner's — can be proven from it.
 */
export interface InteractionActor {
  userId: string;
  guildOwnerId: string | null;
  roleIds: string[];
  memberPresent: boolean;
}

/**
 * Resolve the actor tier. An unset role key grants nothing (fail
 * closed): until the owner configures `admin_role_id` /
 * `moderator_role_id`, only the guild owner holds a tier above member.
 * A null guild owner means the interaction is not in a guild (a DM,
 * or a member object with no guild behind it): it resolves to
 * `member` BEFORE any role is consulted (P1-R17) — roles without a
 * guild prove nothing, so a matching role ID must never promote a
 * non-guild caller. An absent member is rejected the same way
 * (Issue #11 follow-up): `memberPresent === false` resolves to
 * `member` even when `userId` equals the guild owner — without a
 * member object, the caller cannot prove they ARE the guild owner,
 * only that their user ID matches the guild's recorded ownerId.
 */
export function resolveActorTier(actor: InteractionActor, settings: SettingsService): ActorTier {
  if (!actor.memberPresent || actor.guildOwnerId === null) return 'member';
  if (actor.userId === actor.guildOwnerId) {
    return 'owner';
  }
  const adminRoleId = settings.get('admin_role_id');
  const moderatorRoleId = settings.get('moderator_role_id');
  if (
    (adminRoleId !== undefined && actor.roleIds.includes(adminRoleId)) ||
    (moderatorRoleId !== undefined && actor.roleIds.includes(moderatorRoleId))
  ) {
    return 'moderator';
  }
  return 'member';
}

/**
 * Extract the interaction member's role IDs. Discord delivers roles
 * two ways: a cached guild member carries a `roles.cache` collection,
 * while an uncached API member carries a plain string array. Both
 * are accepted; anything else yields no roles (fail closed, never a
 * crash on an unexpected member shape).
 */
export function memberRoleIds(interaction: ChatInputCommandInteraction): string[] {
  const member = interaction.member;
  if (member === null) return [];
  const roles = (member as { roles?: unknown }).roles;
  if (Array.isArray(roles)) {
    return roles.filter((role): role is string => typeof role === 'string');
  }
  if (typeof roles === 'object' && roles !== null) {
    const cache = (roles as { cache?: unknown }).cache;
    if (cache instanceof Map) return [...cache.keys()];
    if (
      typeof cache === 'object' &&
      cache !== null &&
      typeof (cache as { keys?: unknown }).keys === 'function'
    ) {
      return [...(cache as { keys: () => Iterable<string> }).keys()];
    }
  }
  return [];
}

/** Extract the actor identity from an interaction for tier resolution. */
export function actorFromInteraction(interaction: ChatInputCommandInteraction): InteractionActor {
  return {
    userId: interaction.user.id,
    guildOwnerId: interaction.guild?.ownerId ?? null,
    roleIds: memberRoleIds(interaction),
    // A null member means the interaction carries no membership to
    // prove — resolveActorTier treats that as member, even for the
    // guild owner's user ID (Issue #11 follow-up).
    memberPresent: interaction.member !== null,
  };
}

/** A tier satisfies a required tier when it is at least that high. */
export function tierSatisfies(tier: ActorTier, required: ActorTier): boolean {
  if (required === 'member') return true;
  if (required === 'moderator') return tier === 'moderator' || tier === 'owner';
  return tier === 'owner';
}
