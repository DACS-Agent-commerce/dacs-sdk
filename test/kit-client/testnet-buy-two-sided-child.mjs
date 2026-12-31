// One two-sided purchase through the buy driver's own buyer and steps, in a process of its own: the seller owns main-thread state.
// The node, its proven blocks and the release values are simulated (whole-purchase). No private profile is active here, so this shows
// the steps, the stops and the single payment. argv: a JSON list of cases.
import { register } from 'node:module';
import { mock } from 'node:test';

const { stops = [], fault = null } = JSON.parse(process.argv[2]);
await import('../wire/privateProfile.mjs');
register('./whole-purchase-inputs.mjs', import.meta.url);
register('./seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete', early: true, declareProfile: true } });
await import('./test-loader.mjs');
register('./whole-purchase-mode.mjs', import.meta.url);
const { installFactoryStandIns } = await import('../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
installFactoryStandIns();
register('./testnet-buy-https-loader.mjs', import.meta.url, {
  data: { url: new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href },
});
const { mkdir } = await import('node:fs/promises');
const { join } = await import('node:path');
const { DatabaseSync } = await import('node:sqlite');
const { createPaidWorld, countedPassive, observeBuyer } = await import('./paid-world.mjs');
const { paidNetwork } = await import('./whole-purchase-network.mjs');
const { sharePurchaseClock } = await import('./whole-purchase-clock.mjs');
const { simulatedBuyerRelease, simulatedClockBounds } = await import('./whole-purchase-release.mjs');
const { claimForAddress } = await import('../../packages/dacs-client/src/signatures.mjs');
const { createOwnListStore } = await import('../../packages/dacs-seller/src/dacs/own-list-store.mjs');
const { createTerminalApproval } = await import('../../scripts/testnet-buy/approval.mjs');
const { checkBuyerDirectory, composeTestnetBuyer, createInRunPassiveReadback, openBuyerReadback } = await import('../../scripts/testnet-buy/buyer.mjs');
const { createRunLatch, openPurchasePolicy } = await import('../../scripts/testnet-buy/limits.mjs');
const { createRunRecord, readbackPurchase, runPurchase, resumePurchase, TOKEN_WINDOW_MS } = await import('../../scripts/testnet-buy/steps.mjs');
const { computeTokenWindowEnd } = await import('../../scripts/testnet-buy/resume.mjs');
const { stopAfterStep } = await import('../../scripts/testnet-buy/step-times.mjs');
const { REGISTRY_LEASE_MS } = await import('../../scripts/testnet-buy/two-sided.mjs');

const cleanup = [];
const t = { mock, after: (fn) => cleanup.push(fn) };
const kindOf = ({ content }) => (content.type === 'native' ? 'native' : content.data[1].metadata.artifactKind);

async function purchase() {
  const network = await paidNetwork(t, { early: true });
  Object.assign(network.config, simulatedClockBounds);
  const world = await createPaidWorld(t, { seams: {}, network });
  sharePurchaseClock(t, world);
  t.mock.method(globalThis, 'fetch', world.options.fetchImpl);
  const db = new DatabaseSync(join(world.dataDirectory, 'transport', 'transport.sqlite'));
  try { createOwnListStore({ db }).add(claimForAddress(world.options.buyerAddress), Date.now()); } finally { db.close(); }
  const { stateDir, purchasePolicy } = world.options;
  await mkdir(stateDir, { mode: 0o700 });
  await openPurchasePolicy({ stateDir, mode: 'buy', policy: purchasePolicy });
  const twoSided = { ...await simulatedBuyerRelease({ early: true }), leaseMs: REGISTRY_LEASE_MS };
  const count = () => ({ prompts: world.prompts.length, signed: world.signedTransactions.map(kindOf), sent: world.node.broadcasts.map(kindOf) });

  // The payment is signed and its bytes are saved, and the run ends before the node is asked to take it; or the node refuses it.
  const node = world.node, { fetch } = node;
  let faults = 0;
  node.fetch = async (url, init) => {
    const call = init?.body && JSON.parse(init.body).params?.[0];
    const tx = call?.extra === 'broadcastTx' ? call.data?.response?.data?.transaction : call?.extra === 'confirmTx' ? call.data : null;
    if (tx?.content?.type === 'native' && faults === 0) {
      if (fault === 'stop-before-send' && call.extra === 'broadcastTx') { faults++; world.latch.stop('operator-interrupt'); throw new Error('TEST-stopped-before-send'); }
      if (fault === 'refused' && call.extra === 'broadcastTx') { faults++; return Response.json({ result: 400, response: 'TEST-refused' }); }
    }
    return fetch(url, init);
  };

  // The world's clock jumps over the driver's poll delays. While the seller still writes its payment record, these jumps would use up the
  // purchase's time window at the machine's speed, so there the delay lasts until the shared clock has run that long.
  let buyer;
  const { clock } = world, { setTimer } = clock;
  clock.setTimer = (fn, ms) => {
    if (ms !== 2_000 || world.prepared.length === 0 || buyer?.soleRetainedOperation().operation.state.protocol.stage !== 'delivered-evidence-pending') return setTimer(fn, ms);
    clock.timers.set(fn, clock.now() + ms);
    return fn;
  };

  const runs = [];
  for (const stopAfter of [...stops, null]) {
    const latch = world.latch = createRunLatch(), mode = runs.length === 0 ? 'buy' : 'resume';
    // The command asks this of the saved files at each start, before anything else opens.
    if (mode === 'resume') await checkBuyerDirectory(stateDir);
    buyer = observeBuyer(world, await composeTestnetBuyer({ ...world.options, mode, twoSided, latch,
      approval: createTerminalApproval({ ...world.terminal, latch }) }));
    try {
      buyer.registerVerifiedSeller(world.verification, { publicOrigin: world.config.publicOrigin });
      const record = createRunRecord(new Date(Date.now()).toISOString());
      if (stopAfter) stopAfterStep({ record, latch, stopAfter });
      const common = { buyer, passiveReadback: countedPassive(world, createInRunPassiveReadback(buyer)), latch, record,
        selection: world.selection(buyer), clock: world.clock };
      if (mode === 'buy') {
        const refused = createRunRecord(new Date(Date.now()).toISOString());
        await runPurchase({ ...common, record: refused, latch: createRunLatch() });
        buyer.ownList.add(world.signer.claim, Date.now());
        await runPurchase(common);
        runs.push({ stopAfter: 'not listed', steps: refused.steps, stop: refused.stop });
      } else {
        const retained = buyer.soleRetainedOperation();
        const { tokenWindowEnd } = computeTokenWindowEnd(retained.operation, { clock: world.clock, now: world.options.now, tokenWindowMs: TOKEN_WINDOW_MS });
        await resumePurchase({ ...common, retained, tokenWindowEnd });
      }
      const { operation } = buyer.soleRetainedOperation();
      runs.push({ stopAfter, steps: record.steps, stop: record.stop, success: record.success, readback: record.readback,
        status: operation.status, stage: operation.state.protocol.stage, partyCheck: operation.terms.protocol.partyCheck, ...count() });
    } finally { await buyer.close(); buyer = null; }
    // The person waits out the previous start's hold on the recipe snapshot before going on.
    world.clock.advance(REGISTRY_LEASE_MS);
  }
  // The readback command's own way in: the saved purchase, without the run's buyer.
  const opened = await openBuyerReadback({ ...world.options, validatedPolicy: purchasePolicy, clock: world.clock });
  try { return { runs, faults, readback: await readbackPurchase({ ...opened, clock: world.clock }), ...count() }; } finally { await opened.close(); }
}

try {
  process.send({ result: await purchase() });
} catch (error) {
  process.send({ failed: `${error.code ?? error.name} ${error.stack}` });
  process.exitCode = 1;
} finally {
  for (const close of cleanup.reverse()) await close();
  mock.restoreAll();
  process.disconnect();
}
