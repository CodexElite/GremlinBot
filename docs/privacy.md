# Privacy Statement — GremlinBot (Saber Lounge)

GremlinBot is the Discord bot that runs the Saber Lounge schedule
dashboard. Go-live announcements and post-stream recaps are planned
for later phases and are not currently enabled. This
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
- **Dashboard cleanup inventory** — guild, channel, and message IDs for
  dashboard copies awaiting retirement. Rebuilds replace the live
  message first to keep the dashboard available; this separate durable
  inventory is needed so a failed cleanup does not lose older copies,
  including copies in a previous channel.
- **Outbox jobs** — pending delivery jobs (for example, a dashboard
  edit waiting to be sent), so nothing is lost if the bot restarts.
- **Audit log entries** — who did what and when (the actor's Discord
  user ID, the action, and a timestamp), so admin actions can be
  checked later.
- **Processed event IDs** (planned Phase 2, not currently collected) — IDs of Twitch events already
  handled, so the same event is never announced twice.
- **Stream records** (planned Phase 2 and later, not currently collected) — public stream information
  such as start/end times, titles, categories, and VOD links, so
  recaps can be posted.

## What the bot does NOT store

- **No ordinary member message collection.** The bot does not collect
  ordinary member chat messages. It uses the Guilds intent only and
  does not request the Message Content intent. It processes command
  inputs and can retrieve messages needed to manage its own dashboard.
- **No voice.** Nothing from voice channels is recorded or stored.
- **No DMs.** The bot does not read or store direct messages.

## Who can see it

Dashboard content is visible to members who have access to its Discord
channel. Administrative commands are restricted to authorized moderators
and the server owner according to their permission tier. The operator
also has access to the host, database, logs, and backups.

The bot does not sell data or provide it to advertisers or other servers.
Dashboard content and command responses are transmitted to Discord to
provide the service.

## How long things are kept

- **Audit log:** 90 days (the server owner can change this to anywhere
  from 30 to 365 days). Older entries are pruned automatically.
- **Processed event IDs (planned):** 30 days.
- **Stream records (planned):** 12 months.
- **Nightly backups:** the last 7 nightly backups are kept. Backups are
  WAL-safe copies of the database. Off-host copies are planned operator
  arrangements, not a currently verified automated backup service.
- **Deletion tombstones:** kept until every backup that could contain
  the deleted identifier has aged out (see below), then removed. A
  tombstone carries only a hash of the identifier, never the
  identifier itself.

Schedule entries, settings, and dashboard state are kept for as long
as the server uses the bot; they are removed by a guild purge (below).

## How to request deletion

Ask the server owner. The owner runs the bot's purge command, in two
steps: first a **preview** (what will be deleted, counted per area),
then a **confirmation code** from that preview. The code is random,
works once only, and expires after 15 minutes — a used, expired, or
wrong code never deletes anything, and the owner previews again for a
fresh code. Nothing is deleted on a single invocation.

- **`/owner purge` for one person** — removes that person's data from
  the bot.
- **`/owner purge` for the whole guild** — removes all of the server's
  data from the bot. Exactly one anonymous completion record remains
  (see below), and the bot then holds no configuration at all.

What deletion covers:

- **Database rows** — rows that are the person's own data are deleted
  outright. Where a row is a shared operational record (for example,
  an audit entry or a schedule entry the person created), the person's
  ID in it is replaced with a `deleted-user` marker so the record
  keeps its shape but no longer names them. This covers rendered
  content too: schedule titles and categories, stream titles, and
  category names are scrubbed, not just the ID fields. After a purge,
  a search for the person's identifier returns zero results — that
  check is part of the purge itself, and the purge is only reported
  as complete once it passes. The completion record itself is written
  before the final check, so it is covered by the zero check too; if
  you delete your own data, the completion record names
  `deleted-user`, not you.
- **Pending jobs** — jobs that belong only to that person are
  cancelled; shared jobs have the person's identifier scrubbed from
  them before they are allowed to run.
- **The live dashboard** — the dashboard re-renders from the scrubbed
  data after a purge. Until that re-render lands, the visible message
  still shows the pre-purge text; a purge is never reported as
  complete on the strength of the dashboard having updated.
- **Superseded dashboard messages** — person and guild purges also
  retry every tracked dashboard copy, including copies left in an older
  channel by a failed rebuild cleanup. A failed Discord deletion is
  reported with its channel and message IDs for manual removal; those
  locations remain recorded across restarts until deletion or verified
  absence. If the inventory cannot be read, the purge is not reported
  as successful.
- **Backups** — a deleted identifier can still exist in a backup taken
  before the purge. Backups are predicted to age out within **7 days**
  of the newest backup that could contain the data, and the purge reply
  states the predicted age-out date. That date is a prediction, not a
  verification: it is only stated when the bot can actually read the
  backup inventory and backups are running normally; if the inventory
  cannot be read, no predicted date is promised at all, and the reply
  says so. The bot also records which backups existed at purge time,
  and the monthly check confirms those exact files are really gone —
  the predicted date alone is not taken as proof. A deletion marker is
  kept until then so that if a backup is ever restored, the deletion
  is re-applied before the bot publishes anything again. If the
  deletion marker cannot be verified — for example, if the bot's
  deletion key was lost — the restore is not cleared, publishing stays
  refused, and the deletion is never reported complete on that basis.
- **The deletion marker itself** — it carries only a hash of the
  identifier, never the identifier, and only the server owner can
  read it. After a guild purge, exactly one anonymous completion
  record remains in the audit log (actor `system`, hash only) so a
  repeated purge or a restore can prove the deletion already
  happened; it names no one. Re-running a guild purge reports
  already-completed and deletes nothing further.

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

If a purge reply says the predicted age-out date is not yet assured —
for example, if no successful backup has run in over 48 hours — that
means exactly what it says: the prediction cannot be relied on until
backups are running normally again. If it says the predicted age-out
date is unknown, the backup inventory could not be read at all, and
no date is promised until that is fixed.

If the bot's deletion key is ever lost, a deletion recorded under that
key cannot be finished until the owner restores the key. The bot will
not report such a deletion complete, and will not publish while it
stands — an acknowledged loss only records that the owner knows the
key is gone; it never lets the bot publish again. Publishing resumes
only when the keys are recovered. If they are truly unrecoverable,
publishing stays refused: there is no reset procedure, and no old
backup is ever restored to bring back deleted data. Any other
recovery would need a separate explicit owner authorization, which
has not been granted.

## Questions

Ask the server owner, who can run the purge commands and change the
audit retention setting. The bot's commands are `/privacy` (this
statement) and `/status` (bot health and last backup).
