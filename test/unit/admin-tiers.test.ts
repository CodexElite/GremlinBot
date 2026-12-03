import { describe, expect, it } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';
import { createTestDb, testLogger, FIXTURES } from '../helpers.js';
import { SettingsService } from '../../src/config/settings-service.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import {
  actorFromInteraction,
  memberRoleIds,
  resolveActorTier,
  tierSatisfies,
} from '../../src/modules/admin/tiers.js';

/**
 * Tier resolution unit tests (Slice 4, P1-02, D-P1-15). The mapping
 * is verified against Spec §7: the guild owner is the owner tier;
 * a member holding the configured admin OR moderator role is the
 * moderator tier; no Discord permission grants a tier; non-guild
 * interactions resolve to member and are denied.
 */

const OWNER_ID = FIXTURES.ownerId;
const MODERATOR_ID = FIXTURES.moderatorId;
const MEMBER_ID = FIXTURES.memberId;
const GUILD_ID = FIXTURES.guildId;
const MOD_ROLE_ID = FIXTURES.roleId;
const ADMIN_ROLE_ID = '888888888888888888';

function buildSettings() {
  const db = createTestDb();
  const settings = new SettingsService(
    db,
    new SettingsRepository(db),
    new AuditRepository(db),
    testLogger,
  );
  const owner = { id: OWNER_ID, tier: 'owner' as const };
  settings.set('moderator_role_id', MOD_ROLE_ID, owner);
  settings.set('admin_role_id', ADMIN_ROLE_ID, owner);
  return settings;
}

function fakeInteraction(opts: {
  userId: string;
  guildOwnerId?: string | null;
  roleIds?: string[] | null;
  cacheForm?: boolean;
}): ChatInputCommandInteraction {
  const member =
    opts.roleIds === null
      ? null
      : opts.cacheForm === false
        ? { roles: opts.roleIds ?? [] }
        : {
            roles: {
              cache: new Map(
                (opts.roleIds ?? []).map((id) => [id, { id }] as [string, { id: string }]),
              ),
            },
          };
  return {
    user: { id: opts.userId },
    guild:
      opts.guildOwnerId === null || opts.guildOwnerId === undefined
        ? null
        : { id: GUILD_ID, ownerId: opts.guildOwnerId },
    member,
  } as unknown as ChatInputCommandInteraction;
}

describe('resolveActorTier (D-P1-15)', () => {
  it('the guild owner is the owner tier', () => {
    const settings = buildSettings();
    expect(
      resolveActorTier(
        { userId: OWNER_ID, guildOwnerId: OWNER_ID, roleIds: [], memberPresent: true },
        settings,
      ),
    ).toBe('owner');
  });

  it('a member holding the moderator role is the moderator tier', () => {
    const settings = buildSettings();
    expect(
      resolveActorTier(
        {
          userId: MODERATOR_ID,
          guildOwnerId: OWNER_ID,
          roleIds: [MOD_ROLE_ID],
          memberPresent: true,
        },
        settings,
      ),
    ).toBe('moderator');
  });

  it('a member holding the admin role is the moderator tier, not owner', () => {
    // Spec §7 puts both roles in one Admin/Moderator row limited to
    // routine operations; security configuration stays with the
    // server owner. An admin-role holder is never the owner tier.
    const settings = buildSettings();
    expect(
      resolveActorTier(
        {
          userId: MODERATOR_ID,
          guildOwnerId: OWNER_ID,
          roleIds: [ADMIN_ROLE_ID],
          memberPresent: true,
        },
        settings,
      ),
    ).toBe('moderator');
  });

  it('a member with no configured role is the member tier', () => {
    const settings = buildSettings();
    expect(
      resolveActorTier(
        { userId: MEMBER_ID, guildOwnerId: OWNER_ID, roleIds: [], memberPresent: true },
        settings,
      ),
    ).toBe('member');
  });

  it('an unset role key grants nothing', () => {
    const db = createTestDb();
    const settings = new SettingsService(
      db,
      new SettingsRepository(db),
      new AuditRepository(db),
      testLogger,
    );
    expect(
      resolveActorTier(
        {
          userId: MODERATOR_ID,
          guildOwnerId: OWNER_ID,
          roleIds: [MOD_ROLE_ID],
          memberPresent: true,
        },
        settings,
      ),
    ).toBe('member');
  });

  it('a non-guild interaction resolves to member', () => {
    const settings = buildSettings();
    expect(
      resolveActorTier(
        { userId: MEMBER_ID, guildOwnerId: null, roleIds: [], memberPresent: true },
        settings,
      ),
    ).toBe('member');
  });

  it('a null guild owner with matching roles is still member (P1-R17)', () => {
    const settings = buildSettings();
    // Roles without a guild prove nothing: even a caller carrying
    // both configured role IDs must not be promoted when there is
    // no guild owner to compare against.
    expect(
      resolveActorTier(
        {
          userId: MODERATOR_ID,
          guildOwnerId: null,
          roleIds: [MOD_ROLE_ID, ADMIN_ROLE_ID],
          memberPresent: true,
        },
        settings,
      ),
    ).toBe('member');
  });

  it('an absent member resolves to member even when the user ID matches the guild owner (Issue #11 follow-up)', () => {
    const settings = buildSettings();
    expect(
      resolveActorTier(
        { userId: OWNER_ID, guildOwnerId: OWNER_ID, roleIds: [], memberPresent: false },
        settings,
      ),
    ).toBe('member');
  });
});

describe('memberRoleIds', () => {
  it('reads roles from a cached guild member (roles.cache)', () => {
    const interaction = fakeInteraction({
      userId: MODERATOR_ID,
      guildOwnerId: OWNER_ID,
      roleIds: [MOD_ROLE_ID, ADMIN_ROLE_ID],
    });
    expect(memberRoleIds(interaction)).toEqual([MOD_ROLE_ID, ADMIN_ROLE_ID]);
  });

  it('reads roles from an uncached API member (plain string array)', () => {
    const interaction = fakeInteraction({
      userId: MODERATOR_ID,
      guildOwnerId: OWNER_ID,
      roleIds: [MOD_ROLE_ID],
      cacheForm: false,
    });
    expect(memberRoleIds(interaction)).toEqual([MOD_ROLE_ID]);
  });

  it('a null member has no roles', () => {
    const interaction = fakeInteraction({
      userId: MEMBER_ID,
      guildOwnerId: null,
      roleIds: null,
    });
    expect(memberRoleIds(interaction)).toEqual([]);
  });
});

describe('actorFromInteraction', () => {
  it('extracts user, guild owner, and roles', () => {
    const interaction = fakeInteraction({
      userId: MODERATOR_ID,
      guildOwnerId: OWNER_ID,
      roleIds: [MOD_ROLE_ID],
    });
    expect(actorFromInteraction(interaction)).toEqual({
      userId: MODERATOR_ID,
      guildOwnerId: OWNER_ID,
      roleIds: [MOD_ROLE_ID],
      memberPresent: true,
    });
  });

  it('a DM interaction has a null guild owner', () => {
    const interaction = fakeInteraction({
      userId: MEMBER_ID,
      guildOwnerId: null,
      roleIds: null,
    });
    expect(actorFromInteraction(interaction)).toEqual({
      userId: MEMBER_ID,
      guildOwnerId: null,
      roleIds: [],
      memberPresent: false,
    });
  });

  it('an absent member is explicit even when the user ID matches the guild owner (Issue #11 follow-up)', () => {
    // The interaction carries a guild whose ownerId is the caller's
    // user ID, but no member object — so the caller cannot prove
    // they ARE the guild owner, only that the IDs match.
    const interaction = fakeInteraction({
      userId: OWNER_ID,
      guildOwnerId: OWNER_ID,
      roleIds: null,
    });
    const actor = actorFromInteraction(interaction);
    expect(actor.memberPresent).toBe(false);
    const settings = buildSettings();
    expect(resolveActorTier(actor, settings)).toBe('member');
  });
});

describe('tierSatisfies', () => {
  it('owner satisfies every requirement', () => {
    expect(tierSatisfies('owner', 'owner')).toBe(true);
    expect(tierSatisfies('owner', 'moderator')).toBe(true);
    expect(tierSatisfies('owner', 'member')).toBe(true);
  });

  it('moderator satisfies moderator and member, not owner', () => {
    expect(tierSatisfies('moderator', 'owner')).toBe(false);
    expect(tierSatisfies('moderator', 'moderator')).toBe(true);
    expect(tierSatisfies('moderator', 'member')).toBe(true);
  });

  it('member satisfies member only', () => {
    expect(tierSatisfies('member', 'owner')).toBe(false);
    expect(tierSatisfies('member', 'moderator')).toBe(false);
    expect(tierSatisfies('member', 'member')).toBe(true);
  });
});
