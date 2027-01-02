import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseUnits, canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { loadRigProfile } from '@kynesyslabs/dacs/rig';
import { TP1_REFUSED_CHAIN_IDENTITIES, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from '@kynesyslabs/dacs/wire';
import { TP1_APPROVED_CHAIN_IDENTITY } from '@kynesyslabs/dacs/wire/node-endpoint';
import { approvalBinding, PURCHASE_PROFILE, PURCHASE_RAIL } from '../../packages/dacs-client/src/purchases.mjs';
import { purchaseApprovalChallengeText } from '../../packages/dacs-client/src/host/purchase-challenges.mjs';
import { verifyEmbeddedEd25519 } from '../../packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs';
import { OWN_NETWORK_NOTICE, PAGE_NETWORK, PAGE_NETWORK_FORMAT, validatePageNetwork, validatePageNetworkEndpoint } from '../../packages/dacs-client/src/public/ingress/network.mjs';
import * as publicCheck from '../../packages/dacs-client/src/public/ingress/check.mjs';
import * as publicIntent from '../../packages/dacs-client/src/public/portal-intent/intent.mjs';
import { assertPageFolderMatchesRig, checkPackedPageNetwork, readPageNetworkFromSource, writeOwnPageFolder } from '../../scripts/own-page-network.mjs';
import { fakeNode } from './fake-node.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PUBLIC_DIR = join(REPO_ROOT, 'packages/dacs-client/src');
const MAKE_PAGE_CLI = join(REPO_ROOT, 'scripts/rig/make-page.mjs');
const LISTING = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/dacs-client/test/fixtures/live-directory-market-report.json'), 'utf8')).storageProgram.data;
const NOW = LISTING.validity.notBefore + 3_600_000;
const WALLET = `0x${'ab'.repeat(32)}`;
const ORIGIN = 'https://portal.example';
const PURPOSE = 'approve-purchase';
const NETWORK = 'demos-testnet';
const OWN_HASH = sha256Hex('TEST-own-profile');
const OWN_CHAIN = sha256Hex('TEST-own-chain');
const encode = text => new TextEncoder().encode(text);
const iso = ms => new Date(ms).toISOString();

function tempDir(t, prefix = 'dacs-ownpage-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function linkModules(dir) {
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'));
}

function makePurchase(chainIdentity, twoSided = false) {
  const claim = LISTING.seller.identity.presentedBy;
  const { amount } = LISTING.pricing.price;
  const terms = {
    profile: PURCHASE_PROFILE, network: NETWORK, rail: PURCHASE_RAIL,
    domain: { network: NETWORK, chainIdentity, rail: PURCHASE_RAIL, mode: 'public-chain-read' },
    buyer: { accountId: 'acct_example', wallet: WALLET },
    seller: { claim, payee: `0x${claim.slice(-64)}` },
    listing: { listingId: LISTING.listingId, version: LISTING.listingVersion, contentHash: contentHash(LISTING), anchor: { locator: 'one' } },
    price: { amount, amountOs: baseUnits(amount, 9) },
    protocol: { profile: publicIntent.OFFLINE_PROFILE, jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      transportBinding: { source: publicIntent.DEVNET_SOURCE, chainIdentity, network: NETWORK }, ...(twoSided && { partyCheck: 'two-sided' }) },
  };
  const termsHash = sha256Hex(canonicalize(terms));
  const binding = approvalBinding({
    terms, id: 'pur_example', termsHash, accountId: terms.buyer.accountId,
    state: { protocol: { agreement: { hash: '1'.repeat(64) }, commitment: { contentHash: '2'.repeat(64), signer: claim } } },
  });
  const text = purchaseApprovalChallengeText({
    origin: ORIGIN, purpose: PURPOSE, address: WALLET, binding, nonce: 'TEST-example',
    issuedAt: iso(NOW), expiresAt: iso(NOW + 300_000),
  });
  const buyer = `did:demos:agent:${WALLET.slice(2)}`;
  const identityBundle = {
    bundleVersion: '1', presentedBy: buyer, presentedAt: NOW,
    sessionNonce: sha256Hex(`dacs-chatgpt-plugin:pur_example:${terms.protocol.jobId}:${buyer}:${NOW}`),
    claims: [{ ref: buyer }],
  };
  return {
    terms,
    prompt: { message: encode(text), listing: encode(JSON.stringify(LISTING)), terms: encode(JSON.stringify(terms)) },
    startInput: {
      view: { id: 'pur_example', terms, termsHash, expiresAt: iso(NOW + 600_000) },
      start: { intent: { id: 'TEST-start-record-01', expiresAt: iso(NOW + 600_000) }, listing: LISTING, identity: { bundle: identityBundle }, agreement: { generatedAt: NOW }, wallet: { plannedNonce: 1 } },
      wallet: WALLET, now: NOW, verify: verifyEmbeddedEd25519,
    },
    own: { origin: ORIGIN, wallet: WALLET, purpose: PURPOSE, now: () => NOW, verify: verifyEmbeddedEd25519 },
  };
}

function fakeRig(overrides = {}) {
  return {
    hash: OWN_HASH,
    chain: { chainId: 7, genesisHash: OWN_CHAIN },
    rpcOrigins: ['http://127.0.0.1:53550'],
    ...overrides,
  };
}

async function importPage(pageDir, tag) {
  linkModules(pageDir);
  const net = await import(`${pathToFileURL(join(pageDir, 'public/ingress/network.mjs')).href}?v=${tag}`);
  const check = await import(`${pathToFileURL(join(pageDir, 'public/ingress/check.mjs')).href}?v=${tag}`);
  const intent = await import(`${pathToFileURL(join(pageDir, 'public/portal-intent/intent.mjs')).href}?v=${tag}`);
  return { net, check, intent };
}

test('single network record file is re-exported by check.mjs and checked strictly in packed files', async () => {
  assert.equal(publicCheck.PAGE_NETWORK, PAGE_NETWORK);
  assert.ok(Object.isFrozen(PAGE_NETWORK));
  assert.deepEqual(PAGE_NETWORK, {
    format: PAGE_NETWORK_FORMAT, name: NETWORK, chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, profileHash: 'public', nodeEndpoint: null,
  });
  const files = ['public/ingress/network.mjs', 'public/ingress/check.mjs', 'public/portal-intent/intent.mjs', 'util/deep-freeze.mjs', 'util/clock-skew.mjs'];
  const readRepo = path => readFileSync(join(PUBLIC_DIR, path), 'utf8');
  assert.deepEqual(await checkPackedPageNetwork(files, readRepo), PAGE_NETWORK);
  await assert.rejects(checkPackedPageNetwork(['public/ingress/check.mjs'], readRepo), /page_network_count: expected 1, found 0/);
  await assert.rejects(checkPackedPageNetwork([...files, 'copy/network.mjs'], p => readRepo(p === 'copy/network.mjs' ? 'public/ingress/network.mjs' : p)), /page_network_count: expected 1, found 2/);
  const other = readRepo('public/ingress/network.mjs').replace(/export const PAGE_NETWORK = validatePageNetwork\([\s\S]*?\);/, `export const PAGE_NETWORK = validatePageNetwork(${JSON.stringify({ chainIdentity: OWN_CHAIN, format: PAGE_NETWORK_FORMAT, name: NETWORK, nodeEndpoint: 'http://127.0.0.1:53550/', profileHash: OWN_HASH })});`);
  await assert.rejects(checkPackedPageNetwork(files, p => p === 'public/ingress/network.mjs' ? other : readRepo(p)), /page_network_not_public/);
  const tampered = readRepo('public/ingress/network.mjs').replace('nodeEndpoint: null', "nodeEndpoint: 'https://example.invalid/'");
  await assert.rejects(checkPackedPageNetwork(files, p => p === 'public/ingress/network.mjs' ? tampered : readRepo(p)), /page_network_invalid/);
  const probeA = readRepo('public/ingress/network.mjs').replace(/^import .*$/m, `const TP1_APPROVED_CHAIN_IDENTITY = '${OWN_CHAIN}';`);
  assert.notEqual(probeA, readRepo('public/ingress/network.mjs'));
  await assert.rejects(checkPackedPageNetwork(files, p => p === 'public/ingress/network.mjs' ? probeA : readRepo(p)), /page_network_invalid/);
  const probeB = readRepo('public/ingress/network.mjs').replace('return Object.freeze({ format, name, chainIdentity, profileHash, nodeEndpoint });', `return Object.freeze({ format, name, chainIdentity: '${sha256Hex('TEST-probe-b')}', profileHash, nodeEndpoint: 'http://127.0.0.1:1/' });`);
  assert.notEqual(probeB, readRepo('public/ingress/network.mjs'));
  await assert.rejects(checkPackedPageNetwork(files, p => p === 'public/ingress/network.mjs' ? probeB : readRepo(p)), /page_network_invalid/);
  await assert.rejects(checkPackedPageNetwork(files, p => p === 'public/ingress/network.mjs' ? `${readRepo(p)}\n// extra\n` : readRepo(p)), /page_network_invalid/);
  await assert.rejects(checkPackedPageNetwork(files, p => p === 'public/ingress/network.mjs' ? `// top\n${readRepo(p)}` : readRepo(p)), /page_network_invalid/);
});

test('endpoint rule and public/chain consistency are enforced', async t => {
  for (const ok of ['http://127.0.0.1:53550/', 'http://[::1]:53550/', 'http://localhost:53550/', 'https://node.example/']) {
    assert.equal(validatePageNetworkEndpoint(ok, OWN_HASH), true, ok);
  }
  for (const bad of ['http://10.0.0.1:53550/', 'http://192.168.1.1:53550/', 'http://127.0.0.2:53550/', 'http://0.0.0.0:53550/',
    'http://localhost.example/', 'http://[::ffff:127.0.0.1]:53550/', 'http://127.1:53550/', 'http://user@127.0.0.1:53550/',
    'http://127.0.0.1:53550/rpc', 'http://127.0.0.1:53550/?a=1', 'http://127.0.0.1:53550/#h']) {
    assert.equal(validatePageNetworkEndpoint(bad, OWN_HASH), false, bad);
  }
  for (const pubHttp of ['http://127.0.0.1:53550/', 'http://[::1]:53550/', 'http://localhost:53550/', 'http://node.example/']) {
    assert.equal(validatePageNetworkEndpoint(pubHttp, 'public'), false, pubHttp);
    assert.equal(validatePageNetworkEndpoint(pubHttp, undefined), false, `missing:${pubHttp}`);
    assert.equal(validatePageNetworkEndpoint(pubHttp, ''), false, `empty:${pubHttp}`);
    assert.equal(validatePageNetworkEndpoint(pubHttp, 'not-a-hash'), false, `short:${pubHttp}`);
    assert.equal(validatePageNetworkEndpoint(pubHttp, OWN_HASH.toUpperCase()), false, `upper:${pubHttp}`);
  }
  assert.equal(validatePageNetworkEndpoint('https://node.example/', 'public'), true);
  assert.equal(validatePageNetwork({ format: PAGE_NETWORK_FORMAT, name: NETWORK, chainIdentity: OWN_CHAIN, profileHash: 'public', nodeEndpoint: null }), null);
  assert.equal(validatePageNetwork({ format: PAGE_NETWORK_FORMAT, name: NETWORK, chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, profileHash: OWN_HASH, nodeEndpoint: 'https://node.example/' }), null);
  assert.equal(validatePageNetwork({ format: PAGE_NETWORK_FORMAT, name: NETWORK, chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, profileHash: 'public', nodeEndpoint: 'http://127.0.0.1:53550/' }), null);
  const badDir = tempDir(t, 'dacs-bad-page-');
  cpSync(join(PUBLIC_DIR, 'public'), join(badDir, 'public'), { recursive: true });
  cpSync(join(PUBLIC_DIR, 'util'), join(badDir, 'util'), { recursive: true });
  writeFileSync(join(badDir, 'public/ingress/network.mjs'), `export const PAGE_NETWORK_FORMAT = '${PAGE_NETWORK_FORMAT}';\nexport const OWN_NETWORK_NOTICE = '${OWN_NETWORK_NOTICE}';\nexport function validatePageNetwork() { return null; }\nexport const PAGE_NETWORK = Object.freeze({ format: '${PAGE_NETWORK_FORMAT}', name: '${NETWORK}', chainIdentity: '${OWN_CHAIN}', profileHash: 'public', nodeEndpoint: null });\n`);
  const badPage = await importPage(badDir, 'bad-consistency');
  const p = makePurchase(OWN_CHAIN);
  const checked = await badPage.check.checkPrompt(p.prompt, p.own);
  assert.equal(checked.ok, false);
  assert.equal(checked.error.code, 'PROMPT-NETWORK');
  await assert.rejects(badPage.intent.buildIntent(p.startInput), { name: 'IntentMismatch', field: 'network' });
});

test('writer creates separate own-network folder, refuses denied chains even if reader allows, refuses overwrite, and killed writer leaves no finished folder', async t => {
  const node = await fakeNode(t);
  const base = tempDir(t, 'dacs-write-');
  const outDir = join(base, 'own-page');
  const res = spawnSync(process.execPath, [MAKE_PAGE_CLI, '--network-profile', node.options.out, '--out', outDir], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /WARNING own-network page written/);
  const rig = loadRigProfile(node.options.out);
  assert.deepEqual(assertPageFolderMatchesRig({ pageDir: outDir, rig }), {
    format: PAGE_NETWORK_FORMAT, name: NETWORK, chainIdentity: rig.chain.genesisHash, profileHash: rig.hash, nodeEndpoint: `${node.options.rpc}/`,
  });
  await assert.rejects(checkPackedPageNetwork(
    ['public/ingress/network.mjs', 'public/ingress/check.mjs', 'public/portal-intent/intent.mjs', 'util/deep-freeze.mjs', 'util/clock-skew.mjs'],
    p => readFileSync(join(outDir, p), 'utf8'),
  ), /page_network_not_public/);
  const refusedChains = [TP1_APPROVED_CHAIN_IDENTITY, ...TP1_REFUSED_CHAIN_IDENTITIES, ...TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES];
  for (const [i, chain] of refusedChains.entries()) {
    const dest = join(base, `refused-${i}`);
    await assert.rejects(writeOwnPageFolder({
      file: '/TEST/ignored.json', outDir: dest,
      loadProfile: () => fakeRig({ chain: { chainId: 7, genesisHash: chain } }),
    }), /own_page_chain_refused/);
    assert.equal(existsSync(dest), false);
  }
  const pubNameDest = join(base, 'refused-name');
  await assert.rejects(writeOwnPageFolder({
    file: '/TEST/ignored.json', outDir: pubNameDest,
    loadProfile: () => fakeRig({ chain: { chainId: 'mainnet', genesisHash: OWN_CHAIN } }),
  }), /own_page_chain_refused/);
  assert.equal(existsSync(pubNameDest), false);
  const nonLoopbackDest = join(base, 'refused-http');
  await assert.rejects(writeOwnPageFolder({
    file: '/TEST/ignored.json', outDir: nonLoopbackDest,
    loadProfile: () => fakeRig({ rpcOrigins: ['http://10.0.0.1:53550'] }),
  }), /own_page_record_invalid/);
  assert.equal(existsSync(nonLoopbackDest), false);
  assert.deepEqual(readdirSync(base).filter(n => n.startsWith('.own-page-tmp-')), []);
  const sentinel = join(outDir, 'existing.txt');
  writeFileSync(sentinel, 'TEST-keep');
  await assert.rejects(writeOwnPageFolder({ file: node.options.out, outDir }), /own_page_exists/);
  assert.equal(readFileSync(sentinel, 'utf8'), 'TEST-keep');
  const killBase = tempDir(t, 'dacs-kill-');
  const fifoSrc = join(killBase, 'src');
  mkdirSync(join(fifoSrc, 'public/ingress'), { recursive: true });
  mkdirSync(join(fifoSrc, 'public/portal-intent'), { recursive: true });
  mkdirSync(join(fifoSrc, 'util'), { recursive: true });
  writeFileSync(join(fifoSrc, 'public/ingress/network.mjs'), readFileSync(join(PUBLIC_DIR, 'public/ingress/network.mjs')));
  execFileSync('mkfifo', [join(fifoSrc, 'public/ingress/check.mjs')]);
  writeFileSync(join(fifoSrc, 'public/portal-intent/intent.mjs'), 'export {};\n');
  writeFileSync(join(fifoSrc, 'util/deep-freeze.mjs'), 'export const deepFreeze = v => v;\n');
  const killOut = join(killBase, 'killed-page');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { writeOwnPageFolder } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'scripts/own-page-network.mjs')).href)};
    await writeOwnPageFolder({ file: '/TEST/ignored', outDir: ${JSON.stringify(killOut)}, pageSourceDir: ${JSON.stringify(fifoSrc)}, loadProfile: () => (${JSON.stringify(fakeRig())}) });
  `]);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !readdirSync(killBase).some(n => n.startsWith('.own-page-tmp-'))) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.ok(readdirSync(killBase).some(n => n.startsWith('.own-page-tmp-')), 'staging dir appeared');
  child.kill('SIGKILL');
  await new Promise(r => child.once('exit', r));
  assert.equal(existsSync(killOut), false);
});

test('server-start comparison detects changed endpoint, hash, chain, missing, unreadable, symlink, duplicate keys, and is unwired', async t => {
  const node = await fakeNode(t);
  const rig = loadRigProfile(node.options.out);
  const base = tempDir(t, 'dacs-match-');
  const pageDir = join(base, 'page');
  await writeOwnPageFolder({ file: node.options.out, outDir: pageDir });
  assert.ok(assertPageFolderMatchesRig({ pageDir, rig }));
  const recPath = join(pageDir, 'public/ingress/network.mjs');
  const original = readFileSync(recPath, 'utf8');
  const otherEndpoint = original.replace(`${node.options.rpc}/`, 'http://127.0.0.1:1/');
  writeFileSync(recPath, otherEndpoint);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_mismatch/);
  const otherHash = original.replace(rig.hash, sha256Hex('TEST-other-profile'));
  writeFileSync(recPath, otherHash);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_mismatch/);
  writeFileSync(recPath, original.replace(rig.chain.genesisHash, sha256Hex('TEST-other-chain')));
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_mismatch/);
  writeFileSync(recPath, original);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig: { ...rig, hash: sha256Hex('TEST-second-file') } }), /own_page_mismatch/);
  const dup = original.replace(`"profileHash":"${rig.hash}"`, `"profileHash":"${sha256Hex('TEST-dup')}","profileHash":"${rig.hash}"`);
  writeFileSync(recPath, dup);
  assert.equal(readPageNetworkFromSource(dup), null);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_record_invalid/);
  const probeAOwn = original.replace(/^import .*$/m, `const TP1_APPROVED_CHAIN_IDENTITY = '${OWN_CHAIN}';`);
  assert.notEqual(probeAOwn, original);
  writeFileSync(recPath, probeAOwn);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_record_invalid/);
  const probeBOwn = original.replace('return Object.freeze({ format, name, chainIdentity, profileHash, nodeEndpoint });', `return Object.freeze({ format, name, chainIdentity: '${sha256Hex('TEST-probe-b')}', profileHash, nodeEndpoint: 'http://127.0.0.1:1/' });`);
  assert.notEqual(probeBOwn, original);
  writeFileSync(recPath, probeBOwn);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_record_invalid/);
  writeFileSync(recPath, `${original}\n// extra\n`);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_record_invalid/);
  writeFileSync(recPath, `// top\n${original}`);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_record_invalid/);
  writeFileSync(recPath, original);
  for (const rel of ['public/ingress/check.mjs', 'public/portal-intent/intent.mjs', 'util/deep-freeze.mjs', 'util/clock-skew.mjs']) {
    const filePath = join(pageDir, rel);
    const saved = readFileSync(filePath);
    const altered = Buffer.from(saved);
    altered[0] ^= 0x01;
    writeFileSync(filePath, altered);
    assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_mismatch/, rel);
    rmSync(filePath);
    assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_missing/, rel);
    writeFileSync(filePath, saved);
  }
  const dollarDir = join(base, 'dollar-page');
  const dollarRig = fakeRig({ rpcOrigins: ['https://a$&b.example'] });
  await writeOwnPageFolder({ file: '/TEST/ignored.json', outDir: dollarDir, loadProfile: () => dollarRig });
  assert.equal(assertPageFolderMatchesRig({ pageDir: dollarDir, rig: dollarRig }).nodeEndpoint, 'https://a$&b.example/');
  assert.ok(readFileSync(join(dollarDir, 'public/ingress/network.mjs'), 'utf8').includes('"nodeEndpoint":"https://a$&b.example/"'));
  rmSync(recPath);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_missing/);
  const target = join(base, 'outside.mjs');
  writeFileSync(target, original);
  symlinkSync(target, recPath);
  assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_unreadable/);
  rmSync(recPath);
  writeFileSync(recPath, original);
  if (process.getuid?.() !== 0) {
    chmodSync(recPath, 0o000);
    t.after(() => { try { chmodSync(recPath, 0o600); } catch { /* ignore */ } });
    assert.throws(() => assertPageFolderMatchesRig({ pageDir, rig }), /own_page_unreadable/);
  }
  const grep = spawnSync('git', ['-C', REPO_ROOT, 'grep', '-n', 'own-page-network\\|assertPageFolderMatchesRig', 'src/', 'packages/dacs-client/src/', 'packages/dacs-seller/src/'], { encoding: 'utf8' });
  assert.equal(grep.stdout, '', grep.stdout);
});

test('same purchase passes only on its own page, notice appears on own page only, and nothing else selects network', async t => {
  const node = await fakeNode(t);
  const pageDir = join(tempDir(t, 'dacs-pair-'), 'own-page');
  await writeOwnPageFolder({ file: node.options.out, outDir: pageDir });
  const ownPage = await importPage(pageDir, 'pair');
  const pubPurchase = makePurchase(TP1_APPROVED_CHAIN_IDENTITY);
  const ownPurchase = makePurchase(node.chain.genesisHash);
  // The public page holds a two-sided purchase to its own network. An ordinary one names its own chain there, as in Phase 0.
  const ownStart = makePurchase(node.chain.genesisHash, true).startInput;

  const pubOk = await publicCheck.checkPrompt(pubPurchase.prompt, pubPurchase.own);
  assert.equal(pubOk.ok, true);
  assert.equal(Object.hasOwn(pubOk.value, 'notice'), false);
  assert.equal(pubOk.value.text, new TextDecoder().decode(pubPurchase.prompt.message));
  const ownOnPub = await publicCheck.checkPrompt(ownPurchase.prompt, ownPurchase.own);
  assert.equal(ownOnPub.ok, false);
  assert.equal(ownOnPub.error.code, 'PROMPT-NETWORK');
  assert.equal(ownOnPub.field, 'network-identity');

  const ownOk = await ownPage.check.checkPrompt(ownPurchase.prompt, ownPurchase.own);
  assert.equal(ownOk.ok, true);
  assert.equal(ownOk.value.notice, OWN_NETWORK_NOTICE);
  const pubOnOwn = await ownPage.check.checkPrompt(pubPurchase.prompt, pubPurchase.own);
  assert.equal(pubOnOwn.ok, false);
  assert.equal(pubOnOwn.error.code, 'PROMPT-NETWORK');
  assert.equal(pubOnOwn.field, 'network-identity');

  const pubIntent = await publicIntent.buildIntent(pubPurchase.startInput);
  const pubDialog = publicIntent.describeIntent(pubIntent);
  assert.equal(pubDialog.includes(OWN_NETWORK_NOTICE), false);
  await assert.rejects(publicIntent.buildIntent(ownStart), { name: 'IntentMismatch', field: 'network' });
  assert.equal((await publicIntent.buildIntent(ownPurchase.startInput)).network.chainIdentity, node.chain.genesisHash);
  const ownIntent = await ownPage.intent.buildIntent(ownPurchase.startInput);
  const ownDialog = ownPage.intent.describeIntent(ownIntent);
  assert.equal(ownDialog.split('\n')[0], OWN_NETWORK_NOTICE);
  const rangeSample = base => ({
    ...base,
    agreement: { range: { centre: '2.0', lower: '1.8', upper: '2.2' }, deliverable: base.draft.value.terms.deliverable },
    offerEnd: NOW + 60_000, talkEnd: NOW + 120_000, sessionEnd: NOW + 180_000, steps: ['identity'],
  });
  assert.equal(publicIntent.describeIntent(rangeSample(pubIntent)).includes(OWN_NETWORK_NOTICE), false);
  assert.equal(ownPage.intent.describeIntent(rangeSample(ownIntent)).split('\n')[0], OWN_NETWORK_NOTICE);
  await assert.rejects(ownPage.intent.buildIntent(pubPurchase.startInput), { name: 'IntentMismatch', field: 'network' });

  // Address parameter does not choose the network.
  const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(`https://portal.example/?network=own&chainIdentity=${node.chain.genesisHash}`) });
  try {
    assert.equal((await publicCheck.checkPrompt(ownPurchase.prompt, ownPurchase.own)).ok, false);
    await assert.rejects(publicIntent.buildIntent(ownStart), { field: 'network' });
  } finally {
    if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
    else delete globalThis.location;
  }
  // Message does not choose the network.
  assert.equal((await publicCheck.checkPrompt({ ...pubPurchase.prompt, message: ownPurchase.prompt.message }, pubPurchase.own)).ok, false);
  // Purchase term does not choose the network.
  assert.equal((await publicCheck.checkPrompt({ ...pubPurchase.prompt, terms: ownPurchase.prompt.terms }, pubPurchase.own)).ok, false);
  await assert.rejects(publicIntent.buildIntent({ ...pubPurchase.startInput, view: ownStart.view }), { field: 'network' });
  // Saved value does not choose the network.
  const prevStore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => node.chain.genesisHash } });
  try {
    assert.equal((await publicCheck.checkPrompt(ownPurchase.prompt, ownPurchase.own)).ok, false);
    await assert.rejects(publicIntent.buildIntent(ownStart), { field: 'network' });
  } finally {
    if (prevStore) Object.defineProperty(globalThis, 'localStorage', prevStore);
    else delete globalThis.localStorage;
  }
  // Server answer does not choose the network.
  const serverPick = { ...pubPurchase.startInput, start: { ...pubPurchase.startInput.start, network: NETWORK, chainIdentity: node.chain.genesisHash, pageNetwork: ownPage.net.PAGE_NETWORK } };
  assert.equal((await publicIntent.buildIntent(serverPick)).network.chainIdentity, TP1_APPROVED_CHAIN_IDENTITY);
  await assert.rejects(publicIntent.buildIntent({ ...ownStart, start: serverPick.start }), { field: 'network' });
});
