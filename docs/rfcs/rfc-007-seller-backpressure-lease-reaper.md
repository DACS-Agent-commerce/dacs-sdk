# RFC 007: Seller backpressure, lease reaper, and graceful drain

Status: Draft. This RFC proposes a protocol. It does not change the seller host, the wire journal, or the transport.

## Why

The seller already refuses work when it is full, already puts a clock on an effect attempt, and already drains HTTP handlers on close. Those three mechanisms do not add up to backpressure a buyer can honor, recovery of a hold whose owner stopped making progress, or a shutdown that finishes the purchase already in flight.

A retained-job cap and an in-flight cap both answer without `Retry-After`. The buyer HTTP client treats `peer_job_capacity` as a definite refusal. A job lock is released when the holder process has exited, not when a time lease runs out, so a wedged process keeps the slot. `host.close()` then answers every new request with an empty 503, including a retry of work the wire would still accept while the seller is not ready.

## What changes for a buyer and an operator

- A seller that is out of in-flight slots returns status 503, a stable error code, and `Retry-After` of 1 to 60 seconds. The buyer waits that long and tries again. The cap is not a final no.
- A job hold carries `leaseUntil`. The holder heartbeats to extend it. A reaper releases a hold only when `now >= leaseUntil`, and only if the generation and `leaseUntil` it read are still the stored values. A hold that has heartbeated is left as it was.
- Shutdown has two phases. Phase 1 stops new offers and new session challenges. Phase 2 waits for in-flight holds to finish. At a deadline, a hold that has not passed its effect checkpoint is compensated. A hold that has passed that checkpoint stays for reconciliation. The process exits after that wait, not before it.

`maxJobs` stays 10,000. The POSIX process lease stays. This protocol adds a clock and a drain order on top of those.

## Terms

One name per thing, used the same way below.

- Retained job cap. The durable count of saved sessions plus reservation locks, `maxJobs`.
- In-flight admission. How many job holds are executing now. This is separate from the retained job cap.
- Job hold. One holder, one job, one generation.
- Lease. `leaseUntil` on that hold.
- Heartbeat. The holder sets `leaseUntil` to `now + leaseMs` while the lease is still running.
- Reaper. The pass that releases expired holds.
- Checkpoint. The hold has reached a point where the effect may already have acted. Compensation is no longer safe.
- Drain. Phase 1, then phase 2, then exit.

## What the code does today

### Retained job cap, with no retry hint

`DEFAULT_SELLER_MAX_JOBS` is 10,000 (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:104`). `createSellerAgent` requires `maxJobs` to be a positive safe integer (`packages/dacs-seller/src/dacs/seller-agent.mjs:178-180`). The host documents that cap as a lifetime limit checked before challenge consumption (`packages/dacs-seller/README.md:53`).

`saveSession` refuses a new session when `seller_jobs` is already at `maxJobs` (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:384`). `withJob` counts saved jobs plus reservation locks that have no session row, and fails `seller_state_capacity` under the same write transaction (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:410-424`). `SellerRecoveryError` always uses status 503 (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:101`). The agent maps `seller_state_capacity` to `peer_job_capacity` with the message that no new session was admitted (`packages/dacs-seller/src/dacs/seller-agent.mjs:594`).

The transport store applies the same code before it mutates. A new job that cannot reclaim enough empty bindings fails `peer_job_capacity` at status 503 (`packages/dacs-seller/src/dacs/seller-transport-auth.mjs:498-500`).

The authenticated buyer client then treats that 503 as final. When the JSON error is `peer_job_capacity`, it throws `SellerRefusedError` (`packages/dacs-seller/src/dacs/seller-http.mjs:369`). Other 503 responses become unavailable, which leaves the outcome unknown. Capacity is the one 503 the client does not wait out.

Nothing on that path sets `Retry-After`. `send` writes `content-type`, `cache-control`, and sometimes `connection` (`packages/dacs-seller/src/dacs/seller-http.mjs:115-122`).

### In-flight HTTP cap, also without Retry-After

`createSellerHttpHandler` defaults `maxConcurrent` to 8 (`packages/dacs-seller/src/dacs/seller-http.mjs:87`). The listener rejects when the request window is full or `active >= maxConcurrent`, with status 429 and `{ error: "seller_rate_limited" }` (`packages/dacs-seller/src/dacs/seller-http.mjs:134`). That counter is process memory. It is not a job hold, and it is not the retained job cap.

The node HTTP transport already has the other half of this protocol. `writeJson` sets `retry-after` when the caller passes seconds (`packages/dacs-node/src/transport/http.ts:370-372`). A rate limit returns 429 with that header (`packages/dacs-node/src/transport/http.ts:536-541`). A pending inbox message returns 503 `transport-message-pending` with `Retry-After: 1` (`packages/dacs-node/src/transport/http.ts:567-568`). The catch path writes the same header for `transport-handler-pending` and for a generic 503 (`packages/dacs-node/src/transport/http.ts:582-602`). The client reads `retry-after` only as whole seconds and caps it at `DACS_HTTP_MAXIMUM_RETRY_DELAY_MS`, 60,000 (`packages/dacs-node/src/transport/contracts.ts:12`, `packages/dacs-node/src/transport/http.ts:902-911`).

Wallet spend already separates the two caps this RFC keeps apart. A full retained set is `retention-limit`. Too many active effects is `concurrency-limit` (`src/rails/walletSpendAuthority.ts:1531-1536`). `maximumConcurrentEffects` is its own policy field (`src/rails/walletSpendAuthority.ts:37`).

### Effect lease, with no heartbeat and no background reaper

The wire journal is the seller's effect lease. Attempt n live means `seller_effect_pending`, status 503, retry later. When the lease runs out, the next request publishes the attempt as superseded and issues attempt n+1 as `recover` (`src/wire/journal.ts:10-15`). `leaseMs` is 1 second to 10 minutes, default 60 seconds (`src/wire/journal.ts:53-55`). The host opens that journal at 300,000 ms so the lease outlasts a 240 second context step (`packages/dacs-seller/src/host.mjs:63-64`, `packages/dacs-seller/src/host.mjs:281`).

`reserveEffect` issues an attempt only while `leaseUntil` is still ahead (`src/wire/journal.ts:309-311`). If the latest attempt has not ended and `now < leaseUntil`, the caller gets `seller_effect_pending`. If the lease has run out, this request publishes the end as superseded, unless the attempt ended itself first (`src/wire/journal.ts:366-369`). A null outcome ends an attempt that caused no effect, so the next request recovers at once and does not spend `MAX_EFFECT_ATTEMPTS`. A superseded attempt does spend that budget. An attempt the successor already ended is `seller_effect_superseded` and records nothing (`src/wire/journal.ts:382-384`).

Two gaps follow from that. Nothing extends `leaseUntil` while the handler is still working, so a slow effect loses the attempt to the next request and can still be writing. Nothing publishes the superseded end until that next request arrives, so a buyer who does not retry leaves the attempt sitting after `leaseUntil`.

### Process lease, released on exit rather than on a clock

Each seller process holds a POSIX lock until it exits. A free lock proves exit only on this kernel's lock table (`packages/dacs-seller/src/dacs/process-lease.mjs:1-8`). `takeLease` is never released before exit (`packages/dacs-seller/src/dacs/process-lease.mjs:81-83`).

`seller_locks` uses that proof. The comment on takeover says the row is never reclaimed by age, and never by PID alone. A row naming a process is taken over only once that process has exited (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:400-403`). A live or unproven holder fails `seller_state_busy` (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:405-407`). `releaseStaleLocks` deletes rows `releaseAbandonedLock` would delete, and it leaves a live holder, this process included (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:472-483`).

Seller state stays on the main thread. A worker shares the process leases but not its realm (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:117-118`). A reaper inside that wedged thread does not run. The wire journal directory is already shared by every worker on the host (`src/wire/journal.ts:3-6`), which is the place a second process can reap.

`fence` is the write check that makes a late wake safe. The caller must still own the acquisition, and the lock row's owner must still be that acquisition. Otherwise the write fails `seller_state_fenced` (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:232-241`). Deleting the row out from under a holder does not let that holder commit a later fenced write.

### Close drains handlers, and refuses every new request

`close` sets `stopping`, stops accepting, waits for handlers already in `active`, aborts the shutdown signal, drains artifact readbacks, then releases the journal and the agent state (`packages/dacs-seller/src/host.mjs:337-364`). After `stopping` is set, `issueSessionChallenge` throws `seller_host_closing` (`packages/dacs-seller/src/host.mjs:372-378`). That part is phase 1 for new challenges.

The listener is coarser than the wire. Once `stopping` is true, every new request gets an empty 503 and `connection: close`, with no JSON body and no `Retry-After` (`packages/dacs-seller/src/host.mjs:305`). The wait on `active` has no deadline (`packages/dacs-seller/src/host.mjs:350`). A handler that never finishes holds exit open. A handler that already returned does not keep a job hold alive for a retry.

The wire's readiness gate is the narrower rule this RFC keeps. On routes that start or commit a purchase, `ready: false` refuses new work with `seller_not_ready`, status 503. A buyer's endpoint proof can still say `ready: true` for up to ten minutes after the seller drains, so the seller refuses here (`src/wire/envelope.ts:336-349`). While `ready` is false, proposals, commitments, and commitment signature are still admitted when `retained.allocated` is true, or when the journal already holds the operation. The context route is still admitted when `retained.accepted` is true (`src/wire/envelope.ts:344-348`, `src/wire/envelope.ts:669-674`). Stage routes are the ones a drain still admits for a purchase the seller retains (`src/wire/discovery.ts:188-190`). Payment, delivery, and read routes do not consult `ready`.

Today the host flag overrides that. A retry of a committed purchase, sent after `close` has begun and before the handler set has drained, is the empty 503.

## Protocol

The spike in `test/rfcs/rfc-007-backpressure-lease-reaper.spike.test.ts` is this protocol in memory. It does not import the host. Names below match the spike. A later production change maps them onto the files in the previous section.

### Bounded concurrency and admission

Admission and the retained job cap stay two checks.

1. The retained job cap stays `maxJobs` and `peer_job_capacity`. This RFC does not change 10,000. A later change should put `Retry-After` on that 503 and stop classifying `peer_job_capacity` as `SellerRefusedError` (`packages/dacs-seller/src/dacs/seller-http.mjs:369`), because a reclaimed row makes the same job admissible later. That client change is not part of the spike.
2. In-flight admission counts job holds in phase `held` or `checkpoint`. An expired hold still counts until the reaper runs. Admission does not reap as a side effect.

`admit` returns a grant or a refusal. Every refusal is status 503 and includes `retryAfterSeconds`.

| Condition | Code | `retryAfterSeconds` |
| --- | --- | --- |
| Same holder, lease still running | Grant, same generation | None |
| Other holder, or lease expired and not yet reaped | `seller_job_held` | Seconds left on the lease, or 1 if it has already expired |
| Drain has started, and this is not that grant | `seller_draining` | `leaseMs` converted to seconds |
| Occupancy is at capacity | `seller_admission_saturated` | Seconds until the soonest occupying lease |

Seconds are an integer from 1 to 60. The cap is `DACS_HTTP_MAXIMUM_RETRY_DELAY_MS` so a seller header and the node client agree (`packages/dacs-node/src/transport/contracts.ts:12`). The body is a JSON object `{ "error": "<code>" }`. `send` gains the header the node writer already sets (`packages/dacs-node/src/transport/http.ts:370-372`).

A grant is `{ jobId, holder, generation, leaseUntil }`. A second `admit` by the same holder while the lease runs returns that same generation and does not take a second slot.

The HTTP `maxConcurrent` limit can stay as a connection guard. When it rejects, it uses the same header. The job hold is the limit that protects seller work. The connection counter is not a substitute for it.

### Lease, heartbeat, and reaper

On grant, `leaseUntil = now + leaseMs` and `generation` is new. The kit's 300,000 ms journal lease remains the production `leaseMs` for an effect attempt (`packages/dacs-seller/src/host.mjs:64`). The spike takes `leaseMs` as a parameter so a test can move the clock.

`heartbeat(jobId, holder)` succeeds only when the holder matches and `now < leaseUntil`. It sets `leaseUntil = now + leaseMs`. It does not change `generation`. A heartbeat at or after `leaseUntil` returns `seller_lease_expired` and leaves the row unchanged, so a late holder cannot revive a lease the reaper is allowed to take.

`reap` walks holds in phase `held` or `checkpoint`. For each one it reads `generation` and `leaseUntil`, then releases the hold only if all of these are still true:

- the phase is still `held` or `checkpoint`
- `generation` is the value it read
- `leaseUntil` is the value it read
- `now >= leaseUntil`

A hold that fails any check is unchanged. A second `reap` returns no new ids. The released phase is `reaped`, occupancy drops, and a later `admit` of that job gets a new generation.

That compare-and-set is the production rule even though the spike is single-threaded. A heartbeat that commits a new `leaseUntil` before the reaper's write wins, and the reaper's write does not land. The reaper does not use age of the process, which is the rule `seller_locks` already states (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:400-403`).

Where the record lives: a file in the wire journal directory, next to the attempt record that already stores `leaseUntil` (`src/wire/journal.ts:347`). Workers already publish there by exclusive `link` (`src/wire/journal.ts:3-6`). The reaper is a pass any of those workers can run. It is not a timer inside the main-thread seller state (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:117-118`).

What the reaper writes when it wins:

- Publish the attempt end as superseded, which `reserveEffect` already does when the next request arrives (`src/wire/journal.ts:366-369`). Doing it in the reaper means a buyer who never retries does not leave the attempt open.
- Delete the matching `seller_locks` row only in the same decision that saw the expired lease. The next `fence` then fails `seller_state_fenced` (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:237-241`). The POSIX process lease still proves process exit. The time lease covers a process that has not exited and has stopped heartbeating.

The reaper does not interrupt a SQLite transaction that already passed `fence`. It covers the next write.

### Two-phase drain

Phase 1 sets a draining flag and sets `ready` to false.

- `admit` of a new job returns `seller_draining` with `Retry-After`.
- `issueSessionChallenge` keeps throwing `seller_host_closing` (`packages/dacs-seller/src/host.mjs:372-378`).
- Heartbeats for holds already granted still succeed, so phase 2 does not reap a job that is still reporting progress.
- Routes the wire already admits while `ready` is false stay open: retained stages, an accepted context, and payment, delivery, and read (`src/wire/envelope.ts:344-348`, `src/wire/discovery.ts:188-190`).
- The listener stops answering a brand-new offer with the empty 503 at `packages/dacs-seller/src/host.mjs:305`. A new offer gets the JSON refusal above. A request for a retained purchase is dispatched.

Phase 2 waits.

- `drain()` waits until every in-flight hold that was occupying at the start of the wait has finished, when the caller passes no deadline. It does not resolve while that work is still running.
- With a deadline, holds that reach `completed` are finished. A hold still in `held` is compensated: phase `compensated`, slot released, effect not run again. A hold in `checkpoint` is `unresolved`. Its generation, holder, and `leaseUntil` stay. The process does not start a second effect for it.

Compensation is the journal's null end. `completeWireEffect` with a null outcome means this attempt caused no effect and will cause none, and the next request recovers at once without spending `MAX_EFFECT_ATTEMPTS` (`src/wire/journal.ts:382-384`). That call is legal only before the checkpoint. After the checkpoint the attempt may have acted, which is why `recover` tells the successor to read the chain or the delivery store before acting (`src/wire/journal.ts:37-42`). Drain must not null that attempt out.

`close` already waits for `active` and then for artifact readbacks (`packages/dacs-seller/src/host.mjs:345-355`). Phase 2 is that wait plus the job holds, with the deadline so a hold that never finishes cannot block exit forever. The deadline path is bounded. The no-deadline path is the one the spike uses to prove the wait.

## Alternatives set aside

Reclaim `seller_locks` by age. The store forbids that, because a slow holder and a dead holder look the same until exit is proved (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:400-403`). Heartbeat plus compare-and-set is the version that leaves a live holder alone.

Keep recovery request-driven only. That is `reserveEffect` today (`src/wire/journal.ts:366-369`). It works when the buyer retries inside a process that is still scheduling the handler. It does not run when the buyer has stopped, and it does not extend a lease the handler still needs.

Keep the empty 503 for every socket after `stopping`. That is `packages/dacs-seller/src/host.mjs:305`. It is simple, and it drops the retry the wire's `ready` flag was written to accept (`src/wire/envelope.ts:344-348`).

Treat `peer_job_capacity` as the in-flight cap. It counts retained rows and empty reservations (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:422-424`). A seller can be under `maxJobs` and still be unable to run another offer. The wallet policy already splits those answers (`src/rails/walletSpendAuthority.ts:1531-1536`).

## What this RFC does not change

No production file changes with this RFC. The spike does not open a socket, a database, or the wire journal. A green run means the protocol rules hold in memory. It does not mean `startSellerHost` implements them.

Left for a later change, in this order:

1. Add `Retry-After` on the seller HTTP refusal path, and stop treating a retryable 503 as `SellerRefusedError` (`packages/dacs-seller/src/dacs/seller-http.mjs:115-122`, `packages/dacs-seller/src/dacs/seller-http.mjs:134`, `packages/dacs-seller/src/dacs/seller-http.mjs:369`).
2. Add heartbeat and a reaper pass beside the journal attempt record (`src/wire/journal.ts:347`, `src/wire/journal.ts:366-369`).
3. Split `host.close()` into phase 1 and phase 2 (`packages/dacs-seller/src/host.mjs:305`, `packages/dacs-seller/src/host.mjs:337-364`).

## Verification

Run the spike from the repository root:

```
npx vitest run test/rfcs/rfc-007-backpressure-lease-reaper.spike.test.ts
```

The file proves four behaviors.

- Admission at capacity returns `seller_admission_saturated` and `retryAfterSeconds` 60 when the remaining lease is longer than 60 seconds, and 2 when 1,500 ms remain. The refusal does not take a slot. The same holder can present the same job again without a second slot. Completion frees the slot.
- `reap` returns only the expired job. The heartbeating job's holder, generation, `leaseUntil`, and phase compare equal before and after. A late heartbeat does not move the expired lease. A mismatched holder does not heartbeat the live lease. The freed job admits under a new generation.
- `drain` with no deadline stays pending until the in-flight job completes. A new job during that wait is `seller_draining` with a positive `Retry-After`. A heartbeat during the wait still extends the in-flight lease, and `reap` does not take it.
- At a deadline, a hold still in `held` becomes `compensated`. A hold in `checkpoint` stays unresolved, with the same generation, holder, and `leaseUntil`.
