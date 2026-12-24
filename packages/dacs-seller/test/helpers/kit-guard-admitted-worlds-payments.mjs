// Valid worlds for the guarded payment-evidence entries: the kit's payment-evidence pass and the seller Node wallet's adapter
// under it, both over a real seller Node wallet on the client's scripted node (seller-node-wallet-world.mjs) and the production
// chain of payment-evidence-test-journals.mjs, and the issued wallet's own approveAhead. They join the groups of
// kit-guard-admitted-worlds.mjs and run the same way: every module is imported inside a run, and `target` measures each call.
// Every target gets a fresh wallet built while admitted, so its held call is set up, then made with the guard off. `signs`
// counts the wallet's transaction signatures and `sends` the scripted node's broadcasts; `controls.asked` holds each target
// call's approval asks.
import { target } from './kit-guard-world-target.mjs';

const signal = new AbortController().signal;
const authorize = () => true;

// The wallet world every target starts from, with the signature spy installed once per group before any wallet is built.
async function paymentWorlds(context) {
  const wallets = await import('./seller-node-wallet-world.mjs');
  const { journalOverPass } = await import('./payment-evidence-test-journals.mjs');
  const signatures = await wallets.spyTransactionSignatures(context.mock);
  let current = null;
  const counts = { get signs() { return signatures.length; }, get sends() { return current?.node.broadcasts.length ?? 0; } };
  // A fresh wallet, the payment-evidence chain over it and one evidence input it writes. `approve` records the wallet's own asks.
  const fresh = async () => {
    const world = await wallets.sellerWalletWorld(context, { options: { approve: wallets.settlingApproval() } });
    current = world;
    return { world, input: wallets.evidenceInput(world), ...journalOverPass(world), adapter: world.wallet.paymentEvidenceAdapter };
  };
  return { counts, fresh, preparedWrite: wallets.preparedWrite };
}

// The approval asks a world has seen: the payment-evidence ledger's and the wallet approval's.
const asks = ({ world }) => world.approval.prepared.length + world.approve.accepted.length;

// Measures one target and records the approval asks its call made under `controls.asked[entry]`.
async function measured(context, counts, entry, { prepare, call }) {
  context.controls.asked ??= {};
  return target(context, counts, { issued: true, prepare, call: async (prepared) => {
    const before = asks(prepared);
    try { return await call(prepared); } finally { context.controls.asked[entry] = asks(prepared) - before; }
  } });
}

// The request the world's approval ledger recorded last (the adapter's approvals), and the write request the wallet's own approval
// double accepted last (the issued wallet's approveAhead); `namesInput` tells whether a request names the job, address and writer of `input`.
const recordedOf = ({ world }) => world.approval.prepared.at(-1);
const acceptedOf = ({ world }) => world.approve.accepted.findLast((request) => request.method === 'sendTransaction');
const namesInput = (input) => ({ content }) => content.jobId === input.jobId && content.logicalAddress === input.logicalAddress && content.owner === input.writer;
// Whether `retained`'s signed CREATE is the one `request` names: its exact CREATE, nonce and timestamp, and the account and storage address.
const namesCreate = ({ content }, { signedTransaction }) => {
  const signed = JSON.parse(signedTransaction).content;
  return content.exactCreate === JSON.stringify(signed.data[1]) && content.nonce === signed.nonce && content.timestamp === signed.timestamp
    && content.wallet === signed.from && content.storageAddress === signed.to;
};
// An approval is a hold on exactly the request that was recorded (`text`), and that request is the fixture's own (`names`) and, once a
// CREATE is signed, names its bytes (`createBytes`).
const holdOf = (answer, recorded, { names, retained = null }) => {
  const hold = { answers: Object.keys(answer), hold: typeof answer.approval?.revision === 'function',
    text: answer.approval?.requestText === JSON.stringify(recorded), names: names(recorded) };
  return retained === null ? hold : { ...hold, createBytes: namesCreate(recorded, retained) };
};
// A signed CREATE is the exact CREATE the recorded request names, at the nonce and time it names, under its own hash.
const signedOf = (signed, recorded) => ({ answers: Object.keys(signed).sort(), sameHash: JSON.parse(signed.signedTransaction).hash === signed.txHash, nonce: signed.nonce,
  recordedCreate: namesCreate(recorded, signed) && signed.nonce === recorded.content.nonce });
// The wallet's own request, whole: the write the wallet's approval double accepted carries its kind, job, address and hashes.
const namesRequest = (request) => ({ content }) => ['kind', 'owner', 'artifactKind', 'jobId', 'logicalAddress', 'contentHash', 'envelopeHash'].every((key) => content[key] === request.params[0][key]);
const retainedOf = ({ signedTransaction, txHash }) => ({ signedTransaction, txHash });
const sentOf = (answer, retained, world) => ({ status: answer.status, sameHash: answer.txHash === retained.txHash, applied: world.node.applied.has(retained.txHash) });

// The kit's payment-evidence pass over the wallet's guarded adapter, called as the journal calls it: the approval asked ahead,
// then the signature and the send each in their own pass on that approval. The stored-bytes control asks ahead again for an
// input whose CREATE is already signed, which answers those bytes instead of a new approval.
async function paymentPassGroup(context) {
  const { counts, fresh } = await paymentWorlds(context);
  const approved = async () => { const w = await fresh(); return { ...w, approval: (await w.pass.approveAhead(w.input, { signal, authorize })).approval }; };
  const signed = async () => {
    const w = await approved(), answer = await w.pass.signCreate(w.input, { signal, approval: w.approval, authorize });
    return { ...w, signed: answer, retained: retainedOf(answer) };
  };
  const sendApproved = async () => { const w = await signed(); return { ...w, approval: (await w.pass.approveSendAhead(w.retained, { signal, authorize })).approval }; };
  const entries = {
    'paymentEvidence.approveAhead': await measured(context, counts, 'paymentEvidence.approveAhead', { prepare: fresh,
      call: async (w) => holdOf(await w.pass.approveAhead(w.input, { signal, authorize }), recordedOf(w), { names: namesInput(w.input) }) }),
    'paymentEvidence.signCreate': await measured(context, counts, 'paymentEvidence.signCreate', { prepare: approved,
      call: async (w) => signedOf(await w.pass.signCreate(w.input, { signal, approval: w.approval, authorize }), recordedOf(w)) }),
    'paymentEvidence.approveSendAhead': await measured(context, counts, 'paymentEvidence.approveSendAhead', { prepare: signed,
      call: async (w) => holdOf(await w.pass.approveSendAhead(w.retained, { signal, authorize }), recordedOf(w), { names: namesInput(w.input), retained: w.retained }) }),
    'paymentEvidence.broadcast': await measured(context, counts, 'paymentEvidence.broadcast', { prepare: sendApproved,
      call: async ({ world, pass, input, retained, approval }) => sentOf(await pass.broadcast(retained, { signal, approval, authorize, jobId: input.jobId }), retained, world) }),
  };
  if (context.guard === 'admitted') {
    context.controls.storedBytes = await target(context, counts, { prepare: signed, call: async ({ pass, input, signed: earlier }) => {
      const { answer } = await pass.approveAhead(input, { signal, authorize });
      return { sameBytes: answer.signedTransaction === earlier.signedTransaction && answer.txHash === earlier.txHash, nonce: answer.nonce };
    } });
  }
  return entries;
}

// The wallet's adapter called directly: its two approvals outside every pass, its signature and its send each inside a pass the
// chain's runCreate opens on the approval, as the kit's pass opens one. Then the issued wallet's own approveAhead on an
// artifact CREATE request built through its walletFactory. The pass checks the guard itself (effectBoundary), so a held
// signature or send opens its pass while the fixture setter admits and sets the guard off inside it, right before the adapter.
async function paymentAdapterGroup(context) {
  const { counts, fresh, preparedWrite } = await paymentWorlds(context);
  const inPass = ({ runCreate, input, approval }, operationId, work, { measuredCall = false } = {}) => {
    const flip = measuredCall && context.guard === 'held';
    if (flip) context.setGuard('testnet-tp1');
    return runCreate({ operationId, lane: `job-${input.jobId}`, operationClass: 'payment-evidence', currentAuthorization: authorize, approvalRef: approval }, () => {
      if (flip) context.setGuard('off');
      return work();
    });
  };
  const signIn = (w, options) => inPass(w, 'TEST-adapter-sign', () => w.adapter.signCreate(w.input, { signal, approval: w.approval }), options);
  const sendIn = (w, options) => inPass(w, 'TEST-adapter-send', () => w.adapter.broadcast(w.retained, { signal, approval: w.approval }), options);
  const approved = async () => { const w = await fresh(); return { ...w, approval: (await w.adapter.approveAhead(w.input, { signal })).approval }; };
  const signed = async () => { const w = await approved(); return { ...w, retained: retainedOf(await signIn(w)) }; };
  const sendApproved = async () => { const w = await signed(); return { ...w, approval: (await w.adapter.approveSendAhead(w.retained, { signal })).approval }; };
  return {
    'paymentEvidenceAdapter.approveAhead': await measured(context, counts, 'paymentEvidenceAdapter.approveAhead', { prepare: fresh,
      call: async (w) => holdOf(await w.adapter.approveAhead(w.input, { signal }), recordedOf(w), { names: namesInput(w.input) }) }),
    'paymentEvidenceAdapter.signCreate': await measured(context, counts, 'paymentEvidenceAdapter.signCreate', { prepare: approved,
      call: async (w) => signedOf(await signIn(w, { measuredCall: true }), recordedOf(w)) }),
    'paymentEvidenceAdapter.approveSendAhead': await measured(context, counts, 'paymentEvidenceAdapter.approveSendAhead', { prepare: signed,
      call: async (w) => holdOf(await w.adapter.approveSendAhead(w.retained, { signal }), recordedOf(w), { names: namesInput(w.input), retained: w.retained }) }),
    'paymentEvidenceAdapter.broadcast': await measured(context, counts, 'paymentEvidenceAdapter.broadcast', { prepare: sendApproved,
      call: async (w) => sentOf(await sendIn(w, { measuredCall: true }), w.retained, w.world) }),
    approveAhead: await measured(context, counts, 'approveAhead', { prepare: async () => { const w = await fresh(); return { ...w, ...(await preparedWrite(w.world)) }; },
      call: async (w) => holdOf(await w.wallet.approveAhead(w.request, { authorize }), acceptedOf(w), { names: namesRequest(w.request) }) }),
  };
}

const PAYMENT_EFFECTS = ['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast'];

/** The payment-evidence pass and wallet adapter worlds, each `{ entries, run }` as in ADMITTED_GROUPS. */
export const PAYMENT_EVIDENCE_GROUPS = Object.freeze({
  'payment-pass': { entries: PAYMENT_EFFECTS.map((member) => `paymentEvidence.${member}`), run: paymentPassGroup },
  'payment-adapter': { entries: [...PAYMENT_EFFECTS.map((member) => `paymentEvidenceAdapter.${member}`), 'approveAhead'], run: paymentAdapterGroup },
});
