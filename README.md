# Saber Lounge Bot

A cohesive, branded Discord / Twitch community platform for the Saber Lounge —
not simply another Twitch notification bot. Built from scratch, inspired by
the in-universe newspaper bot pattern observed in a friend's server (no source
code from that system is available or used).

**Current status: Phase 0 skeleton** (Spec v0.2 + Addendum R2, approved;
Product Owner authorized a NEW Discord bot application, Phases 0–1 only).
Phase 0 is the repository, TypeScript tooling, Docker packaging, config
loading, logging, SQLite with migration 001, GitHub Actions CI, and a bot
that logs in to the test guild and answers `/status`. No dashboard, no
EventSub, no recap yet — those are Phases 1–3.

## Stack

Node.js 24 LTS · TypeScript 5.9 (strict) · discord.js 14.28 · SQLite
(better-sqlite3, WAL mode, FK on) · Vitest · ESLint + Prettier · Docker.

## Setup (local development)

```bash
npm install
cp .env.example .env   # fill in your test bot values — never commit .env
npm run dev            # tsx watch
```

Required env vars: `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`.
See `.env.example` for the full list (names only, no real values). Startup
fails fast with a plain-language error if required env is missing or malformed.

## Commands

| Command             | Purpose                                           |
| ------------------- | ------------------------------------------------- |
| `npm run dev`       | Run with watch-and-restart (tsx)                  |
| `npm run build`     | Compile TypeScript to `dist/`                     |
| `npm run typecheck` | `tsc --noEmit`                                    |
| `npm run lint`      | ESLint over `src/` and `test/`                    |
| `npm test`          | Full Vitest suite (unit + integration + recovery) |
| `npm run backup`    | WAL-safe backup (VACUUM INTO) to `BACKUP_DIR`     |
| `npm start`         | Run the compiled bot                              |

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

> **Note:** Docker runtime verification was not possible in the build
> environment (no Docker installed there). `docker compose up` and the
> `/status` answer in a live test guild must be verified on the development
> PC with Joshua's test bot token. See `docs/phase-0-report.md`.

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
