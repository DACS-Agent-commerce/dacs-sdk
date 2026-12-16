import { retainedRouteFlow } from './retained-route-flow.mjs';
import '../../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { delegatedBuyerWorld, plannedPurchase } from './delegated-buyer-world.mjs';
import { isRecord } from '../../src/dacs/chain.mjs';
import { withSeller } from './seller-stand-in.mjs';
import { useFixtureReceiptReadProfile } from '../../src/dacs/receipt-label-read-profile.mjs';
const { createProtocolPurchases } = await import('../../src/dacs/protocol-purchases.mjs?stored-flow');

const FLOW_PATHS = { agreement: PATHS.proposals, commit: PATHS.commitments, signature: PATHS.commitmentSignature, payment: PATHS.payments, replay: PATHS.commitments };

/** A planned purchase over the real delegated host, with request counts starting after preparation. */
export async function delegatedStoredWorld(t, options = {}) {
  let composition;
  const w = await delegatedBuyerWorld(t, { paid: true, ...options, makeService: (given, factory) => { composition = given; return factory(given); } });
  const { p: purchase } = await plannedPurchase(w);
  const p = { op: w.stored(purchase.id), get: () => w.stored(purchase.id), get db() { return composition.db; }, get ops() { return composition.ops; } };
  let from = w.commandSends().length;
  const initialRevision = p.get().state.protocol.revision;
  const patch = (change) => w.seedProtocol(purchase.id, change);
  const s = { w, p, purchase, patch, initialRevision, options: () => composition,
    commandSends: (route) => w.commandSends().slice(from).filter((sent) => route === undefined || sent.route === route),
    snapshot: () => { from = w.commandSends().length; s.initialRevision = p.get().state.protocol.revision; },
    signature: () => w.walletSign(p.get().state.protocol.planned.agreementMessage),
    restart: () => w.restart() };
  return s;
}

/**
 * Runs a purchase flow through real delegated commands and the durable buyer store. Optional coordinator and wallet controls
 * apply after normal preparation; they never replace command answers. Rebuild uses the same composition after a clean reopen, with an optional protocol config patch.
 */
export async function sellerFlow(t, kind, beforeRun = () => {}, configOverrides = {}, factoryOptions = {}) {
  if (kind === 'route') return retainedRouteFlow(t, beforeRun, configOverrides, factoryOptions);
  if (!Object.hasOwn(FLOW_PATHS, kind) || typeof beforeRun !== 'function'
    || !(typeof configOverrides === 'function' || isRecord(configOverrides)) || !isRecord(factoryOptions)) throw new TypeError('invalid seller flow options');
  const notifies = new Map();
  const s = await delegatedStoredWorld(t, kind === 'signature' ? {
    paidHost: { commitOnSignature: true }, configure: (config) => ({ ...config, commitOnSignature: true,
      walletAgreement: { ...config.walletAgreement, onCreateAuthorized: (id, notify) => notifies.set(id, notify) } }),
  } : {});
  const { p, w, purchase } = s;
  const state = globalThis[Symbol.for('TEST-stored-request-flows')] = {};
  const prepared = p.get().state.protocol;
  s.made = { agreement: prepared.planned.draft, agreementHash: prepared.planned.plan.agreementHash };
  s.agreementSignature = s.signature();
  s.patch({ signatures: { agreement: s.agreementSignature } });
  s.snapshot();
  s.initialSignatures = w.signatures();
  const overrides = typeof configOverrides === 'function' ? await configOverrides(s) : configOverrides;
  const rebuild = (configPatch = {}) => {
    const options = s.options(), config = options.dacsProtocol;
    const service = withSeller(w.connector, () => createProtocolPurchases({ ...options, ...factoryOptions,
      dacsProtocol: { ...config, ...overrides, walletAgreement: { ...config.walletAgreement, ...overrides.walletAgreement }, ...configPatch } }));
    useFixtureReceiptReadProfile(service.chainReadback);
    return service;
  };
  const service = rebuild();
  // Payment begins after commitment; replay begins after the host committed but its answer was lost.
  if (kind === 'payment' || kind === 'replay') {
    if (kind === 'replay') w.gate(PATHS.commitments, 'lose-answer');
    await purchase.call('agreementSubmit', { agreementSignature: s.agreementSignature });
    if (kind === 'payment') await w.handOff(purchase);
    s.snapshot();
  }
  await beforeRun(s, state, service);
  let result;
  if (kind === 'payment') {
    await purchase.call('reportWalletResult', { txHash: w.buyerPays(purchase) });
    result = p.get();
  } else if (kind === 'replay') {
    result = await service.recheck(p.get(), null);
  } else if (kind === 'signature') {
    const hold = w.holdAgreementWrite();
    const drive = service.submitAgreement(p.get(), { agreementSignature: s.agreementSignature });
    try {
      const { artifact, logicalAddress } = await Promise.race([hold.reached, drive.then(() => { throw new Error('the Agreement submission did not reach its write'); })]);
      const projection = w.native.node.create(w.native.buyerKey, { logicalAddress, artifact, artifactKind: 'Agreement' });
      const answered = w.whenWritten(({ event }) => event === 'protocol_seller_command_answered');
      notifies.get(purchase.id)(projection);
      await answered;
    } finally { hold.release(); }
    result = await drive;
  } else result = await service.submitAgreement(p.get(), { agreementSignature: s.agreementSignature });
  return { s, result, path: FLOW_PATHS[kind], service, rebuild };
}
