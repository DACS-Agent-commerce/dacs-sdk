// Unshipped test helper: the moments of a paid order's claim in the resume host world (seller-resume-host-world.mjs). One order that
// nothing stops shows which node request comes before each signature and send of a claim; a later order can then be stopped right
// before the same one. It also reads, over every restart, what the orders signed and sent.
import assert from 'node:assert/strict';
import { ARTIFACT_SEPARATORS, sha256Hex, signedBytes } from '@kynesyslabs/dacs';

const { jsonResponse } = await import('./seller-node-wallet-world.mjs');
const { recordedReads } = await import('../../../dacs-client/test/helpers/tp1-node-fixture.mjs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../../src/dacs/purchase-protocol.mjs');

/** Past the kit host's five-minute attempt lease, in whole seconds as block times are. */
export const AFTER_LEASE_MS = 301_000;
// Above every block of the world's own transfers.
const FIRST_LATER_BLOCK = 1000;

// The two node requests that can come right before a signature or a send; both belong to the pass that makes it.
const LAST_READS = ['node:getBlockByNumber', 'node:getNetworkInfo'];
// A step is anything but a plain node read: a signature, an approval, a read of the buyer's transfer, a confirmation or a broadcast.
const isStep = (event) => !event.startsWith('node:') || event === 'node:confirmTx' || event === 'node:broadcastTx';
const isPaymentRead = (event) => event.startsWith('pay:');
const isEvidenceCreate = ({ event, id }) => event === 'sign' && id.startsWith('payment-evidence-sign-');
/** The boundary's operation id of the seller's signature over a settlement evidence record with the content hash `hash`. */
export const evidenceSignatureId = (hash) => `signature-${sha256Hex(signedBytes(ARTIFACT_SEPARATORS.SettlementEvidence, hash))}`;
/** An answer's status and the parts of its body that say how far the order is. */
export const brief = ({ status, body }) => JSON.stringify({ status, error: body?.error, cause: body?.cause, order: body?.status, delivery: body?.delivery?.status, reason: body?.anchorError?.code ?? body?.reason ?? body?.delivery?.reason });

// Where `events` stands since its first read of the buyer's transfer (since its start when it has none): how many steps, and which node
// read since the last step. The wallet keeps network values from an earlier order, so a later order makes fewer reads before the block
// height it signs over. Once the height has been read, the place is therefore how often it was read, how many blocks were read after
// the last time, and the read itself; without a height read it is the number of reads.
function placeOf(events) {
  const claim = events.slice(Math.max(0, events.findIndex(isPaymentRead)));
  const reads = claim.slice(claim.findLastIndex(isStep) + 1), height = reads.lastIndexOf('node:getLastBlockNumber');
  const read = height < 0 ? `${reads.length} reads` : `${reads.filter((event) => event === 'node:getLastBlockNumber').length} heights, `
    + `${reads.slice(height).filter((event) => event === 'node:getBlockByNumber').length} blocks, ${reads.at(-1)}`;
  return `${claim.some(isPaymentRead) ? 'claim' : 'start'}: ${claim.filter(isStep).length} steps, ${read}`;
}

// The world's node includes every CREATE in block 1, at the world's start time. This reply gives each CREATE applied after the clock
// moved a block of its own at the clock's time, so a delivery made after a lease ended is not older than its order.
function laterBlocks(r) {
  const start = r.clock.now(), blocks = new Map();
  return (row) => {
    for (const hash of r.node.applied.keys()) {
      if (!blocks.has(hash)) blocks.set(hash, r.clock.now() === start ? null : { number: FIRST_LATER_BLOCK + blocks.size, seconds: Math.floor(r.clock.now() / 1000) });
    }
    const { message, data } = row.body?.params?.[0] ?? {}, answer = (response) => jsonResponse({ result: 200, response, require_reply: false, extra: null });
    const own = blocks.get(data?.hash), newest = [...blocks.values()].findLast((block) => block !== null);
    if (newest && message === 'getLastBlockNumber') return answer(newest.number);
    if (own && message === 'getTransactionStatus') return answer({ state: 'included', blockNumber: own.number });
    if (own && message === 'getTxByHash') return answer({ ...structuredClone(r.node.applied.get(data.hash)), status: 'confirmed', blockNumber: own.number });
    const [hash, block] = [...blocks].find(([, entry]) => message === 'getBlockByNumber' && entry?.number === data.blockNumber) ?? [];
    if (!block) return undefined;
    const { response } = JSON.parse(recordedReads.reads.find((read) => read.message === message).rawAnswer);
    Object.assign(response, { number: block.number, hash: sha256Hex(`TEST-block:${block.number}`) });
    Object.assign(response.content, { timestamp: block.seconds, previousHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ordered_transactions: [hash] });
    return answer(response);
  };
}

/**
 * The moments of the world `r`'s claims:
 * - `restart()`: restarts the host as `r.restart()` does;
 * - `log()`: every event of every host started so far, `{ event, id }`, `id` the operation id of a signature or null;
 * - `measure(jobId)`: pays the new job with nothing stopping it, claims it once more, and keeps the place of each moment: `evidence`
 *   (the signature over the payment evidence), `evidenceCreate` and `evidenceSend` (that record's CREATE), `auditCommitment` and
 *   `deliveryEvidence` (the two signatures inside the delivery evidence) and `answer` (the final answer's signature, in the claim of a
 *   delivered order);
 * - `measureAnswer(moment, call)`: keeps the place of the signature of the answer `call()` gets, and resolves that answer;
 * - `before(moment, act)`: runs `act()` once, at the last node request but one before that moment of the next claim. Returns
 *   `{ fired(), end() }`;
 * - `assertDelivered(jobId, answer)`: the answer delivers the job, and over the whole log each of its records was signed once and sent
 *   once, and no CREATE was signed twice.
 */
export function claimMoments(r) {
  const places = new Map(), blocks = laterBlocks(r);
  r.world.addReply(blocks);
  let ended = [];
  const log = () => {
    const details = r.world.trace.eventDetails();
    return [...ended, ...r.world.trace.events().map((event, at) => ({ event, id: details[at]?.operationId ?? null }))];
  };
  const keep = (moment, entries, at) => {
    assert.ok(at > 1 && LAST_READS.includes(entries[at - 2].event), `${moment} is reached, right after its pass's node reads`);
    places.set(moment, placeOf(entries.slice(0, at - 1).map(({ event }) => event)));
  };
  const measureAnswer = async (moment, call) => {
    const from = log().length, answer = await call(), entries = log().slice(from);
    assert.equal(answer.status, 200, `${moment}: ${brief(answer)}`);
    keep(moment, entries, entries.findLastIndex(({ event }) => event === 'signer-other'));
    return answer;
  };
  return {
    log, measureAnswer,
    // A closed host's trace still sees the next host's signatures, so its events are taken while it runs.
    async restart() { ended = log(); await r.restart(); r.world.addReply(blocks); },
    async measure(jobId) {
      const from = log().length, { status, body } = await r.pay(jobId), entries = log().slice(from);
      assert.equal(body?.delivery?.status, 'delivered', `the measured order is delivered: ${brief({ status, body })}`);
      const create = entries.findIndex(isEvidenceCreate), send = entries.findIndex(({ event }, at) => at > create && event === 'node:broadcastTx');
      keep('evidence', entries, entries.findIndex(({ id }) => id === evidenceSignatureId(body.evidenceHash)));
      keep('evidenceCreate', entries, create);
      keep('evidenceSend', entries, send);
      keep('auditCommitment', entries, entries.findIndex(({ event }, at) => at > send && event === 'agent-sign'));
      // The session keeps, signed, that this evidence is signed, right before the key signs it: that record belongs to the same moment.
      const delivery = entries.findIndex(({ id }) => id === evidenceSignatureId(body.delivery.evidenceHash));
      assert.equal(entries[delivery - 1]?.event, 'agent-sign', 'the session keeps the delivery evidence signature right before it is made');
      keep('deliveryEvidence', entries, delivery - 1);
      await measureAnswer('answer', () => r.payment(jobId));
    },
    before(moment, act) {
      const place = places.get(moment), { trace } = r.world, from = trace.events().length;
      assert.ok(place, `${moment} was measured`);
      let fired = false;
      const removals = LAST_READS.map((event) => trace.onEvent({ event }, () => {
        if (fired || placeOf(trace.events().slice(from)) !== place) return;
        fired = true;
        act();
      }, { once: false }));
      return { fired: () => fired, end: () => { for (const remove of removals) remove(); } };
    },
    assertDelivered(jobId, answer) {
      assert.deepEqual([answer.status, answer.body?.status, answer.body?.delivery?.status], [200, 'payment-evidenced', 'delivered'], brief(answer));
      const signed = log().filter(({ id }) => id !== null), creates = signed.filter(({ event }) => event === 'sign').map(({ id }) => id);
      for (const id of [answer.body.evidenceHash, answer.body.delivery.evidenceHash].map(evidenceSignatureId)) {
        assert.equal(signed.filter((entry) => entry.id === id).length, 1, 'each evidence record is signed once');
      }
      assert.equal(new Set(creates).size, creates.length, 'no CREATE is signed twice');
      for (const address of [answer.body.evidenceAddress, deliverableAddress(jobId), deliveryEvidenceAddress(jobId)]) {
        assert.deepEqual([r.broadcasts(jobId, address).length, new Set(r.confirms(jobId, address).map(({ hash }) => hash)).size], [1, 1], `${address}: one signed CREATE, sent once`);
      }
    },
  };
}
