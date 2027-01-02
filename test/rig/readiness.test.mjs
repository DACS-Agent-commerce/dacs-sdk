import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from '@kynesyslabs/dacs/wire';
import { assertListingWithinLimit } from '../../scripts/testnet-buy/limits.mjs';
import { check, CREATE_RESERVE_OS, SESSION_LIMITS } from '../../scripts/first-purchase/readiness.mjs';

const now = 1_800_000_000_000;
const day = 86_400_000;
const digest = n => String(n).repeat(64);

// Synthetic public schema example only. No signing material, local state or live endpoints.
function example(t = now) {
  const identity = {
    buyer: '0x' + digest(1), seller: '0x' + digest(2), rpc: 'http://10.1.1.1:8000',
    directory: 'http://10.1.1.2', sellerOrigin: 'https://10.1.1.3', policyOrigin: 'http://[::1]',
    profileHash: digest(3), chainId: 321, genesis: digest(4), blockTwoHash: digest(5), domainHeight: 2,
    backend: 'rig-a', generation: 'r1', sdk: 'a'.repeat(40), plugin: 'b'.repeat(40),
    community: 'c'.repeat(40), manifestHash: digest(6),
  };
  const build = { commit: 'd'.repeat(40), reportedVersion: '1.0.0-rc.33', artifactSha256: digest(7), dirty: false };
  const listing = { listingId: 'example', version: 1, locator: 'example-locator', deadlineSecAfterCommit: 600,
    amountOs: '1000', contentHash: digest(8) };
  const pkg = c => ({ version: '0.1.0-alpha.3', integrity: 'sha512-' + c.repeat(86) + '==' });
  const base = { core: pkg('A'), node: pkg('B'), client: pkg('C') }, packages = { ...base, seller: pkg('D') };
  const fork = () => ({ activated: true, activationHeight: 2 });
  const observed = {
    ...identity, run: 'B', availableOs: '9000001000', transactionFeeOs: '3000000000',
    networkParameters: { networkFee: 1, rpcFee: 1, additionalFee: 0 },
    sellerReceiptFeeCeilings: { payFeeCeilingOs: '3000000000', anchorFeeCeilingOs: '3000000000' },
    profileVerified: true, isolated: true, capturedAt: t, head: 30, headHash: digest(9),
    singleBackend: true, linkedHeads: true, routeUnchanged: true, independentBuildReview: true, windowProven: true,
    operatorArtifactSha256: build.artifactSha256, deploymentVerified: true,
    deployment: { ...build, chainIdentity: identity.genesis, endpoint: identity.rpc + '/', observedAt: t - day,
      qualifiedOperations: ['fee', 'nonce', 'broadcast', 'confirmation'] },
    networkInfo: { chainId: identity.chainId, nodeVersion: { version: build.reportedVersion, commit: build.commit, dirty: false },
      forks: { signatureDomain: fork(), referenceBlockRoom10: { activated: true }, nonceIntegrity: fork(), nonceEnforcement: fork() } },
    listing: { ...listing, owner: identity.seller, payee: identity.seller, endpoint: identity.sellerOrigin,
      currency: 'DEM', current: true, transactable: true, freshChainRead: true, catalogObservedAt: t,
      discoveryVerified: true, chainHash: listing.contentHash, directoryHash: listing.contentHash,
      discoveryHash: listing.contentHash, canonicalBytesEqual: true },
    packages: { web: base, buyer: base, stdio: base, seller: packages },
    clocks: Object.fromEntries(['node', 'buyer', 'seller', 'directory', 'web', 'stdio'].map(k =>
      [k, { offsetMs: 0, uncertaintyMs: 10 }])),
    switches: { DACS_SDK_PURCHASES: 'off', DACS_INTENT_APPROVAL: 'off', DACS_EMBEDDED_WALLET_WRITES: 'off',
      purchasePathHeld: true, stdioWrites: false, mainnetOptIn: false, PURCHASE_ADMISSION: 'testnet-tp1',
      buyerStopped: true, sellerStopped: true, publicWritesDisabled: true },
    witness: { install7: true, publicRead14: true, page86: true, storage131: true, route231: true,
      rigDriver: true, enrollment: true, budgets: true, cleanState: true, readbackReady: true, approvedFault: true },
  };
  const approved = { ...identity, run: 'B', build, packages, listing, room10: true, ceilingOs: '9000000000', deploymentObservedAt: t - day,
    stepLimitsMs: { prepare: 60_000, agreement: 60_000, commitment: 240_000, approval: 60_000, payment: 60_000 } };
  return JSON.parse(JSON.stringify({ approved, observed }));
}

test('complete observations compare equal without authorizing a buy or mutating the input', () => {
  const input = example(), before = structuredClone(input);
  const r = check(input, now);
  assert.equal(r.checks, 'yes');
  assert.equal(r.answer, 'yes');
  assert.deepEqual(input, before);
  assert.equal(r.deploymentEndMs, now + 29 * day);
  assert.equal(r.newOrdersUntilMs, r.deploymentEndMs - 26 * 3600000 - 600000);
  assert.deepEqual(r.window, { room: 10, maxSignLag: 5, executionBlocks: 11, marginBlocks: 5 });
  assert.match(r.authorization, /separate/);
});

test('each numbered witness has a named check in the capture guide and is independently required', async () => {
  const { readFile } = await import('node:fs/promises');
  const guide = await readFile(new URL('../../docs/rig-mode.md', import.meta.url), 'utf8');
  for (const name of Object.keys(example().observed.witness).filter(k => /\d$/.test(k))) {
    const row = guide.split('\n').find(line => line.startsWith('| `' + name + '` |'));
    assert.ok(row?.split('|')[2].trim(), name);
    const input = example();
    delete input.observed.witness[name];
    assert.equal(check(input, now).gates[name], 'unknown');
  }
});

test('missing evidence never passes, even with a complete row on the other side', () => {
  const empty = check({}, now);
  assert.ok(Object.values(empty.gates).every(v => v === 'unknown'));
  for (const key of ['approved', 'observed']) {
    const input = example();
    delete input[key];
    assert.equal(check(input, now).checks, 'unknown');
  }
  const input = example();
  delete input.observed.witness.publicRead14;
  assert.equal(check(input, now).gates.publicRead14, 'unknown');
  delete input.observed.windowProven;
  const partial = check(input, now);
  assert.equal(partial.answer, 'not confirmed');
  assert.equal(partial.window, null);
  input.observed.witness.storage131 = false;
  assert.equal(check(input, now).checks, 'no');
  assert.equal(check(input, now).answer, 'no');
});

test('a malformed container is a contradiction even when its children are missing', () => {
  // An explicit null says that nothing was observed, like an omitted value.
  for (const [bad, expected] of [[false, 'no'], ['value', 'no'], [[], 'no'], [null, 'unknown']]) {
    assert.equal(check({ observed: bad }, now).checks, expected);
    assert.equal(check({ approved: bad }, now).checks, expected);
    assert.equal(check({ approved: { stepLimitsMs: bad } }, now).gates.sessionTime, expected);
    assert.equal(check({ approved: { packages: { core: bad } } }, now).gates.buyerPackages, expected);
    assert.equal(check({ observed: { networkParameters: bad } }, now).gates.paymentBudget, expected);
  }
});

for (const [gate, path, value, expected = 'no'] of [
  ['clockDifference', 'clocks', []], ['webOff', 'switches', false], ['storage131', 'witness', []],
  ['nodeBuild', 'networkInfo.nodeVersion', 'bad'], ['deploymentBinding', 'deployment', []],
  ['signatureDomain', 'networkInfo.forks.signatureDomain', false], ['executionWindow', 'networkInfo.forks', 4],
  ['listingCurrent', 'listing', false], ['sellerPackages', 'packages.seller.core', []],
  ['nodeBuild', 'networkInfo.nodeVersion.commit', 'e'.repeat(40)],
  ['nodeBuild', 'networkInfo.nodeVersion.dirty', true],
  ['nodeBuild', 'operatorArtifactSha256', undefined, 'unknown'],
  ['nodeBuild', 'networkInfo.nodeVersion.artifactSha256', digest(0)],
  ['signatureDomain', 'networkInfo.chainId', 1],
  ['route', 'generation', 'r2'], ['route', 'linkedHeads', false],
  ['executionWindow', 'networkInfo.nodeVersion.version', '0.9.8'],
  ['executionWindow', 'networkInfo.nodeVersion.version', '1.0.0-rc.34'],
  ['executionWindow', 'networkInfo.forks.referenceBlockRoom20', {}],
  ['executionWindow', 'networkInfo.forks.referenceBlockRoom10.activated', 'true'],
  ['executionWindow', 'windowProven', undefined, 'unknown'],
  ['failureRules', 'networkInfo.forks.nonceIntegrity.activationHeight', 30],
  ['failureRules', 'networkInfo.forks.nonceEnforcement.activated', false],
  ['listingCurrent', 'listing.current', false],
  ['listingCurrent', 'listing.owner', '0x' + digest(1)],
  ['listingCurrent', 'listing.catalogObservedAt', now - day - 1],
  ['listingCurrent', 'listing.freshChainRead', false],
  ['paymentBudget', 'transactionFeeOs', '11'], ['paymentBudget', 'availableOs', '1004'],
  ['paymentBudget', 'availableOs', '9000000999'], ['paymentBudget', 'availableOs', undefined, 'unknown'],
  ['paymentBudget', 'transactionFeeOs', '2000000000'], ['paymentBudget', 'transactionFeeOs', undefined, 'unknown'],
  ['paymentBudget', 'networkParameters', undefined, 'unknown'], ['paymentBudget', 'networkParameters.networkFee', 1.5],
  ['paymentBudget', 'networkParameters.rpcFee', '1'], ['paymentBudget', 'networkParameters.additionalFee', undefined, 'unknown'],
  ['paymentBudget', 'sellerReceiptFeeCeilings', undefined, 'unknown'],
  ['paymentBudget', 'sellerReceiptFeeCeilings.payFeeCeilingOs', undefined, 'unknown'],
  ['paymentBudget', 'sellerReceiptFeeCeilings.anchorFeeCeilingOs', undefined, 'unknown'],
  ['paymentBudget', 'sellerReceiptFeeCeilings', []], ['paymentBudget', 'sellerReceiptFeeCeilings.extra', '0'],
  ['paymentBudget', 'sellerReceiptFeeCeilings.payFeeCeilingOs', '01'],
  ['paymentBudget', 'sellerReceiptFeeCeilings.anchorFeeCeilingOs', 1],
  ['paymentBudget', 'availableOs', '3000001009'], ['run', 'run', 'A'], ['run', 'run', undefined, 'unknown'],
  ['approvedFault', 'witness.approvedFault', undefined, 'unknown'],
  ['paymentBudget', 'transactionFeeOs', 5], ['listingHash', 'listing.contentHash', digest(3)],
  ['listingHash', 'listing.chainHash', digest(3)],
  ['listingHash', 'listing.directoryHash', undefined, 'unknown'],
  ['listingHash', 'listing.discoveryHash', digest(3)],
  ['webPackages', 'packages.web.core.version', '0.1.0-alpha.2'],
  ['buyerPackages', 'packages.buyer.node.integrity', 'sha512-' + 'A'.repeat(86) + '=='],
  ['sellerPackages', 'packages.seller.seller', undefined, 'unknown'],
  ['stdioPackages', 'packages.stdio.extra', {}],
  ['deploymentBinding', 'deployment.endpoint', 'http://10.1.1.4/'],
  ['deploymentCurrent', 'deployment.observedAt', now + 1],
  ['deploymentCurrent', 'deployment.observedAt', now - 30 * day],
  ['newOrderTime', 'deployment.observedAt', now - 30 * day + 26 * 3600000 + 602000],
  ['freshCapture', 'capturedAt', now - 60001], ['freshCapture', 'capturedAt', now + 1],
  ['webOff', 'switches.DACS_SDK_PURCHASES', 'on'], ['webOff', 'switches.purchasePathHeld', false],
  ['stdioOff', 'switches.stdioWrites', true], ['sdkAdmission', 'switches.PURCHASE_ADMISSION', 'held'],
  ['preflightHold', 'switches.sellerStopped', false],
  ['clockDifference', 'clocks.node', undefined, 'unknown'],
  ['clockDifference', 'clocks.buyer.uncertaintyMs', -1],
]) test(gate + ' checks ' + path + ' = ' + value, () => {
  const input = example(), parts = path.split('.'), key = parts.pop();
  parts.reduce((m, k) => m[k], input.observed)[key] = value;
  const r = check(input, now);
  assert.equal(r.gates[gate], expected);
  assert.equal(r.checks, expected);
});

test('run A passes without the approved fault; an unnamed run still needs it', () => {
  const input = example();
  delete input.observed.witness.approvedFault;
  input.approved.run = input.observed.run = 'A';
  const result = check(input, now);
  assert.equal(result.checks, 'yes');
  assert.equal('approvedFault' in result.gates, false);
  for (const run of [undefined, 'a', 'AB']) {
    input.approved.run = input.observed.run = run;
    const gates = check(input, now).gates;
    assert.deepEqual([gates.run, gates.approvedFault], [run === undefined ? 'unknown' : 'no', 'unknown']);
  }
});

test('the ceiling holds both fees and the CREATE reserve, and still the price and one fee', () => {
  const input = example();
  input.approved.ceilingOs = '3000000009';
  assert.equal(check(input, now).gates.paymentBudget, 'no');
  input.approved.ceilingOs = '8999999999';
  assert.equal(check(input, now).gates.paymentBudget, 'no');
  for (const [ceiling, expected] of [['18000000000', 'yes'], ['17999999999', 'no']]) {
    input.approved.listing.amountOs = input.observed.listing.amountOs = '16000000000';
    Object.assign(input.observed, { availableOs: '25000000000' });
    input.approved.ceilingOs = ceiling;
    assert.equal(check(input, now).gates.paymentBudget, expected);
  }
});

test('the 5 OS listing fee boundary still holds, but 5 OS cannot be a full quote', () => {
  const listing = { transactable: true, price: { amountOs: '4000000000' } };
  assert.equal(assertListingWithinLimit(listing, '4000000005', 5n), 4000000005n);
  assert.throws(() => assertListingWithinLimit(listing, '4000000004', 5n), { code: 'write-fee-cap' });
  const input = example();
  input.observed.transactionFeeOs = '5';
  delete input.observed.networkParameters;
  assert.equal(check(input, now).gates.paymentBudget, 'no');
});

test('a quote must include gas and match supported node fees even when the totals agree', () => {
  const input = example(), { approved, observed } = input;
  approved.listing.amountOs = observed.listing.amountOs = '1000000000';
  approved.ceilingOs = '18000000000';
  observed.availableOs = '10000000000';
  assert.equal(check(input, now).checks, 'yes');
  Object.assign(observed.networkParameters, { rpcFee: 0, additionalFee: 1 });
  assert.equal(check(input, now).gates.paymentBudget, 'no');
  observed.networkParameters.additionalFee = 0;
  assert.equal(check(input, now).gates.paymentBudget, 'no');
  observed.transactionFeeOs = '2000000000';
  assert.equal(check(input, now).checks, 'yes');
  observed.networkParameters.rpcFee = 1;
  approved.ceilingOs = '7000000000';
  observed.availableOs = '8000000000';
  assert.equal(check(input, now).gates.paymentBudget, 'no');
});

test('each conclusive budget failure wins over missing evidence for other bounds', () => {
  const input = example(), { approved, observed } = input;
  delete observed.availableOs;
  approved.ceilingOs = '6000000000';
  assert.equal(check(input, now).gates.paymentBudget, 'no');
  delete observed.transactionFeeOs;
  assert.equal(check(input, now).checks, 'no');
  approved.ceilingOs = '9000000000';
  assert.equal(check(input, now).checks, 'unknown');
  approved.listing.amountOs = observed.listing.amountOs = '7000000001';
  assert.equal(check(input, now).gates.paymentBudget, 'no');
  delete approved.ceilingOs;
  observed.availableOs = '16000000000';
  assert.equal(check(input, now).gates.paymentBudget, 'no');
});

test('the seller reservation covers the full quote and fits the two buyer ceilings together', () => {
  const input = example(), { approved, observed } = input;
  approved.run = observed.run = 'A';
  approved.listing.amountOs = observed.listing.amountOs = '7000000000';
  observed.availableOs = '16000000000';
  const plan = (payFeeCeilingOs, anchorFeeCeilingOs, expected) => {
    observed.sellerReceiptFeeCeilings = { payFeeCeilingOs, anchorFeeCeilingOs };
    const { gates, checks } = check(input, now);
    assert.equal(gates.paymentBudget, expected);
    assert.equal(checks, expected);
  };
  plan('18000000000', '18000000000', 'no');
  plan('18000000000', '1', 'no');
  plan('18000000000', '0', 'no');
  plan('0', '18000000000', 'no');
  plan('17000000000', '1000000000', 'yes');
  plan('17999999999', '1', 'yes');
  plan('18000000000', undefined, 'no');
  plan(undefined, '18000000000', 'no');
  plan('17999999999', undefined, 'unknown');
  plan('1000000000', '2000000000', 'yes');
  plan('1000000000', '1999999999', 'no');
  plan(undefined, '18000000001', 'no');
  approved.listing.amountOs = observed.listing.amountOs = '16000000000';
  approved.ceilingOs = '18000000000';
  observed.availableOs = '25000000000';
  plan('1000000000', '1000000000', 'no');
  plan('18000000000', '18000000000', 'yes');
});

test('partial fees can disprove a quote, charge or balance without proving a pass', () => {
  const input = example(), { approved, observed } = input;
  const budget = expected => {
    const { gates, checks } = check(input, now);
    assert.equal(gates.paymentBudget, expected);
    assert.equal(checks, expected);
  };
  delete observed.networkParameters.rpcFee;
  budget('unknown');
  observed.networkParameters.networkFee = 3;
  budget('no');
  delete observed.transactionFeeOs;
  delete observed.availableOs;
  budget('no');
  approved.ceilingOs = '11000000000';
  budget('unknown');
  observed.availableOs = '11000000999';
  budget('no');
  observed.availableOs = '11000001000';
  budget('unknown');
  observed.transactionFeeOs = '3000000000';
  budget('no');
  observed.networkParameters = { rpcFee: 3, additionalFee: 0 };
  budget('no');
  observed.networkParameters.rpcFee = 1;
  observed.transactionFeeOs = '3000000001';
  budget('no');
  observed.networkParameters.networkFee = 1;
  delete observed.networkParameters.additionalFee;
  observed.transactionFeeOs = '4000000000';
  budget('no');
});

test('the new order cutoff must leave time for session begin after preparation and clock skew', () => {
  const input = example(), { approved, observed } = input;
  const cutoff = (leftMs, expected) => {
    approved.deploymentObservedAt = observed.deployment.observedAt = now - 30 * day + 26 * 3600000 + 600_000 + leftMs;
    const { gates, checks } = check(input, now);
    assert.equal(gates.newOrderTime, expected);
    assert.equal(checks, expected);
  };
  cutoff(30_000, 'no');
  cutoff(62_000, 'no');
  cutoff(62_001, 'yes');
  approved.stepLimitsMs.prepare = 27_999;
  cutoff(30_000, 'yes');
  delete approved.stepLimitsMs.prepare;
  cutoff(2001, 'no');
  cutoff(2002, 'unknown');
});

test('the planned step times must fit the seller session', () => {
  const plan = (change) => {
    const input = example();
    Object.assign(input.approved.stepLimitsMs, change);
    return check(input, now).gates.sessionTime;
  };
  // First signature by 5 minutes, handoff by 7, payment key by 12.
  assert.equal(plan({ prepare: 240_000, commitment: 60_000 }), 'yes');
  assert.equal(plan({ prepare: 240_001, commitment: 1 }), 'no');
  assert.equal(plan({ commitment: 240_001 }), 'no');
  assert.equal(plan({ commitment: 300_000 }), 'no');
  assert.equal(plan({ payment: 300_000 }), 'yes');
  assert.equal(plan({ payment: 300_001 }), 'no');
  assert.equal(plan({ payment: undefined }), 'unknown');
  assert.equal(plan({ payment: 0 }), 'no');
});

test('the payment key also needs two minutes left from the original Agreement challenge', () => {
  const input = example();
  const plan = (seconds, payment) => {
    input.approved.listing.deadlineSecAfterCommit = input.observed.listing.deadlineSecAfterCommit = seconds;
    input.approved.stepLimitsMs.payment = payment;
    const { checks, gates } = check(input, now);
    return [gates.sessionTime, gates.agreementTime, checks];
  };
  assert.deepEqual(plan(90, undefined), ['unknown', 'no', 'no']);
  assert.deepEqual(plan(480, undefined), ['unknown', 'no', 'no']);
  assert.deepEqual(plan(481, undefined), ['unknown', 'unknown', 'unknown']);
  assert.deepEqual(plan(90, 1), ['yes', 'no', 'no']);
  // From challenge to key: one minute for agreement, four to commit, one to approve, two to pay.
  assert.deepEqual(plan(600, 120_000), ['yes', 'yes', 'yes']);
  assert.deepEqual(plan(600, 120_001), ['yes', 'no', 'no']);
  assert.deepEqual(plan(600, 300_000), ['yes', 'no', 'no']);
  assert.deepEqual(plan(780, 300_000), ['yes', 'yes', 'yes']);
  assert.deepEqual(plan(780, 300_001), ['no', 'no', 'no']);
  assert.deepEqual(plan(780, undefined), ['unknown', 'unknown', 'unknown']);
});

test('a late first CREATE on recheck fails even when signatures and handoff fit', () => {
  const input = example();
  const plan = input.approved.stepLimitsMs = {
    prepare: 1_000, agreement: 290_000, commitment: 95_000, approval: 30_000, payment: 60_000,
  };
  assert.equal(check(input, now).gates.sessionTime, 'no');
  plan.beforeCreate = 74_000;
  assert.equal(check(input, now).gates.sessionTime, 'no');
  plan.beforeCreate = 69_001;
  assert.equal(check(input, now).gates.sessionTime, 'no');
  plan.beforeCreate = 69_000;
  assert.equal(check(input, now).checks, 'yes');
  // The rest of the 95 seconds still counts toward handoff.
  plan.approval = 34_001;
  assert.equal(check(input, now).gates.sessionTime, 'no');
});

test('the last usable commitment answer arrives one millisecond before the driver cutoff', () => {
  const input = example();
  const plan = input.approved.stepLimitsMs = {
    prepare: 10_000, agreement: 20_000, commitment: 299_999, approval: 30_000, payment: 60_000,
  };
  assert.equal(check(input, now).checks, 'yes');
  for (const limit of [0, -1, 0.5, '1', 300_000, 300_001]) {
    plan.beforeCreate = limit;
    assert.equal(check(input, now).gates.sessionTime, 'no');
  }
  delete plan.beforeCreate;
  plan.commitment = 300_000;
  const { gates, checks } = check(input, now);
  assert.equal(gates.sessionTime, 'no');
  assert.equal(checks, 'no');
});

test('missing steps must leave room for a positive duration and any known wait before CREATE', () => {
  const input = example();
  const plan = input.approved.stepLimitsMs;
  delete plan.agreement;
  plan.commitment = 1;
  plan.prepare = 299_999;
  assert.equal(check(input, now).gates.sessionTime, 'unknown');
  plan.prepare++;
  assert.equal(check(input, now).gates.sessionTime, 'no');
  delete plan.commitment;
  plan.prepare = 1;
  plan.beforeCreate = 300_000;
  assert.equal(check(input, now).gates.sessionTime, 'no');
  plan.beforeCreate = 299_999;
  assert.equal(check(input, now).gates.sessionTime, 'unknown');
  input.approved.listing.deadlineSecAfterCommit = input.observed.listing.deadlineSecAfterCommit = 540;
  assert.equal(check(input, now).gates.agreementTime, 'unknown');
  plan.approval++;
  assert.equal(check(input, now).gates.agreementTime, 'no');
  delete input.observed.listing.deadlineSecAfterCommit;
  assert.equal(check(input, now).gates.agreementTime, 'no');
});

test('one invocation requires the entire commitment wait to stay below five minutes', () => {
  const input = example();
  const plan = input.approved.stepLimitsMs = {
    prepare: 10_000, agreement: 20_000, commitment: 330_000, approval: 30_000, payment: 60_000,
  };
  assert.equal(check(input, now).gates.sessionTime, 'no');
  plan.commitment = 300_001;
  assert.equal(check(input, now).gates.sessionTime, 'no');
  plan.commitment = 300_000;
  assert.equal(check(input, now).checks, 'no');
  for (const limit of [0, -1, 0.5, '1', 300_001]) {
    plan.beforeCreate = limit;
    assert.equal(check(input, now).gates.sessionTime, 'no');
  }
});

test('a consumer may run from a clean checkout of the approved commit, only when the approval says so', () => {
  const run = (change = () => {}) => {
    const input = example(), { approved, observed } = input;
    approved.checkout = { buyer: approved.sdk, seller: approved.sdk };
    for (const consumer of ['buyer', 'seller']) observed.packages[consumer] = { checkout: { commit: approved.sdk, clean: true } };
    change(approved, observed);
    const { checks, gates } = check(input, now);
    return [checks, gates.buyerPackages];
  };
  assert.deepEqual(run(), ['yes', 'yes']);
  assert.deepEqual(run((_, o) => { o.packages.buyer.checkout.clean = false; }), ['no', 'no']);
  assert.deepEqual(run((_, o) => { delete o.packages.buyer.checkout.clean; }), ['unknown', 'unknown']);
  assert.deepEqual(run((_, o) => { o.packages.buyer.checkout.commit = 'e'.repeat(40); }), ['no', 'no']);
  assert.deepEqual(run((p, o) => { p.checkout.buyer = o.packages.buyer.checkout.commit = 'e'.repeat(40); }), ['no', 'no']);
  assert.deepEqual(run((_, o) => { o.packages.buyer = example().observed.packages.buyer; }), ['no', 'no']);
  assert.deepEqual(run((_, o) => { o.packages.buyer.core = {}; }), ['no', 'no']);
  assert.deepEqual(run((_, o) => { delete o.packages.buyer; }), ['unknown', 'unknown']);
  assert.deepEqual(run((p) => { delete p.checkout.buyer; }), ['unknown', 'unknown']);
});

test('the reserve and the session limits are the client\'s own', async () => {
  const { CREATE_STORAGE_RESERVE_OS, expectedPurchaseChargeOs } = await import('../../packages/dacs-client/src/public-admission.mjs');
  const { PAYMENT_START_MIN_LEFT_MS, SELLER_DELEGATION_SAFETY_MARGIN_MS } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs');
  const { PAYMENT_SIGN_MIN_LEFT_MS } = await import('../../packages/dacs-client/src/wallet/approval-hold.mjs');
  const session = 14 * 60_000, latest = Object.fromEntries(SESSION_LIMITS.map(({ name, latestMs }) => [name, latestMs]));
  assert.equal(CREATE_RESERVE_OS, BigInt(CREATE_STORAGE_RESERVE_OS));
  assert.equal(expectedPurchaseChargeOs(5n), 10n + CREATE_RESERVE_OS);
  assert.deepEqual(latest, { firstSignature: session - SELLER_DELEGATION_SAFETY_MARGIN_MS,
    // One minute for the write itself, before the latest payment start.
    agreementCreate: session - PAYMENT_START_MIN_LEFT_MS - 60_000,
    paymentHandoff: session - PAYMENT_START_MIN_LEFT_MS, paymentKey: session - PAYMENT_SIGN_MIN_LEFT_MS });
});

test('room 1 with matching approval, strict nonce fork and inclusive listing rule', () => {
  const { approved, observed } = example();
  approved.room10 = observed.networkInfo.forks.referenceBlockRoom10.activated = false;
  observed.networkInfo.forks.nonceEnforcement.activationHeight = observed.head;
  const result = check({ approved, observed }, now);
  assert.equal(result.checks, 'yes');
  assert.equal(result.window.maxSignLag, 0);
});

test('pairwise clock spread includes uncertainty and the witness', () => {
  const input = example();
  input.observed.clocks.buyer.offsetMs = 990;
  input.observed.clocks.seller.offsetMs = -990;
  assert.equal(check(input, now).checks, 'yes');
  input.observed.clocks.seller.uncertaintyMs++;
  assert.equal(check(input, now).gates.clockDifference, 'no');
  delete input.observed.clocks.seller.uncertaintyMs;
  assert.equal(check(input, now).gates.clockDifference, 'unknown');
  input.observed.clocks.seller.offsetMs = -1001;
  assert.equal(check(input, now).gates.clockDifference, 'no');
  delete input.observed.clocks.seller.offsetMs;
  assert.equal(check(input, now).checks, 'unknown');
});

test('matching public or noncanonical endpoints cannot pass', () => {
  for (const genesis of [TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ...TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES]) {
    const input = example();
    input.approved.genesis = input.observed.genesis = input.observed.deployment.chainIdentity = genesis;
    assert.equal(check(input, now).gates.privateRig, 'no');
  }
  for (const rpc of ['https://example.invalid', 'http://127.1', 'file:///example', 'http://10.0.0.1/?q']) {
    const input = example();
    input.approved.rpc = input.observed.rpc = rpc;
    assert.equal(check(input, now).gates.privateRig, 'no');
  }
});

const readinessPath = fileURLToPath(new URL('../../scripts/first-purchase/readiness.mjs', import.meta.url));

test('stdin is bounded in bytes and must be valid UTF-8 even inside an ignored value', () => {
  const run = input => spawnSync(process.execPath, [readinessPath], { input, encoding: 'utf8' });
  const exact = JSON.stringify({ x: 'é'.repeat((256 * 1024 - 8) / 2) });
  assert.equal(Buffer.byteLength(exact), 256 * 1024);
  assert.equal(run(exact).status, 1);
  for (const input of [exact + ' ', Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xff]), Buffer.from('"}')])]) {
    const result = run(input);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /UTF-8.*256 KiB/);
  }
});

test('the offline checker reports missing evidence without node:sqlite', () => {
  const flags = process.allowedNodeEnvironmentFlags.has('--no-experimental-sqlite') ? ['--no-experimental-sqlite'] : [];
  const result = spawnSync(process.execPath, [...flags, readinessPath], { input: '{}', encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).checks, 'unknown');
  assert.equal(JSON.parse(result.stdout).answer, 'not confirmed');
});

test('stdin only, no user values echoed on errors, exit 0/1/2', () => {
  const run = (input, ...args) => spawnSync(process.execPath, [readinessPath, ...args],
    { input, encoding: 'utf8' });
  assert.equal(run(JSON.stringify(example(Date.now()))).status, 0);
  const over = example(Date.now());
  over.approved.ceilingOs = '18000000001';
  const refused = run(JSON.stringify(over));
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).gates.paymentBudget, 'no');
  assert.equal(run('{}').status, 1);
  assert.equal(run('{}', 'not-an-input-file').status, 2);
  const invalid = run('bad-json-marker');
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.stderr + invalid.stdout, /bad-json-marker/);
});

test('the reviewed rc.35 still needs a matching approved commit', () => {
  const input = example(), { approved, observed } = input;
  const version = '1.0.0-rc.35', commit = '6efbaae1d337adc89009955b59585dc25bee568a';
  for (const build of [approved.build, observed.deployment]) Object.assign(build, { reportedVersion: version, commit });
  Object.assign(observed.networkInfo.nodeVersion, { version, commit });
  assert.equal(check(input, now).checks, 'yes');
  approved.build.commit = 'e'.repeat(40);
  assert.equal(check(input, now).gates.nodeBuild, 'no');
  observed.networkInfo.nodeVersion.commit = observed.deployment.commit = approved.build.commit;
  assert.equal(check(input, now).gates.executionWindow, 'no');
});

test('the offline preflight limits bytes before parsing and rejects invalid UTF-8 in a JSON string', () => {
  const run = input => spawnSync(process.execPath, [readinessPath], { input, encoding: 'utf8' });
  const json = Buffer.from('{"note":"é"}');
  const limit = Buffer.concat([json, Buffer.alloc(256 * 1024 - json.length, 32)]);
  assert.equal(run(limit).status, 1, 'a valid but incomplete observation reaches the checks');
  assert.equal(run(Buffer.concat([limit, Buffer.from(' ')])).status, 2);
  const malformed = Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  assert.equal(run(malformed).status, 2);
});

test('a malformed evidence container contradicts its gate while missing evidence remains unknown', () => {
  for (const [group, key, gate] of [
    ['observed', 'networkInfo', 'nodeBuild'], ['observed', 'clocks', 'clockDifference'],
    ['observed', 'witness', 'publicRead14'], ['approved', 'stepLimitsMs', 'sessionTime'],
    ['observed', 'switches', 'webOff'], ['observed', 'listing', 'listingCurrent'],
  ]) {
    const input = { [group]: {} };
    assert.equal(check(input, now).gates[gate], 'unknown', key);
    for (const wrong of [[], false, 'present']) {
      input[group][key] = wrong;
      const result = check(input, now);
      assert.equal(result.gates[gate], 'no', key);
      assert.equal(result.answer, 'no', key);
    }
  }
  assert.equal(check({ approved: [] }, now).checks, 'no');
  assert.equal(check({ observed: { networkInfo: { forks: [] } } }, now).gates.executionWindow, 'no');
});
