# RFQ negotiation core

The RFQ core implements transport-neutral DACS-3 channel admission, the bounded
turn state machine, a role-separated durable lifecycle, Agreement co-signing,
and the finalized commitment handoff. It does not open a Demos L2PS subnet or
choose the unresolved Demos channel-signature wire for the application.

## Opening a session

`openRfqSession()` derives all negotiation authority from the exact verified
Listing: participants, Listing pin, pricing model, `maxTurns` and
`timeoutSec`. It opens a negotiation that the buyer starts, with 2 to 4 proposals
and 60 to 14,400 seconds per turn. A Listing outside these limits, with
`rfqInitiator: "seller"` or with a `channelSubnet` gets the refusal
`negotiation.talk_limits`, which carries a sentence for the user.

Each side hands in one fresh value of 64 lowercase hex characters.
`negotiationChannelId()` hashes both values together with the job, the Listing
pin and the two main claims, so the `channelId` belongs to exactly this
negotiation. Each side works it out itself and compares. The fresh values and
the `channelId` stay between the two sides.

The second argument must durably and idempotently reserve the channel ID. A
reservation returns the DACS four-value decision:

- `pass`: this exact job/listing/member reservation owns the channel ID;
- `fail`: a prior or different session owns it;
- `indeterminate`: durable uniqueness cannot currently be established;
- `error`: the reservation check itself failed.

Only `pass` opens the session. Store the returned immutable state in an
authenticated durable store; a process-local `Set` is not a CH-6 reservation.
The durable client below needs no separate reservation: its record holds the
`channelId`, and there is one record per role and job.

```ts
const opened = await openRfqSession(
  {
    jobId,
    verifiedListing,
    buyer,
    seller,
    buyerNonce,
    sellerNonce,
    startedAt: Date.now(),
  },
  async (reservation) => channelReservations.reserve(reservation),
);

if (opened.decision !== "pass") {
  throw new Error(opened.reason);
}
```

## Negotiation messages

`buildNegotiationMessage()`, `attachNegotiationSignature()` and
`readNegotiationMessage()` hold the form of a signed message: version 1 of the
channel message (DACS-3 CH-7 and CH-8), at most 4,096 bytes. The signature
covers the UTF-8 text `dacs-canonical-channel-message:v1:` followed by the
lowercase SHA-256 hex digest of the canonical unsigned message. Unknown outer
fields count in the digest. The strict reader returns only the known fields.
`readNegotiationEnvelope()` from `./negotiate` authenticates the full
unsigned object, including extensions, before interpreting the message type,
body or reply. Its result includes the signature and the same digest.

Each body holds `rfqBodyVersion: "1"` and exactly the fields below.

| Type | Additional body field | Local reply |
| --- | --- | --- |
| offer | `price` with `amount` and `currency: "DEM"` | omitted |
| counter | the same price fields | standing proposal number |
| accept | `acceptedSequence`, the standing proposal number | the same number |
| reject | `reason` from `price`, `quantity`, `listing-terms`, `unspecified` | standing proposal number |
| abort | `reason` from `withdrawn`, `timeout`, `channel-failure`, `invalid-message`, `unspecified` | last peer turn when answering it, otherwise omitted |

The amount is a positive decimal string with at most 18 integer and nine
fractional digits, no redundant leading zeros and no trailing fractional zeros.
The lifecycle uses `unspecified` when a local reason is omitted.

A reply is `refs: { repliesTo: n }` with an earlier positive safe integer.
A received message can omit `refs` or send an empty object. Both yield no
reply in the summary, and each keeps its own signed bytes. An offer cannot
name a reply. An acceptance with a reply must name the same number twice.
The reader keeps a supplied abort reply. Local writers reject empty refs.

`admitChannelMessage()` and `prepareChannelMessageSigningInput()` remain for the
private transcript below; a negotiation doesn't use them.

## Advancing an RFQ

`advanceRfqSession()` takes the state, the received bytes, the receipt time on
this side's own clock and the messages this side has already saved. It reads the
message with the two members of the session. Each main claim holds its own key,
so claim and key always come from one checked source. For local requests and
received messages, these rules distinguish refusal from a counted peer turn.

1. A message that was saved before returns `repeated: true` and changes nothing,
   also after the end.
2. Another message under a saved number: `number_conflict`.
3. More than `timeoutSec` since this side's clock started for the turn:
   `turn_late`. The refusal brings the `timed-out` state to save.
4. The talk has ended: `talk_ended`. This side's signature on the Agreement is
   saved: `talk_accepted`.
5. A number that isn't higher than the last one: `number_old`. Numbers may jump up.
6. An `abort` ends the talk, from either side, on anybody's turn, also after an
   accept. It uses no turn.
7. After an accept: `talk_accepted`. Another member's turn: `turn_not_yours`.
8. The first message is an `offer` and no later one is: `turn_type`.
9. A local reply must name its target in `refs.repliesTo` (`turn_reply`).
10. An offer or counter stays inside the inclusive, half-up Listing band:
    `price_range`. The acceptance must name the standing proposal by sequence
    (`price_mismatch`), even when two proposals have the same price.

A valid offer or counter uses a turn. A received counter with a missing or
wrong reply target uses a turn and clears the standing proposal. A received
accept that misses the target uses a turn and increments `failedAccepts`
without changing the expected sender. An exact accept requires both
`acceptedSequence` and `refs.repliesTo` to name the standing proposal.

A verified invalid peer turn can end the talk with outcome `wrong`. An invalid
peer turn is one whose message or reply breaks the protocol rules. The
lifecycle keeps it in `wrongMessage` and preserves any matching delivery
proof. A duplicate cannot cause another stop. At `maxTurns` the last standing
proposal stays open for acceptance, rejection or abort. A further counted turn
increments `turnCount` to `maxTurns + 1` and ends the talk as `max-turns`
without a standing proposal or agreed terms. An exact accept
fills `agreed` with the standing price and the number and hash of the accept. It signs
and sends nothing, and the time limit runs again from there.

```ts
const advanced = await advanceRfqSession(
  storedState,
  receivedBytes,
  trustedReceivedAt,
  savedMessages,
);

if (advanced.decision === "pass" && !advanced.repeated) {
  await stateStore.put(advanced.state, receivedBytes);
}
```

Every refusal has a code that begins with `negotiation.` and a sentence for the
user. Message and turn refusals return the base sentence alone.
The SDK also supplies `terminalReason`. The reason the other side
gives is never copied into it. Persist a passing transition and the exact bytes
of its message atomically. `lastMessageHash` is the CH-8 hash of the last saved
message and becomes the agreement's transcript hook. The sender-controlled
`sentAt` field decides nothing.

Offers and counters support DEM only. A Listing with a metered price or
another currency cannot receive an offer.

`rfqSessionCheckpointHash()` supplies a stable content key for a validated
checkpoint. It is not a MAC or signature and does not replace keyed local-store
authenticity.

## Running a durable buyer or seller

`createDurableRfqLifecycleClient()` owns the restart/replay boundary around the
pure reducer. Buyer and seller clients use separate stores and separate
agreement signers. Every signed message and every detached Agreement
contribution is saved in a role-local outbox as its exact bytes before it is
sent.

There is one negotiation per job. `open()` with the same Listing, parties and
fresh values returns the saved negotiation, whatever the time is; with other
values it returns `negotiation.talk_exists`. If the record can't be saved,
nothing is opened and the result is `negotiation.not_saved`. The record has
version 2; a record of another version is refused and stays as it is.

`signChannelMessage` gets the finished message with its hash, the bytes to sign
and a summary to show. Its second argument is `{ jobId, resumed }`. `resumed` is
`true` when `resumeOutbox()` shows a draft that was saved earlier, for example
before a restart. The price rules may have changed since then, so the signer must
ask them again and throw if they no longer allow this message. Then nothing is
signed or sent, and the draft waits until it is asked for again or replaced. The
lifecycle checks the full proposal against the Listing before extracting its
price. It checks the local message form before signing and verifies the signature
against this side's own key.
Once all proposal turns are used, a local counter is refused with `negotiation.turn_last`. The record
holds every accepted message as its exact bytes with its number and hash.

A message of this side goes through these steps, each saved before the next:

1. The unsigned message with its number and `sentAt` is saved as `draft`. Only
   then is it shown to the signer. If the signer fails or the process stops, the
   same request or `resumeOutbox()` shows the same text again. Another message
   replaces the draft and gets another number, so there are never two different
   messages of this side with the same number.
2. After the signature the talk and its time are read again. If the talk has
   ended meanwhile, nothing is sent. Otherwise the signed bytes are saved as
   `pending` and sent.
3. Once its receipt is confirmed, a proposal counts and every message enters
   the transcript. An answer that names the message confirms it too. If the
   other side refuses it, it uses no turn, its number stays used, and the talk
   goes on. An explicit refusal of the seller's own abort ends the seller's
   talk. Its outbox still records the refusal.

While a message waits for its receipt, nothing else is signed except an abort;
other requests get `negotiation.turn_not_yours`. The next number is one above the
highest number saved or ever given out by this side. An abort takes the highest
number plus 100, so a message that crosses it has a lower number and is still
saved. If no number is left, nothing is sent, the result carries a sentence
without a code, and the talk ends by its time.

When the host supplies durable submission times, it replays delivery proofs
with `applySavedProof()` after opening and before resuming the outbox. The
receipt must identify the pending packet and fall inside its delivery window.
A saved legacy talk with implicit replies (an older record without explicit
`refs.repliesTo` links) permits only stopping or expiry. An archived talk (a
completed older record kept for expiry checks) permits expiry only. See
`src/negotiate/rfqLifecycleRecord.ts` for the record schema.

The time limit needs no message. An ordinary reopen, `getStatus()`,
`receive()`, `resumeOutbox()` and every request end and save a talk whose time is over before they do anything
else. The SDK starts no timer. To end idle talks, have the host call
`sweepOverdueRfqTalks(storeOptions, nowMs)` for each local filesystem store.
Run it at startup and periodically. It returns the number of endings it saved (`ended`) and the number of records it could not process
(`unreadable`). It skips damaged records and can run again after an interruption.

Each side uses its own clock. For an incoming turn, the time starts when the
message is saved. For an outgoing turn it starts at first submission when known, otherwise at the later of queue time and the previous wait,
and restarts when receipt is confirmed. An answer that the buyer's side
finds up to 30 seconds after the limit is on time, so that the host can read once
more at the limit. The time of a step is never earlier than the last saved time:
a clock that is set back makes a talk longer by no more than that difference and
never brings back a late message or an ended talk.

The receiver checks packet sizes before copying or hashing. Its budget is
64 KiB per packet, with up to 16 KiB of UTF-8 per field, 1,024 members per
container and 32 levels of nesting. The signed turn still has a separate
4,096-byte limit after Base64URL decoding.

The client saves and returns its own delivery sentence for a refusal or
unconfirmed delivery. It discards the transport's explanation, including any
text supplied by the other side.

The injected store MUST authenticate persisted bytes and isolate role
authority. The injected transport returns `acknowledged` only after the exact
packet is durably accepted by the confidential member transport. If publish is
ambiguous, `resumeOutbox()` reconciles the original packet ID and bytes; it may
redrive only an authenticated `absent` result. A timeout by this side's clock and
a permanent rejection of an Agreement packet are retained as a terminal lifecycle
failure.

```ts
const buyerRfq = createDurableRfqLifecycleClient({
  role: "buyer",
  store: buyerAuthenticatedStore,
  transport: privateMemberTransport,
  signChannelMessage: buyerChannelSigner,
  agreementSigner: buyerAgreementSigner,
  verifyAgreementContribution,
  nowMs: trustedClock,
});

await buyerRfq.open({
  jobId,
  verifiedListing,
  buyer,
  seller,
  buyerNonce,
  sellerNonce,
  selectedRail,
  payoutBindings,
});

await buyerRfq.sendOffer(jobId, proposal);
await buyerRfq.receive(authenticatedCounterpartyPacket);
await buyerRfq.sendAccept(jobId);

const saved = await buyerRfq.getStatus(jobId);
if (saved.status !== "ok") throw new Error(saved.status);

// Work out the finished Agreement, show it, and go on only after the buyer's yes.
const generatedAt = trustedClock();
const agreement = deriveRfqAgreement({
  ...saved.record.authority,
  session: saved.record.session,
  generatedAt,
});
await buyerRfq.startAgreement(jobId, {
  generatedAt,
  approvedAgreementHash: contentHash(agreement),
});

// Call this after restart, before creating any new outbound effect.
await buyerRfq.resumeOutbox(jobId);
```

`saved` is the result of `getStatus()` after the accept. An accept signs no
Agreement. `startAgreement()` works it out from the saved talk and
`generatedAt`, and signs it only if its content hash is
`approvedAgreementHash`. Otherwise the result is
`negotiation.agreement_not_approved` and the signer isn't called. No message,
repeat or restart makes this signature. The buyer checks the proposal size
before signing and checks the signed packet including its identifier. For a
variable-width signature the buyer first saves `proposalPending`. If its
outcome is unknown, the buyer waits. A saved proposal failure prevents another
signature and send.

The seller uses the same factory with `role: "seller"`, its own store, its own
signers and `mayCosign(agreed)`, the seller's own decision to sign at the agreed
price. For the buyer's Agreement proposal the client goes in this order:

1. It works out the expected Agreement from the seller's own accepted checkpoint
   and rejects other terms. If the seller's accept still waits for its receipt,
   a proposal that names the hash of this accept confirms it. A proposal that
   names no accept that the seller's side knows gets `indeterminate`.
2. It checks the buyer's signature.
3. It saves the proposal as `agreementProposal`, with `arrivedAt`, the time of its
   first arrival by the seller's clock. A repeat, a restart or a clock that is set
   back doesn't change it. A proposal whose signature couldn't be checked isn't
   saved: the arrival that counts is the first one with a confirmed signature.
4. It asks `mayCosign`. Without this function, or with any answer but `true`,
   nothing is signed or sent. The result is `indeterminate` with the code
   `negotiation.seller_deciding`. To ask again, pass the saved
   `record.agreementProposal.packet` to `receive()`. The first arrival time
   stays the same. To decline, call `sendAbort()`. An authenticated seller
   abort can end the buyer's wait for a second signature. It cannot undo
   an Agreement that already carries both signatures.
5. It signs, checks both signatures and rechecks the saved state and clock.
   The seller saves its contribution in the outbox with zero attempts. The
   host must confirm closure and binding before releasing that response.

`rejected` ends the purchase for the buyer, so `receive()` gives it only for a
proven refusal: other terms, a signature that was checked and is wrong, an ended
talk, or a time that is over. When the signature can't be checked, the seller's
signer fails, or the saved record is missing, damaged or of another version, the
answer is `indeterminate`. The same proposal can then come again. The buyer's
side answers the seller's contribution by the same rule.

A negotiation has one Agreement: another proposal gets
`negotiation.talk_accepted`. Each side reads the talk and its time again after
its signature. If the talk has ended meanwhile, the signature is neither saved
nor sent. Once it is saved, neither an abort nor the time limit ends the talk.
With both signatures saved, a refused packet cannot end the Agreement.
A peer abort received while the buyer has only its own contribution ends
the wait, preserving the signed proposal. The seller's signature also
confirms the buyer's proposal, which is then not sent again.

`generatedAt` comes from the buyer's clock. The buyer's side makes it at or after
the time it saved the accept. The seller may save the accept later, by its own
clock, so the seller's side takes a `generatedAt` up to 10 minutes before that
time. Each side also needs it within 10 minutes of its own clock. The seller's
side compares it with `arrivedAt`, so a person may take longer to decide. The seller's yes comes too late when the Listing has run
out, when the time for the delivery that counts from `generatedAt` is over, or
when the review window from first arrival is over. The proposal then gets
`negotiation.turn_late` with the reason, before and after the seller's decision
and once more after the signature.

Each step or sweep checks whether the buyer's wait for the seller's signature is over.

| What happens | The buyer's record |
| --- | --- |
| The seller's signature arrives before the buyer's wait is over | `agreement.finalized` |
| The seller is still deciding | the proposal stays `indeterminate`, and `resumeOutbox()` asks again |
| The seller refuses, or says yes too late | `failure` of class `transport` with the delivery refusal sentence, if the transport returns the seller's `rejected` as `rejected` |
| A verified seller abort before the second signature | `failure` of class `aborted`, retaining the signed proposal |
| No answer, or a refusal that doesn't arrive | `failure` of class `timeout` after the proposal wait and the 30 seconds of the last read |

The buyer counts from queueing the proposal. The seller counts from its
first arrival. A seller that received it more than 30 seconds later can still
sign in time by its own record while the buyer's wait is already over. The
seller's record then holds `agreement.finalized` and the buyer's a `failure` of
class `timeout`.

When this wait times out, the talk stays `accepted` and the buyer's signature stays in the
record, because the seller may hold it. Nothing is sent any more, and a later
signature of the seller gets `negotiation.turn_late`. The buyer can open a
negotiation for a new job at any time.

When both roles hold the same finalized Agreement, the buyer-side orchestrator
passes it and the exact accepted checkpoint to `commitRfqAgreement()`.

For a single-host production process, create the role-local authenticated
filesystem store before constructing the lifecycle client:

```ts
const store = await createFsDurableRfqLifecycleStore({
  dir: "/var/lib/dacs/buyer/rfq",
  role: "buyer",
  integrityKey: roleLocalSecretWithAtLeast32RandomBytes,
});
```

The directory must be absolute, local to one role, owned by the current user,
and mode `0700`; existing unsafe permissions are rejected rather than silently
changed. Record files are mode `0600`, authenticated with HMAC-SHA-256, written
with filesystem synchronization and guarded by cross-process compare-and-swap
locks. Keep the integrity key outside the directory and never share either the
directory or key between buyer and seller. Wrong keys, modified records,
symbolic-link substitution, rollback attempts, and non-append-only history fail
closed. Use a backend with equivalent keyed authenticity, exclusive creation,
atomic compare-and-swap, and generation fencing when multiple hosts can write.

Each write takes a lock file in `locks` under this directory. The lock of a process
that has ended is cleared by itself after `lockStaleMs`. A program that is killed
during a write can get the same process number at its next start, which is usual
in a container. Its old lock then looks like the live lock of another worker or
of a second copy of this module in the same process, so it isn't cleared. Every
write of that talk answers `negotiation.not_saved`, and the sweep counts the talk
as `unreadable`. To clear such a lock by hand, stop every program that uses this
directory, delete the files in `locks`, including those whose name starts with
`.reclaim`, and start the program again. Never delete files in `records`.

`createInMemoryRfqLifecycleNetwork()` and
`createInMemoryDurableRfqLifecycleStore()` are deterministic local/test
implementations. The in-memory store is not a production authenticity or
restart boundary.

## Finalizing and committing an accepted agreement

`deriveRfqAgreement()` accepts only a validated `accepted` checkpoint and the
same exact verified Listing and post-Vet party bundles. It derives the price and
metered quantity exclusively from the accepted proposal, binds
`derivedFromChannel` to the admitted channel ID and `lastMessageHash`, and
builds the Listing-selected `AgreementDocument` or
`PayeeBoundAgreementDocument`.

`signRfqAgreement()` collects the required buyer and seller signatures over the
normative agreement domain. `commitRfqAgreement()` then verifies both party
signatures, rebinds the agreement to the accepted checkpoint and authenticated
commitment session, and uses the common SR-2 finality commitment engine. It
returns success only after an authenticated finalized receipt and the
receipt-time deadline/Listing-validity checks.

```ts
const draft = deriveRfqAgreement({
  session: acceptedState,
  verifiedListing,
  buyer,
  seller,
  selectedRail,
  payoutBindings,
  generatedAt: Date.now(),
});

const agreement = await signRfqAgreement(
  draft,
  buyerAgreementSigner,
  sellerAgreementSigner,
);

const committed = await commitRfqAgreement(
  {
    agreement,
    verifiedListing,
    rfqSession: acceptedState,
    session: authenticatedCommitmentSession,
    createdAt: Date.now(),
    commitmentSigner: orchestratorSigner,
  },
  finalityProvider,
  verifySignature,
);
```

## Current boundary

`prepareRfqTranscript()` re-verifies the complete ordered private message set,
member turns, proposal bounds, exact acceptance and final-message hook against
the accepted session and signed Agreement. Supply every counted turn, including failed accepts,
and the final acceptance. Each proposal body contains just `rfqBodyVersion`
and `price`. The verifier receives the complete signed message, the same fields
without `signature`, and their CH-8 hash. This includes
`canonicalChannelMessageVersion: "1"`, any empty `refs` and signed extensions.
Replay checks each signed reply against its target and reconstructs the standing price.

`planRfqTranscriptDisclosure()` repeats verification and applies the Listing policy and permits encrypted publication only when
every member's injected consent verifier returns `pass`. The default `none`
policy never invokes the verifier and retains the transcript privately;
recommended publication may be omitted, while required publication fails
closed.

The SDK does not yet invent a ciphertext or transcript-signature wire format.
DACS-Standard#351 tracks the missing normative `TranscriptSignature`, consent,
encryption-envelope, SR-2 address and receipt-binding definitions. Once that is
resolved, the verified transcript and disclosure plan can feed the conforming
encrypted publisher.

The live Demos L2PS adapter also remains separate. Until it lands, the SDK
supplies the complete transport-neutral, durable buyer/seller RFQ lifecycle,
agreement/commitment and transcript-policy core but not a complete live
`negotiate-rfq` phase handler.
DACS-Standard#349 must resolve the current channel signature-framing conflict
before the adapter can safely choose a normative wire format.
