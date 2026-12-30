# `dacs-seller-http/v1`: the buyer-to-seller wire

> **Status: SDK wire definitions ready for review; composition qualification pending.**
> The implementation decisions below define this library change. Seller and
> client integration remains a release qualification requirement. The wire runs only
> under testnet profile TP-1 ([testnet-profile-tp1.md](testnet-profile-tp1.md)).

`@kynesyslabs/dacs/wire` defines the HTTPS wire between a buyer and a seller's
own endpoint: the route table, the signed request and response envelopes, the
seller session delegation, the discovery document and endpoint proof, their
exact signing bytes, and validators. It has no HTTP server or client. Its one
store is the seller's request journal
(`openWireRequestJournal`), a local directory. Its I/O is that directory and
the journal's restart probe. On an effect route the
`reserve()` that `checkWireRequest` returns writes and syncs journal entries
synchronously, so it blocks the calling thread for those writes. Opening the
journal runs the restart probe, which starts two Node child processes one
after the other with `spawnSync` (each limited to 5 seconds), so opening
blocks the calling thread until both exit. The seller host (`@kynesyslabs/dacs-seller`) and the
buyer client (`@kynesyslabs/dacs-client`) are its intended consumers.

It is the wire the buyer plugins run today, ported from the plugin
implementation, with two enumerated changes (D6 domains and profile, D7
exact-bytes admission) and two new parts (discovery and endpoint proof, the
TP-1 identity gate). Host admission additionally requires the replay and
Agreement context checks described below. Unless a section says otherwise, behaviour is the
plugin's. The plugin implementation is not public. Where this SDK pins a ported
behaviour, the table names its own source and tests. Original-plugin captures are replayed by `test/wire/originalFixture.test.ts`
in the repository, with separately identified adaptations and immutable message bytes.
Other claims about the plugin still require composition qualification.

| What | Pinned in this SDK by |
|---|---|
| Route table, including the context route | `src/wire/routes.ts`; `test/wire/wire.test.ts` |
| Envelope, signing bytes, header | `src/wire/envelope.ts`, `src/wire/validate.ts`; `test/wire/envelope.test.ts` |
| Delegation | `src/wire/delegation.ts`; `test/wire/delegation.test.ts` |
| Response and client half | `src/wire/response.ts`; `test/wire/response.test.ts` |
| Limits | `DACS_SELLER_HTTP_LIMITS` in `src/wire/routes.ts`; `test/wire/wire.test.ts` |
| Raw JSON admission | dacs-sdk `3904d70` `src/canonical/rawJson.ts:92-212` (`admitRawJson`) |
| Discovery and endpoint proof | new: `src/wire/discovery.ts`; `test/wire/discoveryLifetime.test.ts` |

## Implementation decisions and release scope

The SDK implements one buyer-to-seller transport, `dacs-seller-http/v1`,
without a fallback to the plugin signing domains. Its definitions and validators
ship in `@kynesyslabs/dacs/wire` (`./wire`);
HTTP hosting and clients belong to their consuming packages. The seller's durable
request journal ships here (`openWireRequestJournal`).
The only supported profile is experimental TP-1 on the approved Demos testnet
identity. This change does not enable a mainnet identity or a mainnet release.

These are the wire, package layout and profile choices implemented here.
Merging the library does not qualify a seller/client composition: the retained
effect paths and the checks listed in the TP-1 declaration remain pending
before that composition can be released. The declaration and register retain
that proposed status until the checks run.

## Routes

All signed routes are `POST` with a JSON body and the signed envelope in the
`x-dacs-seller-peer` header. A request goes to the seller's `publicEndpoint`,
which is an origin (see the discovery document), followed by the route path.
Paths are matched exactly against the raw request
target; a query string, trailing slash, other case or encoded alias is not a
route (`findDacsSellerHttpRoute`).

| Route | Effect | Mounted |
|---|---|---|
| `POST /dacs/v1/agreements/proposals` | effect | always |
| `POST /dacs/v1/agreements/state` | read | always |
| `POST /dacs/v1/commitments` | effect | always |
| `POST /dacs/v1/payments` | effect | always |
| `POST /dacs/v1/bundles/request` | effect | always |
| `POST /dacs/v1/bundles/countersignature` | effect | always |
| `POST /dacs/v1/bundles/buyer-copy` | read | always |
| `POST /dacs/v1/commitments/signature` | effect | seller option commit-on-signature |
| `POST /dacs/v1/agreements/context` | effect | seller option context route |
| `POST /dacs/v1/agreements/context/challenge` | read: no journal operation, never answered as readback | seller option context route |
| `GET /.well-known/dacs-seller.json` | read | always; signed document, no envelope |
| `POST /dacs/v1/sessions/begin` | session: no request envelope, no wire journal operation | seller host option `delegatedSessions` |
| `POST /dacs/v1/sessions/bootstrap` | session: no request envelope, no wire journal operation | seller host option `delegatedSessions` |
| `POST /dacs/v1/sessions/identity` | session: no request envelope, no wire journal operation | seller host option `delegatedSessions` |
| `POST /dacs/v1/sessions/commands` | session: no request envelope, no wire journal operation | seller host option `delegatedSessions` |
| `POST /dacs/v1/sessions/replies` | session: no request envelope, no wire journal operation | seller host option `delegatedSessions` |

The five session routes (`DACS_SELLER_SESSION_PATHS`) take a JSON body of at
most 64 KiB. The seller's session handlers authenticate them, not the wire.

A `payments` answer `indeterminate` with reason `demos-amount-unreadable` says that
the node shows the reported transfer as included without an amount the seller can
read. It says neither paid, rejected nor failed. The operator finds the transfer
in `dacs-seller status`; a person must check it on the chain and settle it with
the buyer.

A seller with delegated sessions can include `nextStartFreeInMs` in its
public `GET /status` response. Zero means a start is free now. A positive
value gives the wait in milliseconds, rounded up to whole minutes. This
unsigned hint reserves no place and promises no admission.

### Session replies

`POST /dacs/v1/sessions/replies` carries a seller question back to the buyer
during the context step. The buyer sends canonical JSON with exactly
`requestId`, `jobId`, `capability`, `delegation` and `answer`. Use the live
identity capability and signed delegation for that job. Append `-reply-1` to
the begin request ID and increment the number by one after each question.
The first answer is null. Each later answer has `to` (the preceding request
ID), `status` and `body` (up to 61,440 bytes). Send 200 with the result or
a refusal status with `{ "error": "code" }`. The whole request must fit in 64 KiB.

A 200 response is canonical JSON of at most 64 KiB. Check the
`x-dacs-session-answer` proof against the exact request and response bytes.
Every response has `kind` and `jobId`. Each question also names `buyer` and
`seller`. A `challenge` adds `idempotencyKey`. Both `identity` (check the
presentation) and `record` (read the saved result) add `identityBundle`
and `requirement`.

After five seconds without a question, or when another request takes its
place, the request returns `none`. Repeat the same bytes after `none` or
a lost response. The seller saves the last question before signing it and
signs it again on a repeat. An old request, changed bytes under the same ID
or an answer to a different question gets an unsigned 409. A provider call
waits up to ten seconds for its answer.

### Context challenge

`POST /dacs/v1/agreements/context/challenge` asks the seller for a session
nonce before any Agreement exists. It has no journal operation, and it is never
answered as readback, under an expired delegation or otherwise
(`isReadRoute` is false for it).

- Request body: `{"scope":{…}}`, the context scope's ten keys: `source`,
  `wallet`, `jobId`, `buyer`, `seller`, `listingPin`, `rail`, `payee`, `price`
  and `generatedAt` (every key of the context scope except `buyerBundleHash`).
  The envelope's `agreementHash` is `sha256(JCS(scope))` over those ten keys.
- Answer body: `{"sessionNonce":"<64 lowercase hex>","expiresAt":<uint ms>}`,
  signed like any answer (`signWireResponse`) and checked with
  `verifyWireResponse`. A refusal is `{"error":"<code>","message":"…"}`.
- Lifetime: a seller host gives every challenge one lifetime, 600,000 ms
  (10 minutes). A challenge used at or after its `expiresAt`, or after a newer
  challenge replaced it, is refused with `context_challenge_expired` (409).
- Issuing and consuming nonces is the seller host's ledger. The wire signs and
  authenticates the envelope; it does not compare the scope with the Listing.
- Hosts admit challenge and context requests through
  `admitPreAgreementRequest`; `checkWireRequest` refuses both routes with
  `wire_route_requires_preagreement` (500), before participant authority reads.

## Pre-Agreement admission (challenge and context routes)

`admitPreAgreementRequest(opened, check)` admits exactly `route: "contextChallenge"`
or `route: "context"`, with no Agreement and no deadline. Its fields are
`RequestCheck` minus `artifacts`, `commitment`, `agreement`,
`readCommitmentReceipt` and `signedListing`, plus `route`. There is no readback
on either route. A host that has been stopped refuses before it calls this
function (the seller host answers `seller_stopped`, 503).

The host's own options (`listingPin`, `retained`, `artifacts`) must be plain
data; one that is not is refused `wire_input_invalid` (500), or
`seller_retained_agreement_required` (500) for `retained`, before any numbered
step. After that the first failing step decides the refusal. The steps run in
this order:

1. The body is at most 64 KiB, or the request is refused `bad_json` (400)
   before any check of the request.
2. The TP-1 binding.
3. The envelope was opened under that binding.
4. The purchase tuple kept for the job.
5. Current participant authority.
6. The lifetime override.
7. The declared route matches the request path.
8. Audience.
9. Request expiry.
10. CF-5 admission of the body, then the method, path and raw-byte hash.
11. Listing pin.
12. Exact retained members, job, scope hash and parties.
13. Required delegation.
14. Live delegation scope.
15. Context journal handle.
16. Readiness.
17. Return.

Every refusal before return writes nothing. The header limit is 4,096
characters and the body limit is 64 KiB.

The host supplies `retained.agreementHash` as `challengeScopeHash` on challenge,
and `contextScopeHash` on context, computed over its retained scope. Both
routes compare the signed job, scope hash, buyer and seller. Challenge takes
exactly those four retained members; context also requires `accepted: boolean`.
A supplied delegation must be live now and scoped to buyer, seller, Listing,
job and profile; the request must not outlive it. `requireDelegation: true`
refuses absence; direct requests are admitted when that option is false or
omitted, with `delegationExpiresAt: null`. Verifier errors retain their causes.
No Agreement deadline is consulted and an expired delegation is refused.

`ready` must be boolean. With `ready: false`, challenge always refuses
`seller_not_ready` (503); context refuses unless the host-set `retained.accepted`
is true. Neither flag comes from the request. Scope validation against the
Listing is the host's duty.

The host keeps one admission record per job. Its state is `intent` (the host
has asked for a capacity hold and has not accepted the presentation),
`admitted`, `running`, `compensating` (the host is undoing the work),
`settled` or `aborted`. A host may set `retained.accepted` to true only in
these cases, and only when it retains the exact original accepted presentation
whose scope hash is this request's `contextScopeHash`:

- the record is `admitted` or `running`;
- the record is `settled`, `inspectWireOperation` reports a completed context
  outcome with the same immutable binding (`wireOperationBinding`), and the
  host has verified that outcome at its source.

In every other case the flag must be false and gives no authority: the record
is `intent`, `compensating` or `aborted`, or it is `settled` without a
completed context outcome.

A host that holds a settled job's completed outcome may answer from inspection
only: return the outcome's exact bytes without calling `reserve()`, starting an
attempt, taking a capacity hold, starting work or writing a party Vet (identity
check) record. That works while the host is draining and at capacity. If
revalidation at the source fails, it answers `seller_source_unavailable` (503)
and leaves the outcome intact.

The seller host (`@kynesyslabs/dacs-seller`) does not answer settled jobs this
way. It always passes `retained.accepted: false` on the context route, and an
accepted presentation sent again gets `session_admission_unavailable` (503),
or `seller_not_ready` (503) while the host is draining, for as long as the job
keeps its purchase tuple. Once the settled job is retired and its tuple is
removed, the answer is `context_job_closed` (409), draining or not.

The frozen result is `{route, body, delegationExpiresAt, reserve?}`. Use its
admitted body. Only context has `reserve()`: the host calls it after it has
written its admission record and done its capacity and per-buyer accounting.
It rechecks current authority, request expiry, then delegation expiry if
present, before any journal write. The challenge ignores `requestJournal`;
context requires the SDK journal before readiness.

## Limits (unchanged)

| Limit | Value |
|---|---|
| Request body | 64 KiB |
| Response body | 512 KiB |
| Receiver's window (`expiresAt - now` by the receiver's clock) | at most 60 s, as in the plugin; the seller's override (`checkWireRequest`'s `maxLifetimeMs`) must be an integer from 1 to 60,000 ms or the call fails with `seller_configuration_invalid`. The buyer's window for answers is 60 s. A seller window below the buyer's request lifetime plus the clock difference refuses honest requests |
| Signer's lifetime (`expiresAt - now` by the signer's clock) | **new:** at most 30 s (`maxSignedLifetimeMs`), default 30 s, for requests (`signWireRequest`'s `lifetimeMs`; above it is a `TypeError`) and answers (`signWireResponse`'s `lifetimeMs`; above it, or a `maxLifetimeMs` given to `signWireResponse`, fails with `seller_configuration_invalid`) |
| Clock difference tolerated (`maxClockSkewMs`) | **new:** 30 s. A signer's 30 s lifetime inside a receiver's 60 s window passes with the signer's clock up to 30 s ahead of or behind the receiver's (less transit time); a buyer backdates a delegation's `notBefore` by 30 s; the request journal never drops a reservation, so no journal clock can release one a worker still accepts. The plugin signed 60 s answers into a 60 s window, so any seller clock lead refused every answer after the seller had acted |
| Envelope header | at most 4,096 base64url characters |
| Explicit-resume header (`x-dacs-seller-resume`) | at most 4,096 base64url characters, checked before decoding; its `expiresAt` is after the verifier's clock and at most 60 s ahead of it, and at most 30 s ahead of the signer's clock |
| Explicit-resume scope pointer (`x-dacs-explicit-resume-scope`, command path only) | at most 4,096 base64url characters, one copy; see "Resuming a delegated payment" |
| Lookup header (`x-dacs-replay-only`, command path only) | the value `1`, one copy; see "Looking up a delegated payment" |
| Seller session delegation | at most 24 h (`expiresAt - notBefore`) |
| Discovery document | at most 16 KiB, valid at most 10 minutes (new) |

## Signing domains

The signed bytes of every wire message are its domain followed by the RFC 8785
(JCS, with CF-1 values-NFC) canonical form of its payload:

| Message | Domain | Replaces (plugin) |
|---|---|---|
| Request | `dacs-seller-http:v1:request:` | `dacs-chatgpt-plugin:loopback-seller-peer:v1:` |
| Response | `dacs-seller-http:v1:response:` | the same request domain (the plugin signed both kinds under one domain) |
| Seller session delegation | `dacs-seller-http:v1:delegation:` | `dacs-chatgpt-plugin:seller-session-delegation:v1:` |
| Discovery document | `dacs-seller-http:v1:discovery:` | none (new) |
| Explicit-resume proof | `dacs-seller-http:v1:explicit-create-resume:` | none (new) |

**These are SDK wire domains, not DACS-Standard artifact domains.** The
Standard's signature domain separators (the registry of CORE §B.7,
`spec/CORE.md:470-521` at `d45c0a2`; the SDK's `SIGNATURE_DOMAIN_SEPARATORS`) sign DACS artifacts:
Listings, bundles, Agreements, settlement evidence and the rest. A wire
signature authenticates one transport message between two parties and is
never a DACS artifact signature: it does not authorize an identity
presentation, a storage write, an Agreement or a payment. No wire domain is a
Standard signature domain or hash-domain tag (`dacs-sealed-bid:v1:`,
`dacs-sb3:v1:`, `dacs-ap2-idem:v1:`), and none is a prefix of one or has one
as its prefix. The Standard does not standardise this transport yet. CORE
SIG-4 (`spec/CORE.md:590` at `d45c0a2`) gives an artifact kind outside the
registry the form `dacs-x-<kind>:v<version>:`. These domains do not take
that form, because the SDK reads SIG-4 as covering artifact kinds, not
transport messages. They also sign `domain ‖ canonical(payload)`, not
§B.7's `separator ‖ artifact_hash`. The Standard has not ruled on this, and the register
records it as G12. Making it normative is a separate proposal to the Standard
until the Standard adopts it, this document is the SDK's own
description. There is no compatibility arm for the old plugin domains.

## Request and response envelopes

Header `x-dacs-seller-peer` is the base64url (no padding) encoding of the
canonical JSON `{payload, signature, delegation?}`. `signature` is the 64-byte
Ed25519 signature. Producers write canonical base64url; receivers also accept
128 hex characters, with or without one `0x` prefix. The same holds for the
discovery document's `signature`. `delegation` is optional on a request and
never present on an answer. A buyer may send one to any seller, and the seller
verifies it whenever it is present (`openWireEnvelope`), with the full delegated
checks below. A seller that requires delegated sessions (`requireDelegation`)
also refuses a request without one (`peer_delegation_required`). So a buyer
never needs to know that setting: one that signs with a delegated session key
is accepted by every seller, and one that signs with its wallet key is told
plainly when a seller requires a delegation.

Request payload, exact fields:

| Field | Value |
|---|---|
| `version` | `"1"` |
| `kind` | `"request"` |
| `method` | `"POST"` |
| `path` | exactly one of the route table's signed paths (no other spelling: a trailing slash, double slash or other case is `peer_envelope_invalid` at signing and opening, before anything is reserved) |
| `bodyHash` | sha256 hex of the exact body bytes sent |
| `jobId` | canonical job ID (26-character uppercase Crockford ULID) |
| `buyer`, `seller` | `did:demos:agent:<64 lowercase hex>`, different |
| `listingPin` | `{listingId (1–128 URL-safe ASCII characters: [A-Za-z0-9._~-]), version (positive integer), contentHash (64 hex)}` |
| `agreementHash` | 64 hex: the Agreement's hash; for challenge/context, the exact challenge/context scope hash |
| `nonce` | canonical base64url, 22-86 characters |
| `expiresAt` | Unix ms; the buyer signs at most 30 s after its own clock, and the seller requires `now < expiresAt <= now + 60 s` by its clock |
| `profile` | **new (D6):** `{id, revision, base, chainIdentity, pinVersion}`, see below |

A response payload is the request payload with `kind: "response"`, `bodyHash`
of the exact response body bytes, its own `expiresAt` (at most 30 s after the seller's clock; the buyer accepts
`now < expiresAt <= now + 60 s` by its clock), and two more
fields: `requestHash` (sha256 of the canonical request payload, profile
included) and `status` (the HTTP status, 200-599). The seller signs every
answer to a request it opened, refusals by `checkWireRequest` and its handlers
included, with its Listing key. A request that `openWireEnvelope` refuses was
never authenticated, so it has no payload to answer: the seller answers it
unsigned, and the buyer treats an unsigned answer as no answer (the request may
or may not have been received, and is retried or read back, never taken as a
refusal or a result). The buyer verifies a signed answer against
the seller claim of the verified Listing and requires every request field,
the profile among them, to be echoed exactly.
No delegation ever authenticates or accompanies an answer. A response header
with a `delegation` member is refused (`peer_envelope_invalid`), including
when `openWireEnvelope` is called with `requireDelegation`; a response never
meets that requirement (`peer_delegation_required`). `signWireEnvelope` also
refuses an answer given a delegation, before its signer is called.

Request signers: the buyer key directly, or a session key the buyer's wallet
delegated (below). The seller additionally binds the request to the HTTP
exchange: audience, expiry and lifetime, method, path and `bodyHash`, Listing
pin, and the delegation's scope, Agreement deadline and expiry
(`checkWireRequest`). `checkWireRequest` takes only the frozen envelope that
`openWireEnvelope` returned, verified under the same binding; the SDK keeps a
private record of the envelopes it verified, so a payload, delegation or copy a
caller assembles is refused (`peer_request_unverified`) and no unverified
request reaches effect handling. `checkWireRequest` also admits the exact received body
bytes (D7) before comparing their hash, and returns the admitted body; effect
handling uses that body, never a separately parsed copy. A request
authenticated only by an expired delegation, or one that outlives a live
delegation, can reach only the two readback routes (`agreements/state` and
`bundles/buyer-copy`), where it is `readbackOnly`. Both pre-Agreement routes
are never answered as readback.
The buyer decides readback by its own clock, so a readback request signed just
after the delegation expired by the buyer's clock is answered even while the
seller's clock is still before that expiry. Effect routes fail with
`peer_delegation_expired` before a checked body reaches their handlers. The
wire refuses even a retry of a journaled effect on an effect route after
delegation expiry; a nonce reservation never extends that authority. The plugin's
request body checks and its context-scope check stay with the seller package.

**The seller's order of checks.** Each seller entry point reads its options
once and checks its TP-1 binding and current connection first. Then, in
order (`purchaseProfile` is the tuple the seller kept for the purchase,
below):
1. `openWireEnvelope(header, "request", options)`: the kept tuple, before the
   header is read; the header's admission (D7) and members; the received
   profile (below); the payload; the delegation (its wallet signature, then
   its participants' authority); the signature; then the participants'
   authority for the job. The trusted `readAuthority` is asked about
   participants and a job only once a signature authenticates them (the same
   holds in `verifySellerSessionDelegation` and `verifyEndpointProof`), so an
   unsigned header triggers no participant or session read. A refused
   request is never decoded into a value the seller holds, so it gets no
   signed answer (above).
2. For ordinary routes, `checkWireRequest(opened, check)`: the envelope `openWireEnvelope`
   verified under that binding; the kept tuple again; the lifetime override;
   audience; expiry and lifetime; the body's admission; method, path and body
   hash; the Listing pin; the job and Agreement the host retained; a required
   delegation; the delegation's scope, Agreement deadline and expiry.
   Every request, on every signed route, direct or delegated, requires
   `retained: {jobId, agreementHash, buyer, seller}`: what the seller host
   retained for that job before this request (the retained Agreement's hash
   and parties; for an initial proposal, see below). Challenge and context
   use the pre-Agreement entry and retained scope hashes described above. It is read once, as data, and never taken from
   the request's envelope. The proposals, commitments and commitment signature
   routes also require `allocated`, a boolean the host computes from its own
   records (`WireRetainedStage`); every other route refuses it.
   An initial proposal has no earlier retained state: the host admits the
   body bytes with `admitWireRequestBody`, validates the draft Agreement in it
   against its own Listing and offer, and then retains that draft's `jobId`
   and its Agreement hash (`contentHash` over the unsigned draft, as the SDK's
   fixed-price exchange computes it; computed by the host,
   never read from the envelope), and the draft's buyer and seller. For that
   route the comparison proves only
   that the signed envelope and the admitted body name the same draft; the
   draft itself goes in `artifacts`. A missing or
   malformed record fails with `seller_retained_agreement_required` (500); a
   signed `jobId` or `agreementHash` that differs fails with `peer_job_mismatch`
   or `peer_agreement_mismatch` (409), and a signed `buyer` or `seller` that
   differs fails with `peer_agreement_party_mismatch` (409). These refusals
   come before the delegation scope, the reservation and any returned
   body, so a correctly signed request naming another job, Agreement or party
   never reaches a handler. Agreements are public on testnet (G1): the
   retained parties, not the artifacts, are what refuse another key that knows
   the job and its Agreement hash.
   Every artifact given in `artifacts`, on a direct request as on a delegated
   one, must also name the signed `jobId`, Listing pin, buyer and seller
   (parties found by role); otherwise a direct request fails with
   `peer_agreement_party_mismatch` (409) before the reservation.
   Delegated requests also require at least one host-owned proposal draft or
   retained Agreement in `artifacts`; omission, an empty list or only null
   entries fails with `peer_delegation_agreement_required`. For an initial
   proposal, the host supplies the admitted proposal draft; it must not
   substitute request-derived scope for its retained Agreement.
3. On every route that starts or commits a purchase (proposals, commitments,
   commitment signature), `checkWireRequest` then requires the
   seller's own current `ready` and refuses the request while it is `false`
   (`seller_not_ready`, 503), before any reservation; the payment, delivery
   and read routes do not read it. While `ready` is `false`, proposals,
   commitments and the commitment signature are still admitted for a purchase
   the host retains: when `retained.allocated` is true, or when
   `inspectWireOperation` shows the route's operation bound to this request's
   binding (`wireOperationBinding`). The context route is not one of these:
   `checkWireRequest` refuses it, and `admitPreAgreementRequest` applies its
   own ready and `retained.accepted` rule (see "Pre-Agreement admission").
   On the payment and delivery routes (`payments`, `bundles/request`,
   `bundles/countersignature`) and `bundles/buyer-copy`, `checkWireRequest` instead requires the job's
   finalized commitment, as the exact bytes the seller read itself
   (`commitment`), its SR-2 receipt reader (`readCommitmentReceipt`), the
   retained Agreement both parties signed (`agreement`, as bytes too), and
   its own signed Listing that the request's pin names (`signedListing`, as
   bytes too). The Listing's commit phase, validity window and
   `deadlineSecAfterCommit` are read from that Listing, never from a host's
   statement of them. It checks them as the buyer's signers do (see the
   endpoint proof section), against the retained job, Agreement hash, parties
   and Listing pin, before any reservation, including the Standard's
   post-finality checks 5 and 6 at the receipt time, TP-1's Listing shape and
   the Agreement's terms against the Listing (DACS-3 §8.5.2 checks 1-4).
   `commitment: null`, the host's own reader having found none,
   refuses the request as `peer_agreement_uncommitted` (409); omitted, it is
   `seller_commitment_required` (500).
   `checkWireRequest` writes nothing: on an effect route it returns
   `reserve()`, which re-checks current authority, then the request's expiry,
   then the delegation's (time counted from the check's start) and reserves,
   so the host does its own accounting between the two calls. A second
   reservation that reaches key publication gets `peer_request_replayed`.
   The packaged seller keeps its reservation even when the wire journal refuses
   a binding mismatch. A repeat with that key can get `peer_request_replayed`
   from accounting. `authorizeWireRequest` makes the same admission and
   re-check and returns without reserving or recording a nonce key, for a host
   answering from retained state.
   Before returning a checked body on an effect route, `checkWireRequest`
   requires `requestJournal`: the handle `openWireRequestJournal(directory)`
   returned, the only journal `checkWireRequest` accepts. Any other object, a
   host's own journal that declares itself durable included, is refused
   (`seller_replay_guard_required`) before anything is reserved. The journal
   is a local directory that every worker of the seller host opens at
   startup. It must be an existing absolute directory, not a link, owned by
   the host's user and writable by no one else; otherwise it is refused
   (`seller_replay_guard_invalid`). Each entry is written under a temporary
   name, synced, then published with `link()`, and the directory is synced
   before the call returns. Publishing is atomic and exclusive: of workers
   racing on one entry, exactly one publishes it. So an entry published
   before a crash or restart is still there after it.
   `test/wire/requestJournal.test.ts` kills workers (SIGKILL) and races two
   worker processes against it.

   The journal checks any stored outcome and the first attempt's binding
   before publishing the key (SHA-256 of canonical
   `{buyer, seller, profile, nonce}`). A mismatch verified at this check returns
   `peer_operation_mismatch` (409) before publication. Other read errors are
   reported after publication. A worker that loses the race to publish the
   first attempt also publishes its key. Reusing a key at publication is
   `peer_request_replayed` (409), and the journal never drops a key. Each
   effect is an operation, one per job and route. Its `operationId`
   (`wireOperationId`) is SHA-256 of canonical `{seller, jobId, path}`, so a
   fresh nonce, other incidental body fields, or another Agreement hash,
   buyer or tuple name the same operation. Its first attempt records the
   operation's binding, SHA-256 of canonical `{profile, buyer,
   agreementHash}`, and every later request for the operation must carry the
   same one. A verified change to the Agreement, buyer or tuple is
   refused (`peer_operation_mismatch`, 409) and never gets a second effect,
   before or after its outcome and across a restart.

   The operation's state is durable. `reserve()` resolves one of:
   - `new`: no attempt has run. Run the effect.
   - `recover`: an earlier attempt's lease ended with no outcome, and this
     attempt now holds the operation alone. That earlier attempt may have
     acted, so check the effect's own source of truth (the chain, the
     delivery store) before acting.
   - `completed`: the outcome is recorded. Answer with it, signed again for
     this request, and run nothing. It is the answer this seller gave, not a
     new reading: where it states chain or delivery state, check that again
     at its source before answering.

   `inspectWireOperation(journal, {seller, jobId, path})` reads an operation
   without changing it (no publish, no clock, no ending of a lapsed attempt):
   `none`, `pending` (whatever the lease), `ended` or `completed`. It confers
   no authority. A `completed` view is the answer this seller gave, revalidated
   at its source before re-signing. An inspection-only completed answer records
   no nonce key, so the same signed request can be answered again until it
   expires and grants no effect authority; requests that reserve keep
   `peer_request_replayed`. `listWireNonceKeys(journal)` lists every nonce key,
   those no attempt follows included, and refuses a corrupt or too large journal.

   `resumeAcceptedRequest(journal, request, now)` lets a seller continue, with
   nobody asking, an effect request it accepted and kept. It answers null unless
   the latest attempt is this request's, or the seller's own for it, and has
   ended with no outcome or run out its lease at `now`. Its `reserve()` takes the
   next attempt under a nonce derived from the request and the attempt number, so
   two continuations take one attempt, and returns a `recover` effect. Once half
   of `MAX_EFFECT_ATTEMPTS` have lapsed, the seller pauses. For an accepted
   payment, the seller can continue after a full lease interval without an
   open attempt. This can repeat through all the attempts.

   While an attempt's lease (60 s by default) is live, another request for
   the operation is `seller_effect_pending` (503). The refused request's nonce
   key is already recorded, so sending the same signed request again while it is
   unexpired is `peer_request_replayed` (409); once it has expired it is
   `peer_expired` (408). To try again, the buyer signs a new request
   with a new nonce. A delegated payment command that meets the job's live
   attempt for the same transaction and payer is answered `held` with
   `payment_in_progress` (200) instead. A payment's expiry and its
   delegation's end decide only whether it is reserved: the reserved
   payment's work is stopped by its lease and ownership, never by its
   age. Once the
   effect's own write is durable, the handler records its outcome with
   `completeWireEffect(journal, effect, { status, text })`. The outcome is
   kept once (a different one is `seller_effect_conflict`). The text must be
   a body the wire can sign: well-formed UTF-8 that CF-5 admission admits as a
   JSON object (NFC strings, no duplicate members), or `completeWireEffect`
   refuses it as `wire_input_invalid`, detail `OUTCOME-INVALID`, before it
   publishes anything. It is stored as its bytes, so a repeat returns exactly
   what the handler signed (canonical JSON would normalize its Unicode), and
   a stored record whose bytes are not well-formed UTF-8 is a corrupt store,
   never decoded with replacement characters.
   `completeWireEffect(journal, effect, null)` ends an attempt that caused no
   effect, so the next request recovers at once without spending the crash
   budget. Each attempt ends exactly once, in one exclusive journal entry:
   by its own outcome (or `null`), or,
   once its lease has run out, by the request that recovers it. Whichever is
   published first stands, so an attempt ended that way records nothing
   (`seller_effect_superseded`), and no attempt starts after an outcome. An
   ordinary request gets `seller_effect_unresolved` (500) after 16 attempts
   have been superseded, even with clean `null` ends between them. The seller's
   own pass for an accepted payment can still continue after a full lease
   without an open attempt. This does not reset the ordinary request limit. An entry the journal did not
   write (not a file, too large, a malformed outcome, attempt or end record,
   an outcome with no first attempt)
   fails closed (`seller_replay_guard_invalid`); an unreadable attempt is
   never taken as a lapsed lease. The journal refuses to open on Windows,
   where a directory cannot be synced. Each open also runs a bounded probe:
   its publisher exits before a fresh process checks retained bytes and
   exclusive retry. Failure refuses the open with `seller_replay_guard_invalid`,
   detail `RESTART-NOT-QUALIFIED`, before a handle is issued. Read
   routes need no reservation and have `reserve: null`. All authentication,
   body, retained-Agreement, commitment, scope and deadline checks precede
   the reservation.

   The host must still do three things: keep the directory on durable local
   storage shared by all its workers; make each effect idempotent at its own
   sink by `operationId`, because a worker that overruns its lease may still
   be running when another recovers; and reconcile on `recover`. That
   composition is a `not checked` entry in the TP-1 register's composition
   qualification list.

   The journal never prunes its directory, so the host must size the disk for
   it. Each request that reaches `reserve()` adds one nonce file (`k-`), a
   repeat of a completed operation included, unless its binding mismatch is
   found first. Each attempt adds one file (`o-`), its end another (`.end`),
   and the operation's outcome one more (`.done`). Nonce and attempt files are
   at most 4 KiB each. End files with an outcome and `.done` files hold the
   answer's text and are larger for a larger answer. Every file also uses an inode.

   Keep every `k-` and `o-` file, also after a request expires or a job ends.
   Without its `o-` files an operation runs again as `new`. The packaged seller
   compares the `k-` files with its own records at start, and can take a missing
   one for a request that never reached the journal. A crash can leave files
   whose names start with `tmp-` or `probe-`. The journal does not read them
   again. They may be deleted, but only while every process that uses the
   directory is stopped.
4. `signWireResponse(request, status, text, ctx)`: the kept tuple, before the
   request or the body is read; the retained request's complete shape and hash;
   the lifetime override; the body's size and
   admission; the signer's claim; then `signWireEnvelope`, which checks the
   kept tuple and the profile again before it calls the signer.

The buyer's `verifyWireResponse` takes the exact received response body bytes,
not a decoded string. It admits them before hashing and returns the admitted
body with the receipt. `authenticationHash` is SHA-256 of the base64url
canonical header after normalizing its signature to canonical base64url; it
is stable across accepted hex encodings and JSON member order or whitespace.
The hash remains unchanged for headers produced by this SDK. Both signers (`signWireRequest`, `signWireResponse`)
apply the same admission profile to the body they are about to sign
(`outgoing_body_rejected`), so neither signs a body its peer must refuse.
This changes seller behaviour: the plugin signed any `JSON.stringify(answer)`.
The seller port must produce NFC, in-profile JSON before it signs, by
normalizing its answer or refusing it earlier.

## Seller session delegation

The buyer's wallet signs, under `dacs-seller-http:v1:delegation:`:

`{version: "1", kind: "seller-session-delegation", buyer, sessionPublicKey, seller, listingPin, jobId, notBefore, expiresAt, profile}`

with `notBefore < expiresAt`, a lifetime of at most 24 h, and the new `profile`
member. A verifier refuses it before `notBefore` by its own clock, as the
plugin does, so a buyer sets `notBefore` at least 30 s (`maxClockSkewMs`)
before its own clock; a refusal comes before any seller effect. The delegation lets that session key authenticate transport toward
that seller, Listing and job until expiry; it never authorizes an identity
presentation, a storage write, an Agreement or a payment. Wallet signatures are
accepted as the 64 raw bytes, or as a string of hex or canonical base64url,
after surrounding whitespace is trimmed and any leading `0x` or `0X` prefixes
(one or more) are removed, as the plugin's `decodeSignature` does; a canonical
base64url signature that itself begins with `0x` is read as written. The
delegation always carries the canonical base64url form. Producing the bytes to sign
(`sellerSessionDelegationSigningBytes`) already requires the wallet side's TP-1
binding, so a wallet with no approved identity is never asked to sign.

## Explicit resume proof (new)

Header `x-dacs-seller-resume` carries the buyer's proof that it asks the seller
to resume one CREATE. It is the base64url (no padding) encoding of the
canonical JSON `{payload, signature}`, at most 4,096 characters (checked before
it is decoded), signed over `dacs-seller-http:v1:explicit-create-resume:`
followed by the canonical payload. The verifier also refuses a header that is
not exactly its canonical encoding (padding, member order, hex signature).

The payload has exactly these members:
`{version: "1", kind: "explicit-create-resume", buyer, seller, listingPin, jobId, path, agreementHash, requestHash, nonce, expiresAt, profile, operationId, lane, hash}`.
`path` is the effect route: one of the signed effect routes. `requestHash` is
`wireRequestHash` of the request that carries the header. `operationId`,
`lane` and `hash` name the retained CREATE the buyer asks the seller to
resume, as the seller reported it: a non-empty operation id, the non-empty
seller wallet lane and the 64-character lower-case hex transaction hash. The
verifier checks their form only; the seller compares them with the CREATE it
retained. The signer is the request's buyer, or the session key of the
request's delegation when it has one; the other never verifies.

`verifyExplicitCreateResume(header, {binding, local, request, delegation, time, ledger})`
takes the request and delegation payload `openWireEnvelope` returned (`null`
for a request without a delegation, never omitted), the verifier's clock and
an `ExplicitResumeLedger`. It checks, in this order, the binding, the header
size and encoding, CF-5 admission, the profile, the exact members, the
signature, the buyer's and seller's authority for the job, that buyer, seller,
Listing pin, job, effect route, Agreement hash, profile and request hash are the
request's (and the delegation's, when there is one), that
`time < expiresAt <= time + 60,000`, and then claims the proof in the ledger.
A refused proof is never claimed, so a mismatched request does not use it up;
a proof the ledger already holds is refused (`explicit_resume_used`), a full
in-memory ledger refuses it (`explicit_resume_ledger_full`), and a ledger that
cannot record the claim for another reason refuses it (`explicit_resume_ledger_failed`).
`signExplicitCreateResume` signs one owned copy of a payload for the buyer's own
signer, under the signer's TP-1 binding and authority (checked before and after
the signature, as `signWireEnvelope` does), with `expiresAt` after its clock and
at most 30,000 ms ahead of it. `operationId` and `lane` have no length bound
of their own, so the signer refuses a header longer than 4,096 characters
(`explicit_resume_invalid`) instead of returning it.

`ExplicitResumeLedger.claim(key, expiresAt, time)` returns, or resolves to,
whether the proof was unused; the verifier awaits it. `createExplicitResumeLedger()`
keeps claims in process memory until they expire by the latest `time` it has
been given (so overlapping verifications on different clocks cannot release a
claim another still treats as live), throws `wire_input_invalid` for an `expiresAt`
or `time` that is not an unsigned integer, throws `explicit_resume_expired` for a
proof already expired by the latest `time` it has seen, and refuses past 4,096
live ones. It does not survive a restart, so a proof can verify again after one until
its `expiresAt` (at most 60 s). A host that must keep one-use across a restart
supplies a durable ledger. The proof never starts an effect by itself: the
request that carries it still passes `checkWireRequest` and the journal.

### Resuming a delegated payment

A buyer of a delegated seller host holds no session key, so it cannot sign
this proof. Two carriers serve the two paths:

- The ordinary signed effect routes take only the signed
  `x-dacs-seller-resume` proof above.
- `POST /dacs/v1/sessions/commands` takes only the unsigned
  `x-dacs-explicit-resume-scope` pointer. A signed proof there is refused
  before the command runs: `explicit_resume_mismatch` (409), or
  `explicit_resume_invalid` (401) when it is malformed. The ordinary routes
  ignore the pointer.

The seller keeps a delegated payment's signed Deliverable CREATE before
asking for send approval. If the send is declined, the package key leaves
the command pending and the buyer receives an unsigned 503
`operation_uncertain`. A seller-supplied key object can sign the 503
`seller_stopped` with cause `explicit_resume_required`, which the seller
stores as a suspension. A stop during approval can leave no answer at all.

With either key, read fresh signed Agreement state. Its
`resumeHint: {path: "/dacs/v1/payments", operationId, lane, hash}` identifies
the unsent CREATE. A job holding more than one resumable CREATE (on either
path) gets no hint. Once the payment attempt has ended without an outcome
or its open lease has expired, the hint suffices for the pointer even
without a signed suspension. The buyer reports the same payment again
without making another transfer. If an ordinary payment report arrives
first and the journal still shows the CREATE as `prepared` or `withheld`,
the package key leaves that report pending with unsigned 503
`operation_uncertain`. Read fresh signed state before resuming.

The pointer is the base64url (no padding) of the canonical JSON
`{operationId, lane, hash}` the hint named, at most 4,096 characters. Any
other value is refused 400 `bad_request`, and a repeated header 400
`duplicate_header`, before the command runs. The pointer grants nothing by
itself: every check of the command runs again, and the seller compares it
with the CREATE it kept before the one broadcast of those kept bytes.

The resume is a new payment command with its own request ID, nonce and
expiry, and the original command's payment body.

- A different CREATE, route or payment body, a signed suspension already held
  by another resume, or a CREATE already `sending` or `applied` gets 403
  `session_scope_refused`. A matching request for an unanswered payment
  during the first attempt's lease or while another resume can still act
  gets unsigned 503 `operation_uncertain`. Neither response dispatches a
  payment. An unscoped payment command while the first one runs gets 200
  `held` with `payment_in_progress`. This answer cannot serve as a
  suspension.
- For a payment with no saved answer, the seller checks the retained
  payment, the matching wire attempt and the job's unsent CREATE.
  The attempt must have ended or its lease must have expired, and
  no command may still be acting on that payment.
- It can be sent while the delegated capability is live (at most 10 minutes
  after bootstrap). After that the capability gate refuses an explicit
  resume (`seller_session_capability_expired`). A late payment report
  without a pointer can continue a paid order once the transfer is verified
  in a block before the signed deadline. A prepared or withheld CREATE
  needs the order's own unsent bytes and current approval. If readback
  is unavailable or a stop remains in force, the write stays held.
- A resume refused again before broadcast sends nothing. The same key
  rules apply to its 503. Check fresh signed state before resuming with
  a new request ID.
- A resume whose request expires after it was accepted goes on. Nothing is
  signed for the expired request: its command is refused `peer_expired`
  (408), unsigned.
- A call under a stored request ID whose pointer is absent, different or
  newly added is refused `explicit_resume_mismatch` (409). The suspended
  command's own ID replays its signed 503 with or without a pointer.
- Retry a resume under its saved ID. Within each explicit buyer action,
  an unanswered lookup and an unsigned 408 `peer_expired` on the scoped
  request allow at most one linked request with the same payload and scope.
  The seller checks the retained claim and unsent CREATE independently.
- If the holder expired before reaching the wire, reached the wire and
  expired after its lease ended while the CREATE stayed `prepared` or
  `withheld`, or completed with a refusal, the seller may transfer the
  unanswered report to a matching resume. It checks the last wire request,
  its lease and any local active run while claiming the row. A live
  attempt keeps its claim. Once broadcast may have begun, the seller only
  reads the CREATE back.

### Looking up a delegated payment

After a purchase's code has ended, the seller counts its requests separately
if the code belongs to the live session generation and the Agreement is signed.
The purchase has 12 requests a minute and 2 at once. Until the seller records
payment, the first two requests a minute are the purchase's own. Further
requests share a limit of 60 a minute across those purchases.

Keep the capability, live session generation, command requests, purchase
profile, durable session, settlement and journals for at least 90 days after
the code ends. Keep them for as long as a purchase is open, awaiting delivery
after payment or held for review.

A payment command sent with `x-dacs-replay-only: 1` asks only for what the
seller stored for it. It is the exact command the buyer sent during its
session, with the same request ID and body, and it is also answered after the
session, its capability or the buyer's delegation ended. Every other check of a
command still applies. Its signed answer is one of:

- the payment's stored result, whichever command brought it;
- the stored refusal of this command;
- 200 `held` with `payment_in_progress` while the payment runs.

After an attempt ends without a result or its lease elapses, the seller
checks the retained delivery under the job lock. A `prepared` or `withheld`
CREATE gives an unsigned 503 `seller_stopped` with an
`explicit_resume_required` message prefix. If the payment is still running
after its lease elapses and the job lock is busy, the lookup returns
unsigned 503 `operation_uncertain`. A lookup accepts no payment, signs
and sends no transaction and writes nothing. An answer with an unexpired
stored signature proof is returned unchanged. If it has no stored proof
or that proof has expired, the answer is signed again for the archived
request, so the buyer can verify it although that request has expired.
A command the seller has no record of is
refused unsigned: 503 `operation_uncertain`, or 408 `seller_session_expired`
after the session. A lookup on another route or beside a resume pointer is
refused `session_scope_refused` (403), any other value of the header 400
`bad_request`, and a repeated header 400 `duplicate_header`.

## Discovery document and endpoint proof (new)

The seller serves `GET /.well-known/dacs-seller.json`: the canonical JSON
`{payload, signature}` with the payload signed by the
key of the seller claim named by `payload.seller` (the Listing signer can differ)
under `dacs-seller-http:v1:discovery:`.

| Field | Value |
|---|---|
| `format` | `"dacs-seller-discovery/v1"` |
| `profile` | the TP-1 profile member |
| `seller` | the seller claim |
| `publicEndpoint` | an HTTPS origin: the literal `https://` and an authority, then at most one `/`; no credentials, path, query or fragment; no backslash, tab or line break, and no trailing space or control character (spellings the URL parser would repair into another URL). Other spellings the parser normalizes (letter case, a default port) are kept as written and compared byte for byte, so a Listing must name the endpoint exactly as the document does. A request goes to the origin followed by the route path (`new URL(path, publicEndpoint)`, the same as dropping a trailing `/` and appending the path), and discovery to the origin's `/.well-known/dacs-seller.json` (RFC 8615); a seller behind a path-prefix proxy serves these paths at its origin |
| `transport` | `["dacs-seller-http/v1"]` |
| `listings` | 1-32 Listing pins served here |
| `capabilities` | exactly `TP1_CAPABILITIES` for fixed Listings or `TP1_RFQ_CAPABILITIES` for range Listings |
| `ready` | whether the seller accepts new purchases |
| `issuedAt`, `expiresAt` | Unix ms, at most 10 minutes apart; `issuedAt` may be at most 60 s after the verifier's clock |

`signDiscoveryDocument(payload, signer, binding, local, readListingEligibility)`
requires the fifth argument for range discovery. For each advertised pin the
seller reads its retained signed Listing to check the terms and service.
It can keep serving discovery with `ready: false` after the Listing expires
or is revoked so committed purchases can continue. For fixed Listings the
reader is optional. When supplied, the wire also checks the Listing window
at `issuedAt`.

The **endpoint proof** is this document checked against the verified Listing
(`verifyEndpointProof`): the signer must be the Listing's seller, the
signature must verify, `publicEndpoint` must equal the Listing's
`publicEndpoint` byte for byte (never normalized), the Listing's pin must be
listed, and the document must be current. On receipt and each reuse the
capabilities must match the Listing's pricing and negotiation pair. The
buyer checks the proof before preparing or signing a purchase request.

For a new purchase `verifyEndpointProof` requires `readListingEligibility`,
a trusted buyer integration that authenticates the full Listing and its
content hash and resolves its selected pipeline, accepted rail and locally
configured service. It returns `VerifiedListingEligibility` for that exact
seller, byte-exact endpoint and Listing pin, with its validity window. It must
refuse revoked, missing or unavailable Listings and preserve source errors.
Do not construct this decision from discovery capabilities or other
unverified seller input. Any network reads belong to the authenticated reader
and require byte/list limits and deadlines before decoding.

The wire accepts fixed pricing with `negotiate-fixed-price` or negotiable
pricing with `negotiate-rfq`. It checks the commit phase
`commitPhase: "commit-payee-bound-agreement"` (DACS-3 §8.5.2 check 9: the only phase TP-1
commits, whose artifact is a PayeeBoundAgreementDocument), `pay-dem`, Demos
storage delivery, the bounded synchronous report output and absence of buyer
request input. The service must be `fixed-text` or an explicitly configured,
pure, deterministic, synchronous text module. For new purchases the wire
awaits the reader's decision and checks the current Listing window at proof
creation and again before each request signature. For a verified commitment
the wire takes both pair members from the pinned signed Listing and checks
its window at commitment time.

`ready: false` and the end of the Listing's window stop new purchases only.
Retained purchase work still signs under a `ready: false` proof when
`signWireRequest` or request-kind `signWireEnvelope` is given `continuation`,
the capability `retainedPurchaseContinuation(binding, scope)` registered for
exactly that request's seller, endpoint, Listing pin, buyer, job, route (the
context route or a stage), body hash and kind (`retry` or `next-stage`). It
lifts only the readiness refusal, never travels in the header, and a supplied
one that is not registered for the request, at any readiness, is
`continuation_capability_invalid` (500). `agreements/state` signs at either
readiness without one; `bundles/buyer-copy` needs the commitment evidence below.
For a job whose commitment has finalized, the buyer passes the job's finality
commitment as `commitment`, with the signed Agreement (`agreement`) and the
signed Listing it pins (`signedListing`), to `signWireRequest`, request-kind
`signWireEnvelope` and `verifyEndpointProof`. In TP-1 the seller is the
orchestrator (G3) and runs `commitFixedPriceAgreement`. It sends the result
(`FinalizedAgreementCommitment`) and the Agreement to its buyer as JSON. Both
are external DACS documents (CORE CF-5), so the wire admits each from its
exact received bytes before anything reads it: the buyer passes those bytes
(or the same record read again after a restart, as bytes), or a value the
wire's own admission returned: `admitWireArtifact(bytes)`, or a member of a
body `verifyWireResponse` or `checkWireRequest` admitted (frozen, and recorded
as admitted). A caller's object, a decoded string or a re-serialized copy is
refused (`ARTIFACT-NOT-ADMITTED`), and bytes admission refuses (duplicate
members, ill-formed UTF-8, an out-of-profile number, nesting past 128, a
unsupported numeric value) keep admission's own detail. Non-NFC string values are preserved at admission. The wire checks the evidence
itself, every time. First, the signed Listing the purchase pins, passed as
`signedListing` with the commitment and admitted the same way. It must be a
DACS-1 §6.3.4 Listing whose recomputed content hash, id and version are the
Listing pin the request, the record and the Agreement name. That hash omits
the Listing's signature, so the wire verifies that signature itself
(DACS-1 §6.3.4): `ed25519` by the key named in `signature.signer`, which
must be carried in `seller.identity.claims`. Any authorized seller claim may
sign, including a second key distinct from `presentedBy`; the signature must
verify under that named key over `dacs-listing:v1:` and the content hash
(`continuation_listing_invalid`, detail `LISTING-SIGNATURE`), as well as the
Agreement both parties signed and the record the seller signed over it. It must be presented
by the seller, carry a positive `deadlineSecAfterCommit`, not be auto-accept,
and select one fixed-price commitment: exactly one `negotiate-fixed-price`
phase, directly followed by `commit-payee-bound-agreement`; otherwise it is
`continuation_phase_unsupported`. The Listing signature is verified first; phase selection
then occurs before Agreement or commitment signature interpretation (DACS-3 §8.5.2
check 9, CA-5). The rest of the Listing must be TP-1's too: exactly one pay
phase, `pay-dem` (`continuation_phase_unsupported`, detail `PAY-PHASE`), and
exactly one delivery phase, `deliver-storage-program` (detail
`DELIVERY-PHASE`). That delivery first validates that the Agreement's
`deliverableType` is `storage-program` (`spec/DACS-4-SETTLE.md:831-839` at
`d45c0a2`), so the Listing's `offering.deliverable` must be a
`storage-program` DeliverableSpec (`continuation_listing_invalid`, detail
`DELIVERABLE-KIND`). Its pricing must be `fixed`, in DEM (detail
`TP1-PRICING`). No other pipeline phase kind is supported (detail
`PIPELINE`). A Listing whose delivery step must fail never reaches a
payment. The eligibility decision's `commitPhase` gates new purchases
only; no phase a host states selects a continuation's Agreement type. It
checks the record's members
(`finalityCommitmentVersion` `"1"`,
`fixed-price`), the job, the Agreement hash, the Listing pin and the parties
`[buyer, seller]`. It checks the record's Ed25519 signature under
`dacs-finality-commitment:v1:` by the seller. It checks that the receipt is a
CORE §5.1 AnchorReceipt and the transaction reference a DACS-4 §9.3 ChainTxRef
(the commitment gate's own validators), on substrate `demos`,
`finalized` and `established`, at
`dacs3:commit:{jobId}`, with the record's
native address and content hash, and takes `committedAt` from its
`blockRef.timestamp`. It checks the Agreement the record commits, passed as
`agreement` with the commitment (DACS-3 §8.6 CA-7). It must be an exact
fixed-price PayeeBoundAgreementDocument whose recomputed content hash is the record's
`agreementHash`, with the record's job, Listing pin and parties (by role),
and with an Ed25519 signature by each party under `dacs-payee-bound-agreement:v1:`. A
seller-signed record for an Agreement the buyer never signed is therefore
refused (`continuation_agreement_invalid`), at both buyer signers and on
every seller payment and delivery continuation route. Last, it asks `readCommitmentReceipt` (the buyer's own
SR-2 reader, given to `verifyEndpointProof` and kept with the proof) to
authenticate the receipt against the chain. A legacy record, a pending
receipt, another signer, a stated time the receipt does not give, or a
reader answer of `"invalid"` is refused
(`continuation_commitment_invalid`). `"indeterminate"` or `"error"` is
`commitment_unverified` (503): never final. With no reader, nothing
continues (`commitment_reader_required`). At signing it must name the
request's job, Agreement hash, buyer, seller and Listing pin
(`verifyEndpointProof` requires an authenticated `request` scope when commitment
evidence is supplied; both proof creation and signing compare the full request identity). Then the payment, delivery and
readback routes (`payments`, `bundles/request`, `bundles/countersignature`,
`agreements/state`, `bundles/buyer-copy`) are signed while the document says
`ready: false`, and the Listing's window must hold the commitment's receipt
time `committedAt` instead of now, its last instant included (DACS-3 §8.5.2
check 6, `notAfter >= committedAt`). The Agreement's own `generatedAt` never
stands in for `committedAt`, so a backdated one extends nothing. `committedAt`
is not compared with `generatedAt` or with the signer's clock: the record
holds the Agreement's hash, which proves that the Agreement existed first, and
the receipt reader proves that the block is final. Once `committedAt` is known,
the wire re-evaluates DACS-3 §8.5.2 checks 5 and 6 from the signed Listing,
as the SDK's commitment gate does after finality (:659-661): a commitment
whose receipt time precedes the Listing's `notBefore` or follows its
`notAfter`, or whose Agreement `terms.deadline` is past `committedAt +
deadlineSecAfterCommit`, is invalid (`continuation_commitment_invalid`). So
is one whose receipt time follows that `terms.deadline` (the Agreement's
settle-by time, which seller payment intake also requires). Then, at
`committedAt`, the wire runs the SDK's own DACS-3 §8.5.2 verifier,
`validateFixedPriceAgreementBinding`, the one seller payment intake runs, on
the Agreement and the signed Listing. It checks checks 1-4 (currency, the
exact listed price, a recognized pricing kind, the rail as a complete
`acceptedRails` reference bound by the pay phase, and the deliverable's type,
hash and schemaUrl), the pattern, the artifact the commit phase selects,
and the parties against the Listing's seller. An Agreement both parties
signed, and the seller anchored, whose terms are not the Listing's (2 DEM
under a 1 DEM Listing, another rail, another deliverable) is refused
(`continuation_agreement_invalid`, detail `LISTING-TERMS`, with the
verifier's error as its `cause`): a finalized record does not show that the
commitment gate ran. This holds on every seller payment and delivery continuation route and at both buyer
signers, so a record the gate anchored and then refused after finality, read
back later, continues nothing.
A proposal, commitment or context request is always a new purchase. A reader therefore returns an ended
window as it is; it still throws for a revoked, missing or unavailable
Listing, and every other proof check applies.

A buyer's proof can still say `ready: true` for up to ten minutes after the
seller drains, so the seller enforces its own current state: `checkWireRequest`
requires `ready` (whether it accepts new purchases now) on the proposal,
commitment and commitment-signature routes and refuses each while it
is `false` (`seller_not_ready`, 503), except a retained stage (step 3). The
context route is not checked here: `checkWireRequest` refuses it with
`wire_route_requires_preagreement`, and `admitPreAgreementRequest` checks
`ready` for it (see Pre-Agreement admission). On the payment and delivery routes it
requires the job's finalized commitment instead, checked the same way with
the seller's own receipt reader. Read routes enforce retained request scope
without repeating CA-7, bar `bundles/buyer-copy`, which needs the same commitment evidence; successful readback authentication does not attest an Agreement.

The two discovery capability sets differ only in `capability` and `negotiation`.
`TP1_CAPABILITIES` uses `FP-DEM` and `["negotiate-fixed-price"]`.
`TP1_RFQ_CAPABILITIES` uses `RFQ-DEM` and `["negotiate-rfq"]`.
Both require `pay-dem`, `did:demos:agent` claims, delivery through Demos storage at
`dacs4:deliverable:{jobId}`, and either `fixed-text` or a configured pure,
deterministic, synchronous text module. Both use the bounded report envelope
(`dacs-chatgpt-plugin/devnet-purchased-report`, report version `"1"`,
`text/plain; charset=utf-8`, at most 16,384 characters, synchronous) and
exclude buyer request input. The wire refuses other capability sets.
The buyer and seller purchase flows and the commitment receipt check require
fixed pricing. `FP-DEM`, `RFQ-DEM` and the delivery channel name
`demos-storage` are SDK labels. The Standard
calls this delivery phase `deliver-storage-program`
(`spec/DACS-4-SETTLE.md:831` at `d45c0a2`).

## The TP-1 profile member and identity gate

Every request, response, delegation and discovery document carries, inside
its signed bytes,
`profile: {id: "dacs-testnet-tp1", revision: "TP-1", base: "d45c0a29…0f20", chainIdentity, pinVersion}`.
`id`, `revision` and `base` (the full 40-hex Standard base commit) are the
profile tuple; `chainIdentity` and `pinVersion` are the approved record's pins. This
identity binding is approved, on 2026-10-15 at 21:23Z, as proposed: each party
requires its current profile for new purchases. A missing, unknown or mismatched value is refused
before any effect, with no fallback to admission on identifier and base alone.

This build uses TP-1. Before opening an existing store it checks each
TP-1 purchase for verified completion or proof of nonpayment. If the
proof is incomplete, finish the purchase with the previous version first.

The local authority checks each participant’s module versions separately
`"modules":{"CORE":"0.3","DACS-1":"0.7","DACS-2":"0.6","DACS-3":"0.5","DACS-4":"0.8","DACS-5":"0.5"}`.
The signed TP-1 profile contains exactly the five fields above, including in a nested delegation.

In the Phase 1 build (`phaseOneWire = true`), the signed profile adds `modules`
and the closed member `recordWrites: "before-agreement/v1"` (seven fields total).
Both sides send and compare `recordWrites`; any other value, a missing
`recordWrites`, or an extra member is refused before anything is signed.
`recordWrites` is part of `Policy.versions` and is covered by `policyDigest`.
The Phase 1 revision means both sides understand early commitment; it is not a
promise to use it (a missing route, refusal, or shop limit uses the ordinary
commitment). An open purchase keeps the profile form it was opened with,
including after a restart. With `phaseOneWire = false`, every TP-1 byte stays
unchanged.

When a payload has exactly the wire's members, a receiver checks its profile
before every other payload check and before the signature (a payload with
missing or extra members is refused as malformed first). In order, it refuses: no profile (`tp1_profile_missing`); a profile
without `revision` (`tp1_profile_revision_missing`), which includes the
pre-revision `{id, base, chainIdentity, pinVersion}` and a profile of
identifier and base alone; a revision this SDK does not define
(`tp1_profile_revision_unknown`), compared exactly against
`TP1_PROFILE_REVISIONS` (only `"TP-1"`), so `"tp-1"`, `" TP-1"`, `"TP-1 "`, a
number, `null`, a list, and a later revision's name such as `"TP-1.1"` are all
unknown; and any other difference from the expected profile, an extra member
included (`tp1_profile_mismatch`). A revision given twice in the received bytes
is refused at admission (`wire_json_rejected`, `DUPLICATE-MEMBER`), so a second
value cannot hide behind the signed one. Signers apply the same check to the
payload they are given and sign only the expected tuple. Endpoints are
deliberately not in the profile: two parties may use different RPC endpoints
for the same approved chain.

**The tuple kept for the purchase.** Each party also holds the tuple it kept
for the purchase. It must be a known profile on the bound chain and match
every message for that purchase (`assertPurchaseProfile`;
`tp1_purchase_profile_mismatch`).

- Buyer: `WireJobContext.profile` (required) is the tuple the buyer selected and
  kept for the job. `signWireRequest` signs under that known profile.
  `verifyWireResponse` checks the saved request's profile before opening the
  answer and requires the answer to match it exactly. The buyer always has a
  kept tuple and refuses `null`.
- Seller: `openWireEnvelope`, `checkWireRequest` and `signWireResponse` each
  take a required `purchaseProfile`: the tuple the seller kept for the job, or
  `null` for a job with none kept yet (a new purchase; the seller then keeps
  the request's). An omitted or unknown profile is
  refused before the header, the request or the body is read: no request is
  opened, and the seller's signer is not called. The opened request must then
  carry that same profile (`assertPeerProfile`), and `checkWireRequest` checks
  the kept tuple again before the exchange is compared.
- `signWireEnvelope`, which both signers call and which is exported, takes the
  same required `purchaseProfile` and checks it before the profile and before
  its signer. `null` passes only for a response (a seller's answer to a new
  purchase); a request is never signed without a kept tuple. It signs the
  `expiresAt` the payload carries: the 30 s signer lifetime is applied by
  `signWireRequest` and `signWireResponse`, so a host that calls
  `signWireEnvelope` directly must bound `expiresAt` itself. It also verifies
  the signature its signer returns under the key the receiver will use (the
  delegated session key, else the buyer's key for a request or the seller's for
  a response), and throws `peer_signature_invalid` (status 500, the signer's own
  fault) instead of returning a header that would be refused. A malformed
  signature from the signer is refused the same way.

The refusal for revision `TP-1` names that revision and the one required.
The identifier and base alone never establish a match.

`chainIdentity` and `pinVersion` come from the approved immutable testnet
identity record. The integrator supplies the record; the SDK approves it.
`bindTp1Profile` checks the record's SHA-256 digest against the SDK's own
`TP1_APPROVED_IDENTITY_RECORD_DIGESTS` (`src/wire/approval.ts`, a frozen list)
and takes no approval list from its caller. The list pins the canonical digest
of `TP1_APPROVED_IDENTITY_RECORD`, approved by the owner on 2026-10-20:
record identifier and pin version `dacs-demos-testnet-identity/2026-10-21`,
source kind `confirmed-block-one-predecessor`, with its documented fallback.
The 2026-10-15 record, for the chain node2 served before its 2026-10-20
rebuild, is no longer listed and is refused.
The complete record and digest are in the [TP-1 declaration](testnet-profile-tp1.md#profile).
Actor-local endpoints and transport authorities are excluded. The gate refuses,
in order: no record;
a record without its pins; a malformed record; the plugin's simulated-fixture
chain identity (`DACS_STORAGE_ANCHOR_CHAIN_IDENTITY`, the SHA-256 of a fixture
string, which `TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES` derives) used as a live
pin; a refused identity; and any record
whose digest the SDK has not approved. Refused identities are the SDK's own
`TP1_REFUSED_CHAIN_IDENTITIES` (empty until a dated approval names any, for example a
known mainnet identity) plus any the caller adds; a caller can add refusals but
never remove one. A network label such as `"demos-testnet"` never authorizes
anything: a mocked mainnet identity labelled testnet is unapproved, with or
without a caller refusal list, and even when the caller passes its own
approval list.

The approved record identifies the allowed chain. Binding also requires a
`readAuthority: Tp1AuthorityReader` installed by the local verifier or
orchestrator, outside caller-controlled artifacts and HTTP phase input. It
must authenticate the active transport's chain independently of the approved
record. An endpoint string and a network label do not establish that fact.
The reader returns `{local, chainIdentity, provenance, sessionId, participants}`.
`local` includes the exact endpoint, transport authority and connection
generation; `provenance` identifies that connection's authenticated attestation.
The endpoint must pass `canonicalNodeEndpoint(endpoint, { chainIdentity })`
with the record's chain identity: a canonical root URL (path exactly `/`, no
credentials, query or fragment) over `https:`, or over plain `http:` only when
that chain identity is the approved record's, because public Demos testnet
nodes serve their RPC over plain http. A plain-http reply carries no
authentication, so the sessions of the client and the seller kit that sign or
send accept `https:` only and refuse `transport_mismatch`; a plain-http binding
serves reads. Any other endpoint refuses with
`tp1_local_binding_invalid`; no hostname, port or label changes the rule.
The binding retains their digest and the reader in process-local state. A
missing reader, wrong chain, changed connection or changed attestation refuses
authorization. Two independently authenticated endpoints for the approved
chain remain usable.

Before signing or accepting a request, response or delegation, the wire asks
that same reader for both authenticated participants in their exact `jobId`
session. Discovery checks its seller in the `dacs-seller-discovery/v1` scope.
Each participant entry is `{claim, profile, modules}`: the authenticated claim,
the complete five-field wire profile, and exactly CORE 0.3, DACS-1 0.7,
DACS-2 0.6, DACS-3 0.5, DACS-4 0.8, DACS-5 0.5. These are independent local
authority, not additional wire members; the existing signed bytes are preserved.
The returned session and ordered participant list must match exactly, with no
missing or duplicate entry. A signed claim that names the right base cannot
override different authenticated module evidence.

The reader must consult current authenticated transport and participant/session
state on every call and refuse revoked, missing, ambiguous or unavailable
evidence. For an open payment or verified settlement, the buyer's reader uses
the seller in the saved Listing for that wallet and job without consulting
the host's list. The wire checks the seller's signed profile against the
build's profile. For any other status, a purchase marked `two-sided` returns
no participants, even if the host lists the seller.
The reader must not echo the query or populate decisions from peer messages.
The query with `sessionId: null` and an empty participant list checks only the
connection, including at binding. It is not participant authorization. Every
use rechecks authority, including admission of an already opened request and
signing under a retained endpoint proof. Signers recheck after an asynchronous
signature before returning it. Reader exceptions preserve their original
causes. Reads performed by the integration, including through third-party
libraries, require a byte limit before decoding, bounded decoded lists and a
deadline. The wire itself performs no network I/O. Neither bindings nor a
saved successful decision are restart credentials; recreate a binding and
authenticate its current evidence after restart. Retained effect adapters still
require composition qualification.

`bindTp1Profile` reads each of its options once and takes one owned copy of
the record and of the local connection (`snapshotCanonicalJsonConfig`,
`src/canonical/snapshot.ts`) before any check. Every check, the approval
digest and the bound `chainIdentity` and `pinVersion` come from that copy, so
a record cannot be approved as one value and bound as another. A Proxy, an
accessor property or an exotic prototype is refused outright
(`tp1_identity_record_invalid`, `tp1_local_binding_invalid`), whatever it
answers; frozen plain data is accepted. String values are compared after CF-1
normalization, the form the approval digest has always covered. Verifiers copy
their current connection the same way, and `signWireRequest` copies a caller's delegation once. Received delegations at
`verifySellerSessionDelegation` must be bounded bytes or values from wire admission, so the payload checked,
returned, used to bound the request's expiry and embedded in the header is the
one whose signature verified (`peer_delegation_invalid` otherwise).

The named admission, signing, verification and profile boundaries below take
one owned, data-only copy of caller-built records and use that copy. This is
not a guarantee for every utility export: `wireOperationId` requires a trusted request,
and helpers outside these boundaries must be called with their documented input types.
- **Payloads, requests, delegations and profiles** are copied with
  `snapshotCanonicalJsonRead`, which accepts frozen plain data and refuses a
  Proxy, an accessor, an exotic prototype or an `undefined` member. So the
  profile a signer checks is the profile in the bytes it signs and in the
  header, document or delegation it returns. Each refuses with its own code:
  `peer_envelope_invalid` (`signWireEnvelope`, `wireEnvelopeSigningBytes`,
  `wireRequestHash`, and the request given to `signWireResponse` or
  `verifyWireResponse`), `peer_delegation_invalid` (both delegation signers),
  `discovery_invalid` (`signDiscoveryDocument`, `discoverySigningBytes`) and
  `tp1_profile_mismatch` (`assertPeerProfile`). The predicates
  `isTp1WireProfile` and `isWirePayload` answer `false` for such a value.
- **Options objects** (the signing context, `openWireEnvelope`'s options,
  `checkWireRequest`'s check, a delegation scope, `signWireRequest`'s input,
  the received response, `verifyEndpointProof`'s options and
  `bindTp1Profile`'s options) are read once, field by field, through their own
  data properties, so no getter or Proxy trap runs. A Proxy, an accessor or a
  prototype other than `Object.prototype` or `null` is refused
  (`wire_input_invalid`). The records inside them (a Listing pin, a job,
  the retained artifacts, a refusal list) are copied as above. The verified
  Listing is copied with `snapshotWireJsonRead`, which preserves its endpoint
  bytes without NFC normalization and refuses the same non-data inputs.
  Body bytes are copied once through the typed array's own slots. The body
  that is admitted is then the body that is hashed. A received body longer
  than its limit (64 KiB for a request, 512 KiB for an answer, by the view's
  own length) is refused as its admission refuses it (`bad_json` or
  `response_json_rejected`, detail `BYTE-LIMIT-EXCEEDED`) before it is
  copied. `checkWireRequest`, `authorizeWireRequest` and
  `admitPreAgreementRequest` refuse it after reading the check and copying
  its records, and before the TP-1 binding or any check of the request;
  `verifyWireResponse` refuses it after reading the received options and
  checking the request it sent, and before the binding or the answer's header.
- **What is not copied:** a binding and an opened envelope are proved by
  membership in a set the SDK holds, and are frozen. A signer is a callback:
  its `claim` is read once and `sign` called once.

No shipped module takes another approval list: there is no test entry point
in `src/` or `dist/`. Tests need bindings for synthetic records, so they
replace `src/wire/approval.ts` with `test/wire/testApproval.ts` through
`vi.mock`, and call the same `bindTp1Profile`. Current source-level approval
and boundary evidence is in `test/wire/approvedIdentity.test.ts`,
`test/wire/authority.test.ts` and `test/wire/networkIdentity.test.ts`.
Approval-import topology is checked in `test/wire/wire.test.ts`;
`test/wire/builtPackage.test.ts` runs the compiled package in a separate consumer process.

Every signing function (`signWireRequest`, `signWireResponse`,
`signWireEnvelope`, `signSellerSessionDelegation`,
`sellerSessionDelegationSigningBytes`, `signDiscoveryDocument`) first
requires a binding made by `bindTp1Profile` and
the signer's current local connection (`endpoint`, `transportAuthority`,
`connectionId`), which must equal the one the binding was made with. Changing
an actor's own endpoint, authority or connection invalidates its binding
(`tp1_local_binding_changed`) before its signer is called (the local connection fence);
the peer's endpoint is never compared. The three that sign a request or
response then require the tuple kept for the purchase, as above.

Every verification function (`openWireEnvelope`, `checkWireRequest`,
`verifySellerSessionDelegation`, `verifyWireResponse`, `verifyEndpointProof`)
requires the same: a binding made by `bindTp1Profile` and the verifier's
current connection (`local`), checked before anything is read.
`openWireEnvelope` then checks the tuple kept for the purchase before it reads
the header, and `checkWireRequest` checks it again before it compares the
exchange. A binding is
proved only by membership in a set private to `profile.ts` that
`bindTp1Profile` fills; an object carrying the same profile or fields, a copy,
a prototype child or a proxy of a binding is not a member
(`tp1_binding_required`). `assertPeerProfile` also refuses a non-binding and
rechecks connection authority using the binding's stored local connection.
The set and list lookups are taken from their prototypes
when the module loads, so a later patch of `Array`, `WeakSet` or `WeakMap`
prototypes does not open the gate. With the owned copies above, this holds
against callers, including a record, connection, payload, request, delegation
or options object whose answers change between reads, at binding, signing and
verifying alike. It is not a boundary against other code in the process: only
those set and list lookups are captured at load, so code that patches other
runtime methods after the SDK loads (for example `TextEncoder`, which the hash
of the identity record uses), replaces SDK modules through the loader or
patches the runtime before the SDK loads can open the gate, and could equally
call a signer directly.

## Exact-bytes admission (D7)

Every received signed or hashed wire input is admitted from its exact bytes
with `admitRawJson` (CF-5) before anything parses or hashes it, inside the
function that accepts it: the envelope header (`openWireEnvelope`), the request
body (`checkWireRequest`, through `admitWireRequestBody`), the response body
(`verifyWireResponse`, through `admitWireResponseBody`) and the discovery
document (`verifyEndpointProof`). Producers apply the same profile to the
bodies they sign. Admission refuses malformed UTF-8,
byte-order marks, duplicate member names, numbers outside the DACS magnitude,
non-JSON constants and nesting over 128. The wire adds one rule: every string
**value** must already be NFC (`WIRE-NON-NFC-STRING`), because CF-1 normalizes
values when canonicalizing and two different received values could otherwise
carry one signature. Member names are not normalized, as CF-1 requires.
Admission does not require JCS whitespace or member order. The plugin parsed
these inputs with `JSON.parse`: it accepted duplicate members and non-NFC
values, which this wire refuses.

## Refusal codes

Ported refusals keep the plugin's codes and HTTP statuses (`peer_*`,
`bad_json`, `bad_request`), except where the fault is the actor's own input.
A `WireError`'s `category` follows its status: 500 is the actor's own
configuration or input (`permanent`), 503 a state that may clear
(`transient`), and any other status the counterparty's. So the actor's own
kept tuple (`tp1_purchase_profile_mismatch`), a payload a signer built
itself, such as an answer status outside 200-599 (`peer_envelope_invalid`),
a delegation or discovery document a signer was given to sign
(`peer_delegation_invalid`, `discovery_invalid`), and a refusal of the
buyer's own delegation in `signWireRequest` (its code kept, such as
`peer_delegation_mismatch`) are 500, and signing under an endpoint proof whose document has since expired
(`discovery_expired`) is 503: fetch discovery again. New codes:

| Code | Meaning |
|---|---|
| `wire_json_rejected` (detail: admission code) | envelope header failed admission |
| `bad_json` (detail: admission code) | request body failed admission |
| `response_json_rejected` (detail: admission code) | response body failed admission |
| `outgoing_body_rejected` (detail: admission code) | a signer was given a body its peer would refuse |
| `seller_configuration_invalid` (500) | `checkWireRequest`'s `maxLifetimeMs` outside 1-60,000 ms; `signWireResponse`'s `lifetimeMs` outside 1-30,000 ms, or a `maxLifetimeMs` given to it |
| `tp1_profile_missing`, `tp1_profile_mismatch` | profile absent or different from the expected profile |
| `tp1_profile_revision_missing`, `tp1_profile_revision_unknown` | profile without a revision, or naming a revision this SDK does not define (exact comparison) |
| `tp1_purchase_profile_mismatch` (500) | the purchase tuple is absent, `null` where only a seller's new purchase allows it, or unknown on the bound chain |
| `tp1_identity_record_missing`, `tp1_identity_pin_missing`, `tp1_identity_record_invalid`, `tp1_identity_fixture`, `tp1_identity_refused`, `tp1_identity_unapproved` | identity gate |
| `tp1_binding_required`, `tp1_local_binding_changed`, `tp1_local_binding_invalid` | signing or verifying without a binding from `bindTp1Profile`, or on a changed connection |
| `tp1_authority_required`, `tp1_connection_unverified`, `tp1_participant_profile_mismatch` | missing trusted reader, unauthenticated/changed active connection, or mismatched authenticated participant/session profile and module evidence |
| `peer_request_unverified` | `checkWireRequest` given anything but an envelope `openWireEnvelope` verified under the same binding |
| `wire_route_requires_preagreement` (500) | the challenge or the context route given to `checkWireRequest` |
| `wire_input_invalid` | an options object, or a record or bytes inside one, that is not plain data (a Proxy, an accessor, an exotic prototype); a response opened without its `principal`; an `expiresAt` or `time` given to the explicit-resume ledger that is not an unsigned integer; a scope given to `verifyExplicitCreateResume` that is not plain data, omits `binding`, `request`, `delegation` (`null` is allowed) or `ledger`, has a `time` that is not an unsigned integer, has a `request` or `delegation` that is not plain data, or has a non-null `ledger` without a `claim()` function. A `null` `ledger` throws a plain `TypeError`, and a `null` `binding` is refused `tp1_binding_required`; both happen before the header is read. The wire modules also refuse it for: in the request journal, a malformed seller, job id, key, binding or request hash or a non-effect path (`reserve()`, `inspectWireOperation`), an effect the journal did not issue (detail `EFFECT-NOT-ISSUED`) or an invalid outcome (detail `OUTCOME-INVALID`) given to `completeWireEffect`, and a `maxKeys` that is not an unsigned integer (`listWireNonceKeys`); in delegation, a scope given to `verifySellerSessionDelegation` without `seller`, `jobId` or `listingPin`, with a non-string `seller` or `jobId`, without `time` unless `allowExpired` is `true`, with an `allowExpired` that is not a boolean, with a member set to `undefined`, or with a `listingPin` that is not plain data; in discovery, a `retainedPurchaseContinuation` call whose `binding` is not an object, or whose scope is not plain data or has a missing, extra or malformed member, path or kind, and a `verifyEndpointProof` call whose `request` is not plain data or whose verified Listing is not JSON data or lacks a valid `seller`, `publicEndpoint` or `listingPin`; in the profile, `refusedChainIdentities` given to `bindTp1Profile` that is not a list of hashes. Every `wire_input_invalid` is 500 |
| `discovery_*` | discovery document and endpoint proof |
| `endpoint_proof_required`, `endpoint_proof_mismatch` | a request signed without an endpoint proof `verifyEndpointProof` made under the signer's binding, or with one for another seller, endpoint or Listing pin |
| `seller_not_ready` (503) | the endpoint proof's document says `ready: false`, and no request is signed for a new purchase (any request but a continuing one with the job's finalized `commitment`); or `admitPreAgreementRequest` given `ready: false` for the challenge route, or for the context route without `retained.accepted: true`, or `checkWireRequest` given `ready: false` for a proposal, commitment or commitment-signature request that is neither `retained.allocated` nor bound to an existing operation; a supplied continuation capability lifts the proof's refusal |
| `continuation_capability_invalid` (500) | a `continuation` that `retainedPurchaseContinuation` did not register for this binding and exactly this request, or given on a route none applies to |
| `listing_eligibility_required`, `listing_eligibility_mismatch`, `listing_unsupported` | missing authenticated reader, a decision for another Listing scope, or unsupported/currently invalid selected terms |
| `seller_retained_agreement_required` (500) | `checkWireRequest` or `admitPreAgreementRequest` without the host's retained `{jobId, agreementHash, buyer, seller}` (also `allocated: boolean` on proposals, commitments and commitment signature, `accepted: boolean` on the context route, and no other member on any route), or with a malformed one |
| `peer_job_mismatch`, `peer_agreement_mismatch` (409) | the signed `jobId` or `agreementHash` is not the one the host retained |
| `seller_replay_guard_required` (500) | an effect route checked without a `requestJournal` that `openWireRequestJournal` returned, or `completeWireEffect` given another object |
| `seller_replay_guard_invalid` (500) | a journal directory that is not absolute, missing, a link, owned by another user or writable by others, on which exclusive publishing fails, or holding an entry the journal did not write |
| `peer_request_replayed` (409) | the journal already holds the request's nonce key: the same signed request again |
| `seller_effect_pending` (503) | another attempt of the same operation (job and route) holds its live lease |
| `peer_operation_mismatch` (409) | an effect request for a job and route whose operation was first reserved under another Agreement hash, buyer or tuple |
| `seller_effect_unresolved` (500) | 16 attempts were superseded after their leases ran out |
| `seller_effect_conflict`, `seller_effect_superseded` (500) | `completeWireEffect` with an outcome other than the one recorded, or from an attempt a later one superseded |
| `seller_readiness_required` (500) | a proposal, commitment, commitment-signature or pre-Agreement request checked without the seller's own `ready`, or with anything but a boolean |
| `continuation_phase_unsupported` (500) | a `commitment` checked under a Listing commit phase other than `commit-payee-bound-agreement`, or none (DACS-3 §8.5.2 check 9); or whose Listing does not have exactly one pay phase, `pay-dem` (detail `PAY-PHASE`), or exactly one delivery phase, `deliver-storage-program` (detail `DELIVERY-PHASE`) |
| `continuation_listing_invalid` (500) | a `commitment` given without the signed Listing the request pins, as a value the wire did not admit (`ARTIFACT-NOT-ADMITTED`) or bytes admission refuses, or with a Listing that is not that pin's, not the seller's, not signed by the named seller claim's key over that pin (detail `LISTING-SIGNATURE`), not one fixed-price commitment, auto-accept or without a positive `deadlineSecAfterCommit`; whose deliverable is not `storage-program` (detail `DELIVERABLE-KIND`, DACS-4 §9.6.1 step 1); or whose pricing is not fixed in DEM (detail `TP1-PRICING`) |
| `wire_artifact_rejected` (500) | `admitWireArtifact` given bytes CF-5 admission refuses; the detail is admission's own code |
| `continuation_agreement_invalid` (500) | a `commitment` given without the Agreement it commits, as a value the wire did not admit (`ARTIFACT-NOT-ADMITTED`) or bytes admission refuses, or with one that is not an exact fixed-price PayeeBoundAgreementDocument (a plain or identity-bound one included, or one carrying another discriminator beside it: detail `DISCRIMINATOR`; or a `terms.priorPaymentDispositionRef`, which TP-1 has no `pay-alternative` phase for: detail `PRIOR-DISPOSITION`), whose content hash, job, Listing pin or parties differ from the record's, or whose buyer or seller signature does not verify (CA-7); or whose terms the SDK's DACS-3 §8.5.2 verifier refuses against the signed Listing at `committedAt` (currency, price, rail, deliverable, pattern, parties: detail `LISTING-TERMS`, its `cause` the verifier's error) |
| `continuation_commitment_invalid` (500) | a `commitment` given as a value the wire did not admit (`ARTIFACT-NOT-ADMITTED`) or as bytes admission refuses; or whose record, seller signature or finalized receipt does not check, whose receipt is not a CORE §5.1 AnchorReceipt or whose transaction reference is not a ChainTxRef, that is legacy or pending, that names another job, Agreement, buyer, seller or Listing pin, whose stated members differ from its evidence, or that the receipt reader finds invalid |
| `commitment_reader_required`, `commitment_reader_invalid` (500) | a `commitment` given without a receipt reader, or a reader whose awaited result is not a disposition; synchronous and asynchronous readers are accepted |
| `commitment_reader_chain_mismatch` (500) | the trusted receipt reader's `chainIdentity` is absent or differs from the verified binding's chain; checked before invoking the reader |
| `commitment_unverified` (503) | the receipt reader answered `indeterminate` or `error`: the commitment is not established, never final |
| `seller_commitment_required` (500), `peer_agreement_uncommitted` (409) | a payment or delivery request checked without the job's commitment, or with `commitment: null` (the seller's own reader found none) |
| `peer_delegation_agreement_required`, `peer_delegation_agreement_mismatch` (409) | a delegated request without host-owned Agreement context, or with context naming another job, Listing or party |
| `peer_agreement_party_mismatch` (409) | a request whose signed buyer or seller is not the party the host retained, or a direct request whose host-owned Agreement context names another job, Listing or party |
| `peer_envelope_too_large`, `peer_response_too_large`, `body_too_large` (500) | a signer given a header, response body or request body over the limits: its own input, never the peer's fault; nothing is signed |
| `explicit_resume_invalid` (401; 500 when signing) | a resume header over the limit, not canonical, failing admission, with other than the proof's members, or with an `expiresAt` outside the lifetime bound; when signing, a signer that is not the buyer or a header over the limit |
| `explicit_resume_signature_invalid` (401; 500 when signing) | the resume proof's signature is malformed, under another domain, or not the request's buyer's or delegation's key; when signing, the signer returned a malformed signature |
| `explicit_resume_mismatch` (409) | a resume proof whose buyer, seller, Listing pin, job, effect route, Agreement hash, profile or request hash differs from the request carrying it; a resume proof on `/dacs/v1/sessions/commands`, which takes the unsigned scope pointer instead; or a command under a stored request ID whose pointer is absent, different or newly added (the suspended command's own ID replays its signed 503) |
| `explicit_resume_expired` (408) | a resume proof whose `expiresAt` is not after the verifier's clock, or not after the latest clock any caller has given the in-memory ledger |
| `explicit_resume_used` (409) | the ledger already holds this proof |
| `explicit_resume_ledger_full` (503) | the in-memory ledger holds 4,096 live claims; the verifier throws it unchanged |
| `explicit_resume_ledger_failed` (503) | the host's ledger threw or rejected while recording the claim with anything other than a `WireError` whose code starts with `explicit_resume_` (such an error is thrown unchanged); the ledger's error is the cause and the proof is refused |
| `peer_signer_wrong` | a response signed by someone other than the expected seller, or a signer whose claim is not the answer's seller |

The plugin capture does not contain the codes in the rows above from
`seller_retained_agreement_required` down; they are new in this SDK.

Outside the wire's own code table, the seller kit's HTTP handler answers
HTTP 400 with `canonical.combining_mark_limit` when new request text for an
order before payment contains more than 30 combining marks in a row.
Only `payments`, `bundleRequest`, `bundleCountersignature` and `bundleBuyerCopy`
skip this text limit. The body size limit and all other checks still apply.

## Current checks and planned compatibility evidence

Current admission, identity, envelope and response checks are in
`test/wire/admission.test.ts`, `test/wire/networkIdentity.test.ts`,
`test/wire/envelope.test.ts` and `test/wire/response.test.ts`.
The [compatibility vectors](../vectors/dacs-seller-http-v1.json) accompany this package.
Original-plugin captures, adaptations, generators and hash-pinning replay tests
are retained in the repository. Test paths here refer to repository evidence;
tests and historical capture tools are not installed runtime APIs.

### TP-1 reader restriction and purchase gates

TP-1 transport requires the canonical lowercase `did:demos:agent:` spelling.
Unlike the DACS-1 reader rule at the pinned base (lines 170–177), this wire
rejects `DID:demos:agent:…` instead of canonicalizing it. This is an explicit
transport deviation; callers canonicalize verified artifact claims before
building wire messages. Signed received payloads are never rewritten.

`signWireRequest` and request-kind `signWireEnvelope` require `endpointProof`
returned by `verifyEndpointProof`, the selected `publicEndpoint`, and `now`. A copied or caller-built proof is refused.
The proof must still be unexpired, under the buyer's same binding,
for the selected seller, Listing pin and byte-exact endpoint, with a current
authenticated eligibility decision from the retained reader; for a new
purchase it must also be ready and inside the Listing's window (a continuing
request with the job's finalized `commitment` continues; see the endpoint
proof section). Signing-byte
helpers describe transport bytes; purchase preparation uses the gated signers.

Expired session delegations are accepted only on the two readback routes
(`agreements/state` and `bundles/buyer-copy`); both pre-Agreement routes are
never answered as readback. `checkWireRequest` refuses expired delegation authority with
`peer_delegation_expired` before returning a body on ordinary effect routes;
`admitPreAgreementRequest` requires a live delegation when supplied. A recorded
outcome is answered again only under a live delegation. After expiry, recovery
uses the readback routes.


## Host validation requirements

The host supplies its own retained Agreement context and a restart-qualified
request journal separately from received wire messages.
These host requirements apply to both direct and delegated effect requests;
acceptance of a signature alone does not authorize repeating an effect.
The retained job, hash and parties are compared by each admission entry. The
only store is the request journal above
(`openWireRequestJournal`). No host journal, and no process-local set, is
accepted. Composition qualification must cover what the host
adds around it: durable local storage, reconciling on `recover`, and
recording each outcome with `completeWireEffect`.
