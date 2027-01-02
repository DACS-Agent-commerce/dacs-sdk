import assert from 'node:assert/strict';
import { wallet } from './rfq-payment-world.mjs';

const { createPaidSendAuthorizer } = await import('../../src/host/paid-send-authorizer.mjs');
const { AUTHORITY_READ_DEADLINE_MS } = await import('../../src/public-admission.mjs');
const { passContext } = await import('../../src/wallet/pass-context.mjs');
const { bindRequestFeeCeiling } = await import('../../src/wallet/signed-write-fees.mjs');
const { createWalletLaneView, walletLane } = await import('../../src/wallet/wallet-lane.mjs');

const PAGE = { ports: { wallet: { kind: 'page' } } };
const auth = (f, w) => ({ operationId: f.operationId, token: w.ops.handoffTokenFor(f.operationId) });
const lane = (f, w, key = walletLane({ ...w.source.pins, address: wallet })) => w.service.nativePaymentLane({ ...auth(f, w), key });
const cancel = (f, w) => w.service.cancel({ accountId: f.accountId, operationId: f.operationId });
const CANCELLED = { ok: true, value: { stage: 'cancelled', txHash: null } };
const report = (f, w, answer) => w.service.reportWalletResult({ ...auth(f, w), ...answer });

async function handed(f, change) {
  const w = await f.open({ ...PAGE, ...change }), proof = await w.approved(), paid = await w.step('pay', proof);
  assert.equal(paid.ok, true, paid.code);
  assert.equal(paid.value.stage, 'handed', JSON.stringify(paid));
  return { w, proof, request: paid.value.request };
}

// The wallet window of the page: it shows the exact transaction, takes the one guard and only then signs and sends.
async function pageWallet(f, w, { payload, paymentFeeCeilingOs: feeCeilingOs }, { beforeGuard, afterGuard, guard = true } = {}) {
  const { session, owner, now, stopped, refreshAuthority, approval } = w.nodeWallet;
  const view = session.walletFactory({ anchorJournal: createWalletLaneView({ journal: w.source.journal }) });
  const call = Object.freeze({ method: 'sendTransaction', params: [payload] });
  bindRequestFeeCeiling(call, feeCeilingOs);
  const permit = await createPaidSendAuthorizer({ approval, stopped })(view, call, { feeCeilingOs });
  await beforeGuard?.();
  if (guard) await lane(f, w);
  await afterGuard?.();
  const fence = await owner.acquireConnectionFence();
  try {
    const pass = session.effectPass({ fence, context: passContext(), deadline: now() + AUTHORITY_READ_DEADLINE_MS, feeCeilingOs, finalStop: stopped, refreshAuthority, synchronousChecks: [] });
    return await session.runInEffectPass(pass, () => view.request(call, { paidApproval: permit }));
  } finally { fence.release(); }
}

export { PAGE, lane, cancel, CANCELLED, report, handed, pageWallet };
