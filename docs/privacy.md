# Privacy Statement — GremlinBot (Saber Lounge)

GremlinBot is the Discord bot that runs the Saber Lounge schedule
dashboard, go-live announcements, and post-stream recaps. This
statement explains, in plain language, what the bot stores, why, how
long it keeps it, who can see it, and how to ask for it to be deleted.

## What the bot stores

- **Guild settings** — channel and role IDs, branding (name, colour,
  footer text), display timezone, and feature flags. These are the
  settings the server owner and moderators configure so the bot knows
  where to post and how the dashboard should look.
- **Schedule templates and broadcasts** — recurring schedule slots and
  individual broadcast entries (titles, categories, notes, and who
  created them), so the dashboard can show what's coming up.
- **Dashboard state** — the channel and message IDs of the persistent
  dashboard message and a hash of its last render, so the bot can edit
  the same message in place instead of posting a new one.
- **Outbox jobs** — pending delivery jobs (for example, a dashboard
  edit waiting to be sent), so nothing is lost if the bot restarts.
- **Audit log entries** — who did what and when (the actor's Discord
  user ID, the action, and a timestamp), so admin actions can be
  checked later.
- **Processed event IDs** (Phase 2) — IDs of Twitch events already
  handled, so the same event is never announced twice.
- **Stream records** (Phase 2 and later) — public stream information
  such as start/end times, titles, categories, and VOD links, so
  recaps can be posted.

## What the bot does NOT store

- **No message content.** The bot does not read or store what members
  write. It uses the Guilds intent only — it has no Message Content
  intent, so it cannot see message text at all.
- **No voice.** Nothing from voice channels is recorded or stored.
- **No DMs.** The bot does not read or store direct messages.

## Who can see it

Only the server owner and moderators of the one Discord server the bot
serves. Every admin command checks the person's tier on the server
before it runs, and the bot's data is not visible to anyone else.

**Nothing is sold or shared with anyone.** The bot's data is not given
to third parties, advertisers, or other servers.

## How long things are kept

- **Audit log:** 90 days (the server owner can change this to anywhere
  from 30 to 365 days). Older entries are pruned automatically.
- **Processed event IDs:** 30 days.
- **Stream records:** 12 months.
- **Nightly backups:** the last 7 nightly backups are kept. Backups are
  WAL-safe copies of the database, also copied off the host machine.
- **Deletion tombstones:** kept until every backup that could contain
  the deleted identifier has aged out (see below), then removed.

Schedule entries, settings, and dashboard state are kept for as long
as the server uses the bot; they are removed by a guild purge (below).

## How to request deletion

Ask the server owner. The owner runs the bot's purge command:

- **`/owner purge` for one person** — removes that person's data from
  the bot.
- **`/owner purge` for the whole guild** — removes all of the server's
  data from the bot.

What deletion covers:

- **Database rows** — rows that are the person's own data are deleted
  outright. Where a row is a shared operational record (for example,
  an audit entry or a schedule entry the person created), the person's
  ID in it is replaced with a `deleted-user` marker so the record
  keeps its shape but no longer names them. After a purge, a search
  for the person's identifier returns zero results — that check is
  part of the purge itself, and the purge is only reported as complete
  once it passes.
- **Pending jobs** — jobs that belong only to that person are
  cancelled; shared jobs have the person's identifier scrubbed from
  them before they are allowed to run.
- **Backups** — a deleted identifier can still exist in a backup taken
  before the purge. Backups age out within **7 days** of the newest
  backup that could contain the data, and the purge reply states the
  exact age-out date. A deletion marker is kept until then so that if
  a backup is ever restored, the deletion is re-applied before the bot
  publishes anything again.

## Honest limits — what deletion cannot promise

Two things are outside the bot's control, and this statement does not
pretend otherwise:

- **Container logs.** The bot writes no log files of its own. Its logs
  go to standard output and are captured by Docker on the host
  machine. The bot cannot rewrite or delete those captured logs, so
  they are never promised as deleted.
- **Off-host backup copies.** Copies of backups stored off the host
  machine age out under the operator's off-host retention, not the
  bot's own 7-backup rotation. They are never promised as deleted by
  the bot.

If a purge reply says the age-out date is not yet assured — for
example, if no successful backup has run in over 48 hours — that means
exactly what it says: the date cannot be guaranteed until backups are
running normally again.

## Questions

Ask the server owner, who can run the purge commands and change the
audit retention setting. The bot's commands are `/privacy` (this
statement) and `/status` (bot health and last backup).
