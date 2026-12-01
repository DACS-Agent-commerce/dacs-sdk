# RFC 006: Deterministic Fault-Injection Conformance Harness for Payment Rails

Status: Draft
Date: 2026-12-01
Scope: architecture and a self-contained spike. No production rail changes.

## Why

Each payment rail already refuses a second settlement when an acknowledgement
is lost, a journal write tears, a provider callback arrives twice, a peer
clock is skewed, or a nonce is stale. Those refusals live in separate suites,
each with a hand-built fixture. A conformance harness should draw the fault
from a seeded schedule, replay it bit-for-bit, and check the two invariants
those suites already encode: a settlement key lands at most once, and every
reserved slot and account nonce stays accounted for.

This RFC does not wire that harness into `payDem`, x402, AP2, or Solana. The
spike in `test/rfcs/rfc-006-fault-injection.spike.test.ts` is an executable
model of the schedule, the primitives, and the invariants.

## Failure classes already in the tree

The harness exists to replay these classes, not to invent new rail behavior.

### Lost broadcast acknowledgement

A pay-DEM broadcast is started once, and the HTTP acknowledgement is not the
commit. The journal is written before that call, and a late or missing
response must not authorise a second submission.

- `src/rails/payDem.ts:1809-1821` journals the signed hash and nonce, then
  starts one broadcast whose response may stay pending. Ambiguity never
  authorises a second submission.
- `src/rails/idempotency.ts:79-82` keeps an ambiguous result held. A missing
  transaction hash does not release the intent.
- `src/rails/idempotency.ts:889-895` refuses to resubmit an in-flight
  generation because that is a double-pay.
- `test/rails/idempotency.test.ts:128-149` moves value, throws
  `response lost after broadcast`, and asserts the fresh-process retry does
  not send again (`sends` stays 1).
- `test/rails/idempotency.test.ts:240-262` keeps a tx-bearing non-definitive
  result and fails the retry closed.
- `test/rails/payDemFailure.test.ts:62-76` loses the pay-DEM response and
  still submits once.
- `src/substrate/DemosAdapter.ts:2801-2818` records `signed`, then
  `broadcast-intent`, and polls the signed hash when the broadcast HTTP
  response is delayed or lost.
- `src/rails/x402BuyerSettlement.ts:1949-1963` treats a thrown outcome write
  as "the write may have committed before its acknowledgement was lost" and
  reloads the store instead of inferring absence.
- `test/rails/x402BuyerSettlement.test.ts:697-722` commits the outcome, throws
  `commit acknowledgement lost`, and still converges to `captured`.
- `test/rails/x402Paywall.adversarial.test.ts:627-635` commits a paywall claim
  and then throws `claim committed before acknowledgement was lost`.
- `test/rails/x402PaywallSettlementFs.test.ts:241-264` restarts after the
  writer's response is lost, replays the durable terminal, and leaves no
  `.tmp` behind.

The spike's `drop-ack-after-commit` primitive is this window: journal and
chain effect are durable, the caller observes failure, and the retry adopts.

### Partial write

Durable rail stores publish by exclusive temp file, fsync, and atomic rename.
A crash in the middle must leave the previous complete record, never a torn
body that a reader could treat as committed.

- `docs/filesystem-store-safety.md:17-18` states the shared rule: random
  `O_EXCL` temporary, fsync, atomic rename or link, then directory fsync.
- `src/rails/ap2SettlementFs.ts:226-240` is that publish path for an AP2
  binding record.
- `src/rails/x402PaywallSettlementFs.ts:713-717` rejects a record whose
  spelling is not the exact JSON this store wrote, including duplicate
  members `JSON.parse` would collapse. A torn or foreign body is corrupt,
  not a settlement.
- `test/rails/x402PaywallSettlementFs.test.ts:263-264` asserts the publish
  cleaned up its temporary.
- `test/scripts/acceptance-admission-regressions.test.ts:154-166` is the
  named partial-write regression elsewhere in the tree: a write that throws
  after emitting `{` leaves the original bytes in place.

The spike's `injectPartialWrite` aborts after the torn temporary (`{`) and
before rename. Readers see no journal. The nonce stays in the signed slot.

### Duplicate webhook or callback

Provider callbacks and recovery retries are not a second charge. The rail
keeps one effect and requires the provider, or the local store, to collapse
duplicates.

- `src/rails/ap2.ts:552-554` reuses the AP2-6 key on recovery and states that
  the provider must deduplicate it. An ambiguous submission never authorises
  a fresh charge.
- `test/rails/ap2.test.ts:423` captures provider authority before mandate
  callbacks can swap it, so a later callback cannot retarget the charge.
- `src/rails/payDem.ts:1007-1011` attaches both fulfilment and rejection of a
  bounded RPC and does not retry or duplicate the underlying operation.
- `src/rails/payDem.ts:1367-1377` reads the transaction record after inclusion
  and, like the status poll, never duplicates the broadcast.
- `src/rails/solanaSpl.ts:515-516` refuses a retained attempt whose signature
  is duplicated.
- `test/rails/x402BuyerEvmAuthorization.test.ts:501` does not choose between
  duplicate exact transfers.
- `test/rails/x402Paywall.adversarial.test.ts:616-623` recovers a malformed
  settlement and still calls process, authorise, and fulfil once.

The spike's `duplicate` primitive enqueues extra webhook copies. Applying
them increments a delivery counter and does not append a chain effect.

### Clock skew

Admission compares a peer timestamp with the local clock and a fixed skew
budget. A stamp outside that window is not a reservation.

- `src/wire/discovery.ts:44-45` tolerates 60_000 ms of `issuedAt` skew.
- `test/wire/clockSkew.test.ts:8-16` states the rule the suites encode: two
  parties never share a clock, and the journal must not drop a reservation
  that still sits inside the receiver's window.
- `src/wire/commitment.ts:276-277` refuses a receipt more than the tolerated
  skew ahead (`continuation_commitment_invalid`).
- `packages/dacs-node/src/fixedPriceX402Profile.ts:126` defaults the
  fixed-price seller budget to 60_000 ms.
- `packages/dacs-node/src/fixedPriceX402Profile.ts:1704-1709` rejects a skew
  setting that is not a safe integer in `0..600_000`.
- `packages/dacs-node/src/fixedPriceX402Profile.ts:2097-2098` rejects a draft
  when `generatedAt + maximumClockSkewMs < admittedAt` or
  `generatedAt > now + maximumClockSkewMs`.

The spike uses that same 60_000 ms predicate. A refused stamp returns before
`leaseSlot`, so it cannot take a nonce.

### Stale nonce

A Demos account nonce is single-use. A failed or mismatched record for the
signed nonce is not success, and it is not permission to sign the next nonce
while the first write is unresolved.

- `src/rails/payDem.ts:177-184` records that inclusion can still be a
  `failed` transaction, for example a stale nonce, and that neither a failed
  record nor an unreadable one causes another broadcast.
- `src/rails/payDem.ts:1104-1128` and `src/rails/payDem.ts:1156-1159` bind the
  confirmed body to the signed hash and nonce, and refuse broadcast on
  `nonce-mismatch`.
- `test/rails/payDemExecutionObserver.test.ts:115-118` classifies a mismatched
  nonce as "transaction record does not bind the signed nonce".
- `test/rails/payDemExecutedStatus.test.ts:323-334` does not report that
  unbound failed record as ok, and broadcasts once.
- `test/rails/x402.test.ts:63-67` keeps the same derived EIP-3009 nonce across
  the three normative retry cases. None may mint a replacement.
- `src/rails/x402.ts:960-965` settles at most once per
  `(railId, jobId, phaseIndex)` and allows a durable replay only when
  reconcile returns the exact deterministic nonce.
- `src/substrate/demosWriteJournal.ts:9-16` orders the durable stages
  `prepared`, `signed`, `broadcast-intent`. The gap between sign and the
  journal record is the crash window.
- `src/substrate/DemosAdapter.ts:2553-2554` leaves the broadcast-intent record
  authoritative: a later process reconciles that hash before reserving
  another nonce.
- `src/substrate/DemosAdapter.ts:2574-2578` fails closed with "previous wallet
  write is unresolved; refusing a potentially conflicting nonce".
- `src/substrate/DemosAdapter.ts:4034-4037` holds the wallet lane so the next
  write cannot sign the same account nonce against a stale node view.

The spike refuses `leaseSlot` for a second key while any slot is `leased`,
`signed`, or `journaled`. A retry of the same key reuses the signed nonce.
Released nonces stay in the ledger and are not reused.

## Harness

### Seeded schedule

`scheduleFaults(seed, length)` draws from a Mulberry32 PRNG. The same seed
and length produce the same list of `{ kind, magnitude }`. Magnitude is an
integer in `1..3` and is the delay rotation count or the number of extra
webhook copies. The schedule is data. Replaying a scenario means constructing
a fresh world and applying that list again.

`lostAckSchedule(seed)` pins `drop-ack-after-commit` and then appends only
the delay, reorder, and duplicate draws from that seed. The lost-ack story
stays the story under test. The seed still decides how the acknowledgement
and the webhook are delayed, reordered, and duplicated, so two seeds can
differ in the delivery trace while agreeing on the settlement count.

The harness injects `now`. It does not read `Date.now()`. Rail tests already
pass a clock (`test/rails/idempotency.test.ts:158`, `test/rails/walletSpendAuthority.test.ts:124-130`).

### Injectable primitives

| Primitive | Where it fires | What stays true |
| --- | --- | --- |
| `drop-ack-after-commit` | After the journal rename and the single chain effect | Caller observes `ack-dropped`. The retry status is `adopted` and `broadcast` is false. |
| `delay` | Delivery queue | The head item rotates to the tail `magnitude` times. No chain append. |
| `reorder` | Delivery queue | The first two deliveries swap. No chain append. |
| `duplicate` | Delivery queue | `magnitude` extra webhook copies are enqueued. Each apply increments `webhookApplies` and does not append a chain effect. |
| `crash-between-sign-and-journal` | After `signSlot`, before `commitJournal` | Status is `crashed-before-journal`. The nonce remains `signed`. A later attempt without this fault journals that same nonce and broadcasts once. |

Partial write is the publication abort next to those primitives, not a sixth
schedule kind. `injectPartialWrite` leases, signs, stores the torn temporary
`{`, and returns before rename. `readJournal` consults only the published map.
A later attempt commits that same nonce and clears the torn bytes.

### Invariant assertions

`assertInvariants` checks both properties after every attempt.

At-most-once settlement. Each `settlementKey` appears in the chain list at
most once. Across a crash, a lost ack, a partial write, and a retry, exactly
one attempt reports `broadcast: true`.

Zero leaked slots and nonces.

- Every issued nonce `1 .. nextNonce-1` is still on exactly one slot.
- A slot key is unique.
- A `journaled` or `broadcast` slot has a published record with that nonce
  and hash, and a broadcast slot has the one matching chain effect.
- A `leased` or `signed` slot has no published journal and no chain effect.
- A `released` slot has no hash and no chain effect. Its nonce is not issued
  again.
- A torn temporary never shares a key with a published journal.

A clock refusal and a conflicting-nonce refusal both leave the ledger
unchanged apart from the attempt that already held the first nonce.

## Spike

`test/rfcs/rfc-006-fault-injection.spike.test.ts` is the prototype. It does
not import a production rail. Vitest runs it with the rest of `test/**/*.test.ts`.

The lost-ack test calls `replayLostAck(seed)` twice for seeds `1..48` and
requires deep equality. Each trace has an `ack-dropped` attempt, an `adopted`
retry, one chain effect, one broadcast, the same nonce on both attempts, and
an empty leak list. Separate cases exercise crash-before-journal, partial
publication, duplicate plus reorder plus delay, skew boundaries at 60_000 ms,
release-without-reuse, and a drawn schedule of all five kinds over seeds
`1..64`.

## Non-goals

- No fault interface on `createPayDemRail`, `advanceX402BuyerSettlement`,
  `advanceAp2Settlement`, or the filesystem stores.
- No change to idempotency, nonce selection, or clock admission.
- The spike's chain is an in-memory list. It does not broadcast, sign, or
  open a socket.
- Passing the spike is not a substitute for the rail suites cited above.

## Follow-on

If this shape holds, a later change can drive the real idempotency log and
the Demos write journal behind the same five primitives, with the spike's
assertions as the oracle. Until that lands, the suites cited here remain the
conformance source for production rails.
