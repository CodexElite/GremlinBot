# Operator Setup — GremlinBot on the Product Owner's PC

First run and repeat runs for the Phase 1 acceptance deployment. This
is the operator's guide, not the developer's: it assumes the repository
is already on the machine (cloned or copied) and the NEW GremlinBot
Discord application exists. It cross-references `README.md` (commands,
project layout) and `docs/backup-and-restore.md` (backup, restore, and
key procedures) rather than duplicating them — where they disagree, the
runbook's procedure wins for backups and this document wins for first
setup.

**Why this is careful:** the bot holds the guild's schedule, the
dashboard, and the deletion record. A wrong token, a second instance,
or a deleted volume can all silently break it — so every step below
says what to check, not just what to type. Nothing here needs a
production host: Phase 1 acceptance runs in the test guild on this PC
only. Phase 2 and production deployment remain unauthorized.

## Prerequisites

- **Node.js 24 LTS** (`node --version` must report v24.x). The CI
  pins Node 24 and the native SQLite module is built for it; an older
  Node will fail the build.
- **npm** (ships with Node 24).
- **Docker + Docker Compose (Docker Desktop on Windows)** — required
  for the acceptance run. The acceptance run uses the Docker Linux
  runtime ONLY: the OS publisher lock and the backup/purge exclusion
  lock both depend on Linux kernel `flock` (util-linux), which
  Windows native does not provide. Docker Desktop runs Linux
  containers on a Windows PC, so this works on the PO's machine.
  Stay on the Docker path for the whole run, so the data volume and
  the backup directory are the same ones every time. Native
  `npm start` on Windows is not an accepted runtime for the gate —
  it is a development path, not an acceptance runtime.
- **Git** (to pull the baseline) and **OpenSSL** (for the tombstone
  key — `openssl rand -hex 32`).
- **The NEW GremlinBot Discord application** — created by the Product
  Owner (see below). The token from the old SaberLoungeGremlin
  application must never be used here: the new app is the Phase 1
  bot, and the old one keeps running the existing community while
  this one is tested.

## 1. Get the code

```bash
git clone <repo-url> saber-lounge-bot   # or: git pull, if already cloned
cd saber-lounge-bot
git log --oneline -1   # confirm the Phase 1 baseline (Slice 6 preparation a683a64, plus the Issue #13 corrective on top of it)
npm install
npm run build
```

The host build above is for verifying the code and running the
automated suite; the acceptance run itself starts via Docker (step 5),
which builds inside the image.

## 2. Create the bot application and invite it (first run only)

Why a new application: the Product Owner authorized a NEW Discord bot
application for GremlinBot rather than reworking SaberLoungeGremlin,
so the existing bot keeps serving the community while this one is
tested. The new application is the only one whose token goes in
`.env`.

1. In the [Discord Developer Portal](https://discord.com/developers/applications),
   create a new application (name it GremlinBot or similar).
2. Under **Bot**, copy the token — this is `DISCORD_TOKEN`. It is a
   secret: never paste it in chat, in Discord, or in a log.
3. Under **OAuth2 → URL Generator**, select the `bot` scope and the
   `applications.commands` scope, and invite the bot to the **test
   guild only** (never the live community server for acceptance).
4. Copy the application ID — this is `DISCORD_CLIENT_ID`.
5. No privileged intents are needed: the bot uses the Guilds intent
   only and has no Message Content intent by design (P1-16).

## 3. Configure `.env` (first run only)

```bash
cp .env.example .env
```

Fill in `.env` — names only are listed in `.env.example`; no real
values live there or in the repo:

| Variable                 | Value                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`          | Token from step 2 (new application only).                                                                       |
| `DISCORD_CLIENT_ID`      | Application ID from step 2.                                                                                     |
| `DISCORD_GUILD_ID`       | The test guild's ID (right-click the server → Copy Server ID, with Developer Mode on).                          |
| `DATABASE_PATH`          | `data/saber-lounge.db` locally; `/app/data/saber-lounge.db` in Docker (already set by `docker-compose.yml`).    |
| `DELETION_TOMBSTONE_KEY` | Generate on **this machine**, never in chat or the repo: `openssl rand -hex 32`. Paste the output as the value. |
| `BACKUP_DIR`             | `/backups` (set by `docker-compose.yml`).                                                                       |

**About the tombstone key, and why it matters:** the key is what makes
a deletion verifiable after the identifier itself is gone. Without it
the bot starts degraded — purge and publishing refuse, and `/status`
reports `Tombstone key: MISSING`. There is no default and no fallback.
Keep a secure copy of the deployment environment (including this key)
where only the owner can reach it: if every key is lost, publishing
stays refused (owner decision D-P1-55) and there is no reset procedure
— recovery is key recovery, or a separate explicit owner
authorization that has not been granted. Rotation: move the old value
into `DELETION_TOMBSTONE_RETIRED_KEYS` (comma-separated) and set the
new value as the current key; old tombstones keep verifying under the
retired key. Full procedure: `docs/backup-and-restore.md`.

**Twitch variables** (`TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`,
`TWITCH_BROADCASTER_ID`, `TOKEN_ENCRYPTION_KEY`) stay commented out
in Phase 1 — they are Phase 2 work and must not be set.

**`.env` is git-ignored and must never be committed.** If a secret is
ever pasted into a chat, a log, or Discord, treat it as compromised:
rotate it at the source and update `.env`.

## 4. First-run configuration (in Discord, via `/config set`)

After the first successful start (step 5), configure the guild. These
are settings, never code — they take effect immediately, without a
restart (criterion 6):

```text
/config set key dashboard_channel_id value <channel ID for the dashboard>
/config set key admin_role_id value <admin role ID>
/config set key moderator_role_id value <moderator role ID>
/config set key timezone value America/New_York
/config set key branding_name value Saber Lounge
/config set key branding_color value #7c5cff
```

Optional, same way: `branding_footer_text`, `weekly_focus_text`,
`announcements_channel_id` (Phase 2 use, configured now),
`privacy_statement_url` (once the public GitHub Pages site exists —
see below), `audit_retention_days` (default 90, range 30–365).
`guild_purge_enabled` stays unset (`false`) unless a guild purge is
deliberately authorized later. Get any channel/role ID by right-clicking
it in Discord with Developer Mode on.

**Privacy statement URL:** the statement (`docs/privacy.md`) is
published on a separate public GitHub Pages site (`gremlinbot-privacy`)
holding only the statement — no source, no repo access. Creating that
site is an owner step (the connector cannot create repositories): create
the public repo, add the statement as `index.md`, enable Pages from
`main`, then set `privacy_statement_url` to the Pages URL and link the
same URL in the Developer Portal. Until then `/privacy` honestly says
the URL is not set.

**Schedule confirmation:** the recurring pattern is assumed Mon / Wed /
Fri (Spec §12); confirm the times and the weekly-focus text when the
schedule is first loaded (`/schedule template add`).

## 5. Start, stop, and confirm healthy startup

**Docker path (initial empty-volume setup only; existing deployments use the guard below):**

```bash
docker compose up --build -d     # start (detached)
docker compose stop bot          # stop
docker compose logs -f bot       # follow the logs
```

Why Docker only: the OS publisher lock and the backup/purge exclusion
lock both depend on Linux kernel `flock` (util-linux). Windows native
has no kernel `flock`, so a native `npm start` on Windows cannot hold
either lock and is not an accepted runtime for the gate — the locks
would silently not serialize, and a second instance or a concurrent
backup would not be excluded. Docker Desktop on Windows runs Linux
containers, so the Docker path gives the bot a real Linux kernel to
flock against.

**Healthy startup looks like this** (log lines to look for):

- `Saber Lounge Bot started` with the instance ID.
- No fatal lines. A missing tombstone key logs a fatal line and the
  bot starts degraded — fix the key and restart; do not ignore it.
- `/status` in the test guild answers: `Discord: connected`,
  `Instance lock: owned`, `Tombstone key: ok`, `Last dashboard
update:` a real timestamp once the dashboard exists, `Dashboard
jobs: 0 pending · 0 need review · 0 dead`.

**Command registration** is automatic at startup: all commands
(`/schedule`, `/dashboard`, `/config`, `/privacy`, `/owner purge`,
`/status`) are registered guild-scoped to `DISCORD_GUILD_ID` on every
start, so a fresh invite picks them up within a minute or two. If a
command is missing in Discord after a start, restart the bot once
more and check the log for a registration error — do not re-register
by hand.

**Updating the deployment:** use the external Linux deployment guard in
[backup and restore](backup-and-restore.md#deployment-and-snapshot-guard-issue-35-design-implementation)
before replacing an existing image. Build the exact target before the guard;
start only the approved image without rebuilding after verification. Preserve
both named volumes. A blocked guard is not permission to start.

## 6. Repeat runs

1. `git pull` (or copy the new snapshot) and confirm the baseline
   commit.
2. For an existing deployment, follow the external guard procedure above;
   do not rebuild or replace the verified target after the guard passes.
3. Start and run the Part A checks in `test/acceptance.md`.
4. Never copy a `.env` from another machine, and never reuse the
   SaberLoungeGremlin token.

## Hard rules (these are not optional)

- **Docker Linux runtime only for acceptance.** Native `npm start`
  on Windows is not an accepted runtime for the gate (Linux `flock`
  is required by both locks — see step 5). The native path remains a
  development path only; it does not count as an acceptance run.
- **Never `docker compose down -v`.** It deletes the data and backup
  volumes — the database, the tombstone file, and every backup. The
  update sequence is the external Linux guard procedure above.
- **Never run two instances.** The kernel publisher lock and the DB
  epoch fencing will refuse the second one — that refusal is correct
  behaviour, not a bug. If a start fails with "another bot process
  already holds the OS publisher lock", find and stop the other
  process; do not delete the lock file.
- **Keys never in Discord output or chat.** `DISCORD_TOKEN` and
  `DELETION_TOMBSTONE_KEY` live only in `.env` (and the owner's
  secure copy). If either appears anywhere else, rotate it.
- **Backups are an operator procedure, not a slash command** (there
  is no backup-trigger command in Phase 1). Run them per
  `docs/backup-and-restore.md`, and run the monthly verification
  there — including refreshing the separately protected ledger copy
  (ledger + sentinel) after every purge.
- **A restore is gated.** Never delete `restore-pending.json` by
  hand to make the bot start; a failed restore gate means the bot
  refuses to start for a reason. See `docs/backup-and-restore.md`.
- **Live Discord verification has now run (Dec 3, 2026, baseline
  `b936cff`) and is recorded in `test/acceptance.md` and
  `docs/phase-1-report.md`.** The automated suite is green and the
  live run is complete — but do not claim Phase 1 is accepted:
  formal acceptance and baseline tagging remain pending Rune's
  independent review.

## Phase 2 private live-test preparation

The Product Owner selected the Raspberry Pi as the Linux Docker runtime and
confirmed that the existing private test guild remains in use. Follow the
[Step 1 readiness checklist](phase-2-live-readiness.md) before any separately
approved activation. The Phase 1 PC instructions above are historical context,
not authorization to deploy Phase 2.
