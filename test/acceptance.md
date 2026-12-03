# Phase 1 Acceptance Checklist — manual run in the test guild

**Scope:** criteria 1, 5, 6, 11 and the Phase 1-gated R2/F items that can
only be proven live, plus restart reattach (P1-18) and the corrected-runtime
dashboard check (plan §6, items 1, 2, 7). Automated evidence for the same
gate items already exists — this checklist is the live half of the gate,
not a repeat of the automated suite.

**Where it runs:** the private test guild, on the Product Owner's PC, with
the NEW GremlinBot application (never the SaberLoungeGremlin token).
Phase 2 and production deployment remain unauthorized — nothing here
touches EventSub, go-live announcements, recaps, or any production host.

**How to use it:** work the parts in order. Each check names the exact
command and the exact expected Discord-visible outcome. Tick the box,
record the result (pass/fail) and any notes, and record the time where
the check says to. A check that cannot be observed as written is a FAIL
with a note, not a pass — do not mark it passed on the strength of the
automated tests; those are recorded separately in `docs/phase-1-report.md`.

**Test data:** invented IDs and titles only (Spec §9). The deletion drill
uses the invented identifier `999988887777666555` — a number that belongs
to nobody. Never substitute a real member's ID, and never copy message
content from any other community. Schedule entries created here are
labelled "Acceptance Test" so they are easy to remove afterwards.

**Every admin reply is ephemeral** (`allowedMentions: { parse: [] }`) —
only the operator sees it. If any admin reply ever appears publicly, or
mentions anyone, stop and record it as a defect.

## Prerequisites (do these first — see `docs/operator-setup.md`)

- [ ] Bot built and running from the Phase 1 baseline (`9b4935c` code,
      plus Rune's docs-only correction `4d37942`).
- [ ] `.env` complete: `DISCORD_TOKEN` (new application),
      `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`,
      `DELETION_TOMBSTONE_KEY` generated with `openssl rand -hex 32`
      on this machine.
- [ ] First-run configuration applied via `/config set` (see
      `docs/operator-setup.md`): `dashboard_channel_id`,
      `admin_role_id`, `moderator_role_id`, `timezone`,
      `branding_name`, `branding_color`.
- [ ] A second account you control, holding **no** admin or moderator
      role in the test guild, is available for the denial check (C1).
- [ ] A pre-drill backup exists (Part E, step E1) **before** the
      deletion drill in Part D.

## Part A — Healthy startup

| #   | Check                             | Expected outcome                                                                                                                                                                                                                  | Result                   |
| --- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| A1  | Run `/status` as the guild owner. | Reply shows `Discord: connected`, `Instance lock: owned`, `Last backup:` a recent success or `none yet`, `Tombstone key: ok`, `Tombstone file: ok` (or `none yet`), `0 unfinished purge(s)`, no `RESTORE PENDING`, no `DEGRADED`. | ☐ Pass / ☐ Fail — notes: |
| A2  | Read the startup log lines.       | `Saber Lounge Bot started` present; no fatal lines; no `ready`/`ephemeral` warnings (the corrected-runtime check, gate item 7).                                                                                                   | ☐ Pass / ☐ Fail — notes: |

## Part B — Dashboard (criteria 1, 6, 11; P1-18)

| #   | Check                                                                                                                                                                                                                                                               | Expected outcome                                                                                                                                                                                                                   | Result                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| B1  | In the configured dashboard channel, count the dashboard messages.                                                                                                                                                                                                  | Exactly **one** dashboard message (Components V2 container ending with the fixed `Dashboard` marker). No second copy.                                                                                                              | ☐ Pass / ☐ Fail — notes: |
| B2  | Start a stopwatch, then run `/schedule add date <a date 3–7 days out> time 19:00 title "Acceptance Test Broadcast"`.                                                                                                                                                | The **same** dashboard message is edited in place — no new message — and the new entry appears in the upcoming week **within 10 s** of sending the command. Record the elapsed time: \_\_\_ s.                                     | ☐ Pass / ☐ Fail — notes: |
| B3  | Run `/schedule list`, note the new entry's ID, then run `/schedule move id <id> date <next day> time 20:00`, `/schedule tentative id <id>`, `/schedule rest id <id>`, and finally `/schedule cancel id <id>` — one at a time, waiting for the dashboard after each. | After each command the same dashboard message updates in place: moved entry shows the new day/time; tentative shows the tentative marker; rest shows the rest day; cancel removes the entry. No new dashboard message at any step. | ☐ Pass / ☐ Fail — notes: |
| B4  | Run `/config set key branding_color value #00aa88`, then `/config set key branding_name value "Acceptance Test Lounge"`.                                                                                                                                            | The dashboard re-renders with the new colour and name, with **no restart and no code change**. Afterwards, set both back to the intended values.                                                                                   | ☐ Pass / ☐ Fail — notes: |
| B5  | Note the dashboard footer's last-updated time and the message's `edited` indicator, then wait **more than 5 minutes** (past one dashboard tick) without changing anything.                                                                                          | The footer's last-updated time is **unchanged** and Discord shows no new edit — a render that changes only the last-updated time triggers no Discord edit (criterion 11).                                                          | ☐ Pass / ☐ Fail — notes: |
| B6  | Copy the dashboard message link (right-click → Copy Message Link). Stop the bot (Ctrl+C, or `docker compose stop bot`), then start it again the same way it was started.                                                                                            | After restart, the bot reattaches to the **same message** (the copied link still opens the live dashboard) and **no duplicate** dashboard message appears in the channel (P1-18).                                                  | ☐ Pass / ☐ Fail — notes: |
| B7  | Run `/status` again.                                                                                                                                                                                                                                                | `Last dashboard update:` shows a real timestamp (not `none yet`); `Dashboard jobs: 0 pending · 0 need review · 0 dead`; `Dashboard diagnostics: none`.                                                                             | ☐ Pass / ☐ Fail — notes: |

## Part C — Admin command suite (criterion 5)

| #   | Check                                                                                                                                                                                  | Expected outcome                                                                                                                                                                                                                                                                            | Result                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| C1  | From the second, member-tier account (no admin or moderator role), run `/schedule list`.                                                                                               | An **ephemeral** reply: `You are not authorized to use this command.` Nothing is listed, nothing changes, and the attempt is logged — check the bot log for `admin command denied` with the actor ID, command, and timestamp (actor ID, command, and timestamp only; no other member data). | ☐ Pass / ☐ Fail — notes: |
| C2  | As owner/moderator, run `/schedule template add weekday 1 time 19:00 title "Acceptance Template"`, then `/schedule template list`, then `/schedule template disable id <template id>`. | Each command replies ephemerally with the result; the template appears in the list, then is disabled. The dashboard is unaffected by the disabled template's future instances (already-materialized instances are untouched by design).                                                     | ☐ Pass / ☐ Fail — notes: |
| C3  | Run `/dashboard refresh`, then `/dashboard rebuild`.                                                                                                                                   | Refresh re-renders the same message in place. Rebuild deletes the stored message and posts a fresh one — afterwards exactly **one** dashboard message exists (B1 re-checked).                                                                                                               | ☐ Pass / ☐ Fail — notes: |
| C4  | Run `/config view`, then `/config view key timezone`, then `/config set key timezone value America/New_York`.                                                                          | View shows the current settings (no secret values); the single-key view shows the timezone; the set takes effect without a restart and the dashboard times render in that timezone.                                                                                                         | ☐ Pass / ☐ Fail — notes: |
| C5  | Run `/privacy`.                                                                                                                                                                        | An ephemeral reply linking the privacy statement. If `privacy_statement_url` is not yet set (Pages site pending), the reply says so honestly — record that as a pending owner step, not a failure of the command.                                                                           | ☐ Pass / ☐ Fail — notes: |

## Part D — Live deletion drill (R2-006, P1-11)

Run this **only after** the pre-drill backup in Part E, step E1. The
identifier below is invented — it names nobody.

| #   | Check                                                                                                                                                                                           | Expected outcome                                                                                                                                                                                                                                                                              | Result                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| D1  | Seed the test data: `/schedule add date <a date 3–7 days out> time 19:00 title "Acceptance Drill Broadcast" note "drill id 999988887777666555"`.                                                | The entry appears on the dashboard. The invented ID now exists in the bot's data (in the instance note) and nowhere else.                                                                                                                                                                     | ☐ Pass / ☐ Fail — notes:             |
| D2  | Run `/owner purge user user_id 999988887777666555` (first invocation — preview).                                                                                                                | An ephemeral preview reply: per-area counts showing the seeded rows, a tombstone hash (never the raw ID), a predicted age-out date, and a confirmation code that is single-use and expires in 15 minutes. Nothing is deleted yet — the dashboard still shows the drill entry.                 | ☐ Pass / ☐ Fail — notes:             |
| D3  | Within 15 minutes, re-run `/owner purge user user_id 999988887777666555 confirm <code from the preview>`.                                                                                       | An ephemeral reply: `Deletion complete and verified (post-purge search returned zero). Removed — …` with per-area counts and the predicted age-out date. The reply states whether the dashboard refresh was queued and that the live message still shows the pre-purge render until it lands. | ☐ Pass / ☐ Fail — notes:             |
| D4  | Wait for the dashboard to re-render (up to 10 s after the purge).                                                                                                                               | The drill entry is gone from the dashboard; no other entry changed.                                                                                                                                                                                                                           | ☐ Pass / ☐ Fail — notes:             |
| D5  | Optional independent check (local deployment): run the query below against a **copy** of the database with `sqlite3` (never against the live file while the bot runs). All counts must be zero. | Every count is `0` — the post-purge search returns zero across every identifier-bearing field.                                                                                                                                                                                                | ☐ Pass / ☐ Fail / ☐ Skipped — notes: |

```sql
SELECT 'instances note', COUNT(*) FROM schedule_instances
  WHERE note LIKE '%999988887777666555%'
UNION ALL SELECT 'instances title', COUNT(*) FROM schedule_instances
  WHERE title LIKE '%999988887777666555%'
UNION ALL SELECT 'instances created_by', COUNT(*) FROM schedule_instances
  WHERE created_by = '999988887777666555'
UNION ALL SELECT 'audit actor', COUNT(*) FROM audit_log
  WHERE actor_id = '999988887777666555'
UNION ALL SELECT 'audit detail', COUNT(*) FROM audit_log
  WHERE detail LIKE '%999988887777666555%'
UNION ALL SELECT 'settings updated_by', COUNT(*) FROM settings
  WHERE updated_by = '999988887777666555'
UNION ALL SELECT 'settings value', COUNT(*) FROM settings
  WHERE value LIKE '%999988887777666555%'
UNION ALL SELECT 'outbox payload', COUNT(*) FROM outbox_jobs
  WHERE payload LIKE '%999988887777666555%';
```

**Abort conditions for Part D:** if the purge reply says the deletion
did NOT complete, or reports counts without the verified-zero
statement, the drill has failed — do not treat it as complete. Re-run
the purge (it is idempotent); if it still fails, stop, record the
reply verbatim, and do not proceed to Part E. If `/status` shows
`DEGRADED` at any point, stop and investigate the tombstone file
before continuing — never hand-edit it and never delete it to clear
the latch.

## Part E — Backup / restore validation

| #   | Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Expected outcome                                                                                                                                                                                                                                                                    | Result                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| E1  | **Before Part D:** run a backup — locally `npm run build && npm run backup`, or in Docker `docker compose exec bot npm run backup`.                                                                                                                                                                                                                                                                                                                                                | A new backup file appears in the backup directory and `backup-status.json` beside the database records a success. Record the filename: \_\_\_. This is the pre-drill backup used in E3.                                                                                             | ☐ Pass / ☐ Fail — notes: |
| E2  | Run `/status`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `Last backup:` shows the backup from E1 with a recent timestamp and `ok`.                                                                                                                                                                                                           | ☐ Pass / ☐ Fail — notes: |
| E3  | **After Part D:** stop the bot. Copy the pre-drill backup file from E1 into the data volume as `saber-lounge.db`, replacing the live file. Remove any stale `saber-lounge.db-wal` / `-shm` files beside it. Run `PRAGMA integrity_check` on the restored file (e.g. `sqlite3 <file> "PRAGMA integrity_check;"`) — it must return `ok`. Create the marker file `restore-pending.json` in the data volume, e.g. `{"backup": "<filename from E1>", "restoredAt": "<ISO timestamp>"}`. | The restored file passes the integrity check, and the marker exists beside the database **before** the bot starts.                                                                                                                                                                  | ☐ Pass / ☐ Fail — notes: |
| E4  | Start the bot and watch the startup logs.                                                                                                                                                                                                                                                                                                                                                                                                                                          | The log shows `tombstones re-applied after restore; restore marker cleared`. The bot starts normally — the gate re-applied the deletion tombstone to the restored database (the pre-drill backup still contained the drill entry; the gate re-purged it before publishing resumed). | ☐ Pass / ☐ Fail — notes: |
| E5  | Run `/status` and re-run the D5 query against a copy of the database.                                                                                                                                                                                                                                                                                                                                                                                                              | `/status` is healthy with no `RESTORE PENDING` and no unfinished purges; the D5 query still returns all zeros — **the restored backup did NOT resurrect the purged test data**. The dashboard does not show the drill entry.                                                        | ☐ Pass / ☐ Fail — notes: |

**Abort conditions for Part E:** if the bot refuses to start after
the restore, **do not delete `restore-pending.json` by hand** — that
is the gate, and removing it lets publishing resume over unrestored
data. Read the fatal log line (usually the tombstone key — see
`docs/backup-and-restore.md`), fix the cause, and start again. If
`/status` still shows `RESTORE PENDING` after startup, publishing is
refused — stop and investigate. Note: restoring a backup loses any
schedule changes made after that backup was taken; re-add them after
the validation if they matter.

## Part F — Monthly backup verification (runbook check)

This is the monthly operator check from `docs/backup-and-restore.md`,
run here once so the procedure is proven, then monthly afterwards.

| #   | Check                                                                                                                                                                  | Expected outcome                                                                                                                                                                                                                                                                                                                                                                             | Result                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| F1  | List the backup files (`docker compose exec bot ls -l /backups`, or list the host backup directory).                                                                   | The newest file is **less than 48 hours old** and the oldest is **less than 8 days old**. An older newest file, or an oldest file older than 8 days, means rotation has stalled — investigate before the next purge.                                                                                                                                                                         | ☐ Pass / ☐ Fail — notes: |
| F2  | For every completed deletion, confirm the backup files recorded on its tombstone entry (`backupsAtPurge`) are really gone from the backup inventory.                   | The recorded files are gone — expiry is verified by the inventory, not just by the predicted date. If the inventory cannot be read at all, the state is **unknown**, never verified.                                                                                                                                                                                                         | ☐ Pass / ☐ Fail — notes: |
| F3  | Refresh the separately protected ledger copy (ledger file `deletion-tombstones.json` + sentinel `deletion-tombstones.established`), kept outside the database backups. | The protected copy is current (covers the latest purge). Before any future ledger recovery, its completeness and freshness must be verified against independent evidence (a trusted manifest with file digests and a complete entry inventory, or an equivalent verified record) **before** installing or starting the bot — a timestamp, valid JSON, or matching digest alone is not proof. | ☐ Pass / ☐ Fail — notes: |

## Part G — Corrected-runtime dashboard check (gate item 7)

| #   | Check                                                                                                                                                         | Expected outcome                                                                                                                                                                            | Result                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| G1  | From a clean state on the PO's PC, start the bot with `docker compose up --build -d` (or `npm run build && npm start`), then run `/status` in the test guild. | Container healthy, `/status` answers, dashboard renders; no `ready`/`ephemeral` warnings in the logs.                                                                                       | ☐ Pass / ☐ Fail — notes: |
| G2  | Run `docker compose down` (without `-v`) and then `docker compose up --build -d`.                                                                             | The database and backups survive: the dashboard, schedule, and backup rotation are all still there afterwards. **Never `docker compose down -v`** — it deletes the data and backup volumes. | ☐ Pass / ☐ Fail — notes: |

## Not in scope for this checklist

- Phase 2: EventSub / go-live announcements, Twitch token lifecycle,
  Helix calls, the general outbox dispatcher, `/announce`, the live
  dashboard state, startup reconciliation. The dashboard's live-now
  block stays empty in Phase 1 — that is expected, not a failure.
- Phase 3: recap publication, VOD lookup, `/recap repost`.
- Production deployment, VPS changes, Raspberry Pi deployment.
- A live guild purge (`/owner purge guild`) is **not** required for
  this gate: it deletes all guild configuration and the dashboard,
  and the automated suite already covers it. It may be run afterwards
  only as a deliberate, separately authorized step, with full re-setup
  (Part A prerequisites) afterwards. It requires
  `guild_purge_enabled` to be set to `true` first.

## Sign-off

| Field                                  | Value                  |
| -------------------------------------- | ---------------------- |
| Operator                               |                        |
| Date run                               |                        |
| Baseline commit                        |                        |
| Checks passed / total                  |                        |
| Open failures (with notes)             |                        |
| Ready for Phase 1 report finalization? | ☐ Yes / ☐ No — reason: |
