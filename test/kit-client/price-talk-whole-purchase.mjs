import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { register, syncBuiltinESMExports } from 'node:module';
import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { sides, pairs, checkPurchaseHistory } from './price-talk-stops.mjs';
import { installRelay, joinRelay, line, sent } from './price-talk-relay-fixture.mjs';
import { keyCall, opened as openLog, ordinary, sdkKeyCall, startLog } from './price-talk-course-log.mjs';

const installed = ['installed', 'config'].includes(process.argv[2]);
const local = installed && await installRelay();
const twoSided = process.argv[2] === 'installed';
// 'whole' goes on into the ordinary purchase. The others end with the talk: 'joined', 'buyer-killed', 'seller-killed', 'no-deal', 'permission'.
// 'command', 'command-late' and 'command-fixed' drive the person's own command instead (price-talk-command.mjs).
const variant = process.argv[3] ?? 'whole';
// One walk per process: a plain purchase, one side with the steps after which it closes, or a pair.
const plan = JSON.parse(process.argv[4] ?? '{"name":"plain"}');
// What both saved talks held when a step failed.
let savedState = async () => null;
// The parent ends a walk after 60 minutes (this measurement only). Say before that where it stands.
setTimeout(async () => process.send({ detail: 'after 60 minutes ' + JSON.stringify(await savedState().catch(error => error.message)) }), 3_590_000).unref();
const killed = { 'buyer-killed': 'buyer', 'seller-killed': 'seller' }[variant];
if (twoSided) await import('./price-talk-release.mjs');
await import('./test-loader.mjs');

// Use the private transport of testnet-buy-network-purchase with the TP-1 fixture node.
// With network supplied no directory is registered for the revocation stub.
// The factory observers forward to the real seller and record its start.
const { installFactoryStandIns } = await import('../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
installFactoryStandIns();
register('./testnet-buy-https-loader.mjs', import.meta.url, {
  data: { url: new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href },
});
const { createPaidWorld, observeBuyer } = await import('./paid-world.mjs');
const { onRc35, paidNetwork, twoSidedNetwork } = await import('./price-talk-network.mjs');

const { ACTIONABLE, BLOCKS_PURCHASE } = await import('../../packages/dacs-client/src/purchases.mjs');
const { composeBuyer } = await import('../../scripts/qualification-client-driver.mjs');
const { TEST_ENROLLMENT_KEY } = await import('../../packages/dacs-seller/test/helpers/cli-start-world.mjs');
const { TP1_APPROVED_IDENTITY_RECORD, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { delegatedCommandBody } = await import('../../packages/dacs-client/src/dacs/delegated-commands.mjs');

const { contentHash, canonicalize } = await import('@kynesyslabs/dacs');
const { baseUnits } = await import('@kynesyslabs/dacs/canonical');
const { writtenOnce, checkRecords, observeTalk, readTurn, agreedPrice, checkAgreement, checkCommitmentPayload, checkSettlementEvidencePayload, checkDeliverablePayload } = await import('./price-talk-evidence.mjs');
const { buyerTalk, inProgram, killAfterAcceptance, killSwitch, restoreKept } = await import('./price-talk-restart.mjs');
const { createFixedPriceAgreementSigningPlan, deriveProposedRfqAgreement, deriveRfqAgreement } = await import('@kynesyslabs/dacs/negotiate');
const { readSellerSessionKey } = await import('../../packages/dacs-seller/src/cli/session-key.mjs');
const { followTime, personAt } = await import('./price-talk-walk.mjs');
const { checkSignedOnce, noteSignature, signatureCount, signaturesOf } = await import('./price-talk-signatures.mjs');

// HTTP and returned values have no JS stack. Locate the corresponding
// product branch from its text so moving a line cannot leave a stale number.
function refusedAt(code, file, branch) {
  const lines = readFileSync(new URL('../../' + file, import.meta.url), 'utf8').split('\n');
  const index = lines.findIndex(line => line.includes(branch));
  assert.notEqual(index, -1, file);
  throw Object.assign(new Error(code), { code, site: `${file}:${index + 1}` });
}

async function step(name, perform) {
  try {
    const result = await perform();
    process.send({ passed: name, seconds: Math.round(process.uptime()) });
    return result;
  } catch (error) {
    // Keep the public code, but point at the originating refusal inside any wrapper.
    let location = error.site;
    for (let e = error; e; e = e.cause) {
      // Skip the shared config throw helpers to report the rejecting check.
      const stack = e.stack?.split('\n').filter(line => !/at (?:fail|requireValue) \(/.test(line)).join('\n');
      location = stack?.match(/\/((?:packages\/[^/]+\/src|scripts|dist)\/[^:]+:\d+):\d+/)?.[1] ?? location;
    }
    const assertion = error.stack?.match(/\/(test\/kit-client\/[^:]+:\d+):\d+/)?.[1];
    if (error.step) throw error;
    const reason = error.code === 'ERR_ASSERTION' && /^[a-z_-]+$/.test(error.message) ? error.message : error.code ?? error.name;
    if (error.code === 'ERR_ASSERTION' && [error.actual, error.expected].every(v => typeof v === 'boolean' || Number.isInteger(v))) {
      process.send({ detail: [name, error.actual, error.expected].join(' ') });
    }
    if (error.message?.includes('unsafe owner: /')) process.send({ detail: 'unsafe owner: /' });
    process.send({ detail: name + ' ' + JSON.stringify([error.message, await savedState().catch(cause => cause.message)]) });
    throw Object.assign(new Error(`${name} ${reason} ${location ?? assertion}`), { step: name });
  }
}

const { simulatedBuyerRelease, simulatedClockBounds } = await import('./whole-purchase-release.mjs');
const restartLeaseMs = 5_000;

// The same two-sided world with a seller that sells at a fixed price.
async function fixedNetwork(t) {
  const network = await (await import('./whole-purchase-network.mjs')).paidNetwork(t, { early: true });
  return onRc35({ ...network, config: { ...network.config, ...simulatedClockBounds } });
}

// The two wallets of paid-world.mjs and a second buyer. Their recovery words are fixed bytes; none holds anything outside this test.
async function fixtureWallets() {
  const { entropyToMnemonic } = await import('@scure/bip39');
  const { wordlist } = await import('@scure/bip39/wordlists/english.js');
  const { deriveWalletIdentity } = await import('../../packages/dacs-seller/src/cli/node-identity.mjs');
  const wallet = async fill => {
    // Synthetic test-only mnemonic derived from a repeated fill byte.
    const phrase = entropyToMnemonic(new Uint8Array(32).fill(fill), wordlist);
    const { privateKey, address } = await deriveWalletIdentity(phrase);
    const seed = Buffer.from(privateKey).subarray(0, 32);
    const key = crypto.createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]) });
    return { address, phrase, seed: seed.toString('hex'), sign: async bytes => new Uint8Array(crypto.sign(null, bytes, key)) };
  };
  return { buyer: await wallet(7), seller: await wallet(3), other: await wallet(8) };
}

async function startBuyer(t, world, identity, { stateDir, keystorePath, buyerAddress }) {
  // What the owner still allows today. The command reads it from the saved limits; this walk is about the client below it.
  const remaining = () => ({ dayRemainingOs: '100000000000', purchaseRemainingOs: '100000000000', remainingFeeOs: world.options.feeCeilingOs });
  let openBuyer, opened, program = {};
  let approvedAmountOs, approvedPayee, currentJobId;
  const { purchase: buyer } = await step('buyer start', async () => {
    const { rpcUrl, directoryOrigin, paymentInclusionMarginMs } = world.options;
    const { listingId, version, seller, contentHash, anchor } = world.verification;
    const sellerOrigin = world.config.publicOrigin, buyerPublicOrigin = 'https://buyer.test';
    const input = { sellerOrigin, buyerPublicOrigin, terms: { protocol: { partyCheck: 'two-sided' } }, pinnedIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      listing: { listingId, version, seller, contentHash, endpoint: sellerOrigin, provenance: { anchor } } };
    mkdirSync(stateDir, { mode: 0o700 });
    const configPath = stateDir + '.json';
    writeFileSync(configPath, JSON.stringify({ buyerKeystorePath: keystorePath, buyerAddress, buyerPassphraseFd: '3',
      durableStoreDir: stateDir, chainRpcOrigin: new URL(rpcUrl).origin, directoryOrigin, publicOrigin: buyerPublicOrigin,
      listingId, trustedNode: TEST_ENROLLMENT_KEY.trustedNode, buyerMandateCapOs: '100000000000', paymentInclusionMarginMs }), { mode: 0o600 });
    const feeCeilingOs = BigInt(world.options.feeCeilingOs);
    const release = await simulatedBuyerRelease({ early: true });
    // Several restarts fit in a single turn even after each old lease expires.
    if (variant === 'whole') release.leaseMs = restartLeaseMs;
    openBuyer = () => inProgram(program, () => composeBuyer({ configPath, input, twoSided: release,
      priceTalk: { rfqPaymentScreen: () => true, sign: identity.sign, spend: remaining }, stopped: world.options.latch.stopped, approval: async request => {
      world.prompts.push(request);
      if (request.content?.action === 'native DEM transfer') {
        const totalOs = BigInt(request.content.debit?.totalOs ?? '-1');
        return approvedAmountOs !== undefined
          && approvedPayee !== undefined
          && request.content.from === buyerAddress
          && request.content.to === approvedPayee
          && request.content.amountOs === approvedAmountOs
          && totalOs >= BigInt(approvedAmountOs)
          && totalOs - BigInt(approvedAmountOs) <= feeCeilingOs;
      }
      if (request.content?.action === 'immutable DACS storage anchor CREATE') {
        const totalOs = BigInt(request.content.debit?.totalOs ?? '-1');
        return ['CompositeVerificationRecord', 'Agreement'].includes(request.content.artifactKind)
          && currentJobId !== undefined
          && request.content.jobId === currentJobId
          && totalOs >= 0n
          && totalOs <= feeCeilingOs;
      }
      return request.method === 'sign';
    } }));
    opened = await openBuyer();
    t.after(() => inProgram(program, () => opened.close()));
    assert.equal((await opened.purchase.wallet.getPublicAccount()).address, buyerAddress);
    return opened;
  });
  const { accountId } = buyer;

  const sign = async message => {
    const reply = await inProgram(program, () => opened.purchase.wallet.request({ method: 'sign', params: [message] }));
    if (!reply.success) throw Object.assign(new Error(), { code: reply.error?.code ?? 'wallet_sign_refused' });
    return reply.data.signature ?? reply.data;
  };

  return {
    address: buyerAddress, stateDir, accountId, sign,
    get program() { return opened; },
    get buyer() { return opened.purchase; },
    get service() {
      const { purchase: buyer } = opened;
      const { service } = observeBuyer(world, { service: buyer.purchaseService }), own = program;
      return Object.fromEntries(Object.entries(service).map(([name, member]) => [name,
        typeof member === 'function' ? (...args) => inProgram(own, () => member.apply(service, args)) : member]));
    },
    select(jobId) {
      currentJobId = jobId;
      approvedAmountOs = approvedPayee = undefined;
    },
    approve(amount, payee) { approvedAmountOs = amount; approvedPayee = payee; },
    async reopen(afterClose) {
      await inProgram(program, () => opened.close());
      afterClose?.();
      program = {};
      opened = await openBuyer();
      assert.equal(opened.purchase.accountId, accountId);
      assert.equal((await opened.purchase.wallet.getPublicAccount()).address, buyerAddress);
    },
  };
}

async function purchase(t) {
  // Count signatures by domain without retaining key arguments or messages.
  let bundleSignatures = 0;
  const bundleDomain = 'dacs-bundle:v1:';
  const signBytes = crypto.sign;
  crypto.sign = (algorithm, bytes, ...args) => {
    if (Buffer.from(bytes).toString('utf8', 0, bundleDomain.length) === bundleDomain) bundleSignatures++;
    noteSignature(bytes, args[0]);
    if (ordinary) keyCall(bytes, args[0]);
    return signBytes(algorithm, bytes, ...args);
  };
  // The buyer program reads its passphrase from this one file and closes it. A second start in this process reads it again.
  const { closeSync } = fs;
  if (killed === 'buyer' || variant === 'permission' || variant === 'whole') fs.closeSync = fd => fd === 3 ? undefined : closeSync(fd);
  t.after(() => { crypto.sign = signBytes; fs.closeSync = closeSync; syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  // The buyer authorizes at most this principal. The wallet also bounds fees.
  // The seller asks 2.4 and takes 2.2 or more on its last turn. At 2.45 the buyer accepts the 2.4. At 2.35 the buyer answers
  // with 2.35; with three turns that is the last one, so the seller accepts it. At 2.15 nobody accepts.
  const topPrice = { 'seller-killed': '2.35', 'no-deal': '2.15' }[variant] ?? '2.45';
  const terms = variant === 'seller-killed' ? { maxTurns: 3 } : undefined;
  let kill;
  if (ordinary) startLog();
  const world = await step('seller start', async () => {
    const network = variant === 'command-fixed' ? await fixedNetwork(t) : twoSided ? await twoSidedNetwork(t, simulatedClockBounds, terms) : paidNetwork(t);
    // The talk also compares the wall clock with the process's own running time, from the seller's start on. Both agree in this world.
    if (twoSided) t.mock.getter(performance, 'timeOrigin', () => Date.now() - performance.now());
    const world = await createPaidWorld(t, { seams: {}, network, ...(ordinary && { onInnerSign: sdkKeyCall }) });
    if (ordinary) (await import('./price-talk-rc35-node.mjs')).shareRealClock(t, world);
    else if (twoSided) (await import('./whole-purchase-clock.mjs')).sharePurchaseClock(t, world);
    assert.ok(world.started.host.sessions);
    kill = killSwitch(world);
    return world;
  });
  // The relay and the local programs use the same test identities.
  const wallets = await fixtureWallets();
  const accounts = joinRelay({ buyer: wallets.buyer.seed, seller: wallets.seller.seed, outsider: wallets.other.seed });
  assert.equal('0x' + accounts.buyer, world.options.buyerAddress);
  assert.equal('0x' + accounts.seller, world.signer.address);
  assert.equal('0x' + accounts.outsider, wallets.other.address);
  if (ordinary) {
    openLog({ [accounts.buyer]: 'buyer', [accounts.seller]: 'seller', ...Object.fromEntries(world.node.provenChain.validatorRows.map(row => [row.identity.replace(/^0x/, ''), 'left out'])) });
    world.node.rc35.open({ [world.options.buyerAddress]: 'buyer', [world.signer.address]: 'seller' });
  }
  if (variant.startsWith('command')) {
    return (await import('./price-talk-command.mjs')).commandWalk({ step, t, world, variant, release: () => simulatedBuyerRelease({ early: true }), trustedNode: TEST_ENROLLMENT_KEY.trustedNode });
  }
  t.mock.method(globalThis, 'fetch', world.options.fetchImpl);
  const account = await startBuyer(t, world, wallets.buyer, world.options);
  const fixture = { world, wallets, accounts, topPrice, approved: [], bundleCount: () => bundleSignatures };
  const { name, rows = [], killed: moments = [], rounds = name === 'plain' } = plan;
  world.manual.answer = shown => world.prepared.some(op => op.terms.protocol.jobId === shown.request.content.jobId);
  if (!pairs.includes(name)) await finish(walk(fixture, account, name, { first: true, side: sides.find(side => side === name), rows, moments, kill,
    // At 2.1 the seller answers with a price of its own. At 2.45 it accepts at once, for the walks about other steps.
    firstOffer: rounds || variant !== 'whole' ? '2.1' : '2.45' }));
  if (variant !== 'whole') return;
  if (name === 'two buyers') {
    const { keystoreDir, keystoreOf } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
    await twoBuyers(fixture, account, await startBuyer(t, world, wallets.other, { stateDir: join(world.root, 'other'),
      keystorePath: keystoreDir(t).file(keystoreOf(wallets.other.phrase)), buyerAddress: wallets.other.address }));
  }
  if (name === 'one wallet') await oneWallet(fixture, account);

  assert.equal(fixture.approved.length, pairs.includes(name) ? 2 : moments.includes('payment signed') ? 0 : 1);
  assert.equal(world.prepared.length, fixture.approved.length);
  for (const transactions of [world.signedTransactions, world.node.broadcasts, world.node.applied.values()]) {
    checkPurchaseHistory(fixture.approved, transactions);
  }
  process.send({ finished: name });
}

async function reach(walk, stage) {
  const { value, done } = await walk.next();
  assert.equal(done, stage === 'finished');
  if (!done) assert.equal(value.stage, stage);
  return value;
}

async function finish(walk) {
  for (;;) {
    const { value, done } = await walk.next();
    if (done) return value;
    assert.ok(['open', 'committed'].includes(value.stage));
  }
}

function separate(a, b) {
  for (const key of ['jobId', 'txHash', 'delivery']) {
    assert.ok(a[key] && b[key]);
    assert.notEqual(a[key], b[key], key);
  }
}

async function twoBuyers(fixture, account, other) {
  const { world } = fixture;
  const before = signatureCount();
  const left = walk(fixture, account, 'left', { first: true, paired: true });
  const right = walk(fixture, other, 'right', { first: true, paired: true, firstOffer: '2.45' });
  assert.notEqual(account.address, other.address);
  const a = await reach(left, 'open'), b = await reach(right, 'open');
  assert.notEqual(a.jobId, b.jobId);
  assert.notEqual(a.channel, b.channel);
  await places(world, 2);
  // Both workers run on the seller while the two people answer. Never leave
  // a caller running into the next case on an assertion failure.
  const results = await Promise.allSettled([reach(left, 'committed'), reach(right, 'committed')]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const [first, second] = results.map(result => result.value);
  assert.notEqual(first.price.amountOs, second.price.amountOs);
  checkSignedOnce([first.record, second.record], before);
  separate(await reach(right, 'finished'), await reach(left, 'finished'));
}

function select(world, account, name) {
  const { listingId, version, seller, protocol, idempotencyKey } = world.selection(account.buyer);
  return { accountId: account.accountId, listingId, version, seller, protocol,
    idempotencyKey: idempotencyKey + '-' + name, walletAddress: account.address };
}

async function oneWallet(fixture, account) {
  const { world } = fixture;
  const first = walk(fixture, account, 'same-first', { first: true });
  await reach(first, 'open');
  await places(world, 1);
  const counts = () => [world.prepared.length, world.signedTransactions.length, world.node.broadcasts.length,
    world.prompts.filter(p => p.content?.action === 'native DEM transfer').length];
  const before = counts();
  await assert.rejects(account.service.prepare(select(world, account, 'same-second')), error => {
    assert.ok(['unpaid_purchase_account_limit', 'unpaid_purchase_wallet_limit', 'busy'].includes(error.code), error.code);
    assert.match(error.message, /Pay or cancel an open purchase|Finish the open purchase/);
    return true;
  });
  assert.deepEqual(counts(), before);
  await places(world, 1);
  const a = await finish(first);
  const b = await finish(walk(fixture, account, 'same-second', { firstOffer: '2.45' }));
  separate(a, b);
}

async function sellerTalk(world, jobId) {
  const { readTalkSnapshot } = await import('../../packages/dacs-seller/src/dacs/negotiation/store.mjs');
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  const root = join(world.dataDirectory, 'seller', 'negotiation'), name = sha256Hex('seller\0' + jobId);
  return fs.existsSync(join(root, name, 'talk.json')) ? readTalkSnapshot(root, name) : undefined;
}

async function places(world, open) {
  const { talkReport } = await import('../../packages/dacs-seller/src/cli/talk-approvals.mjs');
  const report = await talkReport(world.dataDirectory, Date.now(), world.config);
  assert.deepEqual([report.state, report.open, report.held], ['ok', open, 0]);
  assert.equal(report.entries.length, world.prepared.length);
}

async function restartSeller(world, afterClose) {
  await world.started.close();
  afterClose?.();
  const encryptionKey = await readSellerSessionKey({ dataDirectory: world.dataDirectory,
    filePath: world.config.delegatedSessions.encryptionKeyPath });
  Object.assign(world.started, await world.start({ delegatedSessions: { encryptionKey } }));
}

// The two yields let a second buyer open a talk before the first answers,
// and let both reach a commitment before either wallet pays.
async function* walk(fixture, account, name, { first = false, side, rows = [], moments = [], kill, paired = false, firstOffer = '2.1' } = {}) {
  const { world, wallets, accounts, topPrice, bundleCount } = fixture;
  const { buyer, address, sign, accountId, stateDir } = account;
  const signedBefore = signatureCount(), nativeBefore = world.nativeSignatures.length;
  const startWrites = world.node.broadcasts.length;
  const seen = [];
  const saved = async stop => {
    if (!rows.includes(stop) || seen.includes(stop)) return;
    process.send({ closing: stop });
    await step(side + ' restart after ' + stop, async () => {
      const before = await current();
      if (side === 'seller') {
        // The seller's own saved talk is the same after the start, and another program reads it.
        const { host } = world.started, kept = (await sellerTalk(world, jobId))?.record;
        await restartSeller(world);
        assert.notEqual(world.started.host, host);
        const { transcript, channelId, agreement } = (await sellerTalk(world, jobId))?.record ?? {};
        assert.deepEqual(transcript?.slice(0, kept?.transcript.length), kept?.transcript);
        assert.equal(channelId ?? null, kept?.channelId ?? channelId ?? null);
        if (kept?.agreement?.finalized) assert.equal(contentHash(agreement.finalized), contentHash(kept.agreement.finalized));
      } else {
        await reopen(() => world.clock.advance(restartLeaseMs));
        assert.equal(account.buyer.handoffTokenFor(operationId), token);
      }
      const restored = await current();
      assert.equal(restored.id, operationId);
      assert.equal(restored.terms.protocol.jobId, jobId);
      assert.equal(restored.status, before.status);
      assert.equal(restored.termsHash, before.termsHash);
      if (side === 'buyer' && stop !== 'prepared') await goOn();
    });
    seen.push(stop);
  };
  // The buyer can resume the saved negotiation only after both checks are available. An approved payment follows its own recovery path.
  async function goOn() {
    if (!buyerTalk(stateDir, jobId)?.talk.binding.session || (await current()).status !== 'agreement_pending') return;
    const status = await service.talkStep({ ...auth, jobId, action: 'status' });
    assert.equal(status.ok, true, status.code);
    assert.equal(buyerTalk(stateDir, jobId).talk.paused, true, 'not_paused');
    const resumed = await service.talkStep({ ...auth, jobId, action: 'goOn', revision: status.value.revision });
    assert.equal(resumed.ok, true, resumed.code);
  }
  // Arms the switch for one of this walk's moments. `after` starts the killed side again from its files of that moment.
  const lethal = [];
  function killAt(moment, look) {
    const own = side === 'buyer' ? { account: accounts.buyer, directory: stateDir } : { account: accounts.seller, directory: world.dataDirectory };
    const armed = kill.arm[side]({ ...own, ...look });
    return { done: () => armed.done === true, async after() {
      assert.equal(armed.done, true, 'not killed at ' + moment);
      if (side === 'buyer') await reopen(() => { restoreKept(own.account, own.directory); world.clock.advance(restartLeaseMs); });
      else await restartSeller(world, () => { restoreKept(own.account, own.directory); kill.sellerStarts(); });
      lethal.push(moment);
      process.send({ passed: side + ' killed at ' + moment, seconds: Math.round(process.uptime()) });
    } };
  }
  const savedPayment = () => {
    const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true });
    try { return JSON.parse(db.prepare('SELECT payment FROM buyer_payments WHERE job_id = ?').get(jobId)?.payment ?? 'null'); } finally { db.close(); }
  };
  let { service } = account;
  const reopen = async afterClose => {
    await account.reopen(afterClose);
    service = account.service;
  };
  const { operationId, token, jobId } = await step('range Listing found and checked', async () => {
    const selection = select(world, account, name);
    if (first) {
      await assert.rejects(service.prepare(selection), { code: 'ADMISSION-NOT-LISTED' });
      // The simulated operators know each other from the fixture wallets, independently of the Listing.
      const own = async (file, store, claim, more) => {
        const { createOwnListStore } = await import(store);
        const db = new DatabaseSync(file);
        try { createOwnListStore({ db, ...more }).add(claim, Date.now()); } finally { db.close(); }
      };
      const { claimForAddress } = await import('../../packages/dacs-client/src/signatures.mjs');
      await own(join(stateDir, 'purchases.sqlite'), '../../packages/dacs-client/src/host/own-list-store.mjs', world.signer.claim, { accountId });
      await own(join(world.dataDirectory, 'transport', 'transport.sqlite'), '../../packages/dacs-seller/src/dacs/own-list-store.mjs', claimForAddress(address));
    }
    const start = world.calls.length;
    const { operation } = await service.prepare(selection);
    const operationId = operation.id, token = buyer.handoffTokenFor(operationId);
    assert.equal((await service.portalOperation(operationId, token)).id, operationId);
    const reads = world.calls.slice(start).filter(call => call.method === 'GET');
    assert.ok(reads.some(call => call.origin === world.options.directoryOrigin && call.path === '/api/dacs/listings'));
    assert.ok(reads.some(call => call.path === '/storage-program/' + world.verification.anchor.locator));
    const { listing } = operation.state.protocol;
    assert.equal(contentHash(listing), world.verification.contentHash);
    assert.equal(listing.pricing.kind, 'negotiable');
    const { band } = world.config.listing;
    assert.deepEqual(listing.pricing, { kind: 'negotiable', bandCenter: band.bandCenter, minPct: band.minPct, maxPct: band.maxPct });
    assert.equal(listing.pipeline[0].kind, 'negotiate-rfq');
    assert.equal(operation.status, 'agreement_pending');
    assert.equal(operation.terms.protocol.substrate, 'source-pinned-native-rfq');
    assert.ok(!Object.hasOwn(operation.terms, 'price'));
    assert.ok(operation.terms.protocol.jobId);
    const jobId = operation.terms.protocol.jobId;
    account.select(jobId);
    return { operationId, token, jobId };
  });
  const auth = { operationId, token };
  savedState = async () => {
    const own = buyerTalk(stateDir, jobId), { talk: row, record: theirs } = await sellerTalk(world, jobId) ?? {}, { status, state } = await current();
    const { plan } = own?.talk ?? {};
    const facts = saved => saved && Object.fromEntries(['revision', 'lastClock', 'end', 'B', 'paused', 'stopped', 'stop', 'terminalCause', 'closedAt', 'purchase']
      .filter(name => saved[name] !== undefined).map(name => [name, saved[name]]));
    const short = record => record && { agreed: record.session.status, turns: record.transcript.length, failure: record.failure,
      agreement: record.agreement && Object.keys(record.agreement), outbox: record.outbox.map(item => [item.packet.kind, item.state]) };
    return { status, stage: state.protocol.stage, buyerRow: facts(own?.talk), sellerRow: facts(row), approved: plan && plan.approvedAgreementHash !== undefined,
      buyer: short(own?.life), seller: short(theirs), now: Date.now() };
  };
  const current = () => service.portalOperation(operationId, token);
  // The buyer's own consent and limits are saved first. The session takes its end from them.
  await saved('prepared');
  await step('talk consent before session', async () => {
    const { terms, state: { protocol: { listing } } } = await current();
    // In the whole walk a person answers. The other variants use the buyer's saved rules.
    const limits = { answerMode: variant === 'whole' ? 'ask' : 'rules', firstOffer, topPrice, until: Date.parse(terms.preparedAt) + 75 * 60_000,
      listing: terms.listing && { listingId: terms.listing.listingId, version: terms.listing.version, contentHash: terms.listing.contentHash },
      seller: terms.seller.claim, item: listing.offering.title, currency: 'DEM', jobId };
    const consent = { initiator: 'buyer', oneAgreement: true };
    const started = await service.startTalk({ ...auth, jobId, limits, consent });
    if (!started.ok) refusedAt(started.code, 'packages/dacs-client/src/dacs/rfq-adoption.mjs', 'async function startTalk(input) {');
  });
  await saved('consent');
  await step('two-sided session', async () => {
    if ((await current()).terms.protocol.partyCheck !== 'two-sided') {
      refusedAt('two_sided_check_off', 'packages/dacs-client/src/dacs/protocol-purchases.mjs', 'if (!twoSided) return prepared;');
    }
    const begin = await service.agreementBeginRequest({ ...auth, address });
    await saved('begin request');
    await service.agreementBeginAccept({ ...auth, buyerProofSignature: await sign(begin.message) });
    await saved('session claim');
    const identity = await service.agreementIdentity({ ...auth, address });
    await saved('identity');
    const presentation = await service.agreementDelegation({ ...auth, delegationSignature: await sign(identity.delegation.message) });
    await saved('delegation');
    const { operation } = await service.agreementIdentityAccept({ ...auth, presentationSignature: await sign(presentation.message) });
    assert.ok(operation.state.protocol.sessionDelegation.signature);
    assert.ok(operation.state.protocol.sessionCommandCapability.token);
  });
  await saved('session capability');
  await step('checks on both sides', async () => {
    const { driveTwoSidedVetStep } = await import('../../scripts/testnet-buy/steps.mjs');
    const { operation } = await service.agreementContextAccept(auth);
    const { requestId } = operation.state.protocol.contextAcceptance;
    assert.ok(requestId);
    await saved('context request');
    const vetted = await driveTwoSidedVetStep({ operation: await current(), ...auth, sign, async vetStep(input) {
      const result = await service.vetStep(input);
      await saved(input.signature ? 'vet result' : 'vet request');
      return result;
    } });
    assert.equal(vetted.state.protocol.contextAcceptance.requestId, requestId);
    if (!vetted.state.protocol.contextAcceptance.resolved) await service.agreementContextAccept(auth);
    const accepted = await current();
    assert.equal(accepted.state.protocol.contextAcceptance.requestId, requestId);
    assert.ok(accepted.state.protocol.contextAcceptance.resolved);
    checkRecords({ ...world, node: { applied: world.node.applied, broadcasts: world.node.broadcasts.slice(startWrites) } }, accepted);
  });
  await saved('checks');
  // A restart before the checks left the talk waiting for its person. It can go on now.
  if (buyerTalk(stateDir, jobId).talk.paused) await step('go on after the checks', goOn);

  // Entry, both turns and Agreement signing belong to the programs. Never
  // construct a driver, send a packet, or fall back to a fixed-price plan.
  // One call takes one step. The caller repeats `wait` and `run`, as the buyer's program must.
  const waiting = ['unconfirmed', 'waiting', 'held', 'offline', 'rejected', 'changed'];
  const paths = { buyer: stateDir, seller: world.dataDirectory };
  async function restart() {
    const [account] = line.ended;
    if (killed === 'buyer') {
      await reopen(() => {
        restoreKept(account, paths.buyer);
        world.clock.advance(60_000); // Wait out the old program's lease on its saved recipes.
      });
      restarted = { account, sent: sent.length };
      // After a restart the talk sends nothing until the person chooses to go on.
      const order = { ...auth, jobId }, until = Date.now() + 90_000;
      for (;;) {
        const paused = await service.talkStep({ ...order, action: 'run' });
        assert.equal(paused.value?.state, 'paused', paused.code);
        assert.ok(!sent.slice(restarted.sent).some(box => box.from === account), 'nothing left before "Go on"');
        const resumed = await service.talkStep({ ...order, action: 'goOn', revision: paused.value.revision });
        if (resumed.ok) return;
        assert.ok(resumed.code === 'changed' && Date.now() < until, resumed.code);
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }
    await restartSeller(world, () => restoreKept(account, paths.seller));
    restarted = { account, sent: sent.length };
  }
  let restarted;
  const kept = killed && killAfterAcceptance(killed, accounts[killed], paths[killed], jobId);
  async function buyerStep(order = { ...auth, jobId }) {
    // The timer keeps this controller alive for as long as the wait runs.
    const life = new AbortController(), timer = setTimeout(() => life.abort(), 100);
    try { await service.talkStep({ ...order, action: 'wait', signal: life.signal }); } finally { clearTimeout(timer); }
    const result = await service.talkStep({ ...order, action: 'run' });
    if (line.ended.size) return restart();
    if (!result.ok && !waiting.includes(result.code)) {
      refusedAt(result.code, 'packages/dacs-client/src/dacs/rfq-adoption.mjs', 'async function advance(input) {');
    }
  }
  let readyForAgreement = false;
  const person = personAt({ service: () => service, auth, jobId, firstOffer, stateDir: paths.buyer,
    follow: followTime(world.clock), advance: ms => world.clock.advance(ms),
    readyForAgreement: () => readyForAgreement, afterApproval: () => saved('agreement approval') });
  // The person looks once a second while the programs work. The time of the whole walk is the limit, not the number of looks.
  const talk = ready => variant === 'whole' ? observeTalk(world, jobId, ready, person.next, 600) : observeTalk(world, jobId, ready, buyerStep);
  // Each side derives the same Agreement text from its own record. The seller may have saved the accept a little after the buyer
  // wrote its text, so it reads that as a proposal. The seller's own signature may be in by then, and only under this text.
  const agreementText = price => step('one Agreement text on both sides, signed by the buyer', async () => {
    const settled = side => side.outbox.every(entry => entry.packet.kind !== 'turn' || entry.state === 'acknowledged');
    const seller = await talk(r => r.session.agreed && settled(r) && buyerTalk(paths.buyer, jobId).life.session.agreed
      && settled(buyerTalk(paths.buyer, jobId).life) && buyerTalk(paths.buyer, jobId).life.agreement && (!killed || restarted));
    const { talk: { plan: { generatedAt, agreementHash }, closedAt }, life, status } = buyerTalk(paths.buyer, jobId);
    const [own, other] = [[life, deriveRfqAgreement], [seller, deriveProposedRfqAgreement]].map(([{ authority, session }, derive]) =>
      createFixedPriceAgreementSigningPlan(derive({ ...authority, session, generatedAt })));
    assert.deepEqual([own.agreementHash, other.agreementHash], [agreementHash, agreementHash]);
    assert.deepEqual(signaturesOf(life.session.buyer.primaryClaim, 'boundAgreement').map(item => item.bytes), [Buffer.from(own.signedBytes).toString('hex')]);
    assert.equal(life.agreement.plan.agreementHash, agreementHash);
    assert.ok(closedAt === undefined || life.agreement.finalized, 'closed only with both signatures');
    const sellerSigned = signaturesOf(life.session.seller.primaryClaim, 'boundAgreement').map(item => item.bytes);
    assert.deepEqual(sellerSigned, sellerSigned.slice(0, 1).map(() => Buffer.from(own.signedBytes).toString('hex')), 'at most once, and only this text');
    assert.deepEqual(own.draft.terms.price, { amount: price.amount, currency: 'DEM' });
    assert.equal(own.draft.derivedFromChannel.lastMessageHash, life.session.lastMessageHash);
    assert.deepEqual(life.transcript.map(entry => entry.messageHash), seller.transcript.map(entry => entry.messageHash));
    if (killed) {
      assert.equal(readTurn(seller, -1).sender, seller.session[killed].primaryClaim);
      assert.ok(sent.slice(restarted.sent).some(box => box.from === restarted.account), 'the acceptance left after the restart');
      assert.equal(life.session.lastMessageHash, kept.acceptance, 'it is the one that was saved, signed and unsent');
    }
    // The seller signs before it saves, so its signature can be a moment ahead of the record that was read here.
    checkSignedOnce(seller, 0, record => record.session.agreed);
    assert.equal(status, 'agreement_pending');
    assert.ok(!(await current()).terms.price);
    assert.equal(world.nativeSignatures.length, nativeBefore);
  });
  const noDeal = async () => {
    const { secondOrder, sellerTalk } = await import('./price-talk-second.mjs');
    const place = (id = jobId) => sellerTalk(paths.seller, id);
    const quiet = async count => {
      for (let i = 0; i < 5; i++) await buyerStep();
      assert.equal(signatureCount(), count, 'signed after the end');
      assert.equal(world.nativeSignatures.length, nativeBefore);
    };
    await step('ended without a deal', async () => {
      const ended = r => r.session.status === 'rejected' && r.outbox.every(entry => entry.state === 'acknowledged');
      const seller = await talk(r => ended(r) && ended(buyerTalk(paths.buyer, jobId).life));
      assert.equal(readTurn(seller, -1).type, 'reject');
      checkSignedOnce(seller);
      await quiet(signatureCount());
    });
    // The first order still has time left. The seller's own round frees the place by the saved decline alone.
    const freed = await step('place free after the decline', async () => {
      assert.equal(buyerTalk(paths.buyer, jobId).status, 'cancelled');
      for (let i = 0; i < 300 && !(await place()).terminalCause; i++) await new Promise(resolve => setTimeout(resolve, 200));
      const row = await place();
      assert.equal(row.terminalCause, 'rejected');
      assert.ok(Date.now() < row.B, 'the first order had time left');
      assert.deepEqual([row.purchase, row.signatureSlots.agreement], [undefined, undefined]);
      return row;
    });
    await step('the receipt for the decline goes out again', async () => {
      const count = signatureCount(), mark = sent.length, again = () => sent.slice(mark).some(box => box.from === accounts.seller);
      for (let i = 0; i < 600 && !again(); i++) await new Promise(resolve => setTimeout(resolve, 200));
      assert.ok(again());
      assert.equal(signatureCount(), count, 'signed for the repeat');
    });
    // A repeat over the relay adds only the proofs that open the connection.
    const kept = ({ signatureSlots, ...row }) => {
      delete row.revision;
      delete row.lastClock;
      return { ...row, signatureSlots: Object.fromEntries(Object.entries(signatureSlots).filter(([name]) => !name.startsWith('proof'))) };
    };
    await step('second talk of the same buyer after a restart', async () => {
      await restartSeller(world);
      const second = await secondOrder({ world, buyer, service, sign, address, topPrice, onJob: id => account.select(id) });
      await observeTalk(world, second.jobId, r => r.channelId, () => buyerStep(second));
      const row = await place(second.jobId);
      assert.deepEqual([row.terminalCause, row.stopped], [undefined, false], 'the second talk holds its own place');
      assert.deepEqual(kept(await place()), kept(freed), 'the ended talk stays as it was');
    });
  };
  const channel = await step('talk opened', async () => {
    const record = await talk(r => r.channelId);
    assert.equal(record.jobId, jobId);
    assert.equal(record.session.jobId, jobId);
    assert.equal(record.session.channelId, record.channelId);
    const { buyer, seller } = (await current()).state.protocol.contextAcceptance.resolved.input;
    assert.equal(record.session.buyer.primaryClaim, buyer.identityBundle.presentedBy);
    assert.equal(record.session.seller.primaryClaim, seller.identityBundle.presentedBy);
    assert.equal(record.session.listingPin.contentHash, world.verification.contentHash);
    return record.channelId;
  });
  await saved('channel');
  yield { stage: 'open', jobId, channel };
  const offer = await step('buyer offer', async () => {
    const record = await talk(r => r.transcript.length >= 1);
    assert.equal(record.channelId, channel);
    const first = readTurn(record, 0);
    assert.equal(first.type, 'offer');
    assert.equal(first.sender, record.session.buyer.primaryClaim);
    assert.equal(first.body.price.currency, 'DEM');
    assert.ok(BigInt(baseUnits(first.body.price.amount, 9)) <= BigInt(baseUnits(topPrice, 9)));
    return first;
  });
  await saved('buyer offer');
  const answer = await step('seller answer', async () => {
    const record = await talk(r => r.transcript.length >= 2);
    assert.equal(record.channelId, channel);
    const reply = readTurn(record, 1);
    assert.equal(reply.sender, record.session.seller.primaryClaim);
    assert.ok(['counter', 'accept'].includes(reply.type));
    assert.equal(reply.refs.repliesTo, offer.sequence);
    return reply;
  });
  await saved('seller answer');
  if (variant === 'no-deal') return noDeal();
  const { price, lastMessageHash } = await step('price agreed by both within limits', async () => {
    const record = await talk(r => r.session.agreed);
    assert.equal(record.channelId, channel);
    assert.deepEqual(readTurn(record, 0), offer);
    assert.deepEqual(readTurn(record, 1), answer);
    assert.equal(world.nativeSignatures.length, nativeBefore);
    if (!paired) checkSignedOnce(record, signedBefore);
    return { price: agreedPrice(world, record, topPrice), lastMessageHash: record.session.lastMessageHash };
  });
  if (variant === 'permission') {
    return (await import('./price-talk-permission.mjs')).permission({ step, talk, world, stateDir: paths.buyer, jobId, auth, accountId,
      wallets, service: () => service, program: () => account.program, reopen });
  }
  if (variant !== 'whole') return agreementText(price);
  await saved('agreed price');
  readyForAgreement = true;
  // Count every send for this job, including repeats. The transfer itself
  // has no job field, so count the entire payment window below.
  const writes = type => {
    const belongs = tx => tx.content.type === 'native' ? world.nativeSignatures.slice(paymentStart).includes(tx.hash)
      : tx.content.data[1].data?.jobId === jobId;
    return writtenOnce({ node: { applied: world.node.applied, broadcasts: world.node.broadcasts.filter(belongs) },
      signedTransactions: world.signedTransactions.filter(belongs) }, type);
  };
  let paymentStart = nativeBefore;
  if (moments.includes('agreement yes')) await step('killed after the yes to the Agreement', async () => {
    const approved = () => buyerTalk(paths.buyer, jobId).talk.plan?.approvedAgreementHash;
    const killed = killAt('agreement yes', { before: approved });
    await talk(killed.done).catch(error => { if (!killed.done()) throw error; });
    await killed.after();
    assert.ok(approved(), 'the yes is saved');
    await goOn();
  });
  const record = await step('signed Agreement at agreed price', async () => {
    const record = await talk(r => r.agreement?.finalized && buyerTalk(paths.buyer, jobId).talk.closedAt !== undefined);
    assert.equal(record.channelId, channel);
    const turns = answer.type === 'accept' ? ['offer'] : ['offer', 'accept'];
    // A killed program could not confirm the yes any more. It was saved, and nobody asks for it again.
    const yes = 'agreement ' + buyerTalk(paths.buyer, jobId).talk.plan.agreementHash;
    assert.deepEqual(person.said.filter(said => !moments.includes('agreement yes') || said !== yes), moments.includes('agreement yes') ? turns : [...turns, yes]);
    for (const party of ['buyer', 'seller']) {
      const texts = new Set(signaturesOf(record.session[party].primaryClaim, 'boundAgreement').map(item => item.bytes));
      if (first && !paired) assert.equal(texts.size, 1, party + ' signed two Agreements');
    }
    assert.equal(record.session.lastMessageHash, lastMessageHash);
    await saved('signed agreement');
    // The buyer's program adopts the price and asks for the commitment. The person only looks again.
    const committed = await person.until('run', value => value.state === 'committed');
    assert.deepEqual([committed.agreementHash, committed.price], [buyerTalk(paths.buyer, jobId).talk.plan.agreementHash, price]);
    const operation = await current();
    checkAgreement(record, operation, price);
    assert.equal(operation.state.protocol.stage, 'seller-committed');
    assert.equal(operation.status, 'awaiting_approval');
    const commitmentTx = writes('FinalityCommitmentRecord');
    checkCommitmentPayload(commitmentTx, {
      jobId,
      agreementHash: operation.terms.agreementHash,
      listingPin: record.session.listingPin,
      parties: [record.session.buyer.primaryClaim, record.session.seller.primaryClaim],
    });
    return record;
  });
  await saved('commitment');
  yield { stage: 'committed', jobId, channel, price, record };
  paymentStart = world.nativeSignatures.length;
  const promptStart = world.prompts.length;
  const { proof, approved } = await step('approval at agreed price', async () => {
    const offer = await person.act('offer');
    assert.equal(offer.ok, true, offer.code);
    const { value: quote, approval } = offer, operation = await current();
    assert.deepEqual([quote.amountOs, quote.payee, quote.payer], [price.amountOs, operation.terms.seller.payee, address]);
    for (const [field, value] of [['dacs-job', jobId], ['amount', price.amount + ' DEM'], ['amount-os', price.amountOs], ['fee-os', quote.feeOs]]) {
      assert.ok(approval.message.split('\n').includes(field + ': ' + value), field);
    }
    assert.equal(operation.status, 'awaiting_approval');
    assert.equal(world.nativeSignatures.length, paymentStart);
    await saved('payment quote');
    account.approve(price.amountOs, quote.payee);
    world.clock.advance(1_000);
    return {
      approved: { jobId, amountOs: quote.amountOs, payer: quote.payer, payee: quote.payee },
      proof: { purpose: 'pay', challengeId: approval.challengeId, signature: await sign(approval.message),
        signer: address, approvedAt: Date.now(), approvalHash: approval.approvalHash },
    };
  });
  const native = () => world.node.broadcasts.filter(tx => world.nativeSignatures.slice(paymentStart).includes(tx.hash));
  if (moments.includes('payment yes')) await step('killed after the yes to the payment', async () => {
    const killed = killAt('payment yes', { before: () => savedPayment()?.stage === 'approved' });
    await person.act('pay', { proof }).catch(() => {});
    await killed.after();
    assert.equal(savedPayment().stage, 'approved');
    assert.equal(world.nativeSignatures.length, paymentStart, 'nothing is signed yet');
    assert.deepEqual((await person.act('recover')).value, { stage: 'paused' });
  });
  if (moments.includes('payment signed')) {
    await step('killed after the payment was signed', async () => {
      const killed = killAt('payment signed', { before: () => savedPayment()?.stage === 'signed' });
      await person.act('pay', { proof }).catch(() => {});
      await killed.after();
      const [hash, ...more] = world.nativeSignatures.slice(paymentStart);
      assert.deepEqual([more.length, savedPayment().signed.txHash], [0, hash]);
      // The end of a payment that was never sent is not built here. Until then it stays held: no new signature, no other payment.
      for (let i = 0; i < 5; i++) {
        const { ok, code, value } = await person.act(i % 2 ? 'pay' : 'recover', i % 2 ? { proof } : {});
        assert.deepEqual([ok, value], [true, { stage: 'checking', txHash: hash }], code);
        world.clock.advance(30_000);
      }
      assert.deepEqual(world.nativeSignatures.slice(paymentStart), [hash]);
      assert.deepEqual(native(), []);
      assert.equal((await current()).status, 'payment_handoff');
    });
    assert.deepEqual(lethal, moments);
    return;
  }
  const txHash = await step('one payment', async () => {
    const sent = moments.includes('payment sent') && killAt('payment sent', side === 'buyer' ? { after: () => native().length > 0 }
      : { after: tx => tx.content.type === 'native' && tx.content.from === address });
    let paid = await person.act('pay', { proof }).catch(error => ({ ok: false, code: error.code }));
    if (sent) {
      await sent.after();
      if (side === 'buyer') paid = await person.act('recover');
    }
    assert.equal(paid.ok, true, paid.code);
    const { txHash } = paid.value;
    const transfer = writes('native');
    assert.equal(transfer.hash, txHash);
    assert.equal(transfer.content.from, address);
    assert.equal(transfer.content.to, (await current()).terms.seller.payee);
    assert.equal(transfer.content.amount, price.amountOs);
    const prompts = world.prompts.slice(promptStart).filter(p => p.content?.action === 'native DEM transfer');
    assert.deepEqual(prompts.map(p => p.content.amountOs), [price.amountOs]);
    assert.deepEqual(world.nativeSignatures.slice(paymentStart), [txHash]);
    return txHash;
  });
  await saved('payment sent');
  const operation = await step('seller payment evidence', async () => {
    if (moments.includes('seller saw the payment')) {
      const wrote = tx => tx.content.data?.[1]?.metadata?.artifactKind === 'SettlementEvidence' && tx.content.data[1].data.jobId === jobId;
      const killed = killAt('seller saw the payment', { after: side === 'buyer' ? () => world.node.broadcasts.some(wrote) : wrote });
      for (let i = 0; !killed.done(); i++) {
        assert.ok(i < 30, 'the seller never saw the payment');
        await person.act('recover').catch(() => {});
        world.clock.advance(5_000);
      }
      await killed.after();
    }
    // The buyer reads its transfer back, reports it to the seller and gets the evidence and the delivery. This seller writes no
    // separate receipt of the delivery, so the verified report is the last stage, as for each fixed price in these tests.
    await person.until('recover', (value, { order }) => value.stage === 'settled_verified' && order?.ok === true && order.value.stage === 'delivery-ready'
    && order.value.delivered === true && order.value.sellerWritesNone === true);
    const operation = await current();
    const evidence = writes('SettlementEvidence');
    checkSettlementEvidencePayload(evidence, { jobId, txHash, price });
    const { paymentEvidence } = operation.state.protocol;
    assert.equal(paymentEvidence.txHash, txHash);
    assert.equal(paymentEvidence.anchorReceipt.transactionRef.value, evidence.hash);
    return operation;
  });
  const delivered = await step('one delivery', async () => {
    const tx = writes('Deliverable');
    checkDeliverablePayload(tx, {
      jobId,
      agreementHash: operation.terms.agreementHash,
      listingPin: { listingId: world.verification.listingId, version: world.verification.version, contentHash: world.verification.contentHash },
      producer: world.signer.claim,
    });
    const { delivery } = operation.state.protocol;
    assert.equal(delivery.anchorReceipt.transactionRef.value, tx.hash);
    assert.ok(delivery.payloadHash);
    return delivery;
  });
  await saved('delivery');
  await step('buyer chain readback', async () => {
    const start = world.calls.length;
    const { operation: current } = await service.protocolRecheck(auth);
    const { paymentEvidence, delivery } = current.state.protocol;
    const calls = world.calls.slice(start);
    for (const [type, ref, receipt] of [['SettlementEvidence', paymentEvidence.ref, paymentEvidence.anchorReceipt],
      ['Deliverable', delivery.deliverableRef, delivery.anchorReceipt]]) {
      const tx = writes(type);
      assert.equal(receipt.transactionRef.value, tx.hash);
      assert.equal(receipt.state, 'finalized');
      assert.equal(receipt.observationDisposition, 'established');
      assert.equal(receipt.writer, world.signer.claim);
      assert.equal(ref.contentHash, contentHash(tx.content.data[1].data));
      assert.ok(calls.some(call => call.method === 'GET' && call.path === '/storage-program/' + tx.content.to));
    }
  });
  await saved('readback');
  await step('wallet and purchase limit free', async () => {
    const { verification, operation } = await service.verifyDeal({ accountId, ...auth });
    assert.equal(verification.outcome, 'verified');
    assert.equal(verification.nativeNonceResolved, true);
    assert.equal(operation.status, 'settled_verified');
    const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true });
    try {
      const payment = db.prepare('SELECT payment FROM buyer_payments WHERE operation_id = ? AND job_id = ?').get(operationId, jobId);
      const { stage, holdOs, approvedAmountOs, signed } = JSON.parse(payment.payment);
      assert.deepEqual([stage, holdOs, approvedAmountOs, signed.txHash], ['settled', '0', price.amountOs, txHash]);
      const rows = db.prepare('SELECT id, status FROM operations').all();
      assert.ok(rows.some(row => row.id === operationId));
      assert.equal(rows.filter(row => ACTIONABLE.has(row.status)).length, 0);
      assert.equal(rows.filter(row => BLOCKS_PURCHASE.includes(row.status)).length, 0);
    } finally { db.close(); }
  });
  await step('completed joint record refused', async () => {
    const counts = () => [world.prompts.length, world.signedTransactions.length, world.node.broadcasts.length];
    const before = counts();
    const { state } = await service.portalOperation(operationId, token);
    await assert.rejects(service.completionRequest(auth), { code: 'native_completion_held' });
    // No buyer action requests a completed bundle in this profile. Ask the
    // seller separately over HTTP, using this order's real delegated session.
    const command = delegatedCommandBody(state.protocol, crypto.randomUUID(), DACS_SELLER_HTTP_PATHS.bundleRequest, { jobId });
    const response = await world.options.fetchImpl(world.config.publicOrigin + DACS_SELLER_SESSION_PATHS.commands, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalize(command),
    });
    const answer = await response.json();
    assert.equal(bundleCount(), 0);
    assert.deepEqual(counts(), before);
    const current = await service.portalOperation(operationId, token);
    assert.equal(current.status, 'settled_verified');
    assert.equal(current.state.protocol.paymentEvidence.txHash, txHash);
    assert.equal(current.state.protocol.delivery.payloadHash, delivered.payloadHash);
    assert.ok(!current.state.protocol.bundle);
    for (const type of ['native', 'SettlementEvidence', 'Deliverable']) writes(type);
    // As with a fixed price: this refusal is not final, so the seller's key does
    // not sign it and the buyer reads it as undecided.
    assert.deepEqual([response.status, answer.error, response.headers.get(DACS_SELLER_HTTP_HEADER)], [503, 'operation_uncertain', null]);
  });
  assert.deepEqual([seen, lethal], [rows, moments]);
  await places(world, 0);
  const receipt = { ...approved, txHash, delivery: delivered.anchorReceipt.transactionRef.value };
  fixture.approved.push(receipt);
  return receipt;
}

const cleanup = [];
const t = { mock, after: fn => cleanup.push(fn) };
try {
  if (installed) await step('local relay pin and hello', async () => {
    const { connectRelay, installedRelays } = await import('@kynesyslabs/dacs/wire');
    const { ENDPOINT } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
    assert.equal(installedRelays.length, 1);
    const config = { ...local, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, rpcUrl: ENDPOINT };
    const signal = AbortSignal.timeout(5000);
    const other = { ...local.relay, origin: 'wss://other.test' };
    assert.deepEqual(await connectRelay({ ...config, relay: other }, signal), { ok: false, code: 'relay' });
    const connection = await connectRelay(config, signal);
    assert.equal(connection.ok, true, connection.code);
    connection.value.close();
  });
  if (process.argv[2] === 'config') {
    await step('seller checks the installed relay', async () => {
      const { parseSellerConfig, parseSellerConfigForInstallation } = await import('../../packages/dacs-seller/src/cli/config.mjs');
      const { installedRelays } = await import('@kynesyslabs/dacs/wire');
      const { config } = await import('../../packages/dacs-seller/test/helpers/range-listing.mjs');
      const { negotiation } = paidNetwork(t).config;
      const bytes = relay => Buffer.from(JSON.stringify({ ...config(), negotiation: { ...negotiation, relay } }));
      const parse = relay => parseSellerConfig(bytes(relay));
      assert.deepEqual(parse(negotiation.relay).negotiation, negotiation);
      for (const change of [{ origin: 'wss://other.test' }, { nodeKey: 'aa'.repeat(32) }, { l2psUid: 'other' }]) {
        assert.throws(() => parse({ ...negotiation.relay, ...change }), {
          code: 'seller_config_invalid', field: 'negotiation.relay',
        });
      }
      for (const sellerRelay of [() => null, () => ({ ...negotiation.relay, origin: 'wss://other.test' }), () => { throw new Error('private'); }]) {
        assert.throws(() => parseSellerConfigForInstallation(bytes(negotiation.relay), { installedRelays, sellerRelay }), error => {
          assert.equal(error.code, 'seller_config_invalid');
          assert.equal(error.field, 'negotiation.relay');
          assert.equal(error.cause, undefined);
          return true;
        });
      }
      for (const pin of [{ ...installedRelays[0], chainIdentity: '00'.repeat(32) }, { ...installedRelays[0], chainId: -1 }, { relay: negotiation.relay }]) {
        assert.throws(() => parseSellerConfigForInstallation(bytes(negotiation.relay), { installedRelays: [pin], sellerRelay: () => negotiation.relay }), {
          code: 'seller_config_invalid', field: '$',
        });
      }
    });
  } else await purchase(t);
} catch (error) {
  process.send({ failed: error.message });
  process.exitCode = 1;
} finally {
  for (const close of cleanup.reverse()) await close();
  mock.restoreAll();
}
