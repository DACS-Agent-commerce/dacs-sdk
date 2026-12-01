# Rail integration guide

This guide is for a developer adding a DACS payment rail to this SDK. A rail is the code that moves value for one authenticated `RailDefinition` and returns a `SettleResult` on the session `settle` seam. Registration, the idempotency journal, the wallet spend policy, and the offline tests below are part of that implementation. A constructor that can sign is only the manual primitive.

The citations are `file:line` locations on `main` at `68e9505f7b24a7146b01844fec40edb53ef49fd9`. Re-check them when the cited functions move.

## Why the money path fails closed

The session treats settlement as an injected rail and skips a second payment only when evidence is already anchored. The window between a payment and that anchor belongs to the rail, which receives `jobId` so it can dedupe there (`src/agent/runSessionCore.ts:100-116`). A `SessionStore` intent still cannot prove what happened if the process dies after `settle` moved value and before the outcome checkpoint. When the store is wired, `resumeSettlement` must use the durable rail journal. The two stores are complementary (`src/agent/runSessionCore.ts:272-280`, `src/agent/runSessionCore.ts:291-318`).

The rail-local journal records a terms hash, grants one expiring generation, and fences both the effect and the outcome write. An expired attempt is reconciled by one recovery owner. Authoritative absence authorizes a replacement only when the rail also proves the old effect terminal or enforces one deterministic external effect identity. Otherwise recovery stops for an operator (`src/rails/idempotency.ts:13-28`).

The in-memory log is process-local. Cross-process recovery needs a durable `SettlementLog` whose every transition is a compare-and-set. That adapter must also bind the enclosing agreement. The rail-local contract does not carry `agreementHash` and is a foundation for that binding, which the session and the wallet reservation already record (`src/rails/idempotency.ts:24-28`, `src/agent/runSessionCore.ts:2080-2106`, `src/rails/walletSpendAuthority.ts:51-62`).

## SettleResult and VerifyResult

These are different artifacts. A rail returns a `SettleResult`. A DACS-2 method returns a signed `VerifyResult`. Payment success does not mint a verification pass, and a verification pass does not prove that value moved.

### What the session hands the rail

`SettleRequest` names the rail, the payment phase, the amount, the agreement asset, the seller claim (`payee`), the runtime destination (`expectedPayee`), the job, and an optional phase index (`src/agent/runSessionCore.ts:124-154`).

`expectedPayee` is a different namespace from the seller claim. The rail pays that destination and returns the same identifier as `SettleResult.payee` (`src/agent/runSessionCore.ts:132-138`). The idempotency key is `(railId, jobId, phaseIndex)`. An omitted phase index is `0` (`src/agent/runSessionCore.ts:141-146`). `priorAttempts` is only for `resumeSettlement`: a fresh process reconciles every ambiguous attempt before a replacement submission (`src/agent/runSessionCore.ts:147-153`, `src/agent/runSessionCore.ts:296-302`).

### What a returned SettleResult must survive

`SettleResult` carries `ok`, transaction and chain identity, payer, payee, and optional finality, block height, tx-ref kind, current `txRef`, observation time, native fee fields, a bound terminal-failure proof, and a raw x402 receipt (`src/agent/runSessionCore.ts:162-200`). `errorClass: "permanent"` is permanent only with a bound terminal-failure proof, and it never permits rebroadcast (`src/agent/runSessionCore.ts:164-166`).

The session snapshots the callback as canonical JSON and rejects extra keys, a non-boolean `ok`, a missing or padded identity string, a successful result with an empty `txHash`, a non-integer fee, and a negative block number (`src/agent/runSessionCore.ts:945-1012`). Finality is accepted only on success and only for a closed model (`src/agent/runSessionCore.ts:1013-1020`, `src/agent/runSessionCore.ts:620-628`, `src/artifacts/types.ts:706-713`). A current `txRef` requires success, finality, and `finalityObservedAt` (`src/agent/runSessionCore.ts:1022-1037`). An `evm-event` or `x402-event` also requires positive `block-depth` finality, and its `txHash` / `chainId` must be the `0x`-prefixed hash and `eip155:` chain of that ref (`src/agent/runSessionCore.ts:1039-1059`).

After the shape check, the payee must equal `expectedPayee`. `errorClass` or `failureProof` is admitted only for a `pay-dem` / `DEM` result that `hasDefinitiveDemosFailure` binds to the payment amount and rail (`src/agent/runSessionCore.ts:2126-2140`). A durable success is `ok` together with a non-empty trimmed hash (`src/agent/runSessionCore.ts:2143-2148`). Any other rail reports an ambiguous outcome by throwing, or by returning a non-definitive result that leaves the journal intent in place. It does not invent `errorClass: "permanent"`.

The idempotency store applies the same binding again before it will retain a result: `chainId`, `payer`, and `payee` match the journal binding; a failure carries no finality; a success carries a non-empty hash and the exact retained finality model and depth (`src/rails/idempotency.ts:323-359`). A `not-invoked` disposition cannot claim success or a transaction hash (`src/rails/idempotency.ts:489-516`).

### VerifyResult stays an authority artifact

`VerificationDecision` is `pass`, `fail`, `indeterminate`, or `error`. `indeterminate` means the method could not conclude, and `error` means the check itself failed. Both are distinct from `fail`, and `indeterminate` is not a pass (`src/artifacts/types.ts:347-351`). A current `VerifyResult` is the signed per-method record: version, scheme, identifier, recipe version, method, decision, reason, attestation, times, and signature (`src/artifacts/types.ts:369-384`). `isVerifyResult` accepts only that exact wire shape (`src/artifacts/validators.ts:1039-1076`). Rails under `src/rails/` do not construct one. The session accepts an optional vet producer (`src/agent/runSessionCore.ts:320-324`). `vetCore` signs and anchors the `VerifyResult`, and it does not synthesise a `VerifyResultRef` before that anchor callback succeeds (`src/agent/vetCore.ts:3042-3047`).

Settlement evidence uses the same four-valued ladder. A definite violation is `fail`, a resolved but malformed key is `error`, an unresolvable signer is `indeterminate`, and an all-clear record is `pass`. The worst result wins, ordered error, then indeterminate, then fail, then pass (`src/agent/verifySettlementEvidence.ts:30-48`). When the caller supplies the handler envelope, `ok: true` carries no `errorClass`, and `ok: false` carries one (`src/agent/verifySettlementEvidence.ts:126-136`). The pinned rail's phase handler must match its `railType` (`src/agent/verifySettlementEvidence.ts:91-117`, `src/agent/verifySettlementEvidence.ts:198-207`). An out-of-set finality model is rejected even if a `settlementFinality` field is present (`src/agent/verifySettlementEvidence.ts:226-241`).

A rail that needs a new phase family keeps `PHASE_RAIL_TYPE`, `RailType`, and the registry phase map on the same pair. A structural object that merely looks like a `VerifyResult` or a `RailDefinition` has no authority.

## Idempotency journal and lost acknowledgements

Build the key with `settlementKey(railId, jobId, phaseIndex)`. The job id is colon-free NFC, and the phase index is a non-negative safe integer (`src/rails/idempotency.ts:640-650`). Hash the full `SettlementBinding` before the effect. The hash covers rail, job, phase, both assets, payer, payee, network, finality, and any external effect identity or resource (`src/rails/idempotency.ts:33-59`, `src/rails/idempotency.ts:260-310`). Changed commercial terms on the same key are a conflict (`test/rails/idempotency.test.ts:309`).

`SettlementIdempotencyStore.once` is the write-ahead protocol (`src/rails/idempotency.ts:200-213`):

1. Claim one generation for that binding hash.
2. Return the retained outcome when one exists.
3. Refuse a lease that is still current. That refusal is the double-pay stop (`src/rails/idempotency.ts:889-896`).
4. On an expired unresolved attempt, reconcile if a reconciler exists. With no reconciler, refuse resubmission (`src/rails/idempotency.ts:962-967`).
5. Assert the effect fence immediately before the irreversible call (`src/rails/idempotency.ts:1031-1034`). Reference rails assert that same fence again beside the wallet call (`src/rails/evmErc20.ts:81-88`).
6. Persist a definitive result: success with a non-empty hash, or a definitive native DEM failure (`src/rails/idempotency.ts:653-659`, `src/rails/idempotency.ts:1041`).
7. Release the attempt only for an explicit `{ disposition: "not-invoked" }` whose result is unsuccessful and has an empty hash (`src/rails/idempotency.ts:79-87`, `src/rails/idempotency.ts:507-510`, `src/rails/idempotency.ts:1042-1054`).

A lost acknowledgement is the case where submit moves value and then throws before `putOutcome`. The intent survives. The next process, seeing that intent and no reconciler, fails closed and does not send a second transfer (`test/rails/idempotency.test.ts:128-149`, `src/rails/idempotency.ts:964-966`). A reconciler that returns the landed `SettleResult` adopts it (`test/rails/idempotency.test.ts:152-171`). A reconciler that returns `null` has proved absence and still cannot revoke a prior external effect (`src/rails/idempotency.ts:139-142`, `src/rails/idempotency.ts:984-988`, `test/rails/idempotency.test.ts:174`). Replacement requires a `SettlementReplayAuthorization` whose binding hash and effect identity match the retained terms, whose protection is `deterministic-external-idempotency` or `prior-effect-terminal`, and whose `assertReplaySafe` accepts the current fence (`src/rails/idempotency.ts:178-188`).

The direct ERC-20 bridge is the reference shape. It rejects a destination mismatch before transfer, freezes the binding, and submits through `store.once` (`src/rails/evmErc20.ts:243-305`). The default store is in-process. Cross-process safety is an injected durable log. This rail has neither a terminal-effect proof nor a deterministic external identity for a replacement, so absence stays an operator-action state (`src/rails/evmErc20.ts:243-253`). The same default closes a same-process retry to one transfer (`test/rails/idempotency.test.ts:704`).

Lease expiry at the fence fails closed before sending (`test/rails/idempotency.test.ts:577`). An effect that finishes after its lease expires cannot publish a successful outcome (`test/rails/idempotency.test.ts:592`). A cached outcome whose network, parties, or finality differ from the retained binding is rejected (`test/rails/idempotency.test.ts:419`).

## Spend policy and chain pinning

Unattended use stacks two fences: one settlement generation, and one wallet-wide reservation. A raw rail constructor remains available for an explicit manual call (`src/rails/walletSpendAuthority.ts:1078-1082`, `docs/wallet-spend-authority.md:1-13`).

### Chain pin, from registry to RPC

Dispatch accepts only a definition `resolveRail` authenticated. A caller-built object with the same fields is refused (`src/registry/dispatch.ts:598-606`, `src/registry/resolve.ts:252-267`). The request rail and phase are captured once and must equal the authenticated definition (`src/registry/dispatch.ts:101-130`). A configured payment network that differs from the authenticated rail network is refused; an omitted network becomes that authenticated network (`src/registry/dispatch.ts:547-557`). `disabled` and `failed` availability never settle. Every other non-`live` value needs a trusted local preflight, and `mocked` is refused in production (`src/registry/dispatch.ts:133-180`). An implemented `railType` with an incompatible asset or network is refused before a client is constructed (`src/registry/dispatch.ts:643-650`, `src/registry/dispatch.ts:718-725`, `src/registry/dispatch.ts:755-763`). Any other type, including a closed type this SDK has not wired, throws (`src/registry/dispatch.ts:835-838`).

The ERC-20 core parses `eip155:<id>`, reads `getChainId()`, and throws before `transfer` when they differ (`src/rails/evmErc20.ts:74-83`). The x402 finality context does the same against the negotiated chain (`src/rails/x402.ts:866-872`). The x402 terms guard also requires the offered network, recipient, base-unit amount, and asset to match the agreement (`src/rails/x402.ts:183-195`). Contradictory authenticated finality data is not retried as a visibility race (`src/rails/evmTransferFinality.ts:163-177`). The offline exemplar rejects a wrong-chain RPC before any transfer (`test/rails/evmErc20.test.ts:145-158`).

### One wallet, one chain, exact debits

`WalletSpendPolicyV1` binds one policy id, one wallet, and one `chainId`, plus concurrency and retention ceilings and per-asset limits (`src/rails/walletSpendAuthority.ts:28-40`). A reservation whose wallet or `chainId` differs from that policy is rejected (`src/rails/walletSpendAuthority.ts:543-558`). Each reservation also binds the agreement hash, the settlement-binding hash, the rail id, and the rail-definition hash (`src/rails/walletSpendAuthority.ts:51-67`). A debit asset outside the policy is rejected (`src/rails/walletSpendAuthority.ts:592-594`). A service debit is exact: `expectedAmount` equals `maximumAmount` and is positive (`src/rails/walletSpendAuthority.ts:45-48`, `src/rails/walletSpendAuthority.ts:598-600`).

`executeWalletSpendEffectV1` reserves, calls `beginEffect`, asserts the permit, runs the rail, and accounts only an authenticated observation. An exception after `beginEffect` leaves durable ambiguity. The helper does not guess that payment was absent (`src/rails/walletSpendAuthority.ts:321-335`, `src/rails/walletSpendAuthority.ts:1777-1829`). `authenticateRecovery` is the rail's proof of final debit or authoritative absence. A caller saying the effect is absent does not release the reservation (`src/rails/walletSpendAuthority.ts:180-188`). An expired pre-effect lease cannot act and cannot silently free budget (`test/rails/walletSpendAuthority.test.ts:377`). Ambiguity stays charged until rail-authenticated absence is accepted, and a live lease still blocks that release (`test/rails/walletSpendAuthority.test.ts:606-621`).

`combineWalletSpendEffectFenceV1` checks both generations at the irreversible boundary and refuses a wallet permit whose settlement-binding hash differs from the active settlement generation (`src/rails/walletSpendAuthority.ts:337-391`, `test/rails/walletSpendAuthority.test.ts:721`). A lineage selector that keys only wallet and chain keeps a renamed policy on the same journal (`test/rails/walletSpendAuthority.test.ts:328`).

## Register the rail

The steward signature is the trust root. A published version is never mutated, only superseded (`src/registry/types.ts:1-8`). The closed availability set is `live`, `operator_gated`, `closed_data`, `bilateral`, `mocked`, `disabled`, and `failed` (`src/registry/types.ts:18-31`). The closed `RailType` set is `evm-erc20`, `solana-spl`, `cross-chain-htlc`, `cross-chain-liquidity-tank`, `ap2`, `x402`, and `demos-native` (`src/registry/types.ts:33-41`). The wire validator repeats that set and pairs each type with one phase handler (`src/registry/resolve.ts:645-663`, `src/registry/resolve.ts:859-906`):

| `railType` | `phaseHandler` |
| --- | --- |
| `evm-erc20` | `pay-evm-erc20` |
| `solana-spl` | `pay-solana-spl` |
| `cross-chain-htlc` | `pay-cross-chain-htlc` |
| `cross-chain-liquidity-tank` | `pay-cross-chain-liquidity-tank` |
| `ap2` | `pay-ap2` |
| `x402` | `pay-x402` |
| `demos-native` | `pay-dem` |

`RailDefinition` is the signed wire record: version, id, type, asset, network, phase handler, parameters, availability, governance, and signature (`src/registry/types.ts:112-127`). `isRailDefinition` requires those exact keys, a canonical rail id, a known type, a matching asset and network, and a phase handler equal to the type's required phase (`src/registry/resolve.ts:859-906`). Resolution reads only the canonical index `dacs4:registry:v0.1` (`src/registry/resolve.ts:54-55`, `src/registry/resolve.ts:1365-1381`). `resolveRail` returns an `AuthenticatedRailDefinition`. Structural copies fail `isAuthenticatedRailDefinition` (`src/registry/resolve.ts:252-267`).

To add a rail that already has a closed type and phase:

1. Publish a new steward-signed definition. Select it with `RailSelector` (`src/registry/types.ts:129-134`) and admit it only through `resolveRail`.
2. Implement a pure core over an injected client, with the chain pin and the effect-fence assertion inside that core (`src/rails/evmErc20.ts:16-25`, `src/rails/evmErc20.ts:49-83`).
3. Bridge it with `settlementKey` and `once`, as `evmErc20Settle` does (`src/rails/evmErc20.ts:255-305`).
4. Add a `settleFromRail` arm that checks asset and network, pins the payment network, and returns `bindDescriptorRequest` around that bridge (`src/registry/dispatch.ts:598-641`).
5. For an unattended wallet, call the bridge only from `executeWalletSpendEffectV1` with `combineWalletSpendEffectFenceV1`.

A new type is a registry change, not a local string. It has to land in `RailType`, `RAIL_TYPES`, `RAIL_PHASE_BY_TYPE`, the asset/network match, `PHASE_RAIL_TYPE`, and a dispatch arm together. Until that arm exists, `settleFromRail` rejects the type even when the definition is authenticated (`src/registry/dispatch.ts:835-838`).

## Offline conformance matrix

Conformance tests inject the chain client and the journal. They do not call a live RPC. `evmErc20SettleCore` is the pattern: pure over an injected transfer client (`src/rails/evmErc20.ts:23-25`). Run a rail file with Vitest. The package test script is `vitest run` (`package.json:118`). Live suites are a separate script (`package.json:123`) and are not a substitute for this matrix.

Every rail that can move value covers the rows in the first table. The second table is the additional exemplar for that effect shape.

| Case | Invariant the test locks | Exemplar |
| --- | --- | --- |
| Injected happy path | A finalized result carries bound parties, chain, and finality | `test/rails/evmErc20.test.ts:79` |
| Wrong-chain RPC | The chain id is checked before transfer, and the transfer is not called | `test/rails/evmErc20.test.ts:145` |
| Destination mismatch | The bridge rejects before transfer | `test/rails/idempotency.test.ts:696` |
| Non-positive amount | Rejection happens before send | `test/rails/evmErc20.test.ts:397` |
| Non-numeric amount | Rejection happens before send | `test/rails/evmErc20.test.ts:413` |
| Unrelated fork | Stable blocks from another fork are rejected | `test/rails/evmErc20.test.ts:384` |
| Confirmation depth | The descriptor depth is the depth that is observed | `test/rails/evmErc20.test.ts:276` |
| Same key twice | The recorded result is returned and submit runs once | `test/rails/idempotency.test.ts:45` |
| Concurrent same key | One submission is shared | `test/rails/idempotency.test.ts:55` |
| Explicit not-invoked | The same terms may retry | `test/rails/idempotency.test.ts:71` |
| Empty-hash failure | The intent stays held | `test/rails/idempotency.test.ts:96` |
| Lost acknowledgement | A fresh process does not resubmit | `test/rails/idempotency.test.ts:128` |
| Reconcile adopts | A landed payment is kept and not resent | `test/rails/idempotency.test.ts:152` |
| Absence alone | Replay is refused | `test/rails/idempotency.test.ts:174` |
| Changed terms | The same key under new terms conflicts | `test/rails/idempotency.test.ts:309` |
| Stale fence | Expiry before the effect refuses to send | `test/rails/idempotency.test.ts:577` |
| Late success | A result after lease expiry is not published | `test/rails/idempotency.test.ts:592` |
| Divergent cache | Network, parties, or finality outside the binding are rejected | `test/rails/idempotency.test.ts:419` |
| Default bridge | Two calls through the built-in store send one transfer | `test/rails/idempotency.test.ts:704` |
| Spend limits | Per-order, fee, reserve, rolling, cumulative, and counterparty limits deny | `test/rails/walletSpendAuthority.test.ts:436` |
| Expired reservation | A dead lease does not free the worst-case debit | `test/rails/walletSpendAuthority.test.ts:377` |
| Ambiguous wallet effect | Release waits for rail-authenticated absence | `test/rails/walletSpendAuthority.test.ts:606` |
| Combined fence | Settlement and wallet generations are both asserted | `test/rails/walletSpendAuthority.test.ts:721` |
| Lineage | A new policy id does not fork one wallet and chain | `test/rails/walletSpendAuthority.test.ts:328` |

| Effect shape | Additional invariant | Exemplar |
| --- | --- | --- |
| Retained signed bytes | An ambiguous broadcast recovers the retained signature and does not re-sign | `test/rails/solanaSpl.test.ts:318` |
| Retained signed bytes | An unauthenticated absent observation does not rebroadcast | `test/rails/solanaSpl.test.ts:937` |
| Native execution status | A failed or indeterminate execution does not cause another broadcast | `test/rails/payDemExecutedStatus.test.ts:597` |
| Outcome already committed | A lost acknowledgement converges on the committed outcome | `test/rails/x402BuyerSettlement.test.ts:697` |
| Published vector corpus | The offline suite executes the standard cases and expected hashes | `test/rails/ap2.test.ts:29-32` |

## Pull request review checklist

Reviewers can mark a rail change ready only when each line is true:

- The settle function is reachable only from an `AuthenticatedRailDefinition`, and `bindDescriptorRequest` keeps the request rail and phase equal to that definition (`src/registry/dispatch.ts:101-130`, `src/registry/dispatch.ts:598-606`).
- Asset kind, network kind, and payment network match the signed definition before any client is built (`src/registry/resolve.ts:859-906`, `src/registry/dispatch.ts:547-557`).
- Availability other than `live` goes through the local preflight, and a mocked rail is refused in production (`src/registry/dispatch.ts:133-180`).
- The core reads the authenticated chain id and compares it to the negotiated network before the irreversible call (`src/rails/evmErc20.ts:74-83`).
- The effect fence is asserted beside that call, and a wallet-backed caller uses the combined fence, which also rejects a permit bound to a different settlement generation (`src/rails/evmErc20.ts:81-88`, `src/rails/walletSpendAuthority.ts:337-404`).
- The returned `SettleResult` passes the session snapshot and the payee binding, and a non-DEM rail does not set `errorClass` or `failureProof` (`src/agent/runSessionCore.ts:945-1012`, `src/agent/runSessionCore.ts:2126-2140`).
- Success carries the retained finality model. A current EVM or x402 event carries positive block depth and matching chain identity (`src/rails/idempotency.ts:346-358`, `src/agent/runSessionCore.ts:1039-1059`).
- The journal key is `settlementKey`, and the binding hash includes destination, network, and finality (`src/rails/idempotency.ts:640-650`, `src/rails/idempotency.ts:260-310`).
- A throw after value moves leaves the intent held. The retry path reconciles or stops (`test/rails/idempotency.test.ts:128`, `src/rails/idempotency.ts:962-988`).
- `not-invoked` is used only when the rail can prove it did not broadcast (`src/rails/idempotency.ts:79-87`).
- Absence, an empty hash, and an indeterminate observation do not authorize another broadcast (`test/rails/idempotency.test.ts:96`, `test/rails/idempotency.test.ts:174`, `test/rails/payDemExecutedStatus.test.ts:597`).
- Unattended spend uses `createWalletSpendAuthorityV1` with the reservation chain equal to the policy chain, exact service amounts, and authenticated recovery (`src/rails/walletSpendAuthority.ts:543-558`, `src/rails/walletSpendAuthority.ts:1777-1780`).
- The new tests are offline, inject the client and the log, and cover every applicable row of the matrix above.
- No `VerifyResult` is synthesized to stand in for a missing or indeterminate payment (`src/artifacts/types.ts:347-351`, `src/agent/verifySettlementEvidence.ts:38-42`).
- The diff does not weaken a fail-closed throw into a warning, a default chain, or a fresh empty journal after a missing durable record.
