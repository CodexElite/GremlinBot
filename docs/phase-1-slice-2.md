# Phase 1 — Slice 2: Dashboard Rendering

Slice record. Prepared by Strider, Dec 2, 2026. Baseline: Phase 1 plan
(`docs/phase-1-plan.md`, accepted at `d4d740b`); Slice 1 accepted by Rune
at `f6cdd18` (Issue #7 closed). Slice 2 implements the plan's Slice 2
exactly: a pure payload builder, Components V2 layout, canonical payload
hashing, the explicit allowed-mentions policy, and the fixed dashboard
recovery marker. No Discord API calls, no Slice 3 implementation, no
schema changes, no Phase 2 work.

## What was built

- `src/discord/components/index.ts` — Components V2 builders (header,
  weekly focus, live-now block, upcoming section, support slot, link
  buttons, last-updated footer, fixed marker) plus the constants the
  plan requires: `DASHBOARD_MARKER` (`'Dashboard'`), the explicit
  `DASHBOARD_ALLOWED_MENTIONS` (`{ parse: [] }`, P1-30), the shipped
  branding defaults (`DEFAULT_BRANDING_NAME = 'Saber Lounge'`,
  `DEFAULT_ACCENT_COLOR = 0x7c5cff`), and the 4000-character
  text-display limit. Pure — no client, no API call.
- `src/modules/dashboard/payload.ts` — `buildDashboardPayload(input)`:
  DB state in, canonical payload + hash out. Section order (P1-07):
  branding header, weekly focus (optional), live-now block (only while
  live), upcoming 7 days, reserved support slot (only when enabled),
  Twitch/VOD buttons (only when a URL exists), branding footer text
  (optional, stable), last-updated footer (volatile), fixed marker
  (always last, P1-31). Also exports `formatUpcomingWeek`,
  `parseAccentColor`, and `parseLinkUrl` for direct testing.
- `src/modules/dashboard/index.ts` — module entry, re-exporting the
  builder and its types. The `DASHBOARD_NOT_IMPLEMENTED` placeholder is
  gone.
- `src/config/settings.ts` — one registry addition, `twitch_channel_url`
  (moderator tier, non-sensitive): the public Twitch channel URL for
  the dashboard Watch button. Registry only — no schema change, no new
  table or column. The VOD button has no setting yet: VOD URLs come
  from stream records in Phase 2.

## Design decisions (for reviewer confirmation)

1. **Volatile vs stable, split by display.** Only the last-updated
   timestamp is volatile. The branding footer text is stable content in
   its own display: changing it changes the hash (and therefore edits
   the dashboard), while the passing of time does not. The first draft
   put both in one display and the footer text would have been
   invisible to the hash — caught by a contract test, fixed by the
   split. The hash covers `{ accent_color, components }` of the stable
   children only, via the Phase 0 `payloadHash` helper.
2. **Marker position is part of the identity.** The marker is the LAST
   component with the exact content `Dashboard`, never derived from
   settings. A moderator-set footer text of `Dashboard` produces a
   second display reading `Dashboard`, so Slice 3's recovery must
   identify the marker by position (last child) + exact content, not
   by content alone. Contract-tested.
3. **Upcoming week: all 7 days, always.** Today + 6 days in the guild
   timezone, grouped by local date. A rest day renders as `— Rest
day`; a day with no broadcasts renders as `— No streams scheduled`.
   Lines are `19:00 — Title · Category (tentative)`; moved instances
   render plainly at their new time. Notes are NOT rendered (moderator
   notes, including DST-shift notes, are record-keeping). Cancelled
   and completed instances are never rendered (defensive — the
   repository's `listUpcoming` already excludes them).
4. **Live-now block is built but absent.** `liveNowBlock` exists with
   its Phase 2 shape (title, category, started time as a relative
   timestamp); the builder renders it only when live state is
   supplied, and Slice 2 always passes null. Contract-tested both ways.
5. **Buttons only when a URL exists.** A row with no buttons is
   invalid, so no URLs means no buttons row. URLs are validated
   fail-closed: https only, Twitch URLs must be on twitch.tv;
   malformed URLs throw `ValidationError` rather than rendering an
   untrusted link. Slice 4 must validate at write time so this never
   fires in production.
6. **Branding defaults ship; malformed colour falls back.** An unset
   or blank name renders `Saber Lounge`; an unset, blank, or malformed
   accent colour renders the default violet. The dashboard keeps
   rendering on bad configuration rather than failing the render.
7. **Defensive 4000-character guard.** The upcoming text is truncated
   with an ellipsis if it ever exceeds the Discord text-display limit
   (it does not at realistic volumes: ~12 instances × ~60 chars).

## Traceability

| Plan item                                                          | Covered by                                                                                                            |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| P1-04 (volatile-only render triggers no edit)                      | Hash excludes the last-updated footer; contract test: two builds 60 s apart, same hash, different footer              |
| P1-07 (Components V2 layout, section order, one message per guild) | Contract tests: single V2 container, no embeds, section order, marker last; lifecycle (post/edit/recreate) is Slice 3 |
| P1-15 / P1-30 (explicit allowed mentions)                          | Every built message carries `{ parse: [] }`; the constant is shared for Slice 4 replies/errors                        |
| P1-31 (stable marker identity)                                     | Marker is a constant, emitted last, never from settings; contract tests incl. the footer-text collision case          |
| Slice 2 exit                                                       | P1-04 and P1-07 contract tests green, including the marker presence test; no Discord API called in this slice         |

## Gates

- `npm test`: **16 files, 187 tests, all passing** (was 166; +21 new
  in `test/unit/dashboard-payload.test.ts`).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`,
  `npm run build`: all clean.
- Migration 001 untouched; frozen schema unchanged; no Discord API
  call anywhere in `src/modules/dashboard/` or
  `src/discord/components/` (verified by grep — builders only, no
  client, no send/fetch).

## Corrective review — Issue #8 (P1-R08, P1-R09)

Rune's independent review of `4fd043b` (CI 46965817294 passed) accepted
the core layout/hash/marker in principle and found two findings, both
addressed in the corrective commit. No schema change, no Slice 3
implementation.

### P1-R08 — bounded rendering

The old `formatUpcomingWeek` truncated the whole concatenated week at
4000 characters, silently losing later day headings and broadcasts.
Replaced with per-day bounding: the week is built as seven day blocks;
when it does not fit, each day is truncated WITHIN ITS FAIR SHARE of
the remaining budget (unused budget flows to later days), keeping whole
broadcast lines only, and every truncated day reports explicitly
(`… N more broadcasts not shown`). All seven days are always present.
Budgeting was in Unicode code points — superseded by the follow-up
below, which budgets conservatively in UTF-16 units; truncation
slices by code points so a surrogate pair is never split.
Other configurable text is bounded too, following the existing
validation conventions: branding name 100 (title limit), weekly focus
500 and branding footer text 500 (note limit), live title/category
100/100 — each truncated with an explicit '…'. With these bounds the
worst-case aggregate text across all displays stays near ~5,200
characters. New tests: realistic worst case (10 max-length broadcasts
per day × 7 days), Unicode worst case (100-emoji titles/categories,
no lone surrogates), field bounds, deterministic hash (identical input
→ identical hash and message JSON, including for overflowing input).

### P1-R09 — invalid optional links

`parseLinkUrl` threw for a malformed optional link, blocking the whole
dashboard. The strict validator stays (it is the write-time validator
for Slice 4), but the render path now uses the lenient
`parseOptionalLinkUrl`: an invalid stored URL drops its button and
yields a structured diagnostic (`{ field, reason }` — `invalid-url` /
`non-https` / `wrong-host`), returned on the built payload for Slice 3
(`/status`). The diagnostic never carries the raw URL value, and the
strict validator's errors no longer echo it either — a stored URL
could contain a token. New tests: invalid Twitch URL with a valid
schedule and a valid VOD button (renders, Twitch button absent, VOD
present, diagnostic recorded, no trace of the raw URL or its token in
the serialized payload), the mirror case, and both-invalid (no buttons
row, two diagnostics).

### Slice 3 handoff (from the Issue #8 review)

Recorded here so Slice 3 implements them; not implemented in this
commit:

- **Allowed-mentions mapping.** The builder emits the message as raw
  REST JSON (`allowed_mentions: { parse: [] }`). Slice 3 must either
  send via the raw REST API or map `allowed_mentions` → discord.js
  `allowedMentions` when sending through the client — passing the raw
  key to `channel.send()` would silently drop the policy. Pinned by a
  serialization test: the round-tripped message has
  `allowed_mentions` and NOT `allowedMentions`.
- **Marker last-child identity.** Recovery must identify the marker as
  the LAST child of the serialized container (type 10, exact content
  `Dashboard`) — content alone is not enough, since a moderator-set
  footer text can also read `Dashboard`. Pinned by a serialization
  test performing exactly that check on the round-tripped message.
- **Local-calendar query boundaries.** The upcoming-week query must use
  the local calendar (today 00:00 → today+7 00:00 in the guild
  timezone), not a naive UTC `now → now+7d`: the spring-forward week
  is 6d23h in UTC and the fall-back week 7d1h. The pure helper
  `upcomingWindowUtcMs(timezone, nowUtcMs)` is provided for Slice 3,
  tested across both DST transitions and a normal week.

## Gates after the corrective commit

- `npm test`: **16 files, 200 tests, all passing** (was 187; +13 new
  in `test/unit/dashboard-payload.test.ts`).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`,
  `npm run build`: all clean.
- Migration 001 untouched; frozen schema unchanged; still no Discord
  API call in this slice.

## Corrective follow-up — Issue #8 boundary validation

Rune's review of `8871382` (CI 46967091594 passed) accepted the core
P1-R08/R09 corrections and found remaining boundary-validation
findings, both addressed in the follow-up commit. No schema change,
no Slice 3 implementation.

### R09 — 512-character button limit and embedded credentials

Both URL parsers accepted arbitrarily long normalized HTTPS URLs, but
Discord link buttons cap URLs at 512 characters. New constant
`MAX_LINK_URL_LENGTH = 512`, enforced against the NORMALIZED url
(`url.toString()` — what is actually sent to Discord):

- Strict `parseLinkUrl` rejects an over-limit normalized URL with a
  `ValidationError` (write-time, Slice 4).
- Lenient `parseOptionalLinkUrl` omits the button and yields a new
  diagnostic reason `url-too-long`.
- Embedded credentials (`https://user:pass@…` or `https://user@…`)
  are rejected in both parsers — strict throws, optional omits with
  new diagnostic reason `embedded-credentials` — so a stored URL can
  never publish a secret as a button. Error messages and diagnostics
  never echo the URL value.
- New tests: 512/513 boundary in the strict validator (exact
  normalized lengths asserted), a 512-character URL still renders its
  button, a 513-character URL is omitted with `url-too-long` while the
  valid other button renders, credentials rejected strictly and
  omitted leniently with no trace of the secret in the serialized
  payload.

### R08 — CR/LF normalization and conservative UTF-16 bound

- Embedded CR/LF in instance titles/categories is normalized to a
  single space (`normalizeLineText`) BEFORE line budgeting, so one
  broadcast is always exactly one line and the overflow indicator's
  omitted count counts broadcasts, not lines. New tests: a
  title/category with `\n`, `\r\n`, and `\r` renders on one line; a
  10-broadcast day with newline-bearing titles satisfies
  kept + omitted = 10.
- Budgeting is now conservative in UTF-16 units (`utf16Length`, i.e.
  `string.length`): a 4000-code-point string of astral characters is
  8000 UTF-16 units, so code-point budgeting could overshoot
  Discord's 4000 limit. All budgets in `truncateDayBlock` /
  `formatUpcomingWeek` use UTF-16 units; `truncateText` budgets in
  UTF-16 units while slicing by code points, so a surrogate pair is
  never split. New tests: a week that fits in code points (~3,900)
  but not in UTF-16 units (~7,500) is truncated within 4000 UTF-16
  units with all seven headings present;
  `truncateText('🎉'×100, 100)` yields 49 whole emoji + '…' (99
  UTF-16 units); the earlier worst-case assertions now check
  `text.length` (UTF-16) instead of code-point length.
- Correction: the earlier claim that `Array.from` preserves combining
  sequences was wrong — it splits by code point, not by grapheme, so
  it CAN split a grapheme cluster (base + combining marks, ZWJ
  sequences). The `truncateText` doc comment now says so plainly;
  the '…' marks the cut visibly and the result stays valid UTF-16.
  `codePointLength` is retained as an exported utility (code-point
  counting for slicing safety) but is no longer the budgeting unit.

## Gates after the follow-up commit

- `npm test`: **16 files, 209 tests, all passing** (was 200; +9 new
  in `test/unit/dashboard-payload.test.ts`).
- `tsc --noEmit`, `eslint`, `prettier --check .`, `npm run build`:
  all clean.
- Migration 001 untouched; frozen schema unchanged; still no Discord
  API call in this slice.

## Open items / not in this slice

- Slice 3 — lifecycle (post/edit/recreate, reattach/recovery per
  P1-21/22/31/32) and the dashboard-edit dispatcher; Slice 4 — admin
  commands; Slice 5 — privacy + deletion; Slice 6 — acceptance.
- Slice 3 will wire the builder's input from the settings service,
  the schedule service, and the injected clock (including reading
  `twitch_channel_url`); Slice 4 will validate `twitch_channel_url`
  at write time.
- Schedule times + weekly-focus confirmation from the Product Owner
  are still needed when the schedule is first loaded (Spec §12 #6).
