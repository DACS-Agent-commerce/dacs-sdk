# dacs-sdk

TypeScript SDK for building DACS (Demos Agent Commerce Standards) agents — the reusable runtime that takes an agent through the five-stage lifecycle: **Identify → Vet → Negotiate → Settle → Verify**.

DACS here means Demos Agent Commerce Standards. It is not related to other software or packages called DACS.

> **Status: pre-alpha / in development.** This repo is being extracted from the `agent-commerce-demo` reference implementation into a reusable library. See **[IMPLEMENTATION.md](./IMPLEMENTATION.md)** for the v0.1 MVP build plan.

> **Package availability:** the SDK packages are not yet published to npm. The
> package commands in this repository build and verify release candidates; use a
> source checkout until the first release is published.

## What this is

`agent-commerce-demo` is an *app* that runs one end-to-end DACS flow on Demos. `dacs-sdk` is the *library* extracted from it — so, once the packages are published, developers can install them and build their own DACS buyer/seller agents instead of wiring the protocol by hand.

- **Optionally integrates with** [`@kynesyslabs/demosdk`](https://www.npmjs.com/package/@kynesyslabs/demosdk) for substrate primitives (anchoring, DAHR, channels, bridges) behind a thin substrate-adapter seam (Demos is the first adapter).
- **Tested against** the canonical conformance vectors in [`DACS-Agent-commerce/DACS-Standard`](https://github.com/DACS-Agent-commerce/DACS-Standard) — the normative source of truth.
- **Presence oracle update:** see [adoption scope and remaining runtime boundary](./docs/presence-conformance-adoption.md).
- **Testnet release:** see [About the DACS testnet release](./docs/about-the-testnet-release.md) for what it is in plain
  terms, and the [TP-1 declaration](./docs/testnet-profile-tp1.md) for the ways it is known to fall short of the
  Standard so far (composition checks qualify and complete that list).

## Layering

```
DACS-Standard        spec + §14 conformance vectors      ← source of truth
      ▲
dacs-sdk             this library; optional live adapters; tested against the vectors
      ▲
agent-commerce-demo  the worked example (consumes dacs-sdk)
```

## MVP scope (v0.1)

Self-declared identity (+ one verified claim) · fixed-price negotiation · **x402**, **direct ERC-20**, provider-injected **AP2 safety-core**, and provider-injected **Solana SPL safety-core** settlement · one delivery type · attestation bundle + reputation. AP2 also has an optional provider-test reference integration that is never enabled implicitly. Cross-chain settlement, bundled live Solana wallet/RPC integration, and dispute execution (DACS-X) remain deferred. A complete live RFQ/L2PS phase handler remains deferred. Price talks are switched off in this release (`BUYER_TALKS` is `false`, the installed relay list is empty, and the wire format matches the node's message format). Transport-neutral sealed-envelope and RFQ policy cores are available separately.

## What's implemented

The role-separated fixed-price coordinators cover all five lifecycle stages.
A buyer and a seller run in separate processes, each over its own durable
store. After a restart, the buyer's payment job, built on
`advanceX402BuyerSettlement`, first reconciles an attempt that has no recorded outcome against the chain, and
submits again only once that read shows the payment authorization unused. See
[docs/fixed-price-x402-coordinator.md](./docs/fixed-price-x402-coordinator.md).

| Stage | API | Notes |
| --- | --- | --- |
| Identify | `createAgent({ identity })` | the agent's CCI / DID |
| **Vet** | fixed-price coordinators · `vetCore` · `partyVetCore` · `resolveRecipe` · `evaluateClaimRequirementQualification` | recipe-driven verified claims plus mixed presence-only claim requirements |
| **Negotiate** | fixed-price coordinators · `openRfqSession` · `advanceRfqSession` · `deriveRfqAgreement` · `commitRfqAgreement` · `prepareRfqTranscript` · `createDurableRfqLifecycleClient` | end-to-end fixed-price; transport-neutral RFQ agreement, commitment, transcript-policy and durable lifecycle core |
| **Settle** | `payDemSettle` · `withRecoveredAttempts` · `x402Settle` · `evmErc20Settle` · `advanceAp2Settlement` · `advanceSolanaSplSettlement` · `settleFromRail` | registry-selected x402, ERC-20 and pay-DEM buyer rails, optional AP2 provider integration, directly invoked provider-injected safety cores, and transport-neutral seller/provider intake |
| **Verify** | `verifyBundle` · `getReputation` | per-artifact signature verification; reputation from bundles |

Agreement readers can call `validateFixedPriceAgreementBinding()` with the
authenticated commitment timestamp to re-check the complete fixed-price
agreement/listing binding. RFQ or other negotiable-pattern implementations can
use `negotiablePriceBand()` and `isNegotiablePriceWithinBand()` for DACS-3
§8.5.2's exact inclusive, half-up-rounded band arithmetic; both reject
non-canonical CD-1 amounts instead of normalising them into acceptance.

Rails and verification recipes are resolved from **steward-signed registries** (`resolveRail` / `resolveRecipe`), so adding one is config, not code.

Use `evaluateRailAvailabilitySelection` at the session selection boundary. It
authenticates and pins the complete RailDefinition before applying local
production/preflight policy; discovery and counterparty availability hints are
never authority. Use `evaluateClaimRequirementQualification` when consuming
the DACS-2 CRQ projection outside `partyVetCore`: it authenticates either the
orchestrator-owned active SessionContext plus the exact production
requirement/result/reuse closure, or the signed replay bundle/CVR/result closure,
before recipe-family qualification and four-state aggregation.

Domain ClaimReferences use a strict trust boundary. Native Demos
`web2.domain` records may be converted to the current lower-case ASCII
`domain:` producer form with `domainClaimReferenceFromNativeHostname()`. A
signed current `domain:` reference is never repaired during reading. Historical
`web2:domain:` aliases are available only through
`readAuthenticatedDomainClaims()`, which authenticates the original artifact
before deriving a separate, deduplicated semantic claim set. For persistent GCR
evidence, `verifyDemosGcrDomainClaims()` additionally checks authenticated
transaction/finality, writer, validation-profile, freshness and presentation-
control inputs; it never treats copied bundle metadata as authority.

CCI resolution covers all eight production Demos identity contexts. Live
`xm`, `web2`, `pqc`, `ud`, `nomis`, `humanpassport`, `ethos`, and TLSN-backed
Web2 records are projected into canonical `cci-*` ClaimReferences; chain,
subchain, algorithm, score, profile, expiry, and proof-commitment coordinates
are retained in typed claims. The parser owns a data-only snapshot and drops an
entry rather than inventing an identifier (for example, an old Ethos entry
without its profile id). Unknown or incomplete native data remains available
only under `record.raw`. Conflicting records for one canonical reference are
rejected rather than selected by RPC order, and fixed byte/depth/node/
collection/string ceilings bound the decoded response before it is cloned.

Reputation projection has a separate trust boundary. Use
`authenticateDemosCciRecord()` with an application/provider capability that
authenticates the exact GCR response, subject binding, and applicable Demos
current-state/finality evidence. Provider scores additionally require the
separate `authenticateProviderClaim` capability to establish provider semantics
and subject/control binding for each exact claim. A successful RPC status or
GCR inclusion alone is not either proof. The returned runtime-branded record
can be passed to `projectCciSupplementarySignals()` with explicit Nomis, Human
Passport, and Ethos freshness ceilings; stale, expired, future-dated, and
non-passing values are reported as omissions. The resulting signals are
advisory DACS-2 `supplementary` entries and never affect `overallDecision`.
`AgentConfig.demosCci` exposes the same captured capabilities through
`agent.resolveAuthenticatedIdentity()`.

Native `cci-tlsn:<proof-hash>` claims are not external TLSNotary recipes.
`classifyCciTlsnProof()` requires an authenticated CCI record, a current
presentation-authenticated IdentityBundle, the canonical active job/session
context, explicit freshness ceilings, and a native TLSN verifier over those
exact coordinates. It selects `native-cci` only when the same current
commitment appears in both sources and the native verifier authenticates it;
an unregistered session proof remains on the external `tlsnotary` path. See
[the Demos CCI integration guide](./docs/demos-cci-identities.md).

The normal durable path is `agent.partyVetWithNativeCciTlsn()`. It obtains the
evaluation instant from the trusted Party Vet clock, independently matches the
active-session nonce, journals qualification for deterministic restart/replay,
and retains compact exact provenance in an SDK-reserved signal inside the
signed CVR. The signal remains advisory under DACS-2, while failed native
qualification is a mandatory precondition that prevents all Vet effects.

In the internal presentation contract, a buyer or seller can issue a first
or replacement challenge only if its deadline is later than the clock reading
plus uncertainty and no later than the job deadline. A lifetime must exceed
the uncertainty and fit within the time left on the job. An `already-ended`
refusal leaves the job open. Neither party records an answer or uses the nonce,
and the issuer can retry the same request with a suitable lifetime.

The default Vet `ParserSpec` engine supports RFC 9535 JSONPath (including
filters), CSS selectors, XPath 1.0, and actual RE2 matching. It parses detached
content only and fails closed on malformed input; see the
[ParserSpec engine guide](./docs/parser-engine.md) for its exact capability and
injection contract.

The transport-neutral RFQ core performs authenticated channel admission,
durable channel-ID reservation, Listing-bound price/turn/timeout enforcement,
restart-safe state transitions, exact accepted-term agreement derivation,
role-separated replay-safe transport outboxes, detached buyer/seller
co-signatures, finalized SR-2 commitment, complete private-transcript
reverification, and fail-closed Listing disclosure policy. It does not invent
the still-undefined Demos signature or encrypted transcript wires and is not yet
a complete live Demos L2PS phase handler (no price talk has run over a live
node; the wire format matches the node's message format); see the
[RFQ negotiation core guide](./docs/rfq-negotiation-core.md) for that boundary
and the upstream signature-format dependency.

`createFsDurableRfqLifecycleStore()` provides the single-host production
restart boundary for one RFQ role: keyed record authentication, strict local
permissions, synchronized atomic writes, cross-process locking, and monotonic
compare-and-swap validation. Buyer and seller require separate directories and
separate integrity keys; the in-memory RFQ store remains test-only.

`partyVetCore` evaluates DACS-1 presence-only members directly against the
exact signed `IdentityBundle`: it creates no synthetic `VerifyResult` and does
not resolve an optional `verifiedBy` merely to prove presence. Mixed
presence/verified production must supply the durable
`sessionRecipeRegistrySnapshot` pinned at session start. A strict consumer must
provide the same bundle and snapshot hash through
`CompositeVerificationExpectations.presence`, authenticate both, and re-run
the mixed decision and exact-claim selector-control rules. A temporarily
unavailable result is retained as indeterminate evidence; an independently
conclusive failure still has the Standard's fail-first precedence.

Settlement evidence has two deliberately different public boundaries.
`validateSettlementEvidenceStructure()` checks wire shape and any supplied
comparison facts, returning `valid|invalid|incomplete|error`; `valid` is never
an authorization verdict. `verifySettlementEvidence()` is the trust-bearing
operation and requires the authenticated agreement, pinned rail, phase
orchestrator, evidence reference, phase result, PC-2 address (for payment),
expected deliverable locator (for delivery), plus key resolution and signature
verification. Missing trust inputs fail as configuration errors rather than
being silently skipped.

Every write-capable Demos agent must supply a durable write journal. The
filesystem implementation coordinates processes on one host and survives
process termination; multi-host writers need a shared journal backend with the
same exclusive lease and generation-fencing guarantees. Read-only agents may
omit it. Each record write is saved with its hash, nonce and signed transaction before
the confirmation, the first call that hands it to the node. If the node refuses
the confirmation, does not answer, or the process stops, the saved write holds
the wallet until its transaction is found; nothing else is signed and nothing is
resent.

### Demos agent ClaimReferences

Use `demosAgentClaimRef`, `parseDemosAgentClaimReference`,
`demosAgentPublicKey`, and `isDemosAgentClaimRef` from either
`@kynesyslabs/dacs` or
`@kynesyslabs/dacs/identity` for the DACS-1 §6.3.1 / §A.1 self-certifying
profile. Writers emit only `did:demos:agent:<64-lowercase-hex>`. Readers accept
case variation in the leading `did` scheme and preserve unknown canonical
parameters for forwarding; the typed parse result exposes the parameter-free
CF-3 identity separately. Signed-artifact authorization uses exact CF-2 bytes
and never performs that read-time repair. Foreign DIDs, mixed-case
`demos:agent`, uppercase key bytes, bare keys, and `demos:0x...` substrate
address notation are never intrinsically decoded as Demos signature authority
or aliased to the registered profile. `Agent.resolveIdentity()` retains
bare/`0x` native-address lookup as an explicit convenience but returns the
canonical Demos DID, so aliases never leak into a `CciRecord` or reputation key.
Non-intrinsic writer identities require
`AgentConfig.resolveIdentitySigningPublicKey` and are bound to the connected
adapter's actual key before signing.

## Public API

`createAgent()` returns only the high-level DACS operations below. It does not
expose the connected substrate adapter, raw demosdk client, signing primitive,
or broadcast/transfer authority. Operator diagnostics and funded conformance
tests that genuinely need the low-level adapter must opt into the clearly named
`createUnsafeManualAgent()` escape hatch and must never pass that result to an
application callback, plugin, or HTTP handler. In-process narrowing prevents
accidental capability leakage; OS-level buyer/seller signer isolation remains a
deployment responsibility of the generated role services.

```ts
import {
  createAgent,
  createFsDemosWriteJournal,
  createInMemoryBindingStore,
  verifyCompositeVerificationRecord,
  type ListingValidationDeps,
} from "@kynesyslabs/dacs";
import { join } from "node:path";

// A production deployment supplies a well-known/catalog-backed implementation.
// This in-memory store is suitable only for a same-process example or tests.
const bindings = createInMemoryBindingStore();
const sellerWriteJournal = await createFsDemosWriteJournal({
  dir: join(dacsStateDir, "seller-demos-writes"),
});
const seller = await createAgent({
  demosRpc,
  wallet,
  demosWriteJournal: sellerWriteJournal,
  identity: { agentId },
  // Required to accept bundles with normative `vetRecords`. Derive this
  // closure from trusted listing/identity/registry state, never from `record`.
  // Without this callback verifyBundle/getReputation deliberately fail closed.
  verifyCompositeRecord: (record, bundle) =>
    verifyCompositeVerificationRecord(
      record,
      expectedVetClosureForBundle(bundle),
      vetVerificationDeps,
    ),
  // Required to accept bundles with SettlementEvidence. Resolve the exact
  // phase orchestrator and authenticated pinned-rail definition from trusted
  // session/registry state, including the structured assetSpec/networkSpec
  // needed for RD-5. The SDK derives the PC-2 phase index and exact handler
  // txRefs from the authenticated bundle, binds the Agreement/AttestationRef,
  // and performs the DACS-4 semantic and cryptographic verification itself.
  resolveSettlementEvidenceContext: (input) =>
    resolveAuthenticatedSettlementContext(input),
  // Also required for DACS-4 PC-2 SettlementEvidence references (CORE §5.1).
  // Without this callback every PC-2 reference resolves as `unresolved`.
  // Verify retained receipt evidence and its logical/native addresses,
  // content hash, transaction, writer and nonce against the same Demos chain
  // this Agent reads. The host can connect its own DemosAdapter to that chain
  // and call verifyDemosAnchorReceipt; false/throw alone is indeterminate.
  // The SDK binds and reads the receipt but does not authenticate it itself.
  resolveAttestationAnchorReceipt: (input) =>
    resolveVerifiedAttestationReceipt(input),
  bindings: { index: bindings, publisher: bindings },
});

// seller — sign + anchor a normative DACS-1 §6.3.4 ListingDraft. `spec`
// carries seller.identity/displayName/publicEndpoint, offering, buyerRequirement,
// pipeline, pricing, acceptedRails, terms, and validity; see hello-world.ts.
const published = await seller.publishListing(spec);
if (
  published.status !== "published" &&
  published.status !== "already-published"
) {
  throw new Error(`listing binding was not published: ${published.status}`);
}

// The application supplies the verifiers, revocation observations and readers
// below; these names are application inputs, not additional SDK helpers.
const listingValidationDeps: ListingValidationDeps = {
  nowMs: Date.now,
  verifyListingSignature,
  revocation: {
    surfaces: revocationSurfaces,
    readMarker: readRevocationMarker,
    verifyMarkerSignature,
  },
  verifyIdentityPresentation, // DACS-1 BP-1..BP-4 over the exact signed bytes
  verifySellerControl, // prove signer control, beyond claim membership
  loadRailResolution, // authenticated DACS-4 authority for pay phases
  resolvePayloadVerificationCapability, // local attested-payload support
};

// A read-only Directory can omit both wallet and publisher, but still needs
// the consumer index and validation dependencies. A buyer that takes part in a
// purchase also holds its own Demos wallet (the coordinator guide's buyer does).
const buyer = await createAgent({
  demosRpc,
  wallet: buyerWallet,
  demosWriteJournal: await createFsDemosWriteJournal({
    dir: join(dacsStateDir, "buyer-demos-writes"),
  }),
  identity: { agentId: buyerId },
  bindings: { index: bindings },
  listingValidationDeps,
});

// buyer — resolve the stable logical address and authenticate its binding tuple,
// signed content, seller, service, version, and Listing-domain signature.
const resolved = await buyer.readListing(published.logicalAddress);
if (resolved.status !== "verified") {
  throw new Error(`listing could not pass ordered admission: ${resolved.status}`);
}

// Or page the historical Listings published by one known seller. This is
// owner-scoped discovery, not global marketplace search.
const firstPage = await buyer.enumerateListings(agentId);
```

The snippet stops before payment. The purchase runs in the role-separated
coordinators, each over its own durable store; see
[docs/fixed-price-x402-coordinator.md](./docs/fixed-price-x402-coordinator.md).
A buyer on that path supplies its identity as the `buyer` claim reference in the
order it passes to `startOrder`. The coordinator checks that it is a canonical
claim reference and differs from the seller; the application must make sure it
is the buyer's own identity.

Once the purchase has produced a finalized bundle, anyone can verify it, and
`getReputation` reads reputation from bundle references. `bundleRef` is the
reference of that finalized bundle, `primaryClaim` is the claim reference the
reputation is about, and `bundleRefs` is the list of bundle references to read:

```ts
// Verify the bundle's structure, signatures, referenced artifacts, and (through
// the callbacks configured on the Agent) every normative vet closure and
// SettlementEvidence record.
const verdict = await buyer.verifyBundle(bundleRef);
const rep = await buyer.getReputation(primaryClaim, bundleRefs);
```

The public RatingRecord producers own the two permitted DACS-5 directions and
do not accept a caller-selected rater or target role. They reject malformed
RT-1 input before calling the wallet and return an isolated, signed wire record:

```ts
import {
  createBuyerRatingRecord,
  createSellerRatingRecord,
  createRatingPhasePlan,
  completeRatingPhase,
  deriveReputationWithValidation,
  isRatingRecord,
  persistRatingPhaseHandoffDurably,
  publishRatingRecordDurably,
  recoverRatingPhaseHandoff,
} from "@kynesyslabs/dacs";
import { createSqliteRatingPublicationEffectStore } from "@kynesyslabs/dacs-node/sqlite";

const buyerRating = await createBuyerRatingRecord(
  {
    jobId,
    buyer: buyerPrimaryClaim,
    seller: sellerPrimaryClaim,
    value: 5,
    dimensions: { timeliness: 5 },
    ratedAt: Date.now(),
  },
  {
    algorithm: "ed25519",
    sign: signWithBuyerIdentityKey,
  },
);

if (!isRatingRecord(buyerRating)) throw new Error("invalid RatingRecord");

// The seller-owned direction uses the same session parties but necessarily
// produces seller -> buyer with targetRole "buyer".
const sellerRating = await createSellerRatingRecord(ratingInput, sellerSigner);

const publishedRating = await publishRatingRecordDurably(
  {
    record: buyerRating,
    buyer: buyerPrimaryClaim,
    seller: sellerPrimaryClaim,
    expectedOwner: buyerDemosWalletAddress,
  },
  {
    effectStore: createSqliteRatingPublicationEffectStore(buyerDatabase),
    workerId: processInstanceId,
    leaseDurationMs: 30_000,
    repository: buyerBoundArtifactRepository,
    // Must authenticate both the rating signature and the exact rater -> Demos
    // writer relationship from trusted IdentityBundle/session state.
    authenticateRatingRecord,
    // Must authenticate canonical anchor inclusion/finality and writer
    // provenance; shape-only receipts are insufficient.
    authenticateAnchor: authenticateRatingAnchor,
  },
);
if (publishedRating.disposition !== "published") {
  throw new Error(`rating publication is ${publishedRating.disposition}`);
}

// The session orchestrator authenticates a minimal projection of the retained
// rate-pending SessionRecord. It never receives either party signing key.
const ratingPlan = await createRatingPhasePlan(ratePendingAuthority, {
  authenticateAuthority: authenticateRetainedSessionProjection,
});

// Buyer and seller publish independently through their own stores and wallets,
// then send only the durable publication result (or an explicit decline).
const ratingHandoff = await completeRatingPhase(
  ratingPlan,
  [buyerRatingSubmission, sellerRatingSubmission],
  Date.now(),
  {
    authenticatePlan: authenticateRetainedRatingPlan,
    authenticatePublication: authenticateRemoteRatingPublication,
  },
);
if (ratingHandoff.disposition === "waiting") {
  // A submitted publication is authentication-indeterminate; retry the same
  // plan rather than omitting a possibly anchored rating.
  return ratingHandoff;
}

// Write the exact handoff to the existing fenced session WAL before audit work.
// The outcome checkpoint and rate-pending -> audit-pending transition commit
// atomically; neither party's signing or publication authority is present here.
const durableRatingHandoff = await persistRatingPhaseHandoffDurably(
  ratingHandoff,
  {
    store: fencedSessionStore,
    workerId: processInstanceId,
    leaseTtlMs: 30_000,
    authenticateHandoff: authenticateRatingHandoffAgainstRetainedSession,
  },
);
if (durableRatingHandoff.disposition !== "persisted") {
  return durableRatingHandoff;
}

// On process start, recover only a committed outcome. A bare WAL intent is
// pending and must be resumed through persistRatingPhaseHandoffDurably().
const recoveredRatingHandoff = await recoverRatingPhaseHandoff(jobId, {
  store: fencedSessionStore,
  authenticateHandoff: authenticateRatingHandoffAgainstRetainedSession,
});
if (recoveredRatingHandoff.disposition === "recovered") {
  // Append phaseEntry to the full SessionRecord projection and pass ratingRefs
  // as the terminal finalizer's exact rating-record inventory.
  startTerminalAudit(recoveredRatingHandoff.handoff);
}

const reputation = await deriveReputationWithValidation(
  sellerPrimaryClaim,
  candidateBundles,
  reputationWindow,
  {
    validate: authenticateCompleteBundle,
    resolvePartyRole: resolveAuthenticatedSessionRole,
    copyAbsence: resolveAuthoritativeBundleAbsence,
    // This boundary must authenticate the rating's SR-2 anchor/binding and
    // dacs-rating:v1 signature. The SDK then independently rechecks its exact
    // ref hash, wire shape, RT-1/RT-2, job, parties, direction, and target role.
    resolveAndAuthenticateRating,
  },
);
```

The durable publisher writes the exact signed record to the actor-local effect
journal before invoking SR-2. A lost response moves the effect to
reconciliation; retrying reuses the same immutable bytes, logical address, and
idempotency identity. It returns a `ratingRef` only after authenticated finality,
role-owned binding visibility, and exact independently authenticated readback.
The asynchronous validated reputation path deduplicates one authenticated
rating per `(rater, jobId, targetRole)`, selects the latest `ratedAt`, and
computes role-specific averages. Invalid and indeterminate ratings are excluded,
never clamped. Rate-phase orchestration and terminal-bundle handoff remain
authority-separated: the planner authenticates completed settlement, each actor
publishes only its own direction, and the handoff re-authenticates every remote
publication before exposing terminal fields. Explicit decline and absence are
non-fatal. A Listing rate step with required:true is reported through
requiredAdvisoryMissingRoles but, as DACS-5 ST-5 requires, never blocks terminal
bundle production or demotes completed commerce. The final handoff is stored in
the existing generation-fenced session WAL, so restart recovery returns the
same phase entry and refs and rejects any attempt to rebind them. An application
must not treat a locally signed record as an anchored rating.

`Agent.getReputation()` is the normal untrusted-input path and fully verifies
each referenced bundle before scoring it. Lower-level consumers that already
hold candidate bundle objects must use `deriveReputationWithValidation()` when
their cryptographic verifier is asynchronous. The pure `deriveReputation()`
helper accepts only a synchronous primitive-boolean predicate over copies that
were authenticated upstream; a Promise-valued predicate is rejected rather
than treated as truthy. Both helpers also require an independently authenticated
per-job `resolvePartyRole({ jobId, partyPrimaryClaim })` mapping. Bundle-local
`parties[]` labels cannot decide whether a copy is the scored party's own or its
counterparty's: trusting those labels would let a relabelled self-abort become a
false counterparty fault. Callers whose validation already authenticated the
exact party map against the pinned agreement may instead make the explicit
`trustBundlePartyRoles: true` compatibility assertion; it is not implied by
`trustBundles` or by signature validation alone.

For native DEM, sellers can supply the standard read-only observer directly to
`verifySellerPaymentIntake`:

```ts
import { createPayDemSellerObserver } from "@kynesyslabs/dacs/seller";

const observer = createPayDemSellerObserver({ rpc: demosRpc });
const deps = {
  // ...the agreement, Listing, identity, registry and durable receipt-store
  // resolvers required by verifySellerPaymentIntake
  observeDemosTransfer: observer.observeDemosTransfer,
};
```

The observer enforces DACS-4 §9.5.9 against one mutually-consistent transaction
status, native-transfer body, and confirmed block. It derives finality time from
the block rather than the transaction timestamp. The status API's `included`
state remains the finality authority; an `included`, `confirmed`, or `finalized`
transaction-body label is accepted only when that status and confirmed-block
membership agree. RPC time and decoded JSON size are bounded (15 seconds and
64 MiB by default, both configurable), including the potentially larger
confirmed-block response.

For TP-1, this description does not establish rejection of an `included`
transfer whose execution failed: [L2 in the TP-1 declaration](docs/testnet-profile-tp1.md#live-use-rules-tp-1-does-not-meet)
currently covers the buyer rail only, and a composition review must separately
qualify the seller observer before delivery.

The amount in the native send itself decides, and only canonical decimal text is
readable there: it is that many OS. `content.amount` must name the same amount,
as OS text, as an OS number or as a whole number of DEM
(`1 DEM = 1,000,000,000 OS`); two readable amounts that do not agree make the
observation `invalid`. A number in the send does not say its unit, so it proves
no payment: the observation is `unavailable` with code `amount-unreadable` and
the transfer's `payer` and `payee`, as it is for a missing or malformed amount.
Payment intake then answers `indeterminate` with reason
`demos-amount-unreadable`, or rejects the transfer when either account is not
the order's. The payer is the transaction's
ed25519 owner address (the account whose nonce and balance are mutated), not an
alternate active signing key in `content.from`. It trusts the configured Demos
RPC's confirmed-block view; applications requiring an independent
validator-quorum proof must inject a stronger `observeDemosTransfer` provider.

The funded boundary test is disabled by default. It requires two independent
Demos wallets and DIDs, an explicit `PAY_DEM_AMOUNT_OS` (capped at 1 DEM), an
explicit `PAY_DEM_MAX_TOTAL_DEBIT_OS` (transfer plus confirmed fees, capped at
3 DEM), a unique `LIVE_PAY_DEM_RUN_ID`, and `LIVE_PAY_DEM_CONFIRM=1`. The rail
checks the signed debit against that ceiling before the node gets the transfer,
and the node-confirmed fee before broadcast, and fails closed if the fee is
missing or ambiguous. Its
`LIVE_PAY_DEM_MARKER_DIR` must be provisioned before the run on persistent local
storage: use its canonical absolute path (no symlink components), make it owned
by the test process user, and set mode `0700`. The test will not create or repair
this safety directory and rejects operating-system temporary paths. Provision a
dedicated directory and pass the result of `realpath` as the environment value.

Immediately before settlement, the test atomically writes and syncs a permanent
intent marker and never removes it. An ambiguous or merely unobserved settlement
therefore blocks that run id from being submitted again even if its wallet or
amount is changed. The guarantee is scoped to the same marker directory on the
same host: changing hosts or directories, deleting the ledger, or using
ephemeral storage bypasses it. Preserve and back up the directory with the
funded-run records; do not use a network filesystem unless its exclusive-create
and fsync guarantees have been independently established. Use fresh dedicated
wallets and a new run id only for a separately reconciled and approved attempt.

The funded pay-DEM runner also writes and syncs a second, write-once preparation
checkpoint after signing and the denomination, body and signed-debit checks, and
immediately before the confirmation, the first call that gives the node the
signed transfer. It contains only public recovery facts: the
canonical transaction hash, nonce, payer, payee, amount, denomination, cap and
network and, when the prepared transfer carries them, the confirmed total debit
and record fee. A crash after this checkpoint, or a confirmation that fails, is
treated exactly like a lost response after submission: the original run stays
blocked and recovery may only observe that hash/nonce. The checkpoint does not
contain the signed validity body, so it cannot reconstruct or authorize an
exact resubmission; neither re-signing nor rebroadcasting is a permitted recovery
action.

`createPayDemRail` exposes the same boundary as the `journalPreparedTransfer`
hook. `payDemSettle` and `settleFromRail` refuse a rail built without it, before
any transfer, unless the caller passes `allowUnjournaled: true`. That opt-out
accepts that a crash after the confirmation or the broadcast leaves no record of
the transaction. `rail.settle` itself signs nothing unless the rail or the call
has the hook. While the result of a payer's last transfer is unknown, the rail
looks that transfer up and signs nothing new for the payer. It keeps this in
memory only: after a restart, use your journal.
A purchase that must finish after a restart needs the journal the hook fills
(see [the recovery recipe](./docs/pay-dem-execution.md#recovering-a-pay-dem-purchase-after-a-restart)).
Across a process restart, at-most-once settlement requires `payDemSettle` with a
caller-supplied durable `SettlementIdempotencyStore`. The journal does not
replace that store: if the store is lost or not shared, a plain retry can pay
again even when the hook is set. The journal makes recovery possible; recover
from it before any retry. With neither durable mechanism, the SDK cannot prove
that a lost response did not move value, so applications must not
automatically retry.
A direct call to the SDK's DEM payment functions takes no wallet hold and never
reports a payment as unpaid; the buyer in `@kynesyslabs/dacs-node` does both.
The x402, direct ERC-20, and native DEM payment bridges require a caller-supplied
settlement store when constructed. The SDK cannot check that the store is durable:
production callers must supply one backed by durable, atomic storage, because an
in-memory store loses its records on restart and a recreated bridge can then pay again:

```ts
import { createIdempotencyStore, evmErc20Settle, payDemSettle, x402Settle } from "@kynesyslabs/dacs/rails";

const settlementStore = createIdempotencyStore(durableSettlementLog);
const x402SettlePayment = x402Settle(x402Rail, x402Paywall, { store: settlementStore });
const evmSettle = evmErc20Settle(evmRail, evmConfig, { store: settlementStore });
// demRail is built with journalPreparedTransfer; payDemSettle refuses one without it.
// readPreparedTransfers reads that journal back by settlement key for recovery.
const demSettle = payDemSettle(demRail, {}, {
  store: settlementStore, reconcile: demReconcile, readPreparedTransfers: readDemJournal,
});
```

`durableSettlementLog` is an application-provided `SettlementLog` whose intent
claim and outcome writes survive a restart. Use a shared atomic store when
multiple processes can settle the same job. An in-memory log is suitable only
for isolated tests. `createIdempotencyStore` requires the log argument and
throws if it is omitted.

For registry dispatch, pass the same store as top-level `settlementStore` for
x402 and ERC-20 or as `payDem.settlementStore` for native DEM.
When the rail is selected through `settleFromRail`, supply these dependencies
under `payDem`: `maxTotalDebitOs`, `journalPreparedTransfer`,
`settlementStore`, `reconcile` and `readPreparedTransfers`. `journalPreparedTransfer` is required
unless `payDem.allowUnjournaled` is `true`. The rail's timing bounds
`inclusionTimeoutMs`, `inclusionPollIntervalMs`, `statusRequestTimeoutMs`,
`nonceVisibilityTimeoutMs` and `transactionRecordTimeoutMs` are forwarded from
`payDem` to `createPayDemRail` unchanged; see
[the pay-dem execution gate](./docs/pay-dem-execution.md) for what the rail
requires of the node's transaction record after inclusion. The bridge adds the exact
`(railId, jobId, phaseIndex)`, settlement key, network, payer, payee and OS
amount to every prepared-transfer record, allowing the journal and durable
settlement log to authenticate the same PC-7 effect. `reconcile` receives that
`PayDemSettlementRecoveryContext` and returns one of three outcomes: an exact
`PayDemReconciledSettlement` (including the observed `amountOs` and
`execution: "executed"` after authenticating the confirmed record and its
`gcr_edits` debiting the payer and crediting the payee that amount); a bound
`PayDemReconciledFailure` with `ok: false`, `errorClass: "permanent"`, the exact
`amountOs` and `failureProof` after authenticating a terminal failed record; or
`null` only when authoritative observation proves no transfer for that tuple
landed. Each terminal record must bind the retained hash, signed nonce,
inclusion block, payer, payee and OS amount. Status-index `included` alone is
not enough (#338), and neither is a `confirmed` record with absent or empty
`gcr_edits`, which the node applies as a no-op. Unproven, non-final or
conflicting observations must throw. Even authoritative absence does not revoke a
possibly-live old process or signed transaction and therefore does not authorize
an automatic native-DEM rebroadcast. Cached durable success is reauthenticated
after every process restart before reuse; missing, absent, or contradictory
recovery fails closed and never authorizes a broadcast. Every pay-DEM settlement request
carrying `priorAttempts` bypasses the submit-capable idempotency claim entirely,
even when its rail log is empty. All retained native attempts must name the same
hash and network (at most 256 entries). The reconciler receives that canonical
hash as `context.txHash`; it must load the original prepared-transfer journal and
authenticate its signed nonce and payment tuple, throwing if the journal is
missing or conflicting. The bridge does not rely on the reconciler alone: it
returns a retained success only when the journal entry it reads through
`readPreparedTransfers` binds this job, payer, payee and amount, and its own
rail's read of the node finds that transaction `confirmed` at the reconciled
block with balance edits that show the payer's debit. The same check applies to
a repeat of a success the bridge remembers, to a durable success it
re-authenticates after a restart, and to a call that finds an unfinished payment
whose lease has expired, including a recovery request without history. Without
`readPreparedTransfers` it withholds every such success, and the payment stays
unresolved. A
history that records a success while reconciliation reports a permanent failure
leaves the payment unresolved (an error, not a failure result), so it is never
paid again. Retained recovery also requires `readOutcome(key, binding)`
on the settlement store (and `readOutcome(key)` on its backing log). This read
must return the immutable recorded outcome or `null` without claiming or renewing
a generation. The bridge checks the exact payment binding and transaction
identity before and after the execution read. Conflicting history, cached
identities, blocks or permanent proofs withhold a result without an outcome write
or another debit. Missing lookup support fails closed; `null` never grants submit
authority. Repeat audits always reread execution. Every request
must carry its exact `phaseIndex`; if `payment.phaseIndex` is also configured,
the two values must match rather than silently defaulting or dropping the
configured discriminator.

The inclusion wait is bounded independently of the broadcast response and never
starts a second SDK broadcast. Demos SDK 4.0.35 sets a default deadline of
120 seconds per HTTP attempt. It can retry reads but sends `broadcastTx` only
once. If the acknowledgement is lost, keep the marker and checkpoint and
reconcile the original transaction hash with read-only queries. Stopping the
process does not make the marked attempt retryable.

Run the funded test only with the complete guarded environment described above:

```sh
npm run test:live:pay-dem
```

A fixed-price Agreement records the exact DACS-1 §6.3.4 LR-1
`(listingId, version, contentHash)` tuple of the verified Listing it was derived
from, as its `listingRef`. `readListing` returns that tuple as `listingPin`.

To settle a purchase after a restart through one of the bridges above, call it
with the original request and `recoveryOnly: true`. A recovery request never
starts a fresh payment: the bridge settles through its store's `recover`, and a
store without `recover()` is refused. Recovery also needs a settlement log with
`claimExistingIntent` (`createIdempotencyStore` over
`createInMemorySettlementLog()` has both); a custom log without it cannot
recover. What recovery does depends on what the store holds for the job:

- A recorded outcome is returned.
- No recorded intent: it refuses and leaves the rail's log unchanged. A crash
  before the rail recorded its intent, or a release after a not-invoked attempt,
  needs operator action.
- An intent whose lease another worker still holds: it refuses rather than pay
  again.
- An unresolved intent whose lease has expired: recovery takes a current
  `reconcile` lease, and the bridge's `reconcile` option decides the rest.
  Without it the recovery is refused and the purchase stays unresolved; nothing
  is paid again, and the payment is not adopted even if it landed. The
  `x402Settle` and `evmErc20Settle` bridges built as shown above have no
  `reconcile`, so for them this is the outcome; check the chain by hand before
  buying again under a new job id (see
  [the pay-dem guide](./docs/pay-dem-execution.md#recovering-a-pay-dem-purchase-after-a-restart)).
  With `reconcile`, a final result bound to the request is recorded and
  returned, which adopts a payment that landed; an authorization to replay that
  is bound to the same effect lets recovery submit again; `null` (proof of
  absence) is refused, because absence alone cannot revoke an earlier effect;
  and a throw leaves the purchase unresolved. `payDemSettle` is built with
  `reconcile` above.

Keep the order's job id in your durable store before anything can fail, and
restart with the same id. Do not start a second purchase under a new id while
the first has no recorded outcome. A restart that finds an intent and no
recorded outcome does not pay again by itself: the bridge refuses, or acts only
on what `reconcile` proves. For a pay-dem purchase,
[the recovery recipe](./docs/pay-dem-execution.md#recovering-a-pay-dem-purchase-after-a-restart)
finishes it from the prepared-transfer journal. A job id alone cannot prove
whether a lost rail response moved value.

`publishListing` requires `AgentConfig.wallet` and
`AgentConfig.bindings.publisher`, and fails before anchoring when either write
authority is absent. Its top-level `ref` exists only on a `published` or
`already-published` result. On conflict or indeterminate, retain
`publication.anchor` and retry the same listing; never create a replacement
anchor. These success statuses mean the publisher acknowledged the exact binding
and the configured index read it back; they do not by themselves prove portable
anchor finality, active-listing eligibility, or complete DACS conformance.

Normative `readListing(logicalAddress)` and `enumerateListings(sellerId)` reads
require both `AgentConfig.bindings.index` and `AgentConfig.listingValidationDeps`;
the Agent wallet and publisher are optional for a read-only consumer. Without
validation dependencies, a normative candidate is `indeterminate` at the
validation stage. A normative `verified` result has passed the SDK-owned
ordered DACS-1 reader through step 9 and carries its exact `listingPin`. It has
also passed exact binding-tuple, hash, Listing-context, and authorship
checks. The binding owner is an
index assertion; direct lookup does not by itself prove that the seller deployed
the native anchor. Keep physical provenance separate from signed-content and
ordered-admission evidence.

Enumeration pages one known seller's confirmed Demos create history. Its opaque
cursor is owner-bound and at-least-once: `historyPageSize` counts raw history
rows, a page can contain no Listings, and `nextCursor: null` means only that the
current traversal reached its end. Upsert results idempotently by
`(logicalAddress, contentHash, ref)`. Restart from a null cursor to see a binding
repaired after its history page was already consumed.

Global/category discovery uses the open DACS-1 §6.3.6 catalog surface. Catalog
summaries are untrusted candidates: use `queryListingCatalog` to search, then
give `createCatalogBindingIndex` to the Agent so `readListing` dereferences and
validates the selected anchor before engagement:

```ts
import {
  createCatalogBindingIndex,
  listingAddress,
  queryListingCatalog,
} from "@kynesyslabs/dacs";

const catalog = {
  catalogUrl: "https://directory.example/api/dacs/listings",
};
const search = await queryListingCatalog(catalog, {
  category: "data.weather",
  rail: "x402:default",
  limit: 50,
});
if (search.status !== "ok") {
  // reason explains every indeterminate result. An unsupported rate filter
  // also returns code: "unsupported-filter" and filters: the requested names
  // that the Directory does not advertise.
  if (search.code === "unsupported-filter") console.log(search.filters);
  throw new Error(search.reason);
}

const candidate = search.page.listings[0];
if (!candidate) throw new Error("no matching listing");
const catalogIndex = createCatalogBindingIndex(catalog);
const logicalAddress = listingAddress(
  candidate.seller.primaryClaim,
  candidate.listingId,
  candidate.version,
);
// Configure `bindings.index: catalogIndex`, then require a normative `verified`
// result from `readListing(logicalAddress)` before starting a session.
```

The catalog client rejects transport/malformed-page failures, pagination loops,
bounded-scan exhaustion, conflicting exact candidates, and unsupported anchor
kinds as `indeterminate`; it never converts those states to `absent`. HTTPS,
redirect refusal, omitted ambient credentials, response-size limits, and finite
timeouts are defaults. Plain HTTP requires explicit `allowInsecureHttp: true`
for trusted development catalogs. `reachabilityHint` and `reputationHint` remain
operational pre-filters, never validity or trust evidence.

Queries setting `minCompletionRate` or `minRating` first read the Directory's
`/.well-known/dacs-directory.json` on the catalog origin; set
`directoryManifestUrl` to override that absolute HTTPS URL. Query arguments are
validated before any network request. For manifest versions `"1"` and `"2"`,
the advertised `catalog` URL must match `catalogUrl`, and every requested rate
filter must appear in `filters`. Otherwise, missing advertised filters produce
`{ status: "indeterminate", reason, code: "unsupported-filter", filters: [...] }`
without a listings request. Filters are never silently removed.

A manifest HTTP 404 preserves the original request as a compatibility fallback
for an unadvertised catalog; it identifies no Directory version. Other unreadable,
malformed, mismatched or unknown-version manifests return `indeterminate`.
Queries without rate filters do not read the manifest. Negotiation and listings
share one `timeoutMs` deadline and caller cancellation signal; `maxResponseBytes`
bounds each decoded response, including the manifest.

Handle enumeration results by status. A `page` may contain permanent candidate
`diagnostics` and advances to `nextCursor`. An `indeterminate` page is atomic:
it returns no Listings or diagnostics, and the caller retries its unchanged
`retryCursor`. `invalid-seller` and `invalid-options` are caller errors;
`historyPageSize`, when supplied, must be an integer from 1 through 100.

In the repository, `examples/hello-world.ts` (not shipped in the package) publishes a Listing and admits
it from its logical address. For the purchase itself, see
[docs/fixed-price-x402-coordinator.md](./docs/fixed-price-x402-coordinator.md). In a checkout of the repository,
`npm run test:live` runs the funded two-agent flow end to end when funded testnet credentials are set, and
skips it otherwise; `docs/live-e2e.md` in the repository lists what it needs. In the repository,
`docs/fixed-price-x402-walkthrough.md` walks through a generated live project on testnet. The page
marks each step script, manual or not run, and lists what does not work yet, including the buy's
doctor and its blocked checks.

### AP2 reference integration (optional)

`advanceAp2Settlement` implements DACS-4 AP2-1..AP2-7 without pretending that
the TypeScript SDK is itself a complete AP2 SD-JWT verifier. Supply an
`Ap2MandateVerifier` backed by the official AP2 implementation; it must verify
the separate CheckoutMandate and PaymentMandate chains, every delegation, the
merchant checkout JWS, audience, nonce, constraints, and expiry before returning
the narrow checkout and payment projections.

```ts
import {
  advanceAp2Settlement,
  createFsAp2BindingStore,
  createStripeAp2Integration,
} from "@kynesyslabs/dacs/rails";

const store = await createFsAp2BindingStore({
  dir: `${dacsStateDir}/ap2-settlements`,
});
const stripe = createStripeAp2Integration({
  createCredential: stripePaymentIntentCreateRestrictedKey,
  statusCredential: stripePaymentIntentReadRestrictedKey,
  payeeId: stripeAccountId,
  currencyMinorUnits: 2,
  substrate: agent.adapter,
});

const progress = await advanceAp2Settlement({
  jobId,
  phaseIndex,
  agreementHash,
  protocolVersion: "0.2",
  expected: { payee: stripeAccountId, amount: "0.5", currency: "USD" },
  checkoutMandate: checkoutPresentation,
  paymentMandate: paymentPresentation,
  owner: workerId,
  verifier: officialAp2Verifier,
  provider: stripe.provider,
  store,
});
```

Use two distinct Stripe **restricted** test keys: the create key may create and
confirm PaymentIntents; the status key must be read-only. Standard `sk_` keys,
shared keys, and live restricted keys without explicit `allowLive: true` are
rejected. Set `currencyMinorUnits` to Stripe's charge representation for the
settlement currency: `0` for Stripe's zero-decimal currencies and `2` for its
other supported presentment currencies. ISK and UGX use `2` but only accept
integer major-unit amounts; HUF and TWD charges use `2`. Unsupported currencies
and mismatched settings fail before a PaymentIntent request. See
[Stripe's currency rules](https://docs.stripe.com/currencies); account and
country-specific availability is still enforced by Stripe. The status key
crosses DAHR through its transient Bearer channel and is
removed from the anchored request headers. The durable store records the AP2-7
binding and provider reference before receipt lookup, so a restart reconciles the
same PaymentIntent and cannot silently create a second payment. A DAHR result is
not returned until its transaction has authenticated canonical inclusion, which
also prevents the following evidence write from racing the same Demos nonce.
When the binding exposes a native transaction, the emitted reference uses the
Standard's distinct `ap2-sr3` arm and keeps these two locations distinct:
`receiptAttestation.anchor` is the fetchable provider-status URL whose exact
response bytes match `contentHash`, while `receiptTransactionRef` is the native
`demos-web2-request` transaction authenticating that hash. The DAHR transaction
hash is never mislabeled as a Storage Program locator, and the raw Stripe body
(which can include provider secrets) is never published as public DACS content.

The opt-in live test is
`test/integration/ap2-stripe-dahr.live.test.ts`. It requires an isolated Demos
wallet, durable state directory, the official AP2 Python runtime, the two Stripe
test credentials, and `DACS_AP2_LIVE_CONFIRM=1`. `DACS_AP2_LIVE_JOB_ID` can select
a fresh canonical 26-character ULID. The committed default test suite never contacts
Stripe, DAHR, the faucet, or Demos.

### Sealed-envelope procurement

`runSealedEnvelopeCore` supports both the default
`negotiate-sealed-envelope` demand phase and the explicit
`negotiate-sealed-envelope-procurement` phase. Demand makes the winning bidder
the agreement buyer. Procurement requires `auctionMode: "procurement"` and
makes the listing publisher the agreement buyer and the winning bidder the
seller, so the bid price always flows from agreement buyer to agreement seller.

The SDK does not build the agreement for this pattern; the caller's
`commitAgreement` callback does. In both phases the callback must verify both
agreement-party signatures, call `ctx.validateAgreementForCommit(...)` before
anchoring, and return the exact agreement plus `verifiedSignerClaims`; the core
repeats the role/signature gate before returning an `ok` result. A result with
only `agreementRef` and `agreementHash` fails the phase.

### Fault-aware bundle helper

`buildTwoSidedBundle(session)` is the low-level DACS-5 v0.3 producer. It emits a
`FaultAttestationBundle` copy for each signing buyer, seller, and distinct
orchestrator. Fault and abort inputs require an absolute `faultedParty`; each
copy gets the matching role-relative `outcome` and signs under
`dacs-fault-bundle:v1:`. Consumers continue to accept legacy
`AttestationBundle` records, and consistency/reputation reconciliation supports
legacy, fault-aware, and mixed pairs.

For DACS-5 v0.4 exact settlement-evidence closure, use
`verifyEvidenceBoundFaultBundle(authority, deps)`. It authenticates the distinct
EBFAB and Listing domains, derives the executed evidence phase keys from their
signed trace, binds every SettlementEvidence to independent SB-1 execution
authority and SR-2 receipts, and enforces SEB-1..SEB-6, ST-8, and lifecycle
gates. `buildEvidenceBoundTwoSidedBundle()` produces type-specific copies only
after the caller wires that complete evidence-set gate; completed publication
still remains `audit-pending` until the bundle itself is finalized and
independently resolvable under ST-11. EBFAB extended pointers require the same
verified authority token; URL shape validation is not a deployment SSRF policy.

For reputation that makes an explicit settlement-verification claim, use
`deriveSettlementVerifiedReputation()` or its replayable counterpart. These
emit the distinct DACS-5 v0.4 settlement-verified discriminators and never
reinterpret the released `derivationVersion: "1"` type. The caller must supply
independent bundle, SettlementEvidence, Agreement, role/binding, finality and
SB-1..SB-3 authority. Any rejected or unavailable presented evidence excludes
the whole job without assigning fresh fault. See the
[settlement-verified reputation guide](./docs/settlement-verified-reputation.md)
for the authority contract and replay boundary.

`prepareVetTerminalBundle(...)` is the strict bridge for modern role-separated
coordinators. It accepts a finalized DACS-2 `VetProduction`, invokes the host's
recursive production authenticator, and creates DACS-5 `vet-failed` terminal
authority only for an authenticated objective `fail`. A passing record remains
non-terminal; `indeterminate`, verifier `error`, an unresolved closure, or a
thrown authentication dependency cannot blame the counterparty. The returned
authority contains no signing capability and is intended for the existing
role-local `advanceTerminalBundleDurable(...)` path. Failed bundles remain
co-signed; single-signature suppression is available only for an honest abort.

`lookupBundleCopies(jobId, reader)` supplies the transport-neutral DACS-5
§10.4.3(a) read step for consumers. It fetches the buyer and seller logical
bundle addresses concurrently, preserves `absent` versus `indeterminate`, and
ignores content returned for another job. It rejects a `jobId` that is not a
canonical JID-1 job ID before making any read. Lookup is discovery, not trust: pass
each present copy through `verifyBundleCopy`, then supply an `isValid` adapter
that returns its `.valid` boolean to `bundleConsistency` before using the
resulting two-sided verdict.

`verifyCompletedTwoSidedSession(input, deps)` is the production completion
boundary shared by fixed-price x402 and native DEM. It accepts no signer and
performs no publication: the seller process supplies its already-finalized
ST-11 closure, while buyer and seller retain their independently published
role copies. The gate re-authenticates the complete seller dependency graph,
both exact native readbacks, finalized receipts, mapping/BB-1 bindings, the
full signer set, the buyer/seller identities, and the unified signed scope.
Only then does it return `state: "audit-complete"` with separate buyer and
seller logical/native references. The v1 fixed-price topology is exactly two
parties with the seller acting as phase orchestrator; a distinct orchestrator
requires its own reviewed profile and role-owned publication.

### Normative artifact references

Public `AttestationRef` values use the DACS-2 §7.5.2
`{ anchor: { kind, locator }, contentHash, signer? }` shape. `ChainTxRef`
(`TxRef`) is the DACS-4 §9.3 discriminated union, and `SettlementEvidence`
contains no signed `phaseIndex` (SB-1 derives it from the evidence anchor).
`verifyBundleCore` resolves normative references through
`resolveAttestationRef(ref, jobId, parties, outcome?)` so the signed locator is
never discarded. `verifyBundleCore` always passes the bundle's `outcome`, for
outcome-dependent SR-2 lifecycle gates (DACS-5 SEB-1). The outcome has been
checked against the supported outcomes but is not authenticated at that point:
refs resolve even when the bundle signatures fail, and such a bundle is never
`ok`. It is optional in the type, so existing three-parameter resolvers and
direct three-argument calls still compile; a resolver called without it must
apply its strictest gate (`finalized` only). A `null` result is reported
`missing`. To classify a refusal instead, throw `AttestationRefRejection` with
disposition `"fail"` (`invalid-binding`), `"error"` (`invalid-shape`) or
`"indeterminate"` (`unresolved`); any other error propagates.

```ts
import { AttestationRefRejection, type VerifyBundleDeps } from "@kynesyslabs/dacs";

const resolveAttestationRef: VerifyBundleDeps["resolveAttestationRef"] = async (
  ref,
  jobId,
  parties,
  outcome, // undefined on a direct three-argument call: use the strictest gate
) => {
  const artifact = await myVerifiedStore.read(ref.anchor.locator, outcome);
  // No qualifying carrier is indeterminate, not absence (CORE §5.1 SR2-12).
  if (artifact === undefined) {
    throw new AttestationRefRejection("indeterminate", "no verified carrier");
  }
  return artifact; // null only when absence is established
};
```

Artifacts emitted by early SDK releases with flat `{ kind, id }` references or
`{ rail, txHash, kind }` transaction refs fail the current validators, and
normative producers, including `buildTwoSidedBundle`, reject them.

`verifyBundle` and `verifyBundleCore` no longer read artifacts of those early
shapes: such an input is refused with `not an attestation bundle`, whether it
is a whole early-shape bundle or a current bundle that carries one early-shape
reference.

To compute the address of an artifact, use the typed address helper exported
by the module that produces it, such as `compositeVerificationAddress`,
`fixedPriceAgreementLogicalAddress`, or `bundleAddress`.

The public `attestationAddress`, `paymentEvidenceAddress`, `ratingAddress`, and
`bundleAddress` builders validate a canonical JID-1 uppercase ULID before
assembling an address or hashing a job-specific preimage. The `jid1*` helpers
retain the same boundary. To read historical non-JID-1 artifacts, select
`legacyAttestationAddress`, `legacyPaymentEvidenceAddress`, `legacyRatingAddress`,
or `legacyBundleAddress` explicitly; these preserve the historical address bytes
and segment checks. New current-profile jobs use the public builders.

## Doctor

The package ships a read-only preflight command:

```sh
dacs doctor --offline
dacs doctor --json --rpc https://node2.demos.sh
dacs doctor --json --rpc-file ./rpc.url
dacs doctor --json --wallet-secret-file ./wallet.secret --rpc https://node2.demos.sh
```

It checks runtime/package state, optional RPC reachability, secret redaction,
and rail availability without funding, transferring, anchoring, or
broadcasting. Five checks are not done by doctor and always report `blocked`:
wallet balance, wallet nonce, StorageProgram binding resolution, read-visible
anchor completion, and cost estimate. Each one's remediation says why, or which
API to use instead (for example `anchorAndWait` for anchor completion).

In online mode, with an RPC URL (`--rpc`, `--rpc-file` or `--rpc-env`), the `node.build` check reads the node's `GET /version` (4 KiB
limit, 5 second deadline, redirects not followed) and compares its commit with
the build the SDK's recorded node replies were captured against (the pin ships
inside the package). It only runs when the RPC URL has no path,
query or credentials (for example `https://node2.demos.sh`), because `/version`
is read from the origin, which drops credentials, and a routed URL such as
`https://host/tenant/rpc` may reach a different backend. A match is `pass`; a
different build is `warn`; a routed or credential-bearing RPC URL, a redirect, a
node that cannot be reached, has no `/version` endpoint or sends an unusable
reply is `skip` with `node build unknown (no build RPC)`; a routed or
credential-bearing URL makes no request. This check never changes the exit code.

The package supports installation on Node `^20.19.0 || >=22.12.0`.
Purchase, key and wallet operations require `^22.22.2 || ^24.15.0`.
The doctor's runtime check and generated projects use that narrower range.

Secrets must not be passed directly as command-line values. Direct `--rpc` only
accepts origin-only URLs such as `https://node2.demos.sh`. For RPC URLs with
credentials, path tokens, query strings, or fragments, use `--rpc-file <path>`,
`--rpc-file -`, or `--rpc-env <name>`. For wallet secrets, use
`--wallet-secret-file <path>`, `--wallet-secret-file -`, or
`--wallet-secret-env <name>` so secret material
does not appear in shell history or process listings.

Exit codes are stable:

- `0`: all required checks passed or warned. Because the five checks above
  always report `blocked`, a run with no failed check exits `5`.
- `1`: at least one non-RPC check failed.
- `2`: invalid CLI usage.
- `3`: requested RPC check failed.
- `4`: unexpected doctor internal error.
- `5`: at least one required check is `blocked` (not done by doctor).

### Canonical JSON compatibility

The canonical API follows RFC 8785 plus DACS CF-1 as clarified in
DACS-Standard `4df6294b8d1cfc047af456d3d5ce84cd9b3b9983`: string values are
NFC-normalised, while object member names are preserved and sorted by their
original UTF-16 code units. Canonically equivalent NFC/NFD names are distinct
signed members; the SDK does not merge or rename them.

SDK versions before this repair incorrectly normalised member names. A
historical artifact affected by that behavior must retain its original bytes
and producer/release provenance and be handled through an explicitly selected
legacy verification/quarantine policy. Current hashing and signing never
silently rewrite, re-hash, or re-sign those bytes as a current artifact; a
signature that only verifies under the old non-conforming transformation is
rejected by the current verifier.

## Imports

The package ships ESM with subpath exports so the substrate-free surface can be
used without pulling in `demosdk`:

| Import | Needs `demosdk` | Use for |
| --- | --- | --- |
| `@kynesyslabs/dacs` | optional (`createAgent` needs `demosdk`) | pure verification, or building live agents |
| `@kynesyslabs/dacs/substrate` | optional (lazy at runtime; `initialize()`/`connect()` need `demosdk`) | Demos adapter (`DemosAdapter`); importing, constructing, and explicit-owner HTTP scans work without `demosdk`; `raw` is available after `await adapter.initialize()` or `await adapter.connect()` |
| `@kynesyslabs/dacs/write-attempt-guard` | yes, exactly 4.0.35 | a check before each signature and send of one connected demosdk wallet |
| `@kynesyslabs/dacs/cli` | no by default | read-only doctor helpers |
| `@kynesyslabs/dacs/rails` | no | x402 buyer settlement and seller paywall, evm-erc20, provider-injected AP2 and Solana SPL safety cores, and optional AP2 admission/provider/replay adapters |
| `@kynesyslabs/dacs/registry` | no | resolve steward-signed rails/recipes; rail dispatch |
| `@kynesyslabs/dacs/commerce` | no | role-local fixed-price x402 coordination and payment-evidence handshake |
| `@kynesyslabs/dacs/canonical` | no | JCS / decimals / content hashing / CF-4 addressing |
| `@kynesyslabs/dacs/crypto` | no | Ed25519 + §7.7 domain-separated signing |
| `@kynesyslabs/dacs/artifacts` | no | spine artifact types + validators |
| `@kynesyslabs/dacs/identity` | no | CCI parsing + canonical Demos agent ClaimReference helpers |
| `@kynesyslabs/dacs/listing/read-only` | no | signed Listing validation and Ed25519 verification, with no signing helpers |
| `@kynesyslabs/dacs/seller/pay-dem-observer` | no | the read-only pay-dem transfer observer and `readNativeSendAmount`, the rule it reads an amount by |
| `@kynesyslabs/dacs/evidence` | no | checks a stored record against a trusted block, says what one write did, and exports `MAX_WRITE_PROOF_AGE_MS`; also runs in a browser |

The commerce coordinator is an explicit production x402 profile, not a generic
`pay-*` dispatcher. It binds the supported Standard revision plus the verified
registry/rail/network and seller-orchestrator topology, separates buyer and
seller operations, and uses durable cursor/claim/ack outboxes. See
[the fixed-price x402 coordinator guide](./docs/fixed-price-x402-coordinator.md)
for the store, authentication, reconciliation and terminal-failure contracts.

The optional signed `pay-alternative` Listing profile is documented in
[the alternative-payment projection guide](./docs/alternative-payment-projection.md).

Sellers use `createX402Paywall` as the framework-neutral HTTP protocol adapter
and compose it with the authenticated seller spine. It settles or reconciles
the retained payer authorization before durable fulfilment, while PC-7 payment-
evidence anchoring catches up independently. See
[the seller x402 paywall guide](./docs/x402-seller-paywall.md) for the exact
ordering, recovery, and post-settlement failure contract.

Funded unattended buyers should place every rail behind the shared
[wallet-wide spend authority](./docs/wallet-spend-authority.md). It durably
enforces balance reserve, fee, rate, rolling, cumulative, counterparty,
concurrency and approval limits across jobs, rails and processes; ambiguous
effects remain charged until rail-authenticated reconciliation.

The Demos adapter and live rail clients are optional peers: install
`@kynesyslabs/demosdk` for `createAgent`, and `@x402/core`, `@x402/evm`,
`@x402/fetch`, plus `viem` for the corresponding live rails. Pure artifact,
verifier, canonical, and injected rail-core consumers do not install those
integration trees. CI installs the packed tarball in an external strict
NodeNext TypeScript project twice: once with every optional peer omitted, and
again with the live peers present. Both passes keep `skipLibCheck` disabled.
The SDK-owned `DemosRawClient` boundary prevents demosdk's internal declaration
graph from leaking into consumers; applications can explicitly narrow the
unstable `raw` escape hatch when they intentionally depend on demosdk types.

### Per-attempt write guard

`installWriteAttemptGuard(demos, guard)` from `@kynesyslabs/dacs/write-attempt-guard`
makes one connected `Demos` instance call `guard()` right before each signature
and each POST attempt of a write. The check runs after demosdk's preparation
awaits and again before every transport or RPC retry, so a stop marker that
appears while a call waits stops its next attempt. Only an `undefined` return
passes. A value the guard throws reaches the caller unchanged, even through
demosdk's `{ result: 500 }` envelopes. Any other return value refuses with
`WriteAttemptRefusedError` (`code: "write_attempt_refused"`). A refusal before
the first POST means that call sent nothing; a refusal of a retry does not undo
an earlier attempt that may have reached the node. Unsigned `nodeCall` reads and
other instances are not checked. There is no uninstall.

Install it right after connecting the wallet. It supports ed25519 wallets only;
another algorithm, and the deprecated raw-key signers `tx.signWithAlgorithm`,
`transactions.sign`/`signWithAlgorithm` and `DemosTransactions.sign`/`signWithAlgorithm`,
refuse with `write_attempt_unsupported_signer`. The guard was reviewed against
demosdk 4.0.35 and the Axios 1.22.0 ESM module that demosdk itself resolves; it
checks requests on that Axios copy. Install exactly those versions, with one
Axios copy that both demosdk and `@kynesyslabs/dacs` resolve (npm's usual
hoisted layout). With any other demosdk, a separate Axios copy under demosdk,
or a request interceptor registered on that Axios before the first install,
installation throws
`WriteAttemptInstallError` with `code: "write_attempt_install_invalid"` and
changes nothing.

## Package artifacts

`npm pack` runs a clean build before it creates the tarball, so a package made
from a source checkout contains every declared ESM, type, and CLI export. To
reproduce the release-candidate checks locally:

```sh
npm ci
mkdir -p package-artifacts
npm run package:verify -- --output-dir package-artifacts/core
npm run release:set:verify -- --output-dir package-artifacts/release-set
```

The verifier creates the package twice and requires byte-identical tarballs,
checks every declared export, records source/lockfile/toolchain and artifact
digests, and installs the exact tarball in a fresh Bun consumer. It then removes
the consumer's `node_modules`, performs a frozen rematerialization with an empty
cache and an unreachable loopback registry, and reruns the substrate-free
`canonical` and `artifacts` imports. CI uploads the
core tarball and `provenance.json` for the exact checkout SHA. The release-set
verifier additionally requires byte-identical tarballs at one version, with
identical compatibility metadata, for every package of the five-package policy
that is ready; a private or absent package is reported "not ready" and skipped.
With `--strict`, which only the gated publish workflow passes, it refuses unless
all five are releasable at the planned version and every package's internal
dependencies come earlier in the policy order, and each archive must hold the
files the policy requires, byte-equal to their source, and none it forbids. It emits exact
checksums, one CycloneDX SBOM per package and combined release provenance. Each
SBOM is rooted at its package's archive, identified by the archive's SHA-512,
and lists only that archive's dependency closure. It is generated twice and
must come out byte-identical, with no timestamps, serial numbers or local paths.
Provenance records each SBOM's SHA-256, the archive digest it is bound to and
the dependency-graph identity of the consumer lock it was generated from. That
consumer's `package.json` and `package-lock.json` are kept under
`sbom-consumers/<label>/`. With `--strict`, a package without such an SBOM
refuses the set; otherwise it is warned and its SBOM fields are left out. These
are qualified package candidates, not evidence that the packages were published
to npm.

Registry/container acceptance writes evidence to the new directory passed to
`--output-dir`. Handled failures after preflight (an exit, SIGINT or SIGTERM)
retain partial evidence in that directory. Power loss or SIGKILL can leave the
reserved directory empty, and the temporary copies staged under the runner's
temporary directory may not survive a reboot. Run on a host with Docker/Compose,
curl 8.4+, GNU mv, Node.js `^22.22.2 || ^24.15.0` and npm. The run accepts only
npm 11.19.0, first on `PATH`. If the host has another version, install that one
into a temporary directory from the same shell:

```sh
npm_prefix=$(mktemp -d)
npm install --global --prefix "$npm_prefix" --ignore-scripts npm@11.19.0
export PATH="$npm_prefix/bin:$PATH"
```

Create the parent first and choose a fresh output directory for each run:

```sh
mkdir -p registry-container-artifacts
review_parent=$(mktemp -d registry-container-artifacts/review.XXXXXX)
npm run acceptance:registry-container -- --output-dir "$review_parent/evidence"
```

The ignored `registry-container-artifacts/` path keeps evidence from becoming
untracked package inputs. A directory outside the repository also works. Other
nonignored in-repository output paths appear as untracked files and make
`npm run package:verify` refuse packaging until those files are added, ignored
or removed.
Acceptance requires explicit completion and consistent policy outcomes. npm HTTP
responses have byte and time limits. Commands wrapped with `run_bounded` have
deadlines. Failed runs retain collected evidence, including structured
`doctor.json`, `doctor.log` and the recorded exit status when available.
The acceptance audits the generated consumer's tree by advisory ID against
`scripts/registry-container-audit-baseline.json`. On pull requests an advisory
ID outside that baseline is a warning, unless it is high or critical on a
direct dependency of the consumer; the scheduled drift job, manual runs and
release paths fail on it (see the audit policy in [SECURITY.md](./SECURITY.md)).
`Publish gated npm prerelease` publishes only after that acceptance passes with
drift enforced. It replaces `publish-prerelease.yml`, which older refs still
contain, so publication credentials must belong only to the new workflow and its
`npm-prerelease-gated` environment (owner steps in the runbook below).
Production publication remains blocked by #191.

Maintainer-controlled prerelease publication and first-release credential
bootstrap are documented in
[the npm prerelease release runbook](./docs/npm-prerelease-release.md).

## License

MIT — matching the DACS standard.
