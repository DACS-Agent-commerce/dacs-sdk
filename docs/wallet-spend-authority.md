# Wallet-wide spend authority

`createWalletSpendAuthorityV1()` is the funded-agent boundary shared by every
process and payment rail that can use one wallet on one chain. It complements
the settlement idempotency store:

- settlement idempotency prevents one DACS payment phase from being submitted
  twice;
- wallet authority prevents different phases, jobs, rails, or processes from
  collectively exceeding the operator's policy or racing one wallet lane.

An unattended coordinator must use both. A raw rail constructor remains a
low-level/manual primitive and does not grant production automation authority.

## Policy

The immutable policy binds a policy id, wallet, authenticated chain identity,
maximum concurrent effects, retained-record capacity, and one or more base-unit
asset policies. Each asset policy sets:

- per-order and network-fee ceilings;
- a minimum wallet reserve;
- rolling amount and transaction-rate limits;
- lifetime cumulative and per-counterparty limits; and
- an optional authenticated operator-approval threshold.

The wallet is a 20-byte (EVM) or 32-byte (Demos) hex address, with or without
the `0x` prefix and in any letter case. The authority stores and hashes it as
`0x` and lowercase hex, so every spelling of one wallet shares one lineage, one
budget and one policy hash, and `canonicalWalletSpendWalletV1()` returns that
form. A policy naming anything else is refused when the authority is created.
A reservation keeps the spelling it was reserved under.

Service amounts are exact: `expectedAmount` and `maximumAmount` must match.
Network fees retain both an estimate and a hard ceiling. Mixed-asset EVM
payments use one service debit for the token and one network-fee debit for the
native gas asset; unlike units are never silently converted or added together.
Every reservation also carries the exact agreement, authenticated rail
definition, and settlement-binding hashes; the combined fence rejects a permit
from a different payment phase even if its wallet and amount happen to match.

## Effect lifecycle

```text
reserve worst-case debit durably
  -> mark effect-pending
  -> assert settlement + wallet generations beside irreversible work
  -> authenticate chain finality and actual debit
  -> record actual debit durably
```

Use `combineWalletSpendEffectFenceV1()` when an existing rail already receives
a settlement-generation fence. `executeWalletSpendEffectV1()` implements the
reserve/begin/execute/account sequence for adapters whose finality result can be
projected into an authenticated debit observation.

For the x402 buyer track, `bindAuthorizationValidBefore` supplies the hold's
expiry in Unix seconds from chain time. Preparation reserves the hold before
signing and signs with that value. An authority without this hook denies the
request with `authorization-window-unsupported` before taking a hold. A refusal
raised after the hold is reported as retryable, never as operator action, so a
later attempt can release a hold whose signed input was never stored. That
release needs the hold to be unbegun with its lease expired, and the SDK's x402
recovery authenticator accepts its evidence only while the x402 settlement store
has no record for the payment. The hold uses `x402BuyerUnsignedIntentHash()` to bind the selected
terms before signing; the stored settlement intent still binds the signed bytes.
A retry with stored input and no carried permit reconciles without sending.

`balance-unavailable` means the authority could not read the balance, and
`concurrency-limit` means that other purchases hold the wallet. Both can pass
without an operator. With the SDK's own DEM rail the buyer track asks for the
hold before it stores or signs the payment. When it is denied for one of these
two reasons, nothing is stored, signed or held, and the purchase asks again until
its order's deadline. With a custom DEM rail the track looks for both before it
stores the payment, waits the same way, and asks for the hold before it signs. If
the hold is then denied, for whatever reason, that purchase stops for an operator
with nothing signed. The x402 buyer track waits for `balance-unavailable` only:
`concurrency-limit` ends its purchase, with nothing signed. Every other denied
reason, including a balance that was read and is too low, ends the purchase on
both tracks with nothing signed.

If a process fails after `beginEffect()`, the reservation remains charged at its
worst case. Lease expiry does not release it or authorize another effect.
`authority.reconcile()` releases it only after the injected rail authenticator
accepts an exact finalized settlement or authoritative absence proof. For an
absence it passes the authenticator the stored hold's generation and expiry, and
the release applies only while both are still the stored ones. A DEM order that
never took a hold has neither, so the authenticator gets no hold; that order can
only end `unpaid`, and only while it still has no hold.

## The hold of a DEM payment

With the SDK's own rail the buyer reserves the authorised maximum before it
stores the payment input. The buyer then claims execution in its database.
The rail checks the worker's fence and claims the signature on the wallet
reservation. Once the signature is claimed, a second buyer database cannot
retake this reservation.

Before the buyer saves the signed hash and nonce, the wallet records that the
checkpoint may exist. The buyer never saves the signed transfer itself. It
checks any planned nonce and calls `beginEffect()` before giving the transfer
to the node for confirmation. The broadcast has its own fence check.

**A late worker cannot send.** The wallet checks the owner, generation, stage
and lease in the transaction that records the start of sending. The preparation
steps check the same permit. A new hold has a new generation.

**A hold that never began can end.** After lease expiry, a buyer can claim
`not-invoked` with evidence from `payDemUnbegunHoldEvidenceHash()`. The
evidence binds the reservation id and the reason for release. A worker can
retake a reservation released for `retake` under a new generation until a
signature is claimed. Release for `unpaid` ends it for good, also after the
transfer was signed and saved: the node gets nothing before `beginEffect()`,
and a released hold cannot begin. A live lease, a start of sending or a failed
read prevents release. An authority using the buyer database does not release
for `retake` when a checkpoint is saved.

**An order without a hold can end too.** For a DEM order that never took a hold,
the authority stores the `unpaid` end as a released record, so no worker can
take a hold for it later. The record holds no money and no place among the
concurrent effects. It counts against `maximumRetainedReservations`, as every
reservation does. When that limit is reached the authority refuses the end, and
the order stays open.

The limit covers every order of the wallet's life, paid or not, because no record
is removed. A generated agent allows 10,000
(`DACS_WALLET_MAX_RETAINED_RESERVATIONS`). At the limit a new order stops with
`wallet-spend-retention-limit`, with nothing held, stored or signed.

**The stored hold says how far signing got.** Its `demPreparation` is
`unsigned` from the write that creates it, then `signing`, then `checkpoint`.
A stored DEM hold without that field does not say whether its payment was
signed. The authority does not release it, let it be taken again, prepare it
for signing or begin it, and it does not add the field. An open one counts
against the limits and ends only when its payment is found. One that is
already stored as released is answered as held.

Finish open DEM purchases before you update from a build that did not store the
field, and update every process that opens the same wallet state together.
Update a remote wallet service before its buyers. With the SDK's own rail the
buyer asks the service for the preparation step before it takes a hold. If the
service does not have that step, the purchase stops with
`wallet-spend-authority-update-required`, with nothing held, stored or signed.
Update the service, then start a new purchase.
A service that has the step but does not store the `unpaid` end takes payments in
time, but no order can end unpaid until it is updated: each stays open, and one
that stopped after signing keeps its hold.

**The deadline comes from the signed Agreement.** The buyer uses SQLite time
in milliseconds. It remembers a passed deadline in its database even if the
clock moves back. A forward jump can end the wait early. It cannot grant a
late worker permission to send.

- A waiting order ends with `pay-dem-deadline-passed-unpaid` once the
  deadline has passed and its wallet has stored that end, also when the order
  never took a hold.
- If a worker stops after storing the payment but before claiming execution,
  the next worker waits for the lease, takes a new hold and pays.
- If a worker stops after claiming execution but before sending began, the
  buyer keeps checking without signing again, also when the signed transfer
  was saved. The order can end unpaid once the deadline and lease have passed
  and the authority confirms release. An unclear answer leaves it open.
- Once sending begins, the SDK requires proof of execution to settle the
  hold, also when the worker stopped before the node got the transfer.
  Nothing releases such a hold by itself. See
  [When a payment is never found](#when-a-payment-is-never-found).

### When a payment is never found

A hold whose sending began stays until its payment is found, and the SDK has no
command that ends it. An operator can do this:

1. Keep the buyer's data directory and the authority's data directory. Do not
   edit the hold, restore an older copy or start a new lineage for this wallet.
2. Look up the transaction hash the buyer shows, on more than one node if you
   can. "Not found" and a used account nonce do not prove that the payment can
   no longer execute.
3. If the payment is found, run the buyer again: it settles the hold.
4. If it is not found, use another wallet, with its own key, policy and data
   directories, for new purchases. Leave the held wallet as it is and look
   again later. Do not buy the same order again.

### A payment still unconfirmed after its deadline

When sending began, or the wallet cannot confirm that it never began, and a
check of the saved transfer remains indeterminate past the signed deadline, the
SDK buyer reports `pay-dem-unconfirmed-after-deadline`. This includes a
transfer the node cannot find and one without a readable nonce. The payment
stays open and the wallet stays held. A later check can still settle the
payment on proof of execution.

The buyer service's `getOrderStatus(jobId)` includes `unconfirmedPayment`
with `code`, `txHash` and this `message`:

> Your payment was sent but can't be confirmed yet. Don't pay again. Your wallet stays locked. Check again with this transaction hash.

A host using the coordinator directly can read the same fields with
`loadDacsPayDemUnconfirmedPaymentV1(database, orderStatus)`. The hash
comes from the saved checkpoint. Checking again sends no payment.

## Durable stores

`createFsWalletSpendStateStoreV1()` is a host-local reference/manual store. It
is not the funded generated-agent authority and must not be treated as
rollback-resistant across actor backup/restore. It:

- serializes independent processes with crash-recoverable locks;
- publishes state through fsync and atomic rename;
- requires private, process-owned `0700` directories and `0600` files;
- authenticates state and initialization markers with a separately supplied
  HMAC key; and
- treats missing state after initialization as corruption, never a fresh
  budget.

Filesystem and custom stores that do not explicitly implement a lineage
selector use the wallet/chain/policy-id scope, with the wallet written in its
canonical form (`0x` followed by lowercase hex), so every spelling of one
wallet addresses the same journal. A journal that an earlier SDK wrote under
another spelling of the wallet (without `0x`, in uppercase, or with a label)
is not found under that scope. The PostgreSQL store explicitly
selects canonical wallet+chain lineage. Moving an existing journal to
PostgreSQL requires the authenticated operator-only legacy import described in
`wallet-budget-authority-design.md`; creating an empty lineage is not migration.

Current writers publish a fully written `0600` file at the canonical lock path
with an exclusive hard link. This is intentionally incompatible in a
fail-closed direction with the earlier directory-lock algorithm: an old writer
cannot create, inspect, or reclaim through the file, and a current writer will
not move or delete a legacy lock directory or `.lock.reclaim.*` quarantine.
Upgrading a directory that contains either legacy coordination form therefore
requires all old writers to be stopped and the abandoned coordination artifact
to be inspected and removed by the operator before current writers start. Do
not run the old and current lock algorithms concurrently.

The integrity key must be loaded from the host secret provider and must not be
stored inside the state directory. Multi-host wallets need a transactional
shared implementation of `WalletSpendStateStore`; host-local filesystem locks
must not be placed on a network filesystem.
If a custom store exposes the asynchronous authoritative `serverNow()` clock,
its `transact()` callback must also receive a timestamp sampled after acquiring
serialization. The authority fails closed when that timestamp is missing;
sampling the clock before a transaction wait can authorize an expired permit.

## Minimal integration shape

```ts
const store = await createFsWalletSpendStateStoreV1({
  dir: walletPolicyDirectory,
  integrityKey: walletPolicyIntegrityKey,
});

const authority = createWalletSpendAuthorityV1(policy, {
  store,
  readBalance: authenticatedBalanceReader,
  authenticateRecovery: railFinalityAndAbsenceVerifier,
  verifyOperatorApproval: operatorApprovalVerifier,
});

const outcome = await executeWalletSpendEffectV1({
  authority,
  reservation,
  effect: (walletFence) => fundedRail(combineWalletSpendEffectFenceV1(
    settlementFence,
    walletFence,
  )),
  settlement: authenticatedDebitFromRailResult,
});
```

Generated funded buyers instead use the remote authority client described in
`wallet-budget-authority-design.md`. They hold only an endpoint and role-scoped
token plus operator-controlled authority-id, epoch and witness-public-key pins.
They speak only remote protocol V2 and do not fall back to V1 or this filesystem
store. The production service owns PostgreSQL access, stable wallet/chain lineage,
provisioning, migration, authenticated balances/recovery and transitions; every
authorization and status read is fenced by the independently rollback-resistant
continuity witness. The testnet-only file-backed service in
`@kynesyslabs/dacs-node` is not that service: its witness and state share one
directory, it uses no PostgreSQL, and it does not detect a restored old copy.
See [Run the testnet service](#run-the-testnet-service). The included in-memory
witness is deterministic test/reference code only and is not production
topology, durability or failover evidence.

## Run the testnet service

For testnets only, `@kynesyslabs/dacs-node` includes a file-backed authority
service that a generated buyer project runs on a loopback address. It serves
each rail the project uses in its own lane, with its own policy file, data
directory and lineage: the x402 policy on Base Sepolia (`eip155:84532`) and the
`pay-dem` policy on the Demos testnet (`demos`). It starts the DEM lane only
when the Demos node's identity is the approved Demos testnet. It is not the
production authority: its witness and state share one directory, it uses no
PostgreSQL, and it does not detect a restored old copy. Run each step as the
runtime user that owns the secret files:

1. Create two private files outside the project, mode 0600: a bearer token of at
   least 32 characters and a witness seed of 64 hexadecimal characters.
2. Fill in the settings below for the project's rails, with a new epoch,
   `DACS_WALLET_AUTHORITY_ALLOW_INSECURE_LOOPBACK=1`, and a new data directory
   for each lane, outside the role data directories and apart from each other.
3. Run `npm run dacs:authority -- --print-witness-public-key` and put the
   printed key in `DACS_WALLET_AUTHORITY_WITNESS_PUBLIC_KEY`.
4. Run `npm run dacs:authority:policy`, which writes the buyer's own policy for
   each of its rails as canonical JSON, then `npm run dacs:authority`.
5. Start the roles and run `npm run dacs:doctor -- --phase post-start --for buy`
   (`--rail x402` or `--rail pay-dem` in a dual-rail project). Buy on a rail
   only when its `x402.service-limit` or `pay-dem.service-limit` check passes:
   a buyer whose pins differ from the service cannot pay, and an x402 purchase
   refuses the answer only after the service has recorded a hold.
6. A changed wallet limit, wallet or rail asset changes the policy: write it
   again and start a new lineage (a new data directory and epoch), whose spend
   totals start from zero. Both lanes share one epoch, so in a dual-rail project
   a new lineage needs new data directories for both. With Docker, restart the
   buyer too.
7. The x402 lane counts a payment only when the chain shows the purchase's
   authorization nonce used in a final transaction that moves exactly the
   agreed amount to the agreed payee. Holds for one job phase on different
   rails share that nonce, so a payment counts for one of them only: a new
   settlement of a hold is refused while another rail's hold for the same job
   phase is held or settled. A retry of the hold that already settled is not
   refused; it is answered `existing` from its record.
   When it records a hold, it sets the
   authorization's `validBefore` from the chain's time, at most 24 hours later;
   the generated buyer asks for 120 seconds. An interrupted purchase keeps its
   hold until a block 64 blocks deep (about two minutes) shows the
   authorization cancelled, or has a time past that `validBefore` with the
   authorization unused, and the 5-minute hold lease has ended; the buyer's
   next request then releases it. The buyer's declared finality cannot lower
   that depth, so a short reorg cannot undo a release. A hold that declares a
   finality deeper than 4,096 blocks is refused before it is recorded.
   The DEM lane counts a payment only when the chain shows that transfer
   executed from the policy wallet to the agreed payee for the exact amount,
   with the fee the chain record shows, and it keeps one claim per transfer in
   its data directory's `transfers/` folder, so a transfer settles one hold even
   across restarts. Once sending began, only a payment found this way ends a DEM
   hold. See [The hold of a DEM payment](#the-hold-of-a-dem-payment).
   At reserve the lane records the wallet's next account nonce, and the
   buyer refuses to give the node a payment for that hold signed with any other
   nonce. If a DEM
   payment may have been sent and is not found, the buyer's Demos wallet stays
   locked until the payment is found. That includes a payment whose confirmation
   failed, was refused or timed out, although it was never broadcast. It can take
   a long time. Do not start
   another purchase from this wallet, and do not start a new lineage while it is
   locked. Nothing is sent again. Never reuse an epoch.
8. In a dual-rail project one service on one address serves both lanes, because
   the buyer uses one authority connection for both rails. The lanes share the
   token, id, epoch and witness key.

| Setting | Lane | Meaning |
|---|---|---|
| `DACS_WALLET_AUTHORITY_URL` | common | `http://127.0.0.1:<port>/` the service listens on and the buyer calls |
| `DACS_BUYER_WALLET_AUTHORITY_TOKEN_FILE` | common | private file holding the buyer's bearer token |
| `DACS_WALLET_AUTHORITY_ID` | common | the authority id both sides pin |
| `DACS_WALLET_AUTHORITY_EPOCH` | common | the lineage epoch; new for every new data directory |
| `DACS_WALLET_AUTHORITY_WITNESS_PUBLIC_KEY` | common | the witness key printed in step 3 |
| `DACS_WALLET_AUTHORITY_WITNESS_SEED_FILE` | common | private file holding the witness seed |
| `DACS_WALLET_AUTHORITY_DATA_DIRECTORY` | x402 | the x402 lane's state and witness directory |
| `DACS_WALLET_AUTHORITY_POLICY_FILE` | x402 | the x402 policy written in step 4 |
| `DACS_EVM_RPC_URL` | x402 | the Base Sepolia RPC the lane reads balances and payments from |
| `DACS_X402_AUTHORIZATION_SEARCH_FROM_BLOCK` | x402 | the first block searched for this wallet's authorizations |
| `DACS_PAY_DEM_WALLET_AUTHORITY_DATA_DIRECTORY` | DEM | the DEM lane's state and witness directory |
| `DACS_PAY_DEM_WALLET_AUTHORITY_POLICY_FILE` | DEM | the DEM policy written in step 4 |
| `DACS_DEMOS_RPC_URL` | DEM | the `https` Demos node the lane reads balances and transfers from |

A start refusal exits with one named code and serves nothing. The likely ones:

- `wallet-spend-testnet-authority-setting-missing`: the named setting is empty.
- `wallet-spend-testnet-authority-network-missing`: neither lane's data
  directory or policy file is set.
- `wallet-spend-testnet-authority-network-refused`: the x402 policy is not for
  `eip155:84532`, or the DEM policy is not for `demos`.
- `wallet-spend-testnet-authority-demos-network-mismatch`: the Demos node's
  identity is not the approved Demos testnet.
- `wallet-spend-testnet-authority-demos-node-unavailable`: the Demos node did
  not answer the identity check.
- `wallet-spend-testnet-authority-demos-rpc-url-refused`: `DACS_DEMOS_RPC_URL`
  is not an address the service accepts, or carries a user or password.
- `wallet-spend-testnet-authority-witness-key-mismatch`: the seed does not
  match the pinned witness key.
- `wallet-spend-testnet-authority-listen-failed`: the port is taken.
- `wallet-spend-continuity-policy-mismatch`: the policy changed over an existing
  data directory; start a new lineage (step 6).
- `wallet-spend-file-witness-record-damaged`: a witness record is damaged.
- `wallet-spend-testnet-authority-token-invalid` or
  `wallet-spend-testnet-authority-witness-seed-invalid`: the file is missing,
  malformed or unsafe, often owned by another user (`secret-file-owner-mismatch`).

While running, the service prints a `hold-needs-operator` line on stderr, with
a `wallet-spend-chain-` code for the x402 lane or a `wallet-spend-dem-` code for
the DEM lane. In each case the hold stays.

- `wallet-spend-chain-nonce-used-unmatched`: the chain shows a hold's nonce
  used in a transaction that does not pay the agreed amount to the agreed
  payee. That nonce paid for something else, and the wallet key should be
  treated as in use elsewhere.
- `wallet-spend-dem-held-until-payment-found`: the service was asked to release
  a DEM hold whose sending began, to let one be taken again whose payment may be
  signed, or without the evidence of a hold that never began. It stays. Once
  sending began, only finding its payment ends it.
- `wallet-spend-dem-transfer-mismatch`: the transfer the buyer named does not
  move the hold's amount from the policy wallet to the hold's payee, or does
  not carry the hold's recorded nonce.
- `wallet-spend-dem-evidence-reused`: the transfer the buyer named is already
  counted for another hold.

The buyer reports these codes while a DEM payment is not found. Nothing is sent
again in any of them, and no other purchase should start from this wallet:

- `pay-dem-transfer-not-confirmed`: the node was given the signed transfer to
  confirm, and the confirmation failed, was refused or was not usable. Nothing was
  broadcast. The hold stays and the buyer looks for the transfer.
- `pay-dem-prepared-transfer-pending`: the node does not show the transfer as
  executed. The hold stays and the buyer keeps looking for the transfer.
  After the deadline the SDK buyer reports `pay-dem-unconfirmed-after-deadline`
  for this open payment.
- `pay-dem-prepared-transfer-invalid`: the node shows the transfer as failed or
  with other facts. The hold stays and the purchase stops for an operator.
- `pay-dem-absence-not-accepted`: the host's own `reconcile` answered that there
  was no transfer. That answer is not accepted. The hold stays and the buyer
  asks again later.
- `pay-dem-earlier-transfer-unresolved`: an earlier transfer of this purchase was
  set aside without being found. The purchase stops for an operator.

A `pay-dem` hold that was released is taken again only when it was ended for
`retake`. Otherwise a new reservation for the same payment is refused with
`wallet-spend-released`, or with `wallet-spend-reconciliation-required` when the
stored hold does not say whether its payment was signed. While a DEM
transfer or a record write of a wallet was saved for the node and is not found, or
a DEM transfer is recorded as failed, each later Demos write of that wallet fails
with `demos-write-unresolved` and is not sent. A saved entry without a transaction
hash cannot be looked up: the message names its nonce, and an operator must check
that nonce on the chain.
