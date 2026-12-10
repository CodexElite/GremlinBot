/**
 * Slash command definitions for the admin suite (Slice 4, P1-06):
 * `/schedule`, `/dashboard`, `/config`, `/privacy`; plus `/owner`
 * (Slice 5, P1-11 — owner-only purge commands).
 *
 * No Discord-level default member permissions are set on purpose
 * (D-P1-19): the tier is role-based (`admin_role_id` /
 * `moderator_role_id`), which Discord's permission bitmask cannot
 * express — a moderator holding the role but not Manage Guild would
 * be hidden from their own commands. The server-side tier check on
 * every invocation (P1-02) is the enforcement; a member who invokes
 * a command gets an ephemeral denial, and the attempt is logged.
 *
 * Option design (D-P1-20): dates are `YYYY-MM-DD` and times `HH:MM`
 * in the guild timezone (resolved by the existing local-time
 * resolver); broadcasts and templates are addressed by the integer
 * IDs printed by `/schedule list` and `/schedule template list`.
 * Discord also enforces the numeric ranges declared here, but the
 * handlers re-validate every option — a crafted interaction must
 * never bypass them.
 */
import { SlashCommandBuilder, type SlashCommandSubcommandsOnlyBuilder } from 'discord.js';

export const SCHEDULE_COMMAND = new SlashCommandBuilder()
  .setName('schedule')
  .setDescription('Manage the stream schedule')
  .addSubcommandGroup((group) =>
    group
      .setName('template')
      .setDescription('Manage recurring schedule templates')
      .addSubcommand((subcommand) =>
        subcommand
          .setName('add')
          .setDescription('Add a recurring schedule template')
          .addIntegerOption((option) =>
            option
              .setName('weekday')
              .setDescription('Day of the week (0 = Sunday, 6 = Saturday)')
              .setRequired(true)
              .setMinValue(0)
              .setMaxValue(6),
          )
          .addStringOption((option) =>
            option
              .setName('time')
              .setDescription('Local start time, HH:MM (24-hour)')
              .setRequired(true),
          )
          .addStringOption((option) =>
            option.setName('title').setDescription('Broadcast title').setRequired(true),
          )
          .addStringOption((option) =>
            option.setName('category').setDescription('Stream category (optional)'),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand.setName('list').setDescription('List recurring schedule templates'),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('disable')
          .setDescription('Disable a recurring schedule template')
          .addIntegerOption((option) =>
            option
              .setName('id')
              .setDescription('Template ID from /schedule template list')
              .setRequired(true),
          ),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('add')
      .setDescription('Add a one-off broadcast')
      .addStringOption((option) =>
        option.setName('date').setDescription('Local date, YYYY-MM-DD').setRequired(true),
      )
      .addStringOption((option) =>
        option
          .setName('time')
          .setDescription('Local start time, HH:MM (24-hour)')
          .setRequired(true),
      )
      .addStringOption((option) =>
        option.setName('title').setDescription('Broadcast title').setRequired(true),
      )
      .addStringOption((option) =>
        option.setName('category').setDescription('Stream category (optional)'),
      )
      .addStringOption((option) =>
        option.setName('note').setDescription('Note shown to moderators (optional)'),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('move')
      .setDescription('Move a broadcast to a new date and time')
      .addIntegerOption((option) =>
        option.setName('id').setDescription('Broadcast ID from /schedule list').setRequired(true),
      )
      .addStringOption((option) =>
        option.setName('date').setDescription('New local date, YYYY-MM-DD').setRequired(true),
      )
      .addStringOption((option) =>
        option
          .setName('time')
          .setDescription('New local start time, HH:MM (24-hour)')
          .setRequired(true),
      )
      .addStringOption((option) =>
        option.setName('note').setDescription('Replacement note (optional)'),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('tentative')
      .setDescription('Mark a broadcast tentative')
      .addIntegerOption((option) =>
        option.setName('id').setDescription('Broadcast ID from /schedule list').setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('rest')
      .setDescription('Mark a broadcast a rest day, or set a rest day for a template')
      .addIntegerOption((option) =>
        option.setName('id').setDescription('Broadcast ID from /schedule list'),
      )
      .addIntegerOption((option) =>
        option.setName('slot').setDescription('Template ID from /schedule template list'),
      )
      .addStringOption((option) => option.setName('date').setDescription('Local date, YYYY-MM-DD'))
      .addStringOption((option) =>
        option.setName('note').setDescription('Note shown to moderators (optional)'),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('cancel')
      .setDescription('Cancel a broadcast')
      .addIntegerOption((option) =>
        option.setName('id').setDescription('Broadcast ID from /schedule list').setRequired(true),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('list')
      .setDescription('List upcoming broadcasts')
      .addIntegerOption((option) =>
        option
          .setName('days')
          .setDescription('How many days ahead to list (default 7)')
          .setMinValue(1)
          .setMaxValue(28),
      ),
  );

export const DASHBOARD_COMMAND = new SlashCommandBuilder()
  .setName('dashboard')
  .setDescription('Manage the persistent schedule dashboard')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('refresh')
      .setDescription('Regenerate the dashboard and edit it in place when it changed'),
  )
  .addSubcommand((subcommand) =>
    subcommand.setName('rebuild').setDescription('Delete the dashboard message and post it fresh'),
  );

export const CONFIG_COMMAND = new SlashCommandBuilder()
  .setName('config')
  .setDescription('View and change bot settings')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('view')
      .setDescription('Show settings, or one setting')
      .addStringOption((option) =>
        option.setName('key').setDescription('Setting key to show (optional)'),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('set')
      .setDescription('Change a setting')
      .addStringOption((option) =>
        option.setName('key').setDescription('Setting key').setRequired(true),
      )
      .addStringOption((option) =>
        option.setName('value').setDescription('New value').setRequired(true),
      ),
  );

export const PRIVACY_COMMAND = new SlashCommandBuilder()
  .setName('privacy')
  .setDescription('Show the link to the privacy statement');

export const OWNER_COMMAND = new SlashCommandBuilder()
  .setName('owner')
  .setDescription('Owner-only deletion commands')
  .addSubcommandGroup((group) =>
    group
      .setName('purge')
      .setDescription('Delete stored data')
      .addSubcommand((subcommand) =>
        subcommand
          .setName('user')
          .setDescription('Delete one person’s stored data (preview first, then confirm)')
          .addStringOption((option) =>
            option
              .setName('user_id')
              .setDescription('Discord user ID, 16–20 digits')
              .setRequired(true),
          )
          .addStringOption((option) =>
            option
              .setName('confirm')
              .setDescription('Confirmation code from the preview (omit to preview)'),
          ),
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName('guild')
          .setDescription('Delete ALL of this guild’s stored data (preview first, then confirm)')
          .addStringOption((option) =>
            option
              .setName('confirm')
              .setDescription('Confirmation code from the preview (omit to preview)'),
          ),
      ),
  );

export const ANNOUNCE_COMMAND = new SlashCommandBuilder()
  .setName('announce')
  .setDescription('Queue a manual announcement without pings');
ANNOUNCE_COMMAND.addStringOption((option) =>
  option
    .setName('message')
    .setDescription('Announcement text')
    .setRequired(true)
    .setMaxLength(2000),
);

/**
 * Explicit disposition of parked announcement jobs (P2-D05,
 * Issue #40). Moderator-or-owner under an open publication gate;
 * under a restore/purge hard gate the dispatcher itself restricts
 * recheck to the guild owner and refuses abandonment, so the command
 * tier here stays moderator and the service re-enforces (P1-28).
 */
export const ANNOUNCE_REVIEW_COMMAND = new SlashCommandBuilder()
  .setName('announce-review')
  .setDescription('Review a parked announcement job')
  .addSubcommand((subcommand) =>
    subcommand
      .setName('recheck')
      .setDescription('Reconcile a parked announcement against channel history')
      .addIntegerOption((option) =>
        option
          .setName('job')
          .setDescription('Announcement job ID from /status')
          .setRequired(true)
          .setMinValue(1),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('abandon')
      .setDescription('Abandon a parked announcement proven never sent')
      .addIntegerOption((option) =>
        option
          .setName('job')
          .setDescription('Announcement job ID from /status')
          .setRequired(true)
          .setMinValue(1),
      ),
  );

/** All admin command definitions, for guild-scoped registration. */
export const ADMIN_COMMANDS: (SlashCommandBuilder | SlashCommandSubcommandsOnlyBuilder)[] = [
  SCHEDULE_COMMAND,
  DASHBOARD_COMMAND,
  CONFIG_COMMAND,
  PRIVACY_COMMAND,
  OWNER_COMMAND,
  ANNOUNCE_COMMAND,
  ANNOUNCE_REVIEW_COMMAND,
];

/** Command names the admin router handles. */
export const ADMIN_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'schedule',
  'dashboard',
  'config',
  'privacy',
  'owner',
  'announce',
  'announce-review',
]);
