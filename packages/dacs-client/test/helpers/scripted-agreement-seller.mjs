// agreementCreateWorld with the SDK's own Agreement exchange and a seller whose signed Agreement state the test chooses, and the ways
// a claimed Agreement CREATE can be left behind by the process that asked for it.
import { createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan } from '@kynesyslabs/dacs';
import { agreementCreateWorld } from './agreement-create-world.mjs';

const { exchangeAgreement } = await import('../../src/dacs/purchase-protocol.mjs');

/** The seller states that contradict the proposal the buyer signed, and the seller's plain signed refusal. */
export const CONTRADICTIONS = ['another proposal', 'an invalid contribution', 'two parties in one contribution', 'a refusal'];

const stopAt = (point) => (w) => { w.at = (reached) => { if (reached === point) throw new Error(`TEST the process stops at ${point}`); }; };
const lost = (w) => { w.wallet.outcome = 'lost'; w.node.hidden = true; };
/** How far a claimed CREATE got: its name, what stops it there, what the node does later, and what the wallet had spent by then. */
export const LEFT_BEHIND = [
  ['claimed, its handoff never saved', (w) => { w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST the process stops before the handoff is saved'); }; }, undefined, { requests: 0, broadcasts: 0 }],
  ['handed out, never signed', stopAt('handoff'), undefined, { requests: 1, broadcasts: 0 }],
  ['signed, its lane record never saved', stopAt('signed'), undefined, { requests: 1, broadcasts: 0 }],
  ['signed and saved, never sent', stopAt('lane-record'), undefined, { requests: 1, broadcasts: 0 }],
  ['sent and not found', lost, undefined, { requests: 1, broadcasts: 1 }],
  ['sent, the node unreadable', lost, (w) => { w.node.before = () => { throw new Error('TEST the node cannot be read'); }; }, { requests: 1, broadcasts: 1 }],
];

/**
 * `seller.says` is the seller's signed Agreement state: 'the proposal' (it holds the buyer's proposal and signed it) or one of
 * CONTRADICTIONS. `seller.asked` counts the requests that reach it, `seller.withheld` those this seller refuses because the approval was
 * withdrawn. `withdraw(id)` saves the withdrawal as a host does, or with the given value, and `reopen()` restarts the world with the same seller.
 */
export function scriptedSellerWorld(t, options) {
  const w = agreementCreateWorld(t, options), proposals = new Map(), seller = { says: 'the proposal', asked: 0, withheld: 0 };
  const accepted = { verify: async () => ({ result: {} }), save: async () => ({ saved: {} }), revalidate: async () => ({ result: {} }) };

  async function exchange(input) {
    const { signatures: [{ value: agreementSignature }], ...draft } = input.draft, { jobId } = draft, plan = createFixedPriceAgreementSigningPlan(draft);
    const contribution = (bytesOf = (bytes) => bytes) => createFixedPriceAgreementSignatureContribution(plan, 'seller',
      { party: w.seller.claim, algorithm: 'ed25519', sign: (bytes) => w.seller.signBytes(bytesOf(bytes)).toString('base64url') });
    const ask = () => {
      if (w.db.prepare('SELECT withdrawn_at FROM operations WHERE job_id = ?').get(jobId).withdrawn_at !== null) {
        seller.withheld += 1;
        throw new Error('TEST the approval does not authorize this seller request');
      }
      seller.asked += 1;
      if (seller.says === 'a refusal') throw Object.assign(new Error('TEST the seller refuses this Agreement'), { name: 'SellerRefusedError', code: 'agreement_rejected', status: 422 });
    };
    const states = {
      'the proposal': async (proposal) => ({ proposal, contribution: await contribution() }),
      'another proposal': async (proposal) => ({ proposal: { ...proposal, proposalHash: '0'.repeat(64) }, contribution: await contribution() }),
      'an invalid contribution': async (proposal) => ({ proposal, contribution: await contribution(() => Buffer.from('TEST other bytes')) }),
      'two parties in one contribution': async (proposal) => ({ proposal, contribution: { ...await contribution(), party: w.buyer.claim } }),
    };
    return exchangeAgreement({ ...input, plan, draft, agreementSignature, buyerBundle: {}, proposalResultGate: accepted, seller: {
      propose: async ({ proposal }) => { ask(); proposals.set(jobId, proposal); return { disposition: 'complete', contribution: await contribution() }; },
      agreementState: async () => { ask(); return proposals.has(jobId) ? states[seller.says](proposals.get(jobId)) : {}; },
    } });
  }
  const install = () => { globalThis[Symbol.for('TEST-wallet-protocol-flow')].exchange = exchange; };
  install();

  return Object.assign(Object.create(w), {
    w, seller,
    reopen: () => { w.reopen(); install(); },
    withdraw: (id, at = new Date().toISOString()) => {
      // The approval double (approval-reader.mjs) answers from its own table, which it creates on its first use.
      w.db.exec('CREATE TABLE IF NOT EXISTS approval_withdrawals(operation_id TEXT PRIMARY KEY REFERENCES operations(id), withdrawn_at TEXT NOT NULL)');
      w.db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ? AND withdrawn_at IS NULL').run(at, id);
      w.db.prepare('INSERT INTO approval_withdrawals (operation_id, withdrawn_at) VALUES (?, ?)').run(id, at);
    },
    // Everything a re-check must not do: requests the seller got or was refused, wallet questions, requests and sends.
    spent: () => ({ asked: seller.asked, withheld: seller.withheld, commits: w.sellerCalls, questions: w.host.questions, requests: w.wallet.requests, broadcasts: w.node.broadcasts }),
    /** A purchase whose CREATE was claimed and then left behind as `stop` says; `later` is what the node does from then on. */
    leaveBehind: async (stop, later) => {
      const id = w.purchase();
      stop(w);
      await w.submit(id);
      w.onPut = w.at = undefined;
      w.wallet.outcome = 'answers';
      later?.(w);
      return id;
    },
  });
}
