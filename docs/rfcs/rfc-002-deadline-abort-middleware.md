# RFC 002: Unified 32-bit timeout, deadline, and AbortSignal middleware

Status: Proposed. This document and the spike test are the whole change. No production call site is switched yet.

## Why

Node arms every `setTimeout`, `setInterval`, and `AbortSignal.timeout` through a signed 32-bit delay. The legal range is `1..2147483647` milliseconds (about 24.8 days). On Node v22.23.4, `AbortSignal.timeout(2147483648)` does not wait: it emits `TimeoutOverflowWarning` (`Timeout duration was set to 1.`) and aborts in about 1 ms with `TimeoutError`. `AbortSignal.timeout(2147483647)` does not. `AbortSignal.timeout(2**32)` throws `RangeError`. Older Node lines have truncated the same input to `2147483647` instead of collapsing it to 1 ms. Both results are wrong for a budget: the hop fails immediately, or a longer deadline is silently cut at one timer slot and never resumed.

The tree already has two partial answers, and they do not meet.

- Absolute deadlines. `DemosAdapter.remaining`, pay-DEM inclusion, network binding, and the wallet-journal lock compute `deadline - now` and pass that remainder to the next sleep or RPC.
- Abort composition. `fetchBoundedJson` and `observeWithDeadline` combine a hop timer with the caller signal through `AbortSignal.any`, and `settled` reports the caller's reason first.

Most other HTTP, RPC, and poll sites do neither. A validator that accepts any positive safe integer, or any positive finite number, feeds that number to the timer primitive. A retry then starts a fresh per-hop timeout instead of the time still left. Several composers also drop the caller's abort reason by calling `controller.abort()` with no argument, or by rejecting with a new `DOMException` / a fixed string.

## Decision

Add one helper, owned by `@kynesyslabs/dacs` and imported by the client, seller, and node packages (all three already depend on that package):

- `createDeadlineBudget(timeoutMs, now)` stores an absolute deadline.
- `clampNodeTimerMs(delayMs)` maps every finite delay into `1..2147483647` before it reaches Node.
- `withDeadline(work, { budget, now, perHopMs, signal, schedule })` runs one hop under the remaining budget and an optional caller `AbortSignal`.

`schedule` is the only timer primitive. Production passes `setTimeout` / `clearTimeout`. The spike passes a fake clock. `schedule` must not call its callback before returning.

### Timer clamp

`clampNodeTimerMs` is the only function allowed to choose a delay:

| Input | Armed delay |
| --- | --- |
| non-finite (`NaN`, `Infinity`) | throw `TypeError`; do not arm |
| `< 1` (including `0` and negatives) | `1` |
| `1..2147483647` | `trunc(delay)` |
| `> 2147483647` | `2147483647` |

The floor of 1 matches Node, which treats `0` as a 1 ms timer. It is not a way to revive an expired budget. `createDeadlineBudget` rejects a non-positive or non-finite `timeoutMs`, and `withDeadline` refuses to arm when `remaining <= 0`.

A budget longer than one slot is still one deadline. The hop arms `clamp(remaining)`, and when that callback runs with time left it arms the next chunk. It aborts only when `remaining <= 0`. A signed 32-bit view of `2147483648` is `-2147483648`, which Node then treats as 1 ms. The helper never hands Node that value, and the first chunk firing is not success or failure of the deadline.

`packages/dacs-seller/src/dacs/bounded-call.mjs:5` already states the hazard (`a longer delay fires at once`) and `bounded-call.mjs:16` rejects anything outside `1..2^31-1`. That rejection stays correct for a single wait that must not be extended. Multi-step work uses `DeadlineBudget` and chunks, instead of growing `boundedCall` into a silent 24.8-day cap.

### Remaining budget across retries

One `DeadlineBudget` is created at the start of the operation and passed into every attempt. For each attempt:

1. `remaining = deadlineAt - now`. If `remaining <= 0`, do not start the attempt and do not arm a timer.
2. The hop allowance is `min(perHopMs, remaining)` when a per-hop cap is set, otherwise `remaining`.
3. The armed delay is `clampNodeTimerMs` of the time left in that hop. A cap of 4_000 ms with 2_000 ms left arms 2_000, not another 4_000.
4. Time consumed by the attempt moves `now` forward, so the next attempt sees a smaller remainder. The sum of fully consumed hop allowances equals the original budget.

Sleeps between polls use the same rule: `clampNodeTimerMs(min(pollMs, remaining))`, and they do not sleep at all once the deadline has passed.

### Caller signal and abort reason

```ts
const signal = caller
  ? AbortSignal.any([deadlineController.signal, caller])
  : deadlineController.signal;
```

Settlement order, matching `packages/dacs-client/src/util/http.mjs:42` (`settled` prefers the caller):

1. Caller already aborted: reject with `caller.reason` and arm nothing. The reason may be an `Error`, a `DOMException`, or a string. Same reference.
2. Caller aborts during the hop: reject with that reason, even if the work also throws, and even if the deadline timer fires afterwards. `AbortSignal.any` keeps the first reason; a later `deadlineController.abort(deadlineExceeded)` must not replace it.
3. Deadline exhausted and the caller did not abort: reject with the `DeadlineExceeded` stored on the deadline signal.
4. Otherwise return the work's value or its own error.

`withDeadline` races the work against that composed signal, as `raceWithDeadline` does, so a caller abort is visible even when the work ignores the signal. The work still receives the signal and should stop new I/O. The race does not cancel a timer that the work armed on its own; adoption replaces those timers rather than wrapping them a second time.

## Evidence

Defaults below are seconds or minutes. The overflow is in the validator and the primitive, not in those defaults. A positive safe integer reaches past `2^31 - 1` (`Number.MAX_SAFE_INTEGER` is `2^53 - 1`). On Node 22 that value becomes a 1 ms timer.

### Root SDK (`@kynesyslabs/dacs`)

These are the rails, substrate, and discovery paths the node host runs.

| Site | Lines | What happens |
| --- | --- | --- |
| Pay-DEM inclusion poll | `src/rails/payDem.ts:140` accepts any positive safe integer. `src/rails/payDem.ts:1051` stores `Date.now() + inclusionTimeoutMs`. `src/rails/payDem.ts:1053` and `src/rails/payDem.ts:1060` pass `min(perRequest, remaining)` into `boundedPromise`, and `src/rails/payDem.ts:1096` sleeps `min(poll, remaining)`. `src/rails/payDem.ts:1025` then calls `setTimeout` with that number and no upper clamp. | Best remaining-budget shape in the tree. Still unclamped, and the poll takes no caller `AbortSignal`. Default `src/rails/payDem.ts:33` is 60_000 ms. |
| Pay-DEM seller observer | `src/seller/payDemObserver.ts:431` accepts any positive safe integer. `src/seller/payDemObserver.ts:500` arms `setTimeout(..., timeoutMs)` and `controller.abort()` with no reason. | Every RPC gets a fresh full timeout. A caller reason is not forwarded. |
| Demos transaction RPC | `src/rails/demosRpc.ts:78` arms `setTimeout(..., timeoutMs)` and aborts with its own `Error`. No caller signal and no clamp. | One record read. A caller deadline cannot shorten it. |
| Anchor wait | `src/substrate/DemosAdapter.ts:589` computes remaining. `src/substrate/DemosAdapter.ts:632` passes it to `setTimeout`. `src/substrate/DemosAdapter.ts:3116` accepts any positive finite `timeoutMs`. `src/substrate/DemosAdapter.ts:626` rejects a caller abort as a new `AnchorWaitError` and does not read `signal.reason`. | Absolute deadline, unclamped timer, caller reason dropped. Default `src/substrate/DemosAdapter.ts:73` is 120_000 ms. |
| Catalog page and resolution | `src/discovery/catalog.ts:299` accepts any positive safe integer. `src/discovery/catalog.ts:601` arms `config.timeoutMs` per page. `src/discovery/catalog.ts:606` does copy `externalSignal.reason` onto the page controller. `src/discovery/catalog.ts:651` then replaces it with the string `"catalog request was aborted"`. `src/discovery/catalog.ts:775` arms a second timer for `resolutionTimeoutMs` (default 30_000 at `src/discovery/catalog.ts:27`), and `src/discovery/catalog.ts:790` gives each page the full page timeout rather than the resolution remainder. | Two budgets. The forwarded reason is discarded at the result boundary. |
| ERC-20 finality retries | `src/rails/evmTransferFinality.ts:10` allows 6 reads. `src/rails/evmTransferFinality.ts:181` sleeps a fresh backoff (`250 * 2^(attempt-1)`) with no shared deadline. | The delays are small, so this is not a 32-bit overflow. It is a retry loop that cannot inherit a purchase deadline. |
| x402 outbound | `src/rails/x402Outbound.ts:10` caps `timeoutMs` at 60_000, so today's policy cannot overflow. `src/rails/x402Outbound.ts:669` keeps `signal.reason` only when it is an `Error`; any other reason becomes `x402-outbound-timeout`. `src/rails/x402Outbound.ts:767` aborts its private controller with that timeout error. | Reason preservation is incomplete for string reasons. The cap is local, not a shared budget. |

### `packages/dacs-node`

| Site | Lines | What happens |
| --- | --- | --- |
| HTTP outbox client | `packages/dacs-node/src/transport/http.ts:195` allows a positive safe integer up to `Number.MAX_SAFE_INTEGER`. `packages/dacs-node/src/transport/http.ts:782` uses that check for `requestTimeoutMs` with no 32-bit ceiling. `packages/dacs-node/src/transport/http.ts:747` is `setTimeout(() => controller.abort(), timeoutMs)`. `packages/dacs-node/src/transport/http.ts:749` forwards an external abort with `controller.abort()` and no reason. | A large `requestTimeoutMs` collapses to 1 ms on Node 22, and a caller reason is replaced by a generic `AbortError`. Default `packages/dacs-node/src/transport/http.ts:46` is 15_000 ms. |
| Public HTTPS fetch | `packages/dacs-node/src/publicFetch.ts:11` caps the policy at 60_000 ms. `packages/dacs-node/src/publicFetch.ts:219` arms that full timeout on a private controller. The `fetch` wrapper does not read `init.signal`. `packages/dacs-node/src/publicFetch.ts:161` replaces a non-`Error` reason with `public-fetch-timeout`. | Caller cancellation from `RequestInit` never joins the deadline. |
| Wallet-spend authority client | `packages/dacs-node/src/walletSpendRemote.ts:404` caps a single call at 60_000 ms. `packages/dacs-node/src/walletSpendRemote.ts:458` spends that full budget on POST (`controller.abort()` with no reason). `packages/dacs-node/src/walletSpendRemote.ts:437` then spends another full `AbortSignal.timeout(timeoutMs)` on the exact-operation GET. The v2 pair is `packages/dacs-node/src/walletSpendRemote.ts:676` and `packages/dacs-node/src/walletSpendRemote.ts:661`. | One logical authority call can run two full timeouts back to back. The follow-up does not see the time the POST already used. |
| Live doctor probe | `packages/dacs-node/src/doctor.ts:345` forwards the parent with `controller.abort()` and no reason. `packages/dacs-node/src/doctor.ts:351` arms `timeoutMs` on a second timer. | Parent abort reason is dropped. The probe timeout is separately capped; the reason bug is not. |

### `packages/dacs-client`

| Site | Lines | What happens |
| --- | --- | --- |
| Bounded JSON fetch | `packages/dacs-client/src/util/http.mjs:88` calls `AbortSignal.timeout(timeoutMs)` with no clamp and no check that `timeoutMs` is inside the 32-bit slot. `packages/dacs-client/src/util/http.mjs:89` composes it with the caller via `AbortSignal.any`. `packages/dacs-client/src/util/http.mjs:42` returns `signal.reason` first. | The composition and the reason order are the pattern to keep. The timeout value is not. |
| Deadline wrapper | `packages/dacs-client/src/util/http.mjs:149` is `setTimeout(..., timeoutMs)` into `deadline.abort(timeoutError)`, then `AbortSignal.any` at `packages/dacs-client/src/util/http.mjs:150`. The `finally` aborts again so the read stops. | Same pattern, unclamped, and it does not chunk a delay above `2^31 - 1`. |
| Diagnostic chain read | `packages/dacs-client/src/purchases.mjs:74` composes signals. `packages/dacs-client/src/purchases.mjs:81` arms `setTimeout(..., timeoutMs)` and races the read. | Reason is `cancellation.reason` on the abort path. The delay is unclamped, and each read passes its own `timeoutMs`. |
| Seller HTTP client | `packages/dacs-client/src/dacs/seller-http.mjs:55` arms the request-body timer. `packages/dacs-client/src/dacs/seller-http.mjs:231` uses `AbortSignal.timeout(timeoutMs)` and does not take a caller signal. | A buyer abort cannot cancel the POST. `timeoutMs` is not range-checked. |
| Chain observation | `packages/dacs-client/src/dacs/chain.mjs:250` states there is no whole-observation deadline. `packages/dacs-client/src/dacs/chain.mjs:256` adds the caller signal onto each request with `AbortSignal.any`, beside that request's own `timeoutMs`. | Per-request composition is right. The observation can still outlive the caller's budget by one full timeout per request. |
| Network binding | `packages/dacs-client/src/dacs/network-binding.mjs:176` is one deadline for context and block reads. `packages/dacs-client/src/dacs/network-binding.mjs:178` stops when `remaining < 1`. `packages/dacs-client/src/dacs/network-binding.mjs:184` still passes `remaining` straight to `setTimeout`. Policy `packages/dacs-client/src/dacs/network-binding.mjs:155` caps the configured timeout at 60_000 ms. | Right budget shape, local cap, no shared helper, no caller signal. |
| SR-2 aggregate read | `packages/dacs-client/src/dacs/demos-sr2-adapter.mjs:147` arms `timeoutMs` around the whole read. `packages/dacs-client/src/dacs/demos-sr2-adapter.mjs:159` calls `fetchBoundedJson` with that same full `timeoutMs`, not the remainder. `packages/dacs-client/src/dacs/demos-sr2-adapter.mjs:162` does compose the aggregate signal with the fetch signal. | The inner timer can be a second full window. The outer signal is what actually cuts it short, if it fires. |
| Devnet inclusion poll | `packages/dacs-client/src/wallet/devnet-native-transport.mjs:125` sleeps with raw `setTimeout`. `packages/dacs-client/src/wallet/devnet-native-transport.mjs:874` loops until `inclusionWaitMs` (default 120_000). `packages/dacs-client/src/wallet/devnet-native-transport.mjs:900` clamps only the sleep (`min(poll, remaining)`). Each status RPC still uses the transport `timeoutMs`. `packages/dacs-client/src/wallet/devnet-native-transport.mjs:942` composes `close` with the caller for the passive read only. | The poll sleep inherits the inclusion deadline. The RPC inside the loop does not. |
| Wallet lane lock | `packages/dacs-client/src/wallet/durable-journal.mjs:246` stores a lock deadline. `packages/dacs-client/src/wallet/durable-journal.mjs:265` sleeps `min(poll, max(1, remaining))`. | Lower clamp only. No upper clamp and no caller signal. |
| Authority admission | `packages/dacs-client/src/public-admission.mjs:12` fixes the deadline at 10_000 ms. `packages/dacs-client/src/public-admission.mjs:58` races `setTimeout` against the binding check and takes no caller signal. | Safe from overflow because the constant is small. Still a private timer the helper should own. |

### `packages/dacs-seller`

| Site | Lines | What happens |
| --- | --- | --- |
| Bounded call | `packages/dacs-seller/src/dacs/bounded-call.mjs:5` documents that a longer delay fires at once. `packages/dacs-seller/src/dacs/bounded-call.mjs:16` throws if `timeoutMs` is outside `1..2^31-1`. `packages/dacs-seller/src/dacs/bounded-call.mjs:21` arms that single wait. No `AbortSignal`. | Correct refusal for one slot. Cannot express a deadline that chunks, and cannot carry a caller reason. |
| Seller HTTP | `packages/dacs-seller/src/dacs/seller-http.mjs:80` body timer. `packages/dacs-seller/src/dacs/seller-http.mjs:336` is `AbortSignal.timeout(timeoutMs)` with no caller signal and no clamp. | Same hole as the client seller HTTP POST. |
| Admission reads | `packages/dacs-seller/src/dacs/session-admission.mjs:235` forwards the parent with `controller.abort()` and no reason. `packages/dacs-seller/src/dacs/session-admission.mjs:237` rejects the timer with a new `TimeoutError`. `packages/dacs-seller/src/dacs/session-admission.mjs:238` rejects the parent path with a new `DOMException('admission read aborted', 'AbortError')`, not `parentSignal.reason`. | The comment at `packages/dacs-seller/src/dacs/session-admission.mjs:231` wants a shared parent deadline. The implementation drops the parent's reason. |
| Vet evidence replay | `packages/dacs-seller/src/dacs/session-admission.mjs:391` arms one replay deadline and `controller.abort()` with no reason, then each inner read goes through `readAdmissionCapability`. | One outer budget, then per-read timers that do not see the replay remainder except by the forwarded abort. |
| Schema verifier | `packages/dacs-seller/src/dacs/seller-agent.mjs:305` bounds the verifier timeout. `packages/dacs-seller/src/dacs/seller-agent.mjs:309` races `setTimeout` and aborts with no reason. | Single wait. No caller signal. |
| SR-2 adapter | `packages/dacs-seller/src/dacs/demos-sr2-adapter.mjs:147` and `packages/dacs-seller/src/dacs/demos-sr2-adapter.mjs:162` mirror the client aggregate read and the nested full `timeoutMs`. | Same double budget as the client adapter. |
| Counterparty and signature lookup | `packages/dacs-seller/src/devnet-demo/agreement-context.mjs:303` and `packages/dacs-seller/src/devnet-demo/agreement-context.mjs:337` each arm a fresh `setTimeout`, abort the controller with no reason, and reject with a new `TimeoutError`. | Two independent deadlines. No caller signal. |

## Adoption

The helper lands once, as a root export of `@kynesyslabs/dacs` (proposed module `src/runtime/deadline.ts`). Client and seller import it the same way `packages/dacs-client/src/util/http.mjs` already imports `admitRawJson`. The node package already depends on `@kynesyslabs/dacs`. Do not copy the function into each package.

No default timeout changes in the adoption diffs. A site whose validator already caps at 60_000 ms keeps that cap. The cap becomes the per-hop argument, not a second budget.

1. Root export and the spike's contract. `clampNodeTimerMs`, `createDeadlineBudget`, `withDeadline`, and `DeadlineExceeded`. Ship the export only when the Vitest spike still passes against it. Until that diff, the spike in `test/rfcs/rfc-002-deadline-middleware.spike.test.ts` is the contract.
2. Node package, first, because `abortableSignal` both overflows and drops reasons. Replace `packages/dacs-node/src/transport/http.ts:742`. Then the wallet-spend POST/GET pair so the GET's `AbortSignal.timeout` receives `remaining`, not the original `timeoutMs`. Then public fetch, so `init.signal` joins the policy deadline and a string reason is kept. Then the doctor probe's parent abort.
3. Client package. Point `fetchBoundedJson` and `observeWithDeadline` at the helper without changing their reason order. Then `raceWithDeadline`, seller HTTP, chain observation (one budget for the whole `observeTransfer`, per-request cap underneath), SR-2, the devnet inclusion poll (RPC and sleep share `inclusionWaitMs`), the journal lock sleep, network binding, and public admission.
4. Seller package. Keep `boundedCall`'s throw for a single in-range wait; route multi-step deadlines through `withDeadline`. Replace session-admission's fresh `DOMException` with `parentSignal.reason`. Then seller HTTP, the schema verifier, SR-2, and the agreement-context lookups.
5. Root rails, substrate, and discovery, in the same release train as the node host that calls them. Pay-DEM inclusion already has the right loop and only needs the clamp plus a caller signal. `DemosAdapter.waitFor` needs the clamp and must put `ctx.signal.reason` on the cancellation error. Catalog resolution becomes the budget; each page arms `min(pageTimeoutMs, remaining)` and returns the caller reason unchanged. Finality retries take the same budget instead of a fixed 6-step backoff. x402 keeps its 60_000 ms cap and stops replacing non-`Error` reasons.

Out of scope for those diffs: delivery-deadline watches (a business deadline on an agreement, not a socket timer), SQLite `busy_timeout`, and `workerIntervalMs` (already capped at 60_000 ms in `packages/dacs-node/src/service.ts:635`).

## Spike

`test/rfcs/rfc-002-deadline-middleware.spike.test.ts` is the prototype. It does not import production modules. It proves three things:

- Every delay handed to the timer primitive is an integer in `1..2147483647`. A budget of `2147483647 + 10_000` arms `2147483647`, and that callback does not abort; the next arm is `10_000`. A signed 32-bit slot of `2147483648` is 1 ms. The helper does not arm 1 ms for that input.
- Three failed attempts with a 10_000 ms budget and a 4_000 ms cap arm `[4000, 4000, 2000]`. A further attempt arms nothing.
- A pre-aborted caller, an in-flight string reason, and an in-flight `Error` reason are the rejection, including when the work throws a different error and when the deadline timer fires afterwards.

## Non-goals

- Changing production timeouts, retry counts, or error types in this RFC's pull request.
- Treating a business delivery deadline (`terms.deadline`) as a Node timer.
- Cancelling work that has already passed a point of no return (a broadcast that must not be retried). The signal stops new reads. It does not invent a rollback.
