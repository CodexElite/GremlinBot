# Kernel Publisher Lock — Deviation from R2-001 (P0-R22)

**Status: APPROVED by the Product Owner, Dec 2, 2026.** The kernel-flock
behaviour below stands, and the revised acceptance test replaces the
literal R2-001 resumed-owner test. This document records the deliberate
difference between what Addendum R2 §A1 (R2-001) literally requires and
what the Phase 0 implementation (P0-R19) does, why the difference
exists, what it costs, and the revised acceptance test proposed in its
place. The kernel lock is NOT weakened to satisfy the old test literally.

## What R2-001 literally requires

- **R2-001.2:** takeover succeeds when the stored `heartbeat_at` is older
  than the stale threshold (default 60s) or the row is unowned.
- **R2-001.7 / resumed-owner test:** suspend the owner past the stale
  threshold, let a second instance take over, resume the first, trigger a
  dispatch — the resumed process dispatches nothing, detects the epoch
  change, and stops publishing.

Read literally, a suspended-but-live owner MUST lose ownership to a
contender after 60 seconds of silence.

## What P0-R19 does instead

The kernel publisher lock (`src/core/os-lock.ts`, P0-R19) is held by the
bot's own open file description via `flock(2)`. A suspended holder still
holds its flock — its file descriptor is open in the suspended process,
and the kernel does not release a flock because a process stopped
scheduling. A contender is therefore **denied until the holder's file
descriptor closes**: the holder dies (clean exit, crash, SIGKILL), or
the operator terminates it. There is no stale takeover of a live holder,
suspended or otherwise.

The DB epoch fencing (R2-001.1–1.6) is retained unchanged and remains
authoritative for dispatch when processes share a database:
`instance_lock` still carries `owner_instance_id` / `ownership_epoch`,
and acquisition and takeover are still a single conditional update in
one transaction. What does NOT exist yet in Phase 0 is the dispatcher:
there is no outbox dispatcher and no Discord call to verify before, so
R2-001.4 ("verify ownership immediately before each Discord call, at
the claiming epoch") is a requirement on the future Phase 2 dispatcher,
not a behaviour the current code performs. The fencing behaviour itself
is proven in Phase 0 by simulated tests — `test/recovery/race-window.test.ts`
drives `InstanceLock` directly and plants a fake `outbox_jobs` row to
stand in for a claimed job; no Discord call happens in those tests, and
they do not prove the future dispatcher's integration with the lock
(that integration is Phase 2 work). Loss of ownership is still terminal
for that process run (stop publishing, log both epochs, never
re-acquire in the same run), as the simulated tests show.

## Why the two cannot both hold

A stale takeover of a live holder would create two publishers:

1. The contender takes the DB row (epoch increments) and starts
   publishing.
2. The resumed holder still holds the kernel flock on the lock file —
   the flock is bound to its open file description, not to the DB row —
   and believes itself to be the publisher until its next heartbeat
   notices the epoch move. (In Phase 2, the dispatcher's pre-dispatch
   verification would also notice it — but there is no dispatcher yet,
   so the heartbeat is the only detection in Phase 0.)

Between the takeover and that detection there is a window in which both
processes hold a claim to publish. The P0-R17 detached-helper design
tried to close that window with heartbeat-based staleness and was shown
in Issue 3 to leave a helper-death ownership window; the P0-R19 design
closes it by making the kernel lock, not the heartbeat, the exclusivity
mechanism. Satisfying the R2-001.2 stale-takeover test literally would
require re-opening exactly that window — weakening the lock to satisfy
the test. That trade is refused here.

## Availability tradeoff

|                                        | R2-001 literal (stale takeover)        | P0-R19 (kernel flock)                              |
| -------------------------------------- | -------------------------------------- | -------------------------------------------------- |
| Failover after a holder hangs/suspends | Automatic after 60s staleness          | **Blocked until the holder dies or is terminated** |
| Risk of two live publishers            | Present (takeover-vs-detection window) | None by construction                               |
| Recovery after holder death/crash      | Automatic                              | Automatic (kernel closes fds)                      |
| Recovery after holder hangs but lives  | Automatic                              | **Operator action required**                       |

The cost is availability, not safety: a hung or suspended bot delays
failover. The benefit is that at most one process can ever publish.

## Operator recovery

For a live-but-hung holder, the only recovery is **proven termination
of the holder process** (e.g. `docker stop` / `kill`, then confirm the
process is gone), after which the kernel releases the flock and a
contender acquires it normally. Never delete, rename, or recreate the
lock file to "clear" a stale lock: the file is created once and its
inode is stable by design, and deleting it would break the shared-inode
guarantee below. If the holder is dead, no operator action is needed.

## Shared stable inode assumption

The flock is enforced by the host kernel on one inode. Both contenders
must therefore lock the **same file on the same filesystem under the
same kernel**:

- Supported: two processes on one host, and two containers sharing a
  Docker named volume on the local driver (the supported deployment —
  both containers share the host kernel and filesystem, so the flock is
  enforced across containers). Verified in tests by same-inode
  assertions (`test/integration/os-lock.test.ts`).
- Not supported without verification: NFS or any network filesystem
  (flock semantics vary), and two hosts sharing storage. Verify before
  using either; a lock that is not enforced on the shared path is no
  lock at all.
- The lock file is created once and **never unlinked, renamed, or
  recreated** (P0-R19), so its inode is stable for the life of the
  deployment.

## Two different mechanisms — do not conflate them

The deviation exists because two mechanisms that sound alike are not
the same thing:

- **Kernel flock release** is about the lock file: the kernel releases
  the flock when the holder's file descriptor closes — on clean exit,
  crash, or SIGKILL. It is immediate, enforced by the kernel, and has
  nothing to do with time. A suspended process keeps its fd open, so
  its flock is NOT released, however long it stays suspended.
- **DB stale timeout** is about the `instance_lock` row: if the stored
  `heartbeat_at` is older than the stale threshold (default 60s), the
  row may be taken over by a conditional update. It is a database rule
  driven by wall-clock staleness, not a lock release — nothing is
  "released" in the kernel when the timeout passes.

A suspended holder therefore sits in a split state: its flock is still
held, but its DB heartbeat is stale, so the DB row CAN be taken over
while the flock is still held. That split — DB row taken over, kernel
lock still held by the resumed owner — is exactly the two-publisher
window the deviation refuses to create by stale takeover, and the
reason the kernel lock, not the heartbeat, is the exclusivity
mechanism. A dead process never resumes: if the owner was dead, there
is no resumed process to detect anything; the "resumed owner" in the
tests and in the revised acceptance test below is always a process that
was SUSPENDED (alive, not scheduling) and later runs again.

## Proposed revised acceptance test

Replaces the literal R2-001 resumed-owner test (suspend → takeover →
resume → dispatch). The old test's _intent_ — a resumed owner must
never dispatch after losing ownership — is preserved; the mechanism
that delivers it changes from "takeover while suspended" to "denial
while suspended, detection on resume".

1. **Paused live owner denies a contender.** SIGSTOP the owner; a
   second process attempting to acquire the publisher lock is refused.
   (Covered: `test/integration/os-lock.test.ts`, "live SIGSTOP holder
   cannot be taken over".)
2. **Death permits acquisition.** SIGKILL the owner; a contender
   acquires immediately, with no operator action and no heartbeat wait.
   (Covered: `test/integration/os-lock.test.ts`, "SIGKILL releases the
   lock immediately".)
3. **A resumed owner that lost the DB epoch cannot publish.** Where
   ownership _did_ move in the shared-DB layer — takeover after the row
   went stale because the owner stopped heartbeating (dead OR
   suspended) — then, if the owner was merely suspended and later
   resumes, its next heartbeat fails on the epoch mismatch, it marks
   ownership lost, logs both epochs, and dispatches nothing. (A dead
   owner never resumes, so this leg only ever applies to a suspended
   owner that comes back.) The fencing itself is proven by simulated
   tests, not by a real dispatcher: `test/recovery/race-window.test.ts`
   drives `InstanceLock` directly with a fake claimed job and asserts
   the abort / epoch-mismatch behaviour — "dispatch aborted when
   ownership moved between verify and send" and "resumed process that
   slept past the stale threshold must not dispatch on a pre-suspension
   heartbeat". No Discord call happens in those tests; proving that the
   future Phase 2 dispatcher performs the same pre-dispatch
   verification is Phase 2 work, not claimed here.

## Owner decision required

- **Approve the deviation (APPROVED, Dec 2, 2026):** the kernel-flock
  behaviour above stands, the revised acceptance test replaces the
  literal R2-001 resumed-owner test, and the acceptance matrix is
  updated to record the deviation as accepted.
- **Reject the deviation:** Phase 0 must be reworked to implement
  literal stale takeover, accepting the two-publisher window and
  re-opening the Issue 3 ownership-window problem. This is not
  recommended, and no such rework is started without an explicit
  instruction to do so.
