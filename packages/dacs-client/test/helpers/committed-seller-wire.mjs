// The real seller wire verifier and HTTP handler for the job of a committed stored-request world, over the binding and connection
// the client signs under, with a stop the test switches. The agent behind it is a counting stand-in: it answers the two read
// routes from the world's retained Agreement and commitment and counts every effect method it is asked to run.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { admitWireArtifact, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { createOrdinaryCompletionPort, createSellerHttpHandler } from '../../../dacs-seller/src/dacs/seller-http.mjs';
import { createReservationCoordinator } from '../../../dacs-seller/src/dacs/seller-reservation-accounting.mjs';
import { sellerStoreInternals } from '../../../dacs-seller/src/dacs/seller-transport-auth.mjs';
import { createWireContext } from '../../../dacs-seller/src/dacs/seller-wire-requests.mjs';
import { readOnlyRoleOf, testEffectBoundary } from '../../../dacs-seller/test/helpers/agent-signing.mjs';
import { boundPurchaseOf, createSellerTransportStore } from '../../../dacs-seller/test/helpers/bound-transport-store.mjs';
import { exchange } from '../../../dacs-seller/test/helpers/d5-http-fixture.mjs';
import { receiptReader } from '../../../dacs-seller/test/helpers/wire-continuation-fixture.mjs';
import { MUTATING, statementsDuring } from '../../../dacs-seller/test/helpers/wire-routes-world.mjs';
import { keptTupleBytes } from '../../src/dacs/continuation-evidence.mjs';
import { JOB } from './wire-client-fixture.mjs';

const JOURNAL_LEASE_MS = 300_000;
const EFFECT_METHODS = ['receiveProposal', 'commit', 'commitOnSignature', 'submitPayment', 'bundleRequest', 'countersign'];

// A seller agent for the world's one job: the read routes answer from the world, the effect methods only record their calls.
function countingAgent(s, effects, seen) {
  const agent = {
    claim: s.w.seller.claim,
    listingPin: s.made.pin,
    retainsPaymentWork: () => false,
    retainsPaymentClaim: () => false,
    assertSettlementCredit: () => {},
    transportAgreementOf: (jobId) => (jobId === JOB ? structuredClone(s.made.agreement) : null),
    // The commitment text is read from the tuple the purchase keeps now: the bytes the client sends as its commitment evidence.
    continuationEvidenceOf: (jobId) => (jobId === JOB ? { commitmentText: keptTupleBytes(s.p.get().state.protocol.commitment).toString(),
      agreementText: canonicalize(s.made.agreement) } : null),
    agreementState: (identity) => ({ proposal: { jobId: identity.jobId, agreementHash: s.made.agreementHash }, contribution: null }),
    // The state route asks for this hint whenever its answer carries a proposal: it is part of the read, not an effect.
    resumeHint: async () => { seen.resumeHints++; return null; },
    confirmBuyerCopy: ({ jobId }) => ({ jobId, agreementHash: s.made.agreementHash, commitment: s.made.summary.contentHash }),
  };
  for (const name of EFFECT_METHODS) agent[name] = async (body) => { effects.push(name); return name === 'submitPayment' ? { status: 'payment-pending', jobId: body.jobId } : {}; };
  return agent;
}

/**
 * The seller of the committed stored world `s` (built by `sellerFlow`) behind its real wire context and HTTP handler. Returns
 * `{ fetch(url, init), setSellerStop(value), effects, seen }`: `fetch` hands one client request to the handler and resolves its
 * `Response`; `setSellerStop` switches the stop the wire context reads (off at first); `effects` lists the effect methods the
 * agent was asked to run; `seen` counts the seller's receipt checks (`receiptChecks`) and resume hints (`resumeHints`), and lists
 * each answer as `{ path, status, code, mutating }`, where `mutating` counts the seller's writing statements while it was made.
 * The store, journal and their directories are removed after the test.
 */
export function committedSellerWire(t, s) {
  let sellerStop = false;
  const effects = [], seen = { receiptChecks: 0, resumeHints: 0, answers: [] };
  const now = () => s.w.state.time;
  const storeDirectory = mkdtempSync(join(tmpdir(), 'TEST-committed-seller-')), journalDirectory = mkdtempSync(join(tmpdir(), 'TEST-committed-journal-'));
  const store = createSellerTransportStore({ path: join(storeDirectory, 'transport.sqlite'), now });
  t.after(() => {
    store.close();
    for (const directory of [storeDirectory, journalDirectory]) rmSync(directory, { recursive: true, force: true });
  });
  const journal = openWireRequestJournal(journalDirectory, { leaseMs: JOURNAL_LEASE_MS, clock: now });
  const { store: rawStore, capacity } = boundPurchaseOf(store);
  const agent = countingAgent(s, effects, seen);
  const wire = createWireContext({
    binding: s.w.binding, tp1Network: { connection: () => ({ ...s.w.local }) },
    signer: { ...s.w.seller, readOnlyAnswerSigner: readOnlyRoleOf(s.w.seller) },
    effectBoundary: testEffectBoundary({ binding: s.w.binding, currentLocal: () => ({ ...s.w.local }) }).effectBoundary,
    store, journal, now, agent, ready: () => true, stopped: () => sellerStop, requireDelegation: false,
    signedListing: admitWireArtifact(Buffer.from(canonicalize(s.made.listing))),
    readCommitmentReceipt: receiptReader(() => { seen.receiptChecks++; return 'valid'; }),
    reservations: createReservationCoordinator({ accounting: store.reservationAccounting, capacity, inspectOperation: (target) => inspectWireOperation(journal, target) }),
    completion: createOrdinaryCompletionPort({ journal, store: rawStore, capacity }),
  });
  // The job's purchase tuple is kept before any request, as the seller keeps it when the job is admitted.
  const kept = sellerStoreInternals(store);
  kept.transaction(() => kept.keepPurchaseProfileWithin(JOB, s.w.binding.profile, now()));
  const handler = createSellerHttpHandler(agent, { wire });
  return {
    effects, seen,
    setSellerStop(value) { sellerStop = value; },
    async fetch(url, init) {
      const path = new URL(url).pathname;
      let answer;
      const statements = await statementsDuring(async () => { answer = await exchange(handler, { url: path, text: init.body, headers: init.headers, method: init.method }); });
      seen.answers.push({ path, status: answer.status, code: JSON.parse(answer.text).error ?? null, mutating: statements.filter((sql) => MUTATING.test(sql)).length });
      return new Response(answer.text, { status: answer.status, headers: answer.headers });
    },
  };
}
