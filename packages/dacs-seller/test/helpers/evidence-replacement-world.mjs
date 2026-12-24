// Unshipped test helper: a seller's payment evidence from the paid order to the record on the chain. The real evidence journal and pass
// run over the client's real adapter and signer reservations and a scripted chain (dacs-client's evidence-write-chain.mjs). `ask` stands
// for the agent's part of one buyer request: it reads the record back, asks the journal while no record is there, and keeps its answer.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { evidenceAdapter, evidenceChain, evidenceOf, memoryJournal } = await import('../../../dacs-client/test/helpers/evidence-write-chain.mjs');
const { recordingApproval } = await import('../../../dacs-client/test/helpers/payment-evidence-approval-double.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../../src/dacs/payment-evidence-wallet-journal.mjs');
const { createPaymentEvidencePass } = await import('../../src/dacs/payment-evidence-pass.mjs');

const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('@kynesyslabs/dacs/substrate');

/** The first block at which a write signed at block `reference` is eligible to close (11 blocks past signing). */
export const closeAt = (reference) => reference + EXECUTION_WINDOW_BLOCKS;
/** The first block at which a write closed at block `closingBlock` is proven over: 11-block window and 5-block margin. */
export const overAt = (closingBlock) => closingBlock + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
export const FIRST_BLOCK = 100;
const READ_TIMEOUT_MS = 5_000;

/** The evidence journal over `wallet`'s adapter through the payment-evidence pass; `operations` collects the passes it ran. */
export function openEvidenceJournal({ directory, wallet, operations = [] }) {
  const pass = createPaymentEvidencePass({ adapter: wallet.adapter, runCreate: async (operation, work) => { operations.push(operation); return work(); } });
  return createPaymentEvidenceWalletJournal({ path: join(directory, 'evidence.sqlite'), ...pass, readNetworkInfo: () => wallet.readNetworkInfo(), readTimeoutMs: READ_TIMEOUT_MS });
}

/**
 * The seller of one test. `chain` is the scripted chain and `approval` the operator's ledger, both of which outlive a stop.
 * `ask(label)` is one buyer request of the order `label` and resolves the code of its refusal or the journal's status. `order(label)`
 * holds what the agent keeps: `answer`, `error` and `deliveries`, the records a delivery rested on. `stopAt(point)` stops the process at
 * that point of the next request: `{ put, when }` is a save of the signer reservation, counted from 0, `when` 'before' or 'after' it,
 * and 'confirmation', 'send' or 'answer' stop it before its confirmation, after its send, or before the agent keeps the answer.
 * `stopped` tells whether it was. `restart()` starts the seller again over the same files, as its production start does. `counts()` is
 * what all processes did.
 */
export async function evidenceSeller(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-replacement-')));
  const stored = memoryJournal(), chain = evidenceChain({ head: FIRST_BLOCK }), approval = recordingApproval(), orders = new Map(), operations = [], wallets = [];
  writeFileSync(join(directory, 'reservations'), '', { mode: 0o600 });
  let journal, stop = null, stopped = false, puts = 0;
  const die = () => { stopped = true; throw new Error('TEST-the process stopped'); };
  const alive = () => { if (stopped) die(); };
  const reservations = { ...stored, path: join(directory, 'reservations'), inspectLocks: () => [], releaseAbandonedLock: () => {},
    get: async (name) => { alive(); return stored.get(name); },
    async put(name, value) {
      alive();
      const here = stop?.put === puts++;
      if (here && stop.when === 'before') die();
      await stored.put(name, value);
      if (here) die();
    } };
  const handle = async (body) => {
    alive();
    const step = body.params[0].extra;
    if (step === 'confirmTx' && stop === 'confirmation') die();
    const answer = await chain.handle(body);
    if (step === 'broadcastTx' && stop === 'send') die();
    return answer;
  };
  const fetchImpl = async (url, init = {}) => (init.method === 'POST' ? Response.json(await handle(JSON.parse(init.body))) : chain.fetchImpl(url, init));
  async function start() {
    const wallet = evidenceAdapter({ chain, journal: reservations, approval, handle, fetchImpl });
    await wallet.reservations.recover({ stateOwnership: { directory, held: async () => true } });
    wallets.push(wallet);
    journal = openEvidenceJournal({ directory, wallet, operations });
  }
  const order = (label) => {
    if (!orders.has(label)) orders.set(label, { answer: null, error: null, deliveries: new Set() });
    return orders.get(label);
  };
  // The agent's readback: it delivers once the chain executed the very bytes the journal names, and asks only while no record is there.
  async function readBack(label) {
    const { logicalAddress } = evidenceOf(label), records = chain.programs(logicalAddress), named = await journal.readSignedProjection({ logicalAddress });
    if (named !== null && records.includes(named.hash)) order(label).deliveries.add(named.hash);
    return records.length > 0;
  }
  const seller = { directory, chain, approval, operations, order, get wallet() { return wallets.at(-1); }, get journal() { return journal; }, get stopped() { return stopped; },
    stopAt(point) { stop = point; puts = 0; },
    async restart() { journal.close(); stop = null; stopped = false; await start(); },
    async ask(label = 'a') {
      const kept = order(label);
      if (await readBack(label)) return 'recorded';
      try {
        const attempt = { outcome: kept.answer ? 'sent' : 'not-sent', answer: kept.answer };
        const answer = await journal.ensureEvidence({ ...evidenceOf(label), expectedJournalId: journal.journalId, authorize: () => true, attempt });
        if (stop === 'answer') die();
        Object.assign(kept, { answer, error: null });
      } catch (error) {
        kept.error = error;
        return error.code;
      }
      await readBack(label);
      return kept.answer.status;
    },
    records: (label = 'a') => chain.programs(evidenceOf(label).logicalAddress),
    counts: (label = 'a') => ({ signatures: wallets.reduce((sum, { signatures }) => sum + signatures, 0), sends: chain.broadcasts.length, records: seller.records(label).length, deliveries: order(label).deliveries.size }) };
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  await start();
  return seller;
}
