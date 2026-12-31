The governing input is [PROFILE.json](PROFILE.json), pinned to DACS-Standard
`d45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20`. Historical planning notes,
proposed register entries and workstream names below are port history only.
They grant no exception to the Standard. This experimental package has no
qualified live deployment; unsupported qualification stays blocked.

# D5 admission

The kit has one purchase source: the seller agent's durable sessions. It has
one Vet/context mode: the authenticated context route. There is no app database
resolver or context switch. The standalone host (README.md) mounts the context
route on the wire; a host composed directly passes a context route (`createSellerContextRoute`
and `createWireSellerContextRoute`, root exports) as the `context` of `createSellerHttpHandler`,
with a `createWireContext` context as its `wire`, as described here.

A signed context request proves who asked and binds the job, Listing, bundle,
terms and request bytes. It does not prove that a buyer has not cancelled its
purchase elsewhere. D5 therefore keeps exact seller approval for every
pre-payment write, except where the approved testnet's Listing admission applies (README.md,
"Testnet Listing admission"). The context admission reserves capacity; it is not signing authority.

| Request kind / condition | Decision and authority | Why | Test |
| --- | --- | --- | --- |
| Signed routes | SDK wire domain and bound purchase profile; payments and bundles re-admit durable commitment/Agreement and verify the current receipt under the signed Listing | Every route, the challenge and the context step included, is on the wire domain; an old-domain request is refused | wire-signed-routes.test.mjs (every route, the challenge and the context step included, answers under the wire response domain; an old-domain request is refused unsigned; payments and bundles run on the durable commitment) |
| App purchase-source configuration | Refused | The kit has only seller-owned state | d5-admission.test.mjs A1 |
| Fresh authenticated context, seller-issued challenge, exact scope, access and limits satisfied | Admit the context for at most two Vet writes. Each write stays held for exact seller approval unless the pinned testnet policy's fresh admitted, unrevoked Listing check applies | A transport signature authorizes this bounded request, while seller records cannot establish buyer-side cancellation | d5-admission.test.mjs A2; d5-limits-before-effects.test.mjs B1–B5; cli-approval-public.test.mjs ("default seller policy reaches delivery-ready with seven accepted transactions and no delivery evidence CREATE"; "testnet pre-payment approval requires an admitted Listing and exact named kinds") |
| Authenticated context challenge request | May write one bounded challenge record; never a Vet or sign-authorization record | Seller-generated challenge binds job, buyer, seller, Listing and exact scope before the bundle is presented | d5-limits-before-effects.test.mjs B22–B25, B27–B28, B30 |
| Pre-payment commitment with an open seller record | Held for exact seller approval unless the pinned testnet policy's fresh admitted, unrevoked Listing check applies | The authenticated proposal does not establish cancellation state | d5-admission.test.mjs A3; cli-approval-public.test.mjs ("default seller policy reaches delivery-ready with seven accepted transactions and no delivery evidence CREATE"; "testnet pre-payment approval requires an admitted Listing and exact named kinds") |
| Paid-job evidence or Deliverable, exact bytes, bindings and policy budgets satisfied | May authorize one bounded automatic write; sync its sign-authorization record before returning approval | Seller-owned payment intake established the paid fact | d5-admission.test.mjs A4, A8 |
| Malformed CREATE, wrong local binding, closed pre-payment job, excessive pre-payment debit | Refused; no manual fallback | These fail validation independently of cancellation uncertainty | d5-admission.test.mjs A5 |
| Listing, or any write in manual mode | Held for exact seller approval; the testnet Listing check never authorizes a Listing write or a write in manual mode | Publication and manual mode confer no automatic authority | d5-admission.test.mjs A6 (Listing, Vet and Deliverable in manual mode); cli-approval-public.test.mjs ("production still requires positive authenticated unrevoked Listing admission") |
| Paid-job policy refusal | Held for exact seller approval, with exact confirmation | Retain paid state and allow the seller to complete it | d5-admission.test.mjs A7 |
| Known request/effect, including uncertain work | Cached answer or readback only; an unfinished context step is recovered from the retained request: retained Vet records are read back, only the missing ones are written, under the original hold and start, and work that cannot be proven stays uncertain | Retries confer no new start authority; unknown issuance stays counted | d5-limits-before-effects.test.mjs B4; d5-admission.test.mjs A4, A8; d5-limits-before-effects.test.mjs B14; d5-limits-before-effects.test.mjs B20; d5-recovery.test.mjs R2 (real provider/SDK, separate processes; host harness pending D12) |
| Fresh context at the per-buyer or global hourly start limit, or at the context record limit | Refused after required nonce consumption, before a hold, decision-log line, new effect or provider call | Bound unpaid traffic before effects | context-start-limits-wire.test.mjs (each start limit fails the challenge with its own code and makes no hold, row, journal file or Vet write); context-admission-transaction.test.mjs ("context capacity refuses admission without an owner or partial work"); d5-challenge-retention.test.mjs T2, T23 |
| Fresh context or challenge for a terminal seller session, including a different buyer, after cleanup and restart | Refused with context_session_terminal before mutation or a provider call | Terminal state is authoritative by job and survives transport cleanup | d5-challenge-retention.test.mjs T3; challenge-ledger.test.mjs (a finalised session refuses issuance to its buyer and to another buyer); reservation-accounting.test.mjs ("a fresh accounted proposal or context start for a terminal session is refused with nothing written") |
| Fresh Agreement job at the retained job limit | Refused with peer_job_capacity before mutation unless retiring finished jobs first frees a slot | An ended order keeps its slot until delivery or proof that it was unpaid and can no longer be paid. An aborted admission frees its slot | reservation-accounting.test.mjs ("a full job capacity refuses a new job and admits a retry for an existing job"); wire-signed-routes.test.mjs (with maxJobs full, fresh-job proposals are refused with the tuple count unchanged, also after restart); context-admission-transaction.test.mjs ("an aborted admission frees job and context capacity immediately and after restart") |
| A valid but non-pass Vet record | Definite refusal with decision, evaluated role and VPC-4 errorClass, initially and on recovery; admission stays counted | Authenticity does not establish a passing Vet decision | d5-vet-decisions.test.mjs VPC4 (nine decision/control cases plus the shared mapper case); d5-limits-before-effects.test.mjs B21, B31, B35 |
| Seller-side requirement | Only the profile's explicit empty requirement is supported; request-supplied seller requirements are refused | The Listing's buyer requirements must never be substituted for the independent seller requirement | d5-vet-decisions.test.mjs VPC2; d5-limits-before-effects.test.mjs B7 |
| Invalid identity/scope/time/authentication, including multiple claims | Refused before an effect or provider call; an issued challenge is consumed on an attempted presentation | This profile admits one authenticated Demos claim | d5-limits-before-effects.test.mjs B7–B8 |
| Authenticated or unauthenticated traffic over byte, rate, concurrency or body-time limits | Refused before authentication, journaling or provider work | Bound resource use even when no peer identity is available | d5-limits-before-effects.test.mjs B9–B13 |

The handler defaults to 120 general requests per minute and eight concurrent general requests, public status checks included.
Its limit options are `maxRequestsPerWindow`, `rateWindowMs`, `maxConcurrent` and `bodyTimeoutMs`.
On a delegated host, a request with a live claim or purchase code uses the allowance of its own order, replies included. After approval
expires, the buyer of a signed Agreement can still report a payment, look up the report's answer and retrieve the delivery. The seller
reads the bounded body and its own records to recognize the purchase. The usual request and purchase checks apply.

The default limits are 64 KiB per body, 4 KiB per authentication header and five seconds per
body read. The host reads up to 256 bodies at once and ends the one that has waited longest with 408 when another arrives.
Authenticated responses are capped at 512 KiB. Context starts are
limited to five per buyer per rolling hour. The default seller-wide limit is twelve
in either mode. Only accepted starts count,
including after restart. A start exactly one hour old is
outside that window. New work needs generatedAt within ten minutes inclusive.
The host defaults to 10,000 active jobs (`maxJobs`) and 10,000 retained accounting rows (`maxRecords`).
The reservation budget (`maxReservationUnits`) defaults to `maxRecords`. A job counts once across its Agreement row, context admission and accounting
reservation hold. Every route reserves through the store's reservation accounting, which applies these counts and the
per-buyer window. New jobs at the job limit return peer_job_capacity (503) before mutation unless completed work can safely retire.
The host's durable agent excludes a saved session from this limit only after the transport store records job
retirement and no transport source still holds its slot. Saved sessions, payment history and retry answers remain
available after retirement and restart. Without transport retirement proof, a saved session still counts.
A payment included before the deadline can still be reported after it, so a committed order keeps its place until the
seller can prove its outcome. Review all three settings together. Raising `maxJobs` alone leaves both record limits unchanged.

After closure and the retention windows, an order with a context, proposal and one commitment route keeps three
rows, one per route, until retirement. Each counts against both record limits. Each additional reserved route
with a settled charge adds one row. Open slots also count against the reservation budget. A new purchase needs
a job place and 17 free budget units per enabled purchase route.

| `commitOnSignature` | Units kept for the three routes | Free units for a new purchase |
| --- | ---: | ---: |
| `false` | 3 | 68 |
| `true` | 3 | 85 |

The host reports `seller_not_ready` (503) when the allocation cannot fit. A reservation at the store's
record limit returns `peer_store_capacity` (503).

If retirement removes the purchase profile, only a completed operation with the same wire binding can replay
without it.

A job belongs to its retained buyer, seller and Listing pin even after its job row leaves. Another party gets
peer_job_conflict (409). The reservation coordinator refuses a request for a job whose DACS-5 session is terminal with
context_session_terminal (409) before any accounting, unless the request replays an operation that completed under its
binding, finishes a recorded payment or reports a payment for a retained, verified commitment. A direct or delegated
report may start a payments operation or retry one under the same binding. The wire verifies the commitment and Agreement,
and the seller checks inclusion before the deadline and accepts only one payment. The first purchase fixes its Agreement.
A context step carries a scope hash and checks
only the parties and pin. A closed owner refuses a new order with context_job_closed (409). A definite no-effect end
releases the provisional Agreement only when no effect, slot, transaction or context admission retains the job. The
owner remains open for that buyer's corrected proposal. Retrying the refused proposal with its original nonce
returns its saved answer even after a corrected proposal succeeds. Both context admission paths refuse retired jobs with
context_job_closed (409), including after a restart with unknown session state. Retained completed requests can still replay.
A retired order can still take its own verified payment if its closed owner, Agreement binding and purchase profile
remain and the job has no active place. The report uses a nonce and reservation capacity without reopening the job.
No other operation can start or recover on a retired job.

A mutating route takes one effect per job on its one reserve path. The reservation coordinator reserves one request of an
operation (one per seller, job and route) at a time, and the wire journal keeps the binding (profile, buyer and Agreement
hash) of the operation's first attempt. A request whose signed nonce is already reserved, the exact signed request sent
again included, is refused with peer_request_replayed (409) when it reaches the reservation, and starts no effect. At
full capacity, though, an exact replay of an operation that completed under its binding, on a route that revalidates its
stored outcome, is answered with that outcome before the nonce check: it never reaches the reservation. A
later request with another binding starts no effect: if no earlier check refuses it, the journal refuses it with
peer_operation_mismatch (409). A request with a fresh nonce under the operation's binding that passes those checks
while the operation's latest attempt is still live (its lease has not run out) gets seller_effect_pending (503) before
it is charged: it leaves no reservation row, unit or nonce key. A delegated payment command for the running payment's own
transaction and payer is answered payment_in_progress (200) at that point, charged no more than the refusal. Effect-to-job records protect pending
reads too. Completed and uncertain effects keep their bindings. Empty job bindings can be reclaimed on a successful
reservation at capacity; owners remain. Reconciliation can make retained work eligible for retirement. Deleting the journal is not a
supported recovery procedure. Accounted holds release their active slots through store retirement once all associated
work is absent or terminal and its nonce and context-start retention windows have elapsed. An ended order also needs
a completed payment answer, a verified delivery or proof that it was unpaid and can no longer be paid. A late report
or an earlier store can leave delivery in the seller's records alone. Where the seller publishes delivery evidence,
the receipt must be present. A pending attempt keeps the place. For a commitment or commitment signature,
the host treats the attempt as ended for retirement only when its lease has lapsed and the seller has proof
that the commitment ended. The wire journal keeps the original attempt for replay. An ended attempt with work
left for a retry keeps the place too. If the order record is missing, the host checks the wire journal for
completed proposals, commitments, commitment signatures and payments. Any such answer rules out proof of
nonpayment, as does a `peer_effect_jobs` entry other than the matching `peer_context_admissions` effect.
The host checks `kit_reservations` separately for outstanding work and retention windows. Retirement preserves ownership
and the job hold and never refunds used purchase units. Completed effects and their context admission proofs remain available for retries after restart.
Retired proofs do not count as active slots.

The commitment pass restores saved decisions. Each proven unpaid order returns its place in a transaction of its own,
started by cleanup or the capacity check. That transaction releases the units, retires the place and replaces the
`kit_reservations` rows and matching `kit_reservation_results` with one line in `kit_unpaid_order_lines`. Its final
check covers the complete unpaid proof for this order, the saved answers, the released allocation, completed cleanup
and that the rows have stopped counting. A payment, open write or unfinished attempt fails the check.
So does a payment report, unless its saved rejection proves that the transfer cannot pay this order: a confirmed block shows
another payee (`demos-transfer-payee-mismatch`) or another amount (`payment-amount-mismatch`), or the payment belongs to another
order (`payment_belongs_to_another_order`). Every other reason, a missing or unreadable answer and a report without a rejection
hold the order. A transfer of another amount must first be in the operator's payments to check. Even then, if the buyer
sent it to this seller after the commitment, the history check keeps the order open unless the transfer is a verified
payment for another order. The transaction reads the reports and their rejections again,
so a report that came after the proof holds the order.
During the history check, a transfer at the same price can count toward another order only with its exact settlement
ID and a revalidated completed payment answer for that order. Before ending a fenced start for any reason, the
closing transaction checks both the payment operation and the seller's payment record. The order keeps its place
unless both show no payment. A successful context leaves the order open.
If the check does not pass or an error stops it, the whole transaction is rolled back and the order keeps its place,
units and rows. Other orders are not affected. Later passes leave orders whose places were already returned in their
existing form, including orders retired by earlier versions.

The line keeps the proof digest and each request's nonce key, operation, request hash and state. `kit_unpaid_reports` keeps the
transaction hash and the rejection's reason of each report the order ended with. A completed answer
still replays. A nonce stays spent even if another order has a later refusal under the same key. The closure, purchase
profile and context admission stay. The line uses no unit of maxRecords.

A saved answer or proof that cannot be read during the return keeps the order's place and rows. The seller names the
order on standard error. Restore its saved records from a verified backup and let cleanup check them again.
At startup, if a line's request list is unreadable, the seller can hold just that order when the key index and journal
identify its operation and the store confirms closure, retirement and release. Restore the matching line and index
together and restart. Missing accounting evidence or a conflicting journal binding keeps readiness false with
`kit_journal_accounting_mismatch`. Keep the store and journal together and use a version that reads both rows and lines.

A terminal session refuses a fresh proposal or context start with context_session_terminal (409), subject to the
ownership and closed-job checks above. An accounted retry
requires an earlier reservation answered by the wire (new, recover or completed), or a reserving row held by the wire's
operation record. In either case wireOperationView must show this request's wireOperationBinding: profile, buyer and
Agreement or context scope hash. An operation identifies only seller, job and route, so a different binding is a fresh
start and is refused before charging. So is an unpublished or definitely refused reservation without a matching wire
record, including when no reader is supplied. After retirement, a stored completed reservation also permits a completed
replay without a current operation view. Ownership and purchase identity still apply. The wire checks the binding
and must return a completed answer. A wire refusal keeps the counted nonce. The replay consumes a buyer nonce unit
without spending purchase capacity or recreating the job.

An accounted read without a job row returns peer_unknown_job (404) before charging. A payment must carry paymentTx equal
to the admitted body's txHash; other routes cannot carry paymentTx. Violations return wire_input_invalid (500) before
charging.

Retained accounting rows count against maxRecords; issued challenges count against maxChallenges and context records against maxContextRecords. An accounting row stops
counting after its request retention window unless it is still reserving or, while the job is not retired, it is neither
refused nor preceded by a settled row (state `new`, `recover` or `completed`) of its job and route with a lower nonce key; once the job has been retired (it has ended, all its work is finished and its
retention windows have passed) every expired row stops counting, except a reserving one whose saved result does not show that its work never started. Reservation and hold records remain durable when they stop counting, except the reservation rows of a proven unpaid order, which its line replaces.

Nonce retention covers the full minute, with at most 120 new rows per buyer per minute. Cached-effect retries and
unknown-job state reads insert no rows. Expired completed and no-effect nonces can be reclaimed before new work; the
effect answer remains durable. Pending and uncertain effects require reconciliation and cannot expire into permission to
repeat work.

On the testnet the policy allows six writes per job and up to 50 DEM per write.
Each rolling hour allows 24 writes and 1,200 DEM before payment and another
24 writes and 1,200 DEM after payment by default. The shipped seller admits
up to twelve starts per rolling hour, five per buyer, without reserving Vet
writes.

Hosts that use `createSellerContextAdmission` reserve two writes per start
at the fee cap (100 DEM by default). When `maxWritesPerHour` is omitted,
up to ten jobs can occupy these places. A job reuses its own place. Each Vet
uses one held slot. A spent commitment frees the job's place once its slots
are used or released. Its writes still count against the hourly limits.
Unresolved writes count until completed, spent writes for
an hour after completion, and released writes cease to count. An approval
without an artifact kind counts in both phases.

The default combined limit is 48 writes and 2,400 DEM per rolling hour.
Setting any of `maxWriteTotalOs`, `maxWritesPerHour` or `maxTotalOsPerHour`
reduces the limits for new before-payment writes and holds. Subtract three
writes when the hourly count is at least six and three times the per-write
cap when the hourly amount covers at least six such writes. Each rule also
applies to an omitted limit at its default value. A Vet replacing a held
slot counts once at its actual debit against the full before-payment limits.
Paid writes use the full after-payment limits. See the
[seller approval example](README.md#seller-approval).

Every context request, a retry of an accepted presentation included, needs a canonical body scope job matching the authenticated envelope before hashing, journal access or admission. context-route-wire.test.mjs covers a payload job that is not canonical and a scope job that is not canonical, missing or another job's; d5-challenge-retention.test.mjs T21 and d5-limits-before-effects.test.mjs cover malformed job ids before any store, policy, Vet or readback call.

Admission checks start counts after required nonce consumption and before any policy hold or new effect, then
rechecks them in the transport's reserve transaction. One route serializes all
new starts across jobs. The seller's process-lifetime state lock is required
when D12 opens these journals. Refused fresh traffic leaves no decision-log
line; otherwise a flood could grow the log despite a start-count refusal.
Accepted holds and exact write decisions remain durable. Reconciliation of a
present context releases all unused context holds for that job. Startup uses
each hold's effect and job to check the transport journal; holdId and jobId
select release/conversion.

The pre-payment hold remains an explicit product limitation, including for
closed-access custody buyers. Authentication alone never removes it. The
in-process comparison in the frozen tests is a test oracle, not a kit mode.

This experimental API supports an explicit empty seller requirement only.
It does not claim an accepted TP-1 or G10 profile. No unpublished register
entry is needed to interpret this local restriction, and no protocol exception
is authorized by it. In the default `counterparty` producer mode a buyer-owned
verifier must issue the session challenge and sign the seller CVR; without that
capability, context creation is refused.

The explicit `tp1-g3-orchestrator` provider and native-anchor composition signs
both records with the seller wallet, seller first. It uses the signed Listing's
seller identity verbatim, makes no counterparty calls, and gives no seller session freshness.
Both records require verified, established `finalized` receipts on every answer
with disposition `present`. A seller record that does not pass answers `party_vet_non_pass`
after that one record; no buyer record is written.
Checkpoints reuse retained signatures; unknown signing outcomes stay held.
The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1.

A buyer's enrollment can come from `openVerifiedEnrollmentReader`, which
accepts only answers signed by the node key the operator pins. Its result is
every signed entry for the buyer, revoked ones included, or `[]` for a signed
complete empty set. Each call reads the node again with a fresh nonce; nothing
is cached. A failed read never becomes an empty list. It rejects with an
`enrollment_*` refusal: a bad signature, another signer, nonce, claim, Listing
pin, chain or block, a malformed or oversized answer, a timeout, a changed
connection, a closed reader or an unavailable node. A call made while another
network than the one the reader was opened under is active rejects
`network_profile_mismatch`, and nothing is sent. When the session admission
reads it on a first presentation, either rejection becomes
`session_admission_unavailable` (503) with that refusal as its cause.
No presentation is accepted, and no purchase step signs or sends anything.
enrollment-host.test.mjs covers this path.

Buyer-side seller requirements are not a capability of this route: an extra
request scope field is refused. The seller is evaluated against that empty
requirement, independently of the Listing's buyer requirement, during initial
production, durable retention and recovery. Distinct non-empty Listing buyer
requirements are tested against this separate empty seller requirement.


Challenge protocol: POST the context scope without `buyerBundleHash` to
`/dacs/v1/agreements/context/challenge`, signed through the SDK's wire (a handler
composed with `context` and `wire`) with the scope hash as the envelope's
`agreementHash`. The signed response contains `sessionNonce` (256 random bits
in lowercase hex) and `expiresAt` (ten minutes). Copy that nonce into the buyer
bundle before producing its presentation, then hash the bundle and send the
normal context scope. Challenge issuance has its own rolling count with the
same limits as starts (five per buyer and twelve overall by default). Issuance
also requires room for an unpaid start.
A host with delegated sessions draws among wallets that hold the price. With
an hourly budget of four starts, one is available immediately and the next
after 18.75 minutes. A buyer receiving an unsigned `context_challenge_limit`
response (HTTP 429) can send the same bytes again. An identical outstanding
issuance request reads the same challenge. Consumption commits on every authenticated presentation attempt carrying
an issued nonce, before access, job, capacity, scope, expiry or proof checks.
A different presenter consumes the recognized nonce and is refused. Only a
read of an exact retained effect bypasses consumption. Non-string or
non-canonical nonce values are refused before lookup. The anti-replay UPDATE
is required even when admission refuses; holds, provider calls and new effects
remain absent on refusal. Buyer-owned seller challenges use a separate durable
ledger and the exact accepted seller presentation is retained per job.

A context start records its intent, opens any configured policy hold and accepts the
presentation before the wire reservation commits. A reservation refused after
the acceptance, or a provider that fails by itself, ends the row and releases
its hold and slot once each Vet address shows no signed write, a Vet that
landed, or a refused CREATE that can never land; while that evidence is
undetermined the row keeps them. The admission records
and the wire journal are not one atomic transaction: a crash after completion
or during release can leave an unfinished row or an open policy hold, which the
startup and periodic sweeps finish or retry.

A host using policy holds must hold its process-lifetime seller state lock,
open its retained transport store and pass that store to policy admission
before serving requests.

```js
// createSellerContextAdmission is internal to the kit: an installed copy of this package cannot import it. In a
// repository checkout it comes from packages/dacs-seller/src/devnet-demo/operator-approval.mjs.
const admission = createSellerContextAdmission({
  evidencePath, sellerApproval, transportStore: store, now,
});
await admission.ready;
// Only now mount/serve the route using admission.reserve and admission.release.
```

`ready` resolves the released hold IDs. Under the policy writer lock, startup
repairs recognized torn context tails and checks every open hold against
`peer_effects`, `peer_effect_jobs` and `peer_context_admissions`. It releases
exact hold IDs for absent or completed effects, including resumed holds and
orphan effects for a job with a later admission. Pending, uncertain and retry
effects stay held. Inconsistent bindings, unknown states, ledger/journal read
errors, invalid release clocks and sync failures reject startup. Reserve and
release also await `ready`, so a failed startup cannot admit writes. Repeating
startup syncs retained releases and appends no duplicate release lines.

Cleanup releases unused capacity only: signed-write reservations, original
request bytes, consumed challenges and transport answers remain unchanged.
Completion is not proof of Vet success; cached present answers still require
source readback. Retain both ledgers: replacing a lost transport journal with an
empty one is not recovery. Omitting `transportStore` retains the low-level
ledger-only API and does not perform startup recovery. The shipped seller
checks each Vet write through its approver without a context hold. `context-hold-startup.test.mjs` covers these crash
windows, gating, repeat startup, inconsistent records and a fresh process.


Challenge retention has an independent total capacity, `maxChallenges`, defaulting to `maxRecords` (10,000). A new issuance at capacity returns `context_challenge_capacity` (503) before any mutation, policy hold or provider call; identical outstanding requests still read the retained challenge. Reclamation is part of successful issuance, after all limits and unpaid-start checks. It deletes only expired rows outside the full one-hour issuance window whose bound session is in an exact DACS-5 terminal state: finalised, vet-failed, negotiate-failed, commit-failed, settle-failed, aborted-by-self, aborted-by-other or failed-substrate. Consumption or expiry alone is insufficient. This retains CORE §B.8 SN-4 state through session termination and preserves hourly counters. Cleanup inspects terminal states only when space is needed and stops once enough rows are reclaimable. T1–T6 and T14 test limits, terminal/non-terminal states, restart, replay, zero-mutation refusals and early scan termination.

Accepted challenge proofs are retained with their permanent job bindings for session restoration after reclamation. These proofs never authorize a new attempt on a reclaimed nonce. On upgrade, startup verifies and imports accepted challenges from the old signed seller state before restoring sessions; repeated imports preserve the existing binding and refuse conflicts. A retired legacy admission keeps its proof and binding but takes no active challenge row, so it never charges `maxChallenges`. An old admission with no accepted wrapper, saved session or recorded bundle hash names nothing to restore and is skipped; it never authorizes. If it still has a signed job binding, which cannot move into the ledger without a bundle hash, startup refuses with `seller_job_bound` instead of freeing the job. Restoration still authenticates the exact buyer presentation and rechecks any retained Vet evidence against its source. `session-challenge-restore.test.mjs` covers upgrade, reclamation, interrupted writes and refused evidence.

D12 must supply `contextSessionState({jobId})` to the transport store as a synchronous read of trusted seller-owned durable session state, retaining that source through cleanup and refusing new work for terminal sessions regardless of the requesting buyer. A late report of a payment that was made inside the approval is not new work: the seller takes it also for a terminal session (README.md, "Late payment reports"). The callback is job-scoped: a terminal job must return its terminal state for every requester; buyer-filtered lookup is not this contract. challenge-ledger.test.mjs verifies a different buyer is refused, and d5-challenge-retention.test.mjs T3 that the refusal survives cleanup and restart. Unknown state cannot authorize cleanup. It must not use a buyer assertion, an unpaid-start timestamp, a missing record or a delivery stage as terminal proof. Without that callback, unknown state conservatively retains every challenge and capacity eventually refuses new issuance. No terminal state is inferred from timeout. Even with a wired reader, sessionless challenges are a lifetime allocation: expiry without a seller session never establishes terminal proof. Once their total reaches maxChallenges, new issuance stops. the SDK maintainer must decide whether expired, unpresented challenges for jobs with no session may end SN-4 retention, and D12 must supply a reviewed recovery procedure. The scan is bounded by the retained table and stops when enough terminal rows free capacity. D12 host lifecycle wiring remains unchecked here.

VPC-4 answers carry `errorClass`: fail maps to counterparty; exhausted error or indeterminate maps to permanent. The SDK mapper supplies the solely counterparty-malformed-presentation exception; this parsed single-claim profile has no credential parser and does not infer that cause from CVR text. The client treats missing/unknown classes as indeterminate. VPC4 and B21/B31/B35 cover initial, retained, recovered and consumed answers, plus pass and unknown-decision controls.

Twelve unused challenges can exhaust the default hourly allowance with zero accepted starts. Issuance creates no policy hold. Expired challenges still count until they leave the rolling hour. With a limit of twelve, three buyers can use the allowance by requesting five, five and two challenges, as T23 in d5-challenge-retention.test.mjs shows. A host with delegated sessions spaces new starts so that a buyer holding the price can win the next one. A host without delegated sessions uses the hourly limits alone.

Context starts have an independent active-record cap, maxContextRecords, defaulting to maxRecords (10,000).
A job counts once across its context admissions and accounting hold. Active work retains its slots until it is absent
or terminal and every nonce and context-start retention window has elapsed. Retirement preserves accounting records
and ownership while freeing job and context capacity. Pending or uncertain effects, ended attempts that left work for a
retry, and unknown or nonterminal sessions retain their slots until retirement is safe. Retired jobs refuse fresh starts and recovery even after restart; completed requests still
require their authenticated binding before replay. peer_context_capacity (503) refuses fresh starts before a policy hold
or wire effect; a recognized presentation nonce is consumed on attempt. Challenge issuance refuses at capacity before
SQL mutation, while retained retries can read their answers.

Capacity lookup work is bounded by retained rows with indexed effect/job references. Opening an existing store creates an index on peer_effect_jobs(job). Job reclamation checks legacy unmapped effects once, then selects only the needed unused jobs through indexed anti-joins. Context reclamation runs only when capacity needs space and stops after enough trusted terminal contexts; below capacity it reads no old sessions. At a full context cap with no terminal sessions it may inspect every retained context once; D12 must supply a bounded synchronous job-state lookup. d5-challenge-retention.test.mjs T14 verifies that challenge cleanup stops inspecting terminal sessions once capacity is available, and T2 that a full-capacity refusal makes no SQL mutation; no test pins the query plans or statement counts.

The host supplies participant enrollment through `participantImplementations`; this package supplies none. The pair from `createNodeAuthorityReader`
decides the connection scope alone; the staged seller reader's `readParticipantEvidence({ claim, sessionId, signal })` reads the enrollment on every job read.

The wallet-session port's `sessionAdmission.admit` reads the same host source on every call and admits a buyer only with exactly one current,
unrevoked enrollment with evidence, on the bound profile and the TP-1 module tuple. A buyer with more than one enrollment entry for this seller
and Listing, for example a revoked entry and a later re-enrollment, is refused.

The port's chain readers refuse `wallet_session_not_finalized` before finalization, `wallet_session_closed` after a close and `reader_input_missing`
without the option they read (`participantImplementations` for `admit`, `sessionOf` for `observePayment`). A failed admission read refuses
`session_admission_unavailable`. The Listing's revocation marker is read from the chain, and no read can prove that a marker is absent: a missing
or unauthenticated marker is unavailable and refuses `session_admission_unavailable`, so an unrevoked Listing is not admitted until revocation
absence can be proven. A name-index search or a 404 is never taken as absence. With the operator's pinned finality checkpoint
(`trustedFinality`), the reader also asks the node for the storage proof of an authenticated marker's address and for its finalized head,
through the bound connection, each reply at most 64 KiB and both within 1.5 seconds. It checks the proof and head against the pinned
checkpoint and reports the verdict through the port's `diagnostics` sink (`revocation_proof_present`, or `revocation_proof_unproven` with its
cause). The verdict changes no surface, so no proof reply can admit a Listing, and an absent marker is still never admitted. A verdict is
reported only when the caller of `createSellerWalletSession` passes both the pin and the sink. Without
the pin, or on a node without the proof method, neither read admits anything either: a missing marker refuses 503, and a revoked marker
that reads back and verifies refuses 409. `observePayment` refuses `payment_unverified` whenever it cannot prove the payment verified or absent.

Run the seller checks from the repository root after building the core:

```sh
npm run build
npm run host:build
export DACS_SELLER_SMOKE_DIR=/tmp/dacs-seller-consumer   # a new directory; an existing path is refused
npm run seller:prepare -- "$DACS_SELLER_SMOKE_DIR"
npm run seller:test
```

The stock `npm test` command runs the SDK's TypeScript Vitest tests; the seller
MJS checks use the separate `seller:test` command above. It also preloads the loader with which
some tests switch the kit's operation guard (`test/helpers/kit-guard-fixture.mjs`). A direct
`node --test` run lacks that loader, so those tests fail there.
Use focused affected files during development; CI runs the complete seller set on Node 22 and 24.

Native publication requires a qualified serving node build (`deployment-qualification.mjs`): the
evidence the wallet's required `readDeploymentEvidence({ signal })` answers (eight keys, from `dirty`
to `observedAt`) must match a reviewed `QUALIFIED_NODE_BUILDS` entry, the bound endpoint and chain, the
four write operations and the age bound, and the node's `getNetworkInfo` version must be the entry's.
A refusal is `deployment_unqualified` with `node_build_unverified`, `_drift`, `_unavailable` or `_timeout`.

Native CREATE preparation requires the source capability's
`withWalletNonceLock({owner, network, chainIdentity}, work)`. The source must hold
one durable atomic lane across nonce reads, reservations and wallet outcomes for
**every** writer of that wallet, including writers with separate journals. A
source without this capability refuses new CREATEs with `nonce_lane_unavailable`.
This package supplies no wallet nonce lane for this contract; the operator's wallet must.
It supplies the reviewed-build check (`QUALIFIED_NODE_BUILDS`, `readDeploymentEvidence`,
the wallet's `qualify`), which retained recovery runs as a preflight and again in the
effect gate, and permits at most one unchanged resend per original transaction;
an uncertain resend remains held for authenticated readback.
Definitively rejected CREATEs remain rejected during retained reads and retries,
including after restart, and are never resent. Their nonce may be used by a
different artifact. Retained observations share the publication lock so they
preserve the latest wallet outcome.

Automatic pay-DEM evidence approval requires `policy.paymentPhaseIndex()` to
return `protocolSupport(listing).phases.payment` from the host's verified
Listing. The policy uses that index in the evidence address and refuses
automatic approval when the callback or its canonical nonnegative integer
result is missing. A9 tests a non-default phase and malformed/missing indices.
The seller currently serves public Deliverables only; createSellerAgent refuses
other access models locally before any publication.

Canonical job IDs are checked at the transport envelope, the wire challenge and
context routes, journal entries, context records and client, and party-Vet
provider before hashing or protocol callbacks. T21–T22, B38 and the
d5-limits-before-effects test "context records, the context client and the
transport auth refuse malformed IDs before store, policy, Vet or readback
callbacks" cover malformed aliases, case, length, range and types; B41 preserves consumption for a canonical cross-job attempt.
B39 verifies that old or future bundle presentedAt values do not gate admission.
B42–B43 cover malformed job IDs in signed request bodies and definite client
refusal attribution. Native boundary vectors also cover report production,
delivery reads and address-only retained reads before hashing or callbacks.
