# pay-dem execution gate

A Demos node can report a transaction `included` in its status index while its
transaction record says the transaction `failed`, for example with
`TX_NONCE_INVALID_LOW` (#338). Inclusion alone therefore is not settlement.
A node that reports `resultCommittedInBlock` gives `null` there until the next
block has recorded the network's result, and then that block's number. While it
is `null`, or when the block numbers do not fit together, the rail asks again and
the seller's observer leaves the payment `pending` or `unavailable`; neither
counts the payment as failed. A node without the field is read at the inclusion.
After the status index reports `included`, `createPayDemRail().settle()` reads
the node's transaction record for the retained signed hash using one bounded
read-only `getTxByHash` RPC request per poll (64 KiB limit and a request
deadline). It returns `ok: true` only when the record:

- has status `confirmed`;
- is at the observed inclusion block;
- binds the signed hash and nonce;
- binds the prepared payer, payee and amount; and
- has balance edits that show the payer's debit.

A `confirmed` record says only that the node applied the transaction's own
`content.gcr_edits`. The node applies a native transaction whose `gcr_edits` are
absent or empty as a successful no-op and still records it `confirmed`, so a
matching status and send body do not by themselves show that value moved. The
rail therefore reads the confirmed record's balance edits. It settles only when
they remove the amount from the payer, credit it to the payee, and show the
payer's whole debit (the amount plus the fee the chain burns). That debit is the
settled total debit. The record's declared fee (`transaction_fee`) is not read
for this. A confirmed record whose edits do not show the payer's debit is
indeterminate: nothing is sent again and the payment stays unresolved.

A `failed` record that binds the same facts is a failed transfer. A `confirmed`
or `failed` record for the signed hash whose nonce, block, payer, payee or
amount does not match, or a read that stalls, is indeterminate at once. Decoded
records exceeding depth, node or collection limits are indeterminate at once. A
missing, pending, unreadable or malformed record, or a record that carries
another hash, is read again every `inclusionPollIntervalMs` until
`transactionRecordTimeoutMs` (default 30 seconds) ends, then it is
indeterminate. Every not-ok result keeps the transaction hash, and a not-ok
result from `rail.settle` carries the rail's `message` when it has one. A bound failed
record carries `errorClass: "permanent"` and a `failureProof` containing its
hash, signed nonce, block, payer, payee and OS amount. The rail itself keeps no log: the
settlement store passed to the bridge records this terminal outcome and returns it
when the same payment is settled again, without another debit. After a restart
the bridge reconciles the stored intent with the node before it returns a stored
outcome. The application writes its own session checkpoints.
Unproven or conflicting results keep the intent held. Neither path broadcasts
again; terminal failure does not authorize a replacement payment. This also
applies after failure evidence was anchored, including when the anchor's
acknowledgment was lost. Reuse requires the anchored transaction and block to
match the retained permanent proof. Configured network labels such as
`demos:testnet` are bound by the rail's recovery context and durable outcome.

A successful result includes `networkFeeOs`, a canonical non-negative integer
OS string: the debit the node record shows, minus the amount. It includes
`recordFeeOs`, the fee the confirmation declared, only when the rail read a
confirmation before the broadcast. The settlement store records both with the
outcome. The evidence's payment amount continues to describe the agreed
transfer amount.

The rail saves a payment before the node gets it. The confirmation already posts
the whole signed transfer, so after signing the rail checks the hash, nonce, fork
state, send body and signed debit, calls `journalPreparedTransfer` once with the
hash, nonce, payer, payee, amount and maximum, and only then asks for the
confirmation. A rejected hook gives the node nothing. From the save on, the
transfer may have been sent: when the confirmation is refused, fails or times
out, `rail.settle` throws an error that names the hash and nonce, nothing is
broadcast or sent again, and the payment stays unresolved until that hash is
found. `assertCurrentBeforeBroadcast` runs after the confirmation; a rejection
there stops the broadcast but does not prove that the transfer will not execute.
With a maximum set, a signed transfer whose debit cannot be read is refused before
the save.

One case is different. When the connection for the confirmation was never made,
because the node refused it or its host name did not resolve, the node got no byte
of the transfer. The error then says that the transfer was not sent. That payment
still stays held in the settlement store and is not signed again, but the payer's
other payments can go on. A reset, a timeout, an answer of a proxy or an error
without that cause does not count as this case.

Until the node's record shows a transfer that may have been sent as executed or
failed, no rail of the process signs another one for the same payer and node URL.
The rail reads the record once the node gives the transfer's status as included or
failed, with its block. A failed status frees the payer only when the record binds
this transfer and says failed too. The next `settle`
looks the transfer up first and, without a clear result, throws a transient error
that names the hash; nothing is signed. The rail keeps this in memory only. After
a restart it is not known, so a direct caller must check its own journal before it
pays from that wallet again. `payDemSettle` with a durable store does this per
settlement key.

The rail also reads the payer's debit from the confirmation before the
broadcast, when it can. If the node record later shows a different debit, the
node record is what happened. At or
below the authorised maximum (`maxTotalDebitOs`), or with no maximum set, the
payment settles with the node record's figure, and the `message` of the
`rail.settle` result names both figures. Above the maximum the payment is not
settled: `rail.settle` returns a not-ok result whose `message` names the
executed, maximum and confirmed figures. The intent stays held and nothing is
sent again; while it is held, a later call for that key throws the settlement
store's held-intent error. The bridge's result carries no message. After a
restart the bridge applies the same rule with the journalled maximum, and above
it throws an error that names the figures.

After a restart, a recorded outcome is not trusted on its own. When the
settlement store returns an outcome that this bridge has not itself produced or
authenticated in this process, `payDemSettle` calls the `reconcile` function you
built it with and returns the reconciled result. That result must carry the
recorded transaction hash and block. The bridge refuses a recorded success that
the reconciliation contradicts, including a permanent failure for the same
transaction, and it refuses when `reconcile` returns `null`. Built without
`reconcile`, it refuses a recorded outcome that it has not itself authenticated.
Keep the original signed-transfer journal. Absent, indeterminate or conflicting
observations withhold success and never authorize a replacement debit.

After a restart the bridge returns a reconciled success only after the journal
read and its own node read described below. Its `networkFeeOs` is set from the
node record's debit minus the amount; a `reconcile` result with a different
value is refused. Its `recordFeeOs` comes only from a fee that the journal entry
names; a different value is refused, and with none named a supplied one is
dropped. The SDK's rail saves its entry before the confirmation that shows this
fee, so a success returned after a restart has no `recordFeeOs`. You do not need
to copy fees into your own checkpoints for the bridge to report `networkFeeOs`.

The bridge keeps no durable mark of that authentication, so every new process
repeats it.

For a request carrying `priorAttempts`, `payDemSettle` performs only this audit;
it never calls the submit-capable idempotency claim, even if the settlement store
has lost its record. The complete history must contain 1–256 entries for the
same native hash and network. The reconciler receives the canonical retained hash in
`context.txHash` and must bind it to the original journal's signed nonce and
payment tuple before reading execution. Missing or conflicting journals must
throw. An executed result or bound permanent failure must name that same hash.

The bridge does not take the reconciler's word for a retained success. Build it
with `readPreparedTransfers`, which returns the entries your
`journalPreparedTransfer` hook stored for a settlement key. Before it returns a
success, the bridge reads that journal and needs exactly one entry for the
retained hash, with this job's recovery context, payer, payee, amount, a valid
nonce and a denomination. It then reads the node itself through its own rail,
with that entry's nonce, payer, payee and amount: the status index must report
the transaction included, and its record must be `confirmed` at the reconciled
block with balance edits that show the payer's debit, within the journalled
maximum. Otherwise the success is withheld with an error and nothing is written.
A bridge built without `readPreparedTransfers`, or around a rail that
`createPayDemRail` did not build, withholds every retained success. When the
history records a success (`ok: true`) and reconciliation reports a permanent
failure, the bridge throws instead of returning the failure: the payment stays
unresolved and must not be paid again. A history with no success entry still
gets the bound permanent failure.

The same check runs outside the history audit. A repeat call for a success this
bridge already returned, a durable success the bridge re-authenticates after a
restart, and a call that finds an unfinished payment whose lease has expired
(including a recovery request without history, `recoveryOnly: true`) are
returned only after the same journal read and node read. In the last case the
settlement store records the reconciled success only after those reads pass;
when they refuse it, the store records nothing and the payment stays unresolved.
A fresh payment is not checked again. So a bridge built without
`readPreparedTransfers`, or around a rail built without a journal
(`allowUnjournaled: true`), throws on a repeat of a settled payment or on an
expired unfinished one instead of returning the success. The same holds for
every `settleFromRail` retry of a settled key, because `settleFromRail` builds a
new bridge for each call. Nothing is paid again either way.

Repeated calls audit again without relying on an in-memory success cache. Once
this bridge has retained an audit identity, later calls for the same key remain
read-only even if they omit history; conflicting terms or hashes are refused. A
bridge retains at most 1,024 audit identities and never evicts them to restore
submission authority. At capacity it refuses new keys, including requests that
omit history; existing keys remain auditable.

Native retained recovery requires `SettlementIdempotencyStore.readOutcome(key,
binding)`; `createIdempotencyStore` implements it using the backing log's
`readOutcome(key)`. The log returns an immutable `SettlementOutcomeRecord`, a
binding-only `{ bindingHash }` for a pending or released intent, or `null` for
an absent key, without acquiring or renewing a lease, changing a generation or
writing an outcome. Legacy custom stores/logs may still use `once`, but must
provide this lookup before retained recovery can proceed. Missing capability or
malformed lookup data throws. The store validates the binding hash, parties and
finality; the native bridge compares the retained hash against its in-process
identity and the recorded outcome, then reads the log again after auditing
execution. Different hashes, blocks or permanent proofs throw without returning
a terminal failure or overwriting the settlement store. An authenticated success cannot
become a permanent failure for that same transaction. Same-key bridge calls are
serialized so a slow submission cannot be overtaken by a conflicting audit;
different keys remain independent. An empty log never grants another submission
during audit.

## Recovering a pay-dem purchase after a restart

This recipe requires a prepared-transfer journal. Build the rail with
`journalPreparedTransfer`. The SDK ships `createFsDemosWriteJournal` but no
ready-made hook, so write the few lines that put each prepared transfer into
your journal; the rail calls the hook before the node gets the transfer and
waits for it. `payDemSettle` and `settleFromRail` refuse
a rail built without the hook unless the caller passes `allowUnjournaled: true`
(under `payDem` for `settleFromRail`). They cannot check what the hook records:
a hook that records nothing leaves the recipe no hash to read.

The journal makes recovery possible; it does not stop a plain retry. If the
settlement store is lost or not shared, a retry without `recoveryOnly` claims a
fresh attempt and can pay again, even when the hook is set. Recover first.

Settle a restarted purchase by calling the bridge with the request the purchase
first sent and `recoveryOnly: true`. When the log holds no outcome and no
transaction hash is supplied, the bridge refuses instead of paying, because the
transfer may already have been sent. To finish such a purchase, wrap the bridge
with `withRecoveredAttempts`, which adds the hash you read from the
prepared-transfer journal to the recovery request. Give the bridge the same
journal reader, so it can check the journal entry before it reports a success:

```ts
const bridge = payDemSettle(rail, {}, { store, reconcile, readPreparedTransfers });
const recoverSettlement = withRecoveredAttempts(bridge, async (req) =>
  (await readPreparedTransfers(settlementKey(req.rail, req.jobId, req.phaseIndex ?? 0)))
    .map((prepared) => ({ txHash: prepared.txHash, chainId: network, ok: false })));
const result = await recoverSettlement({ ...firstRequest, recoveryOnly: true });
```

The wrapper only adds history. A request that already carries
history, or is not a recovery request, passes through unchanged, and the bridge
still decides from the chain whether the payment landed. Through
`settleFromRail`, pass the reader as `payDem.readPreparedTransfers`.

In order:

1. Run the recipe with the hash from the journal. If the transfer was included,
   the purchase completes and the account has moved once.
2. A missing journal record means nothing was sent only when the rail that ran
   the first attempt was built with a durable `journalPreparedTransfer` that runs
   before the node gets any transfer. Then abandon the purchase and use a new job
   id. A rail rebuilt with the hook for the recovery proves nothing about the
   first attempt.
3. A purchase that has a prepared-transfer record is never abandoned because the
   reconciler finds nothing: the transfer may still be pending, and a crash or a
   failed confirmation after the journal record looks the same. Keep it
   unfinished and neither sign nor resend. Once the account's confirmed nonce
   passes the record's nonce, run the recipe again. If the transfer was included
   it completes with one transfer. If another transaction used that nonce,
   abandon the purchase and use a new job id. A timeout, a pending record or an
   unreadable nonce is not that proof. The SDK does not stop a new job id while an
   unresolved prepared record exists, so the operator must follow this rule. If
   the nonce never advances the purchase stays unfinished; how long the node
   keeps a pending transaction is not verified here.
4. A purchase whose first attempt ran on a rail with no journal, a hook that
   records nothing included, has no recipe, and "no record" proves nothing. Do
   not re-buy. Check the payer's chain history for a transfer to the payee for the
   agreed amount since the Agreement was anchored. If you find one, finish
   outside the SDK (deliver or refund). If it is provably absent, use a new job
   id.

`evmErc20Settle` and `x402Settle` never read the history that
`withRecoveredAttempts` supplies. Built without a `reconcile` option, they refuse
a recovery that finds no outcome in the log, whether or not history is supplied.
A refused ERC-20 or x402 purchase has no SDK recipe and stays unfinished. Before
you re-buy under a new job id, check the chain by hand: for x402, the state of the
job's EIP-3009 authorization on the token contract; for ERC-20, the buyer
address's token-transfer history and any transaction hash your application
recorded for the job. If the payment is found, finish outside the SDK; if it is
provably absent, use a new job id.

## Custom native clients

`payDemSettle` accepts only frozen rails returned by `createPayDemRail`. Custom
rails are refused before a submission claim or native effect. The custom
integration contract below describes independent native integrations and the
dacs-node buyer payment track.

Construct the bridge with a caller-supplied `SettlementIdempotencyStore` backed
by a durable, atomic `SettlementLog`. Its intent claim must be durable before
the rail submits a transfer. `payDemSettle` and `settleFromRail` refuse to
construct the bridge without a store; the SDK has no in-memory default. They
cannot check that the supplied store is durable, so that is the caller's job.

Custom `PayDemRail` implementations return `PayDemRailResult`. A successful
fresh result must carry `execution: "executed"`, attesting that the rail read
the transaction record and checked literal `confirmed` status, signed hash,
nonce, inclusion block, payer, payee and amount, and that the record's
`content.gcr_edits` move that amount: a `balance` `remove` of the amount from
the payer and a `balance` `add` of the amount to the payee. The record may carry
other edits as well, such as the fee and nonce edits demosdk derives. A
`confirmed` record whose edits lack that `remove` or that `add`, including
absent or empty edits, moved no value, and the rail must leave `execution` out.
Status-index inclusion alone must return a not-ok result retaining the hash.
Both `payDemSettle` and the dacs-node buyer payment track refuse a fresh success
without this literal attestation before completing settlement, recording wallet
debits or publishing a payment notice. The intent remains held for
reconciliation. The attestation is removed before durable settlement storage and
notice publication; the rail bridge and buyer payment track require fresh
execution authentication when recovering stored results.

`payDemSettleCore` accepts only the SDK factory's private native client and
refuses custom clients before calling `transfer`. Success requires the SDK's own
verified transaction-record verdict as well as `ok: true`, `state: "included"`,
a block number and `execution: "executed"`. `createPayDemRail` produces that
verdict only after the record checks at the top of this guide, for a transaction
it signed with demosdk. A literal flag, an invented failure proof or a copied
capability cannot issue that verdict. The private verdict is not serialized with
durable settlement results.

The same rule applies to the `reconcile` capability that `payDemSettle` uses
after a restart. A `PayDemSettlementReconcile` returns a settlement only after
it reads the node's transaction record for the hash and finds it `confirmed` at
the inclusion block for the payer, payee and amount, with `gcr_edits` that debit
the payer and credit the payee that amount, and the settlement must carry
`execution: "executed"`. A bound `failed` record may instead return `ok: false`,
`errorClass: "permanent"`, the exact requested `amountOs`, and the same
`failureProof` described above. An indeterminate observation must throw.
`payDemSettle` refuses a successful reconciliation without the execution
attestation, so a reconciler written before #338 cannot turn an
included-but-failed transfer into a settlement on recovery; the intent stays
held and nothing is rebroadcast. The attestation is not persisted with the
settlement.

The dacs-node fixed-price buyer reconciler also requires an included
`DemosTransferObservation` to carry `execution: "executed"`. The default
observer sets it only after the transaction record is `confirmed` and its hash,
nonce, block, payer, payee and amount have been checked against the confirmed
block and native send payload. Unlike the rail, which settles only when the
confirmed record's balance edits show the payer's debit, it accepts a record
whose `gcr_edits` do not show it, and reports the debit as `totalDebitOs` when they
do. It carries the validated record nonce as a safe non-negative
integer `nonce`. The buyer reconciler requires that value to equal the retained
prepared transfer's signed nonce before returning `completed`; missing or
conflicting nonces require operator recovery. The SDK's rail saves a transfer
before its fee is confirmed, so the reconciler takes the fee from `totalDebitOs`;
without one, or with one outside the amount and the authorised maximum, an
executed transfer requires operator recovery. Custom observers must supply the
same checked nonce and debit, and must check the record's `gcr_edits` as described for
custom clients. An included observation that matches the retained payment but
whose `execution` is missing or is not `"executed"` returns `indeterminate` with
`pay-dem-chain-execution-unconfirmed`, keeping the payment held. The reconciler
forwards the attestation with its `completed` settlement. The host payment track
checks it and removes it before settlement storage and notice publication.
Seller intake and wallet recovery authentication also require literal
`execution: "executed"` before delivery or settlement accounting.

With the SDK's own rail, the dacs-node buyer takes its wallet hold before it
stores or signs the payment, and it saves the signed hash and nonce before the
node gets the transfer. After claiming execution,
the buyer never signs again. Once the signed deadline has passed, an order
can end unpaid only if the wallet confirms that sending never began, also
when the signed hash was saved. Once sending began the hold stays. See
[The hold of a DEM payment](wallet-spend-authority.md#the-hold-of-a-dem-payment).

When sending began, or the wallet cannot confirm that it never began, and a
check still cannot confirm the saved transfer after the signed deadline, the
buyer track stays `indeterminate`. Its reason is
`pay-dem-unconfirmed-after-deadline`. The service shows the saved hash,
and the buyer can check the same transfer again. An executed transfer
can settle on a later check. No second signature or broadcast is needed.

The default observer reads the amount from the native send itself
(`content.data[1].args[1]`). Canonical decimal text there is that many OS, and
`content.amount` must name the same amount, as OS text, as an OS number or as a
whole number of DEM. Two readable amounts that do not agree make the observation
`invalid`. A number in the send does not say whether it counts OS or DEM, so it
proves no payment: the observation is `unavailable` with code
`amount-unreadable`, the `payer` and the `payee`, as it is when either amount is
missing or malformed. Seller intake then answers `indeterminate` with reason
`demos-amount-unreadable`, or rejects the transfer when either account is not the
order's, and a later read of the same transfer is judged on its own. The seller
package keeps such a payment for its operator; see "Payments to check" in its
README.

The default observer does not require `gcr_edits`. On seller intake, the seller
did not sign the buyer's transaction, so the attestation relies on the node's
mempool admission re-deriving the edits from the body and refusing a mismatch
(see the table below). This is a dependency on node admission, rather than an
independent seller-side edit check.

Wallet recovery independently requires the observed nonce to be a safe
non-negative integer equal to the prepared nonce; missing, malformed,
negative-zero or conflicting values retain the wallet hold and leave both
service and fee accounting unchanged.

## Node behaviour this depends on

The mapping was verified against kynesyslabs/node
`stabilisation@61b8e75aa8db5e408c49e1c3a89db4d673f45578`, the commit node2
(`0.9.9 RC`) reports at `GET /version`, and against
`stabilisation@52e2e5698bd9785ddd709de33e4709d5dd7bc308`. The three storage-write
rows marked e6af8f40 were read at `e6af8f4023fa4e77f482503dae97f1ca00834bf9`,
which the seller's deployment check accepts next to 61b8e75:

| Behaviour | Source |
|---|---|
| `getTransactionStatus` returns `pending`, `included` or `unknown`. It checks the mempool first (`pending`), then returns `included` for a stored transaction row not found there, failed rows included. `failed` is reserved and never produced there; later nodes answer it, with the block, for a failed row. | `src/libs/blockchain/chainTypes.ts` (`TxStatus`), `src/libs/blockchain/chainTransactions.ts` (`getTransactionStatus`) |
| A failure of the node's own status lookup is answered `{result: 500, response: {error: "INTERNAL_ERROR"}}`, and demosdk hands back only `response`. The Demos adapter's write wait reads exactly that answer as no information for that poll, like a transport failure, so it still reads the row in the same poll and keeps polling to its deadline. Other `error` answers, such as `Missing or invalid 'hash' field` or `Unknown message`, still stop the write as `demos-write-unresolved`. | `src/libs/network/routines/nodecalls/getTransactionStatus.ts` at e6af8f4 |
| A transaction record's `status` is `confirmed`, `failed` or `pending`. | `src/utilities/constants.ts` (`TRANSACTION_STATUS`) |
| `content.nonce` is a pg `bigint` column and is served as a decimal string. `content.amount` is served as a number up to `Number.MAX_SAFE_INTEGER` and as a decimal string above it; the rail and the default observer accept both, beside the send's own amount as decimal text. | `src/model/entities/Transactions.ts`, `src/libs/blockchain/transaction.ts` (`fromEntityToWireNumber`) |
| `getTxByHash` for an unknown hash returns `{result: 400, response: "error"}` at 61b8e75 and `{result: 404, response: null}` at 52e2e569. The bounded record reader refuses either non-200 result as a failed read; the rail polls again. demosdk's `getTxByHash` hands back only `response`, so the Demos adapter's write wait sees `"error"` or `null`. It accepts only `null` as "no row yet": the 52e2e569 answer, and the one node2 gives in `test/substrate/fixtures/demos-node-replies/write-lifecycle/`. Against a build that answers `"error"`, as 61b8e75 did, it stops the write as `demos-write-unresolved` at its first poll, including a write that is still pending; it keeps the journal entry and resends nothing. | node2 read; `src/libs/network/handlers/transactionHandlers.ts` at 52e2e569 |
| A transaction whose `content.gcr_edits` are absent or empty is applied as a successful no-op, and a successfully applied transaction is recorded `confirmed`. Mempool admission of a received native transaction re-derives its edits from the body and refuses a mismatch; apply repeats that check only for a non-empty edit list. | `src/libs/blockchain/gcr/handleGCR.ts` (`applyTransaction`), `src/libs/consensus/v2/PoRBFT.ts`, `src/libs/blockchain/mempool.ts` (`receive`) at 61b8e75 |
| In production mode, a node that is not a staked validator answers `broadcastTx` with `{result: 400, response: {message}, extra: {error: "NOT_A_VALIDATOR"}}`. It answers before the transaction reaches its mempool or the transaction topic; there is no relay path. At 61b8e75 such a node relayed the transaction to validators. The storage-write classifier records this answer as `refused-not-validator`: nothing was submitted, and the seller needs a staked node's RPC. Payment evidence is not sent again after this answer; the seller's other storage writes are, as the same bytes, when they are due. | `src/libs/network/endpointExecution.ts` (`handleExecuteTransaction`), `src/libs/consensus/stakedSet.ts` (`isSelfStaked`) at e6af8f40 |
| A storage write `broadcastTx` taken into the node's mempool answers `{result: 200, response: null, extra: {confirmationBlock, lastBlockNumber, published, hash, disposition: "mempool"}}`; the 61b8e75 reply `Transaction relayed to validators` no longer exists. `response` may also hold the result of the transaction type's own handler. The classifier counts it as accepted only when the reply has exactly its four members, `result` is 200, `extra.disposition` is `"mempool"`, `extra.hash` equals the hash the SDK sent, no other hash in `response` or `extra` differs from it and no part reports a failure (an `error` member or `success: false`). The other members of `extra` don't decide. Any other answer stays unknown. The Demos adapter counts a broadcast answer as accepted under the same rule (`result` 200, no failure reported on the envelope, `response` or `extra`, `extra.hash` equal to the sent hash, `extra.disposition` `"mempool"`, and no other hash field differing from it); any other `result` 200 answer stays `broadcast-unknown`, keeping the write held without signing or sending again. Storage-write recovery then never sends payment evidence again; it sends the seller's other storage writes again, as the same bytes, only when they are due and the node clearly does not know them. | `src/libs/network/endpointExecution.ts` (`withDisposition`), `src/libs/network/txSubmission.ts` at e6af8f40 |
| `getTxByHash` for an unknown hash answers `{result: 404, response: null, extra: {reason: "not_found", checkedThroughBlock}}`, the head read before the search; a failed lookup answers `{result: 500, response: null, extra: {reason: "lookup_failed", error}}`. For a retry of the same signed bytes, storage-write recovery requires those two extra members on a 404 and a retained confirmation height. Each numbered search must reach 11 blocks beyond the higher of that height and the signed reference block, when present. The older 400 response with body `"error"` and an unnumbered unknown status can still permit a retry. A failed lookup proves nothing. On a build without a reported reference block rule, no search height proves that the write can never run. | `src/libs/network/handlers/transactionHandlers.ts` (`getTxByHash`), `src/libs/consensus/v2/routines/mempoolFilters.ts` (`filterMempoolByRefBlock`) at e6af8f40 |

The `testnet` snapshot at `ac8f45f02fc9c25082ce9b83595c2e3916b49c5a` has no
`getTransactionStatus` and records every included transaction as `confirmed`;
the rail does not support it. In the SDK source repository (these files are not
in the npm package), `test/fixtures/demos-node2-records.json` holds two records
read from node2 at 61b8e75, one `confirmed` and one `failed` with
`TX_NONCE_INVALID_LOW`, and `test/rails/payDemExecutedStatus.test.ts` runs the
execution observer on them. The saved 2026-10-18 build metadata also reports
`nodeVersion.dirty: true`. The reported commit identifies a reference for the
observed schemas; it does not reproduce the deployed source tree's unspecified
local changes. The fixture retains the complete observed version and
network-info envelopes. Exact source reproducibility requires a clean deployment
commit or a source-tree digest. Re-check this table and the read-only response
shapes before treating another deployment as compatible.

## Deviations from DACS-4 at `d45c0a29`

- **Success state.** §9.5.9 step 5 returns success when the transaction reaches
  the terminal `included` state. Current nodes report `included` for failed
  transactions, so the SDK additionally requires a `confirmed` record at that
  block. An implementation that follows the text literally reports a failed
  payment as settled. The Standard needs a revision that defines Demos
  `included` this way, and a vector that pairs an `included` status with a
  `failed` record. Standard PR #432 must merge before the SDK pin can move. The
  superseded 10-vector draft and its candidate runner are deferred. The
  alignment change must pin the merged revision and run every vector of the
  `pay-dem-execution-v0.1` and `settlement-finality-verification` sets at that
  revision, each identified by its `count` and `hash` there; it must not assume
  a count from an unmerged revision.
- **Indeterminate result class.** PC-4 requires every not-ok outcome to carry
  an `errorClass`, and §9.5.9 maps node or RPC unavailability to `substrate`.
  An indeterminate pay-dem result is `ok: false` with no `errorClass`. It is
  not terminal failure evidence and authorizes no replacement payment; the
  result keeps the transaction hash for recovery.

A bound terminal failed record maps to `permanent`, as §9.5.9's failure modes
require for a transaction that reaches terminal `failed` on-chain. The SDK takes
`failed` from the transaction record, also when the status index reports it,
and preserves `permanent` through the rail result and the durable outcome. The
proof is an authenticated node observation under the rail's existing trust
model; the bridge refuses a malformed or mismatched proof. Failure
evidence omits settlement finality. This does not release wallet reservations
automatically: a failed transaction can have fee effects that require separate
accounting.

## Liveness

Inside one status read, demosdk's transport retries a connection error
(`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT` or `ENOTFOUND`) or an HTTP 502–504 up
to four times; other errors are not retried. Before retry *n* it waits
250·2^(n−1) ms (250, 500, 1 000 and 2 000 ms), or, when the node sends
`Retry-After`, that wait capped at 8 seconds instead (demosdk 4.0.16 and 4.0.18
`_doPost`). So one transient error adds about 250 ms, and five fast failures,
such as a refused connection or a quick 502, end the read in about 3.75 seconds
with an error result, and the rail polls again. A read outlasts the 5 second
`statusRequestTimeoutMs` default when its waits and the requests' own time add
up to 5 seconds or more: for example all four backoffs plus slow requests, one
`Retry-After` of 5 seconds, two of 3 seconds, or one slow response. The read
then counts as stalled, and the settlement is indeterminate and held. This
delays settlement and never causes a second broadcast.

Record requests have no transport retries: one connection error or HTTP 503
fails that read immediately. The rail can poll again after
`inclusionPollIntervalMs` within the remaining `transactionRecordTimeoutMs`
budget. The bounded reader caps each response at 64 KiB and aborts at its
request deadline.
