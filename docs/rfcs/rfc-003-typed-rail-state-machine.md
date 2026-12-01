# RFC 003: Typed rail state machine and settlement invariant verifier

Status: Draft spike. This document and `test/rfcs/rfc-003-rail-state-machine.spike.test.ts` are the whole change. Production modules stay as they are.

## Why

A buyer session pays at most once. The guards that enforce that rule are real, and they sit in different modules. `runSessionCore` skips `settle` when evidence is already anchored, writes a `settle:intent` checkpoint before payment, and aborts when another worker has already claimed the phase. The rail idempotency log refuses to treat an ordinary failed `SettleResult` as permission to submit again. Fulfilment admits a payee-bound agreement only when `commitment.status` is the literal `finalized`. Verification continues only when `VerifyResult.decision` is `pass`.

Those checks agree, and each one is local to its module. `SessionPhase` is a free string, so the compiler accepts a phase name no orchestrator handles. A new rail can miss one guard and pay twice, or pay after the session has already aborted.

This RFC records one finite state machine for that sequence. The spike test is the executable table. It does not replace `runSessionCore`.

## What the code does today

### Settlement

`SettleResult.ok` is a boolean (`src/agent/runSessionCore.ts:163`). `errorClass` may be `"permanent"`, and that tag never permits a rebroadcast (`src/agent/runSessionCore.ts:164`).

The legacy buyer session is negotiate, then settle, then verify. A present evidence anchor is the no-double-pay guard (`src/agent/runSessionCore.ts:113`). When a session store is wired, the core writes `settle:intent` before payment and `settle:outcome` after it (`src/agent/runSessionCore.ts:420`). The phase string moves from `"negotiated"` (`src/agent/runSessionCore.ts:4197`) to `"settling"` (`src/agent/runSessionCore.ts:4244`) to `"settled"` or `"failed"` (`src/agent/runSessionCore.ts:4620`).

A success with an empty `txHash` is rejected (`src/agent/runSessionCore.ts:986`). A non-success that carries a `txHash` and is not `errorClass: "permanent"` is not terminal failure evidence. The core keeps the phase at `"settling"` and waits for reconciliation (`src/agent/runSessionCore.ts:4612`). An ordinary failed `SettleResult`, including one with no transaction hash, does not release the durable intent (`src/rails/idempotency.ts:81`).

The claim result is `acquired`, `held`, `outcome`, or `conflict` (`src/rails/idempotency.ts:94`). A lost claim aborts rather than settling twice (`src/agent/runSessionCore.ts:4580`). If evidence is already anchored, the core does not call `settle` again (`src/agent/runSessionCore.ts:4545`).

That producer stops after settlement. `commerceComplete` is always false (`src/agent/runSessionCore.ts:439`).

`SessionPhase` is `string` (`src/agent/sessionStore.ts:31`). A checkpoint stage is `intent` or `outcome` (`src/agent/sessionStore.ts:60`). Nothing in the type system names the legal next phase.

Session settlement verification uses a separate four-valued disposition, `pass`, `fail`, `error`, or `indeterminate` (`src/agent/sessionSettlement.ts:28`). A finalized record's `outcome` is `"success"` or `"failure"` (`src/agent/sessionSettlement.ts:158`). DACS-4 evidence uses the same two outcomes (`src/artifacts/types.ts:704`, `src/artifacts/types.ts:911`).

### Agreement and commitment

The durable fixed-price exchange names stages `lease`, `plan`, `buyer-signature`, `proposal-publication`, `seller-contribution`, `agreement-anchor`, `agreement-binding`, and `terminal-recovery` (`src/negotiate/durableFixedPriceExchange.ts:282`). A rank map orders the checkpoint phase strings from `agreement:plan-binding` through `agreement:anchored` (`src/negotiate/durableFixedPriceExchange.ts:314`).

The seller responder has its own stage union and its own rank map (`src/seller/agreementResponder.ts:183`, `src/seller/agreementResponder.ts:211`).

Fulfilment's agreement view admits exactly one commitment status, `finalized` (`src/agent/runFulfilmentCore.ts:176`). Bundle finalization throws unless `agreement.commitment.status` is that literal (`src/seller/bundleFinalization.ts:968`).

An RFQ session is `open`, `accepted`, `rejected`, `aborted`, `timed-out`, or `max-turns` (`src/negotiate/rfq.ts:83`). A session that is not `open` is already terminal (`src/negotiate/rfq.ts:922`). Reputation later records `aborted-by-self` and `aborted-by-other` beside completion and failure (`src/agent/reputationDerivation.ts:60`).

### Delivery

Delivery finalisation milestones are `not-ready`, `delivery-ready`, `delivery-evidence-published`, and `fulfilment-finalised` (`src/agent/runDurableFulfilmentCore.ts:215`). Fulfilment decisions are `completed`, `failed`, `rejected`, and `indeterminate` (`src/agent/runFulfilmentCore.ts:692`). Those publication checkpoints are finer than the money gate. The gate is that delivery evidence follows a successful payment.

### Verification

`VerificationDecision` is `pass`, `fail`, `indeterminate`, or `error` (`src/artifacts/types.ts:352`). Indeterminate is not pass (`src/artifacts/types.ts:350`). `VerifyResult.decision` carries that union (`src/artifacts/types.ts:376`). The money path throws unless `overallDecision` is `pass`. Fail, indeterminate, and error all abort (`src/agent/runSessionCore.ts:4124`).

`DacsError` already separates `transient`, `permanent`, `counterparty`, and `substrate` (`src/errors.ts:12`). The spike does not subclass it. A later implementation can, once the transition code is the thing callers switch on.

## State machine

The spike collapses the checkpoint ranks into the gates that decide whether money moves. It does not copy every buyer phase string.

### States

| State | Meaning in the current code |
| --- | --- |
| `open` | No anchored agreement yet. |
| `agreement-anchored` | Buyer exchange reached `agreement:anchored`. Commitment is not `finalized`. |
| `committed` | `commitment.status` is `finalized`. No settle claim yet. |
| `settling` | `settle:intent` is claimed. Phase is `"settling"`. No definitive `SettleResult`. |
| `settle-indeterminate` | Non-success, non-empty `txHash`, and `errorClass` is not `"permanent"`. |
| `settled` | `SettleResult.ok` with a non-empty `txHash`. Phase `"settled"`. |
| `settle-failed` | `errorClass` is `"permanent"`. Terminal. No rebroadcast. |
| `aborted` | Abort before a settle claim. Terminal. Covers RFQ abort and `aborted-by-self` or `aborted-by-other` before payment. |
| `delivered` | One delivery step after `settled`. Verification has not run. |
| `verified` | `VerifyResult.decision` is `pass`. Terminal. |
| `verify-rejected` | Decision is `fail`, `indeterminate`, or `error`. Terminal. Not pass. |

`settling` corresponds to idempotency `acquired` or `held`. A recorded `outcome` is `settled`, `settle-failed`, or `settle-indeterminate`, depending on the `SettleResult`. `conflict` is not a phase. It fails closed.

### Events

`anchor-agreement`, `finalize-commitment`, `abort`, `claim-settle`, `settle-success`, `settle-permanent-failure`, `observe-indeterminate`, `mark-delivery`, `verify-pass`, `verify-non-pass`.

`settle-success` carries a proof with `ok: true` and a non-empty trimmed `txHash`, and no `errorClass`. `settle-permanent-failure` carries `ok: false` and `errorClass: "permanent"`. `observe-indeterminate` carries `ok: false`, a non-empty trimmed `txHash`, and no permanent class. `verify-pass` carries decision `pass`. `verify-non-pass` carries `fail`, `indeterminate`, or `error`.

An `ok: false` result with an empty `txHash` and no permanent class matches none of those proofs. The idempotency log will not release the intent, and `runSessionCore` will not treat it as the tx-bearing indeterminate case. The spike rejects that payload with `settle-result-mismatch` and leaves the session in `settling`.

### Allowed transitions

| From | Event | To |
| --- | --- | --- |
| `open` | `anchor-agreement` | `agreement-anchored` |
| `open` | `abort` | `aborted` |
| `agreement-anchored` | `finalize-commitment` | `committed` |
| `agreement-anchored` | `abort` | `aborted` |
| `committed` | `claim-settle` | `settling` |
| `committed` | `abort` | `aborted` |
| `settling` | `settle-success` | `settled` |
| `settling` | `settle-permanent-failure` | `settle-failed` |
| `settling` | `observe-indeterminate` | `settle-indeterminate` |
| `settle-indeterminate` | `settle-success` | `settled` |
| `settle-indeterminate` | `settle-permanent-failure` | `settle-failed` |
| `settled` | `mark-delivery` | `delivered` |
| `delivered` | `verify-pass` | `verified` |
| `delivered` | `verify-non-pass` | `verify-rejected` |

Fourteen edges. Every other pair is forbidden. The graph has no self-loop, so the paths are finite.

```mermaid
stateDiagram-v2
  [*] --> open
  open --> agreementAnchored: anchor agreement
  open --> aborted: abort
  agreementAnchored --> committed: finalize commitment
  agreementAnchored --> aborted: abort
  committed --> settling: claim settle
  committed --> aborted: abort
  settling --> settled: success
  settling --> settleFailed: permanent failure
  settling --> settleIndeterminate: indeterminate observation
  settleIndeterminate --> settled: success
  settleIndeterminate --> settleFailed: permanent failure
  settled --> delivered: mark delivery
  delivered --> verified: verify pass
  delivered --> verifyRejected: verify non-pass
```

### Terminal states

`aborted`, `settle-failed`, `verified`, and `verify-rejected` have no outgoing edge.

`settling` and `settle-indeterminate` are not terminal. Abort is forbidden there because the intent may already have moved value. Reconciliation is the only way forward, through `settle-success` or `settle-permanent-failure`.

`delivered` is not terminal. Verification is still open. Abort is still forbidden, because payment already succeeded.

### Forbidden transitions

The spike assigns one code to every illegal pair. First match wins.

1. From `aborted`, `claim-settle`, `settle-success`, `settle-permanent-failure`, and `observe-indeterminate` are `settle-after-abort`.
2. `claim-settle` or `settle-success` after a claim already exists is `double-settle`. That includes a second claim in `settling` or `settle-indeterminate`, any success or claim after `settled`, and either event from `settle-failed`. Permanent failure never permits a rebroadcast (`src/agent/runSessionCore.ts:164`).
3. A settle event from `open` or `agreement-anchored` is `settle-before-commitment`.
4. `settle-success`, `settle-permanent-failure`, or `observe-indeterminate` from `committed` is `settle-before-intent`. The claim has to land first (`src/agent/runSessionCore.ts:4580`).
5. `abort` from `settling`, `settle-indeterminate`, `settled`, or `delivered` is `abort-after-settlement-started`.
6. `mark-delivery` from `delivered`, `verified`, or `verify-rejected` is `double-delivery`.
7. Any other `mark-delivery` is `delivery-without-success`.
8. `verify-pass` from `verify-rejected` is `non-pass-cannot-verify`.
9. `observe-indeterminate` from `settle-indeterminate` is `duplicate-observation`.
10. `settle-permanent-failure` or `observe-indeterminate` from `settled`, `delivered`, `verified`, or `verify-rejected` is `success-is-definitive`.
11. Those two events from `settle-failed` are `permanent-failure-is-closed`.
12. `verify-pass` or `verify-non-pass` before `delivered`, when the state is not terminal, is `verify-before-delivery`.
13. Any remaining event on a terminal state is `terminal-closed`.
14. `anchor-agreement` out of `open` is `agreement-out-of-order`.
15. `finalize-commitment` out of `agreement-anchored` is `commitment-out-of-order`.

Payload mistakes use two more codes. `settle-result-mismatch` means the proof does not match the event. `verification-decision-mismatch` means `verify-pass` did not carry `pass`, or `verify-non-pass` carried `pass`. `malformed-command` means the boundary parser rejected the input. `snapshot-invariant` means a snapshot's fields disagree with its state.

## Compile-time table

`RailState` and `RailEvent` are derived from const arrays. The table is a value of this type.

```ts
type TransitionCell =
  | { readonly effect: "allow"; readonly to: RailState }
  | { readonly effect: "forbid"; readonly code: RailInvariantCode };

type RailTransitionTable = {
  readonly [S in RailState]: {
    readonly [E in RailEvent]: TransitionCell;
  };
};
```

`TRANSITIONS` is checked with `satisfies RailTransitionTable`. Adding a state or an event without a cell is a type error. A terminal state with an `allow` cell is also a type error. The assignments live in the spike file, next to `Expect<Equal<TerminalExit, never>>`.

`tsc --noEmit` includes `test/` (`tsconfig.json`). The spike does not use a cast to fill a missing cell.

The function `classifyForbidden` encodes the numbered rules above. The test requires it to equal `TRANSITIONS` on all 110 pairs (11 states, 10 events, 14 allows, 96 forbids). The literal table is what `apply` reads. The classifier is the check that the literal still matches this RFC.

## Runtime checker

`apply(snapshot, command)` reads one cell.

- A forbid cell throws `RailInvariantError`. The error's `code`, `from`, and `event` are the cell, the current state, and the command.
- An allow cell checks the payload, builds the next snapshot from the target state, and runs `assertRailInvariants`.
- `RailInvariantError` is the only failure type. Callers can switch on `code`.

`parseRailCommand` accepts `unknown`. It is the boundary. A typed `RailCommand` inside the checker is already parsed. `verify-non-pass` cannot carry `pass` in the type. The parser still rejects that input at runtime, because external JSON is `unknown` until parsed.

### Snapshot invariants

Each state has one legal flag combination.

- `aborted` and `open` have no agreement flag, no commitment, no settle claim, no settlement, and no delivery.
- `agreement-anchored` has an agreement and nothing past it.
- `committed` has a finalized commitment and no settle claim.
- `settling` has exactly one claim and settlement `absent`.
- `settle-indeterminate` has settlement `indeterminate`.
- `settled` has settlement `success` and delivery false.
- `settle-failed` has settlement `permanent-failure`.
- `delivered`, `verified`, and `verify-rejected` have settlement `success` and delivery true.
- `verification` is `pass` only in `verified`.
- `verification` is `fail`, `indeterminate`, or `error` only in `verify-rejected`.
- Every other state has verification `absent`.
- `settleClaimCount` is `0` or `1`. A second claim is not representable. It throws `double-settle` before a snapshot is built.

`assertRailInvariants` throws `snapshot-invariant` when a snapshot breaks this list. `apply` calls it on every successful transition.

## Paths the spike walks

From `open`, the acyclic graph has nine terminal paths.

1. Abort immediately.
2. Anchor the agreement, then abort.
3. Anchor, finalize the commitment, then abort.
4. Claim, settle successfully, deliver, and verify pass.
5. The same payment and delivery, then a non-pass verification.
6. Claim, then permanent failure.
7. Claim, observe an indeterminate result, reconcile to success, deliver, and verify pass.
8. The same reconciliation and delivery, then a non-pass verification.
9. Claim, observe an indeterminate result, then permanent failure.

The test enumerates those paths from the table and folds each one with `apply`. It also starts from every state and tries every event.

## Out of scope

The spike does not model `phaseIndex` above 0, worker leases, anchor compare-and-set, or rail finality models. It does not model idempotency `conflict`. It collapses delivery milestones to one `mark-delivery` edge, so `SellerFulfilmentResult` decision `failed` is not a state yet. A follow-up that wires this table into `runSessionCore` has to parse stored phase strings at the boundary and keep today's payment behavior.

## Alternatives

Leave the guards where they are. They already stop the double pay on the paths they cover. They do not give the compiler a closed phase set, and a new caller of `SessionPhase` can still spell a string those guards never see.

Generate the table from `AGREEMENT_PHASE_RANK` and `AGREEMENT_RESPONDER_PHASE_RANK`. Those maps order one party's agreement checkpoints. They do not include abort, settlement, delivery, or verification.

Land the machine in `src/` in this change. The behavior of `runSessionCore` would then depend on an unreviewed replacement of checks that already move money. The spike stays in the test file until a later change adopts it beside those checks.

## Verification

Run the spike with Vitest.

```sh
npx vitest run test/rfcs/rfc-003-rail-state-machine.spike.test.ts
```

The file is self-contained. It imports `SettleResult` and `VerificationDecision` as types only, so the test process does not load the settlement runtime.
