// Offline preflight. Compare independently approved pins with one witnessed
// capture, never with defaults from the machine running this program.
import { pathToFileURL } from 'node:url';
import { privateRpcOrigin as origin } from '@kynesyslabs/dacs/rig';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS, windowVersion } from '@kynesyslabs/dacs/substrate';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_REFUSED_CHAIN_IDENTITIES, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from '@kynesyslabs/dacs/wire';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { PAYMENT_START_MIN_LEFT_MS, SELLER_DELEGATION_SAFETY_MARGIN_MS } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { CREATE_STORAGE_RESERVE_OS, expectedPurchaseChargeOs } from '../../packages/dacs-client/src/public-admission.mjs';
import { PAYMENT_SIGN_MIN_LEFT_MS } from '../../packages/dacs-client/src/wallet/approval-hold.mjs';
import { SDK_GAS_OS, signedGasAndFeesOs } from '../../packages/dacs-client/src/wallet/signed-write-fees.mjs';
import { COMMIT_WAIT_DEADLINE_MS, TOKEN_WINDOW_MS } from '../testnet-buy/windows.mjs';

const DAY = 86_400_000;
const CLOCK_MARGIN_MS = 2_000;
const excludedGenesis = new Set([
  TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ...TP1_REFUSED_CHAIN_IDENTITIES, ...TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES,
]);
export const CREATE_RESERVE_OS = BigInt(CREATE_STORAGE_RESERVE_OS);
// Count from prepare as the driver does. Allow one minute for the first CREATE before payment handoff.
const STEPS = ['prepare', 'agreement', 'commitment', 'approval', 'payment'];
const HANDOFF_MS = TOKEN_WINDOW_MS - PAYMENT_START_MIN_LEFT_MS;
export const SESSION_LIMITS = [
  { name: 'firstSignature', steps: STEPS.slice(0, 2), latestMs: TOKEN_WINDOW_MS - SELLER_DELEGATION_SAFETY_MARGIN_MS },
  { name: 'agreementCreate', steps: ['prepare', 'agreement', 'beforeCreate'], latestMs: HANDOFF_MS - 60_000 },
  { name: 'paymentHandoff', steps: STEPS.slice(0, 4), latestMs: HANDOFF_MS },
  { name: 'paymentKey', steps: STEPS, latestMs: TOKEN_WINDOW_MS - PAYMENT_SIGN_MIN_LEFT_MS },
];
const uint = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => uint(n) && n > 0;
const epoch = n => positive(n) && n <= 8_640_000_000_000_000;
const text = s => typeof s === 'string' && s.trim() === s && s.length > 0;
const pattern = re => s => text(s) && re.test(s);
const hash = pattern(/^[0-9a-f]{64}$/);
const commit = pattern(/^[0-9a-f]{40}$/);
const address = pattern(/^0x[0-9a-f]{64}$/);
const os = pattern(/^(?:0|[1-9][0-9]{0,38})$/);
const version = pattern(/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/);
const integrity = pattern(/^sha512-[A-Za-z0-9+/]{86}==$/);
const fields = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const object = x => fields(x) ? x : {};
// Omitted or null objects leave their fields unknown. A supplied scalar or array contradicts the capture format.
const objects = (...values) => values.every(value => value == null || fields(value));

// Missing evidence is unknown. A known contradiction dominates missing evidence.
const test = (v, valid) => v == null ? null : valid(v);
const all = (...vs) => vs.includes(false) ? false : vs.every(v => v === true) ? true : null;
const equal = (a, b, valid = text) => all(test(a, valid), test(b, valid), a == null || b == null ? null : a === b);
const expect = (v, literal) => test(v, x => x === literal);
const yes = v => expect(v, true);
const verdict = v => v === true ? 'yes' : v === false ? 'no' : 'unknown';
const match = (a, b, schema) => all(...Object.entries(schema).map(([k, valid]) => equal(a?.[k], b?.[k], valid)));

const consumers = {
  web: ['core', 'client', 'node'], stdio: ['core', 'client', 'node'],
  buyer: ['core', 'client', 'node'], seller: ['core', 'client', 'node', 'seller'],
};

function clocks(samples) {
  // All samples refer to the same instant, expressed as offset from the
  // witness clock. Include the witness itself and both uncertainty bounds.
  let low = 0, high = 0, complete = true;
  for (const role of ['node', 'buyer', 'seller', 'directory', 'web', 'stdio']) {
    const sample = samples?.[role];
    if (sample == null) { complete = false; continue; }
    const { offsetMs, uncertaintyMs } = sample;
    if (!fields(sample) || test(offsetMs, Number.isSafeInteger) === false || test(uncertaintyMs, uint) === false) return { ok: false };
    if (offsetMs == null || uncertaintyMs == null) {
      complete = false;
      // Even an incomplete sample can rule out a spread of two seconds.
      if (uncertaintyMs > CLOCK_MARGIN_MS / 2) return { ok: false };
      if (offsetMs == null) continue;
    }
    low = Math.min(low, offsetMs - (uncertaintyMs ?? 0));
    high = Math.max(high, offsetMs + (uncertaintyMs ?? 0));
  }
  const span = high - low;
  return { ok: span > CLOCK_MARGIN_MS ? false : complete ? true : null, span: complete ? span : null };
}

export function check(input, now = Date.now()) {
  const p = object(input?.approved), o = object(input?.observed);
  const gates = {};
  const roots = objects(input, input?.approved, input?.observed);
  const add = (name, ...checks) => { gates[name] = verdict(all(roots, ...checks)); };
  const time = clocks(o.clocks);
  add('clockDifference', objects(o.clocks), time.ok);
  const fresh = test(o.capturedAt, t => epoch(t) && epoch(now) && t <= now && now - t <= 60_000);
  add('freshCapture', fresh);
  const pin = match(p, o, { buyer: address, seller: address, rpc: origin, directory: origin,
    sellerOrigin: origin, policyOrigin: origin, profileHash: hash, chainId: n => positive(n) && n !== 1,
    genesis: s => hash(s) && !excludedGenesis.has(s), blockTwoHash: hash });
  add('privateRig', pin, yes(o.profileVerified), yes(o.isolated),
    p.buyer && p.seller ? p.buyer !== p.seller : null);
  const route = match(p, o, { backend: text, generation: text });
  const head = o.head;
  add('route', route, test(head, h => positive(h) && h >= 2), test(o.headHash, hash),
    yes(o.singleBackend), yes(o.linkedHeads), yes(o.routeUnchanged));
  add('candidate', match(p, o, { sdk: commit, plugin: commit, community: commit, manifestHash: hash }));
  const dep = object(o.deployment), info = object(o.networkInfo), build = object(info.nodeVersion);
  const spec = { commit, artifactSha256: hash, reportedVersion: text, dirty: b => b === false };
  add('nodeBuild', objects(p.build, o.deployment, o.networkInfo, info.nodeVersion), match(p.build, dep, spec), equal(dep.commit, build.commit, commit),
    expect(build.dirty, false), equal(dep.reportedVersion, build.version),
    equal(p.build?.artifactSha256, o.operatorArtifactSha256, hash),
    build.artifactSha256 === undefined || equal(dep.artifactSha256, build.artifactSha256, hash),
    yes(o.independentBuildReview));
  add('deploymentBinding', objects(o.deployment), yes(o.deploymentVerified), equal(p.deploymentObservedAt, dep.observedAt, epoch),
    equal(p.genesis, dep.chainIdentity, hash),
    equal(dep.endpoint, origin(p.rpc) ? p.rpc + '/' : null),
    test(dep.qualifiedOperations, ops => JSON.stringify(ops) === '["fee","nonce","broadcast","confirmation"]'));
  const forks = object(info.forks), room = forks.referenceBlockRoom10?.activated;
  const active = name => all(objects(forks[name]), yes(forks[name]?.activated), test(forks[name]?.activationHeight, uint),
    uint(head) && uint(forks[name]?.activationHeight) ? head >= forks[name].activationHeight : null);
  add('signatureDomain', objects(o.networkInfo, info.forks, forks.signatureDomain), equal(p.chainId, info.chainId, n => positive(n) && n !== 1),
    active('signatureDomain'), equal(p.domainHeight, forks.signatureDomain?.activationHeight, uint));
  const window = all(objects(o.networkInfo, info.nodeVersion, info.forks, forks.referenceBlockRoom10),
    test(build.version, () => windowVersion(build)), test(room, x => typeof x === 'boolean'),
    !Object.keys(forks).some(k => k.startsWith('referenceBlockRoom') && k !== 'referenceBlockRoom10'));
  add('executionWindow', window, equal(p.room10, room, x => typeof x === 'boolean'), yes(o.windowProven));
  add('failureRules', window, active('nonceEnforcement'), active('nonceIntegrity'),
    uint(head) && uint(forks.nonceIntegrity?.activationHeight) ? head > forks.nonceIntegrity.activationHeight : null);
  const listing = object(o.listing);
  add('listingCurrent', objects(p.listing, o.listing), match(p.listing, listing, { listingId: text, version: positive, locator: text,
    deadlineSecAfterCommit: positive, amountOs: v => os(v) && v !== '0' }),
    equal(p.seller, listing.owner, address), equal(p.seller, listing.payee, address),
    equal(p.sellerOrigin, listing.endpoint, origin), expect(listing.currency, 'DEM'),
    yes(listing.current), yes(listing.transactable), yes(listing.freshChainRead), yes(listing.discoveryVerified),
    test(listing.catalogObservedAt, t => epoch(t) && t <= now && now - t <= DAY));
  add('listingHash', objects(p.listing, o.listing), ...['contentHash', 'chainHash', 'directoryHash', 'discoveryHash'].map(k =>
    equal(p.listing?.contentHash, listing[k], hash)), yes(listing.canonicalBytesEqual));

  // The node reports whole DEM. The client's quote includes gas, but the driver's listing check excludes it.
  const { networkFee, rpcFee, additionalFee } = object(o.networkParameters);
  const supported = all(test(networkFee, uint), test(rpcFee, uint), expect(additionalFee, 0));
  // Missing components can only increase this lower bound. Only zero additional fee is supported.
  const minimum = signedGasAndFeesOs({
    network_fee: uint(networkFee) ? networkFee : 0, rpc_fee: uint(rpcFee) ? rpcFee : 0, additional_fee: 0,
  });
  const seller = object(o.sellerReceiptFeeCeilings);
  const costs = [listing.amountOs, o.transactionFeeOs, p.ceilingOs, o.availableOs, seller.payFeeCeilingOs, seller.anchorFeeCeilingOs];
  const [amount, quote, ceiling, available, pay, anchor] = costs.map(v => os(v) ? BigInt(v) : null);
  // Use the most permissive bounds only to disprove a plan. All six costs are still required.
  const price = amount ?? (os(p.listing?.amountOs) ? BigInt(p.listing.amountOs) : 1n);
  const limit = ceiling ?? BigInt(PAID_WRITE_FEE_CEILING_OS);
  const fee = quote ?? minimum;
  const charge = expectedPurchaseChargeOs(fee);
  const reserved = price + (pay ?? 1n) + (anchor ?? 1n);
  add('paymentBudget', objects(o.listing, o.networkParameters, o.sellerReceiptFeeCeilings),
    ...costs.map(v => test(v, os)), supported,
    test(quote, q => q >= minimum && q % SDK_GAS_OS === 0n && (!uint(networkFee) || !uint(rpcFee) || q === minimum)),
    test(ceiling, c => c > 0n && c <= BigInt(PAID_WRITE_FEE_CEILING_OS)),
    price + fee - SDK_GAS_OS <= limit, charge <= limit, test(available, a => price + charge <= a),
    test(o.sellerReceiptFeeCeilings, v => fields(v) && Object.keys(v).every(k => k === 'payFeeCeilingOs' || k === 'anchorFeeCeilingOs')),
    test(pay, v => v > 0n), test(anchor, v => v > 0n),
    // The driver uses its ceiling twice. With price also capped, at most 54 DEM fits the 200 DEM mandate.
    reserved <= price + 2n * limit, pay === null || anchor === null ? null : price + fee <= reserved);

  // A recheck can issue the first CREATE. Without a tighter bound, allow for it anywhere in the wait.
  const plan = object(p.stepLimitsMs);
  const times = { beforeCreate: plan.commitment, ...plan };
  // Each missing step needs at least 1 ms. The wait must also contain any stated time before CREATE.
  const minimumMs = k => {
    if (positive(times[k])) return times[k];
    return k === 'commitment' && positive(times.beforeCreate) ? times.beforeCreate : 1;
  };
  const fits = (steps, latestMs) => all(...steps.map(k => test(times[k], positive)),
    steps.reduce((total, k) => total + minimumMs(k), 0) <= latestMs);
  const withinWait = ms => positive(ms) && ms < COMMIT_WAIT_DEADLINE_MS;
  add('sessionTime', objects(p.stepLimitsMs), test(times.beforeCreate, withinWait), test(times.commitment, withinWait),
    positive(times.commitment) && positive(times.beforeCreate) ? times.beforeCreate <= times.commitment : null,
    ...SESSION_LIMITS.map(({ steps, latestMs }) => fits(steps, latestMs)));

  const end = epoch(dep.observedAt) ? dep.observedAt + 30 * DAY : null;
  const seconds = listing.deadlineSecAfterCommit;
  const deadline = seconds ?? p.listing?.deadlineSecAfterCommit;
  // The challenge binds generatedAt after prepare. A later commitment does not restart this clock.
  add('agreementTime', objects(o.listing, p.stepLimitsMs), test(seconds, positive),
    positive(deadline) ? fits(STEPS.slice(1), deadline * 1000 - PAYMENT_SIGN_MIN_LEFT_MS) : null);
  const cutoff = epoch(end) && positive(seconds) ? Math.max(0, end - 26 * 3_600_000 - seconds * 1000) : null;
  add('deploymentCurrent', objects(o.deployment), test(dep.observedAt, t => epoch(t) && t <= now && epoch(end) && now < end));
  // Leave the clock margin and at least 1 ms after preparation for the first session begin.
  add('newOrderTime', objects(o.deployment, p.listing, o.listing, p.stepLimitsMs), equal(p.listing?.deadlineSecAfterCommit, seconds, positive),
    test(cutoff, t => epoch(t) && fits(['prepare'], t - now - CLOCK_MARGIN_MS - 1)),
    test(dep.observedAt, t => epoch(t) && t <= now));

  for (const [consumer, names] of Object.entries(consumers)) {
    const row = o.packages?.[consumer], pinned = p.checkout?.[consumer];
    // A consumer run from a checkout has no archives: the approval names its commit, and its tree must be clean.
    const validPackages = objects(o.packages, p.checkout, row, row?.checkout);
    if (pinned != null || row?.checkout != null) {
      add(consumer + 'Packages', validPackages, row == null ? null : Object.keys(row).every(k => k === 'checkout'),
        equal(pinned, row?.checkout?.commit, commit), equal(p.sdk, pinned, commit), yes(row?.checkout?.clean));
      continue;
    }
    const keys = row == null ? null : fields(row) && Object.keys(row).every(k => names.includes(k));
    add(consumer + 'Packages', validPackages, keys, objects(p.packages),
      ...names.map(k => all(objects(p.packages?.[k], row?.[k]),
        match(p.packages?.[k], row?.[k], { version, integrity }))));
  }
  const s = object(o.switches);
  add('webOff', objects(o.switches), expect(s.DACS_SDK_PURCHASES, 'off'), expect(s.DACS_EMBEDDED_WALLET_WRITES, 'off'),
    expect(s.DACS_INTENT_APPROVAL, 'off'), yes(s.purchasePathHeld));
  add('stdioOff', objects(o.switches), expect(s.stdioWrites, false), expect(s.mainnetOptIn, false));
  add('sdkAdmission', objects(o.switches), expect(s.PURCHASE_ADMISSION, 'testnet-tp1'));
  add('preflightHold', objects(o.switches), yes(s.buyerStopped), yes(s.sellerStopped), yes(s.publicWritesDisabled));

  // Run A is the normal order, run B the failed payment. Only run B needs the approved fault.
  add('run', equal(p.run, o.run, pattern(/^[AB]$/)));
  // Independent witness decisions, never derived from a package label or node response.
  for (const gate of ['install7', 'publicRead14', 'page86', 'storage131', 'route231',
    'rigDriver', 'enrollment', 'budgets', 'cleanState', 'readbackReady', ...(p.run === 'A' ? [] : ['approvedFault'])])
    add(gate, objects(o.witness), yes(o.witness?.[gate]));
  const results = Object.values(gates);
  const checks = results.includes('no') ? 'no' : results.includes('unknown') ? 'unknown' : 'yes';
  return {
    answer: checks === 'unknown' ? 'not confirmed' : checks,
    checks,
    gates, clockSpreadMs: time.span ?? null, deploymentEndMs: epoch(end) ? end : null,
    deploymentEndUTC: epoch(end) ? new Date(end).toISOString() : null,
    newOrdersUntilMs: cutoff,
    window: gates.executionWindow === 'yes' ? { room: room ? 10 : 1, maxSignLag: room ? 5 : 0,
      executionBlocks: EXECUTION_WINDOW_BLOCKS, marginBlocks: SAFETY_MARGIN_BLOCKS } : null,
    authorization: 'separate owner decision required',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 2) throw Error();
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.byteLength;
      if (size > 256 * 1024) throw Error();
      chunks.push(chunk);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const input = JSON.parse(decoder.decode(Buffer.concat(chunks, size)));
    if (!fields(input)) throw Error();
    const result = check(input);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.checks === 'yes' ? 0 : 1;
  } catch {
    console.error('Expected a public UTF-8 JSON object on stdin, at most 256 KiB, without arguments.');
    process.exitCode = 2;
  }
}
