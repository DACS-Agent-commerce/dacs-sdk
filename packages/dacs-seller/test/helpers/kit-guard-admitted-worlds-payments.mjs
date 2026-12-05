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

const holdOf = (answer) => ({ answers: Object.keys(answer), hold: typeof answer.approval?.revision === 'function' });
const signedOf = (signed) => ({ answers: Object.keys(signed).sort(), sameHash: JSON.parse(signed.signedTransaction).hash === signed.txHash, nonce: signed.nonce });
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
      call: async ({ pass, input }) => holdOf(await pass.approveAhead(input, { signal, authorize })) }),
    'paymentEvidence.signCreate': await measured(context, counts, 'paymentEvidence.signCreate', { prepare: approved,
      call: async ({ pass, input, approval }) => signedOf(await pass.signCreate(input, { signal, approval, authorize })) }),
    'paymentEvidence.approveSendAhead': await measured(context, counts, 'paymentEvidence.approveSendAhead', { prepare: signed,
      call: async ({ pass, retained }) => holdOf(await pass.approveSendAhead(retained, { signal, authorize })) }),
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
      call: async ({ adapter, input }) => holdOf(await adapter.approveAhead(input, { signal })) }),
    'paymentEvidenceAdapter.signCreate': await measured(context, counts, 'paymentEvidenceAdapter.signCreate', { prepare: approved,
      call: async (w) => signedOf(await signIn(w, { measuredCall: true })) }),
    'paymentEvidenceAdapter.approveSendAhead': await measured(context, counts, 'paymentEvidenceAdapter.approveSendAhead', { prepare: signed,
      call: async ({ adapter, retained }) => holdOf(await adapter.approveSendAhead(retained, { signal })) }),
    'paymentEvidenceAdapter.broadcast': await measured(context, counts, 'paymentEvidenceAdapter.broadcast', { prepare: sendApproved,
      call: async (w) => sentOf(await sendIn(w, { measuredCall: true }), w.retained, w.world) }),
    approveAhead: await measured(context, counts, 'approveAhead', { prepare: async () => { const w = await fresh(); return { ...w, ...(await preparedWrite(w.world)) }; },
      call: async ({ wallet, request }) => holdOf(await wallet.approveAhead(request, { authorize })) }),
  };
}

const PAYMENT_EFFECTS = ['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast'];

/** The payment-evidence pass and wallet adapter worlds, each `{ entries, run }` as in ADMITTED_GROUPS. */
export const PAYMENT_EVIDENCE_GROUPS = Object.freeze({
  'payment-pass': { entries: PAYMENT_EFFECTS.map((member) => `paymentEvidence.${member}`), run: paymentPassGroup },
  'payment-adapter': { entries: [...PAYMENT_EFFECTS.map((member) => `paymentEvidenceAdapter.${member}`), 'approveAhead'], run: paymentAdapterGroup },
});
