# Saber Lounge Bot

A cohesive, branded Discord / Twitch community platform for the Saber Lounge —
not simply another Twitch notification bot. Built from scratch, inspired by
the in-universe newspaper bot pattern observed in a friend's server (no source
code from that system is available or used).

**Current status: Phase 1 complete, pending formal acceptance**
(Spec v0.2 + Addendum R2, approved; Product Owner authorized a NEW
Discord bot application, Phases 0–1 only). Phase 0 is the repository,
TypeScript tooling, Docker packaging, config loading, logging, SQLite
with migration 001, GitHub Actions CI, and a bot that logs in to the
test guild and answers `/status`. Phase 1 adds the schedule domain,
the persistent Components V2 dashboard with dashboard-edit dispatch,
admin commands, and privacy/deletion with keyed-HMAC tombstones.
Live acceptance ran Dec 3, 2026 (baseline `b936cff`) and is recorded
in `test/acceptance.md` and `docs/phase-1-report.md`; formal
acceptance and baseline tagging remain pending Rune's independent
review. No EventSub, no recap yet — those are Phases 2–3, both
unauthorized.

## Stack

Node.js 24 LTS · TypeScript 5.9 (strict) · discord.js 14.28 · SQLite
(better-sqlite3, WAL mode, FK on) · Vitest · ESLint + Prettier · Docker.

## Setup (local development)

```bash
npm install
cp .env.example .env   # fill in your test bot values — never commit .env
npm run dev            # tsx watch
```

**Required env vars (Phase 0):** `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`,
`DISCORD_GUILD_ID`. The bot will not start without all three, and startup
fails fast with a plain-language error if any required value is missing or
malformed.

**Optional env vars (Phase 2+ only, leave commented out in Phase 0):**
`TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_BROADCASTER_ID`,
`TOKEN_ENCRYPTION_KEY`. These are not used by the Phase 0 skeleton and must
not be set — leave them commented out in `.env`, or omit them entirely.
Do not set them to empty values. As a defence in depth (P0-R01), the loader
now treats an empty optional value as unset, but commented-out is the
supported configuration. A non-empty optional value, when present, is still
validated for shape (e.g. a short encryption key still fails).

See `.env.example` for the full list (names only, no real values), with
required and optional clearly separated.

## Commands

| Command             | Purpose                                                                                                                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`       | Run with watch-and-restart (tsx)                                                                                                                                                  |
| `npm run build`     | Compile TypeScript to `dist/`                                                                                                                                                     |
| `npm run typecheck` | `tsc --noEmit`                                                                                                                                                                    |
| `npm run lint`      | ESLint over `src/` and `test/`                                                                                                                                                    |
| `npm test`          | Full Vitest suite (unit + integration + recovery)                                                                                                                                 |
| `npm run backup`    | WAL-safe backup (VACUUM INTO) to `BACKUP_DIR`, with preflight (writability + free space) and a durable outcome in `backup-status.json` beside the database, reported by `/status` |
| `npm start`         | Run the compiled bot                                                                                                                                                              |

## Discord

- Minimal intents: `Guilds` only. No Message Content intent.
- `/status` (admins only, guild-scoped registration) reports uptime, Discord
  connection state, EventSub state (honestly `not_implemented` in Phase 0),
  instance-lock ownership, last dashboard update (none yet), and last event
  received (none yet).

## Docker

```bash
docker compose up --build
```

Multi-stage build: the build stage compiles TypeScript and the native SQLite
module; the runtime stage is slim, non-root, production deps + `dist/` only.
One service, named volumes for data (`/app/data`) and backups (`/backups`),
`restart: unless-stopped`, and a measurable HEALTHCHECK (R2-008) that reads
the bot-maintained health signal — no network call, no live API call.

> **Note:** Docker runtime was verified on the development PC on Nov 30,
> 2026 — `docker compose ps` showed the container Up and healthy, and
> `/status` answered in the test guild. See `docs/phase-0-report.md` for the
> full verification record, including the two-step startup failure that
> led to P0-R01 (empty optional variables, then unsaved Discord credentials).
>
> **Updating an existing deployment (P0-R02):** the Compose project name
> is now pinned to `gremlinbot`, matching the name Docker already derived
> for the existing deployment, so existing containers and volumes are
> reused, not orphaned. To pick up a new build, run
> `docker compose down` (without `-v` — never `down -v`, which deletes the
> database and backup volumes), then `docker compose up --build -d`.
> The named volumes `gremlinbot_bot-data` and `gremlinbot_bot-backups`
> survive that sequence; the database at `/app/data/saber-lounge.db`
> and backups in `/backups` are preserved.

## Database

One SQLite file (`data/saber-lounge.db` locally, `/app/data` in Docker),
WAL mode. The frozen authoritative schema is `docs/schema.md`; migration 001
is generated from it and is forward-only. Backups use VACUUM INTO (or the
Online Backup API) — raw file copies of a live WAL database are prohibited.

## Project layout

See Spec §4. Highlights: `src/config/` (validated env + settings registry),
`src/core/` (event bus, logger, scheduler, instance/OS locks, health),
`src/db/` (connection, migrations, repositories), `src/discord/`,
`src/twitch/` (Phase 2 stubs only), `src/modules/` (Phase 1+ placeholders),
`src/scripts/` (healthcheck, backup), `test/` (unit, integration, recovery).

## Security notes

- Secrets live only in env / Docker secrets / the encrypted token store.
  `.env` is git-ignored; `.env.example` lists names only.
- Logs are structured JSON with secret redaction (patterns + field paths).
- Settings carry per-key authorization (owner-only vs moderator), enforced in
  the settings service — the single write path. Rejected writes are audited
  with actor ID, key, and timestamp only, never the value.
- Allowed mentions default to none; `@everyone` / `@here` are never permitted.

## Docs

- `docs/schema.md` — frozen authoritative schema (migration 001 source of truth)
- `docs/backlog.md` — final-review criteria (F-1–F-6) and phase gates
- `docs/acceptance-matrix.md` — criteria → gate → test mapping
- `docs/privacy.md` — placeholder; full statement is a Phase 1 deliverable
- `docs/phase-0-report.md` — Phase 0 implementation summary for review
- Spec PDFs live in the goal folder, not in this repo:
  `~/workspace/goals/rebuild-the-saber-lounge-community/files/`
