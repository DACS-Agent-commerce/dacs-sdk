import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { baseUnits, canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { capture, MAX_INPUT_BYTES, PHASE1_PROFILE_REVISION, signingBytes } from '@kynesyslabs/dacs/ingress/v1';
import { actors, examples, manifest } from '../../../test/ingress/cases/v2/stand-in.mjs';
import {
  checkResultRows, exampleHash, PHASE1_OFF_SIGNING_CASES, resultRun, RESULT_FILE_VERSION, writeResultFile,
} from '../../../test/ingress/result-rows.mjs';
import { approvalBinding, PURCHASE_PROFILE, PURCHASE_RAIL } from '../src/purchases.mjs';
import { purchaseApprovalChallengeText } from '../src/host/purchase-challenges.mjs';
import { createSdkWalletSession, verifyEmbeddedEd25519 } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { approvePrompt, checkListing, checkPrompt, PAGE_NETWORK } from '../src/public/ingress/check.mjs';
import {
  agreementMessage, buildIntent, checkAgreementCreate, describeIntent, DEVNET_CREATE_KIND, DEVNET_SOURCE,
  FIXTURE_PROFILE, IntentMismatch, OFFLINE_PROFILE,
} from '../src/public/portal-intent/intent.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const listing = read('./fixtures/live-directory-market-report.json').storageProgram.data;
const kit = read('../../../test/substrate/fixtures/demos-node-replies/transactions/kit-listing.json').reads.storageProgram;
const now = listing.validity.notBefore + 3_600_000;
const chainIdentity = 'd59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc';
const network = 'demos-testnet';
const wallet = `0x${'ab'.repeat(32)}`;
const own = { origin: 'https://portal.example', wallet, purpose: 'approve-purchase', now: () => now, verify: verifyEmbeddedEd25519 };
const iso = ms => new Date(ms).toISOString();
const encode = text => new TextEncoder().encode(text);
const json = value => encode(JSON.stringify(value));
const digest = text => createHash('sha256').update(text).digest('hex');
const sources = {
  origin: 'page', purpose: 'page', address: 'page', account: 'host', amount: 'seller', 'amount-os': 'seller',
  commitment: 'host', 'dacs-agreement': 'host', 'dacs-commitment': 'host', 'dacs-commitment-signer': 'seller',
  'dacs-job': 'host', listing: 'seller', 'listing-hash': 'seller', network: 'page', 'network-identity': 'page',
  operation: 'host', payee: 'seller', rail: 'page', seller: 'seller', 'terms-hash': 'host', nonce: 'host',
  'issued-at': 'page', 'expires-at': 'page',
};
const unchecked = ['dacs-agreement', 'dacs-commitment', 'nonce'];

function termsFor(item = listing, withJob = true) {
  const claim = item.seller.identity.presentedBy;
  const { amount } = item.pricing.price;
  return {
    profile: PURCHASE_PROFILE, network, rail: PURCHASE_RAIL,
    domain: { network, chainIdentity, rail: PURCHASE_RAIL, mode: 'public-chain-read' },
    buyer: { accountId: 'acct_example', wallet }, seller: { claim, payee: `0x${claim.slice(-64)}` },
    listing: { listingId: item.listingId, version: item.listingVersion, contentHash: contentHash(item), anchor: { locator: 'one' } },
    price: { amount, amountOs: baseUnits(amount, 9) },
    ...(withJob ? { protocol: { profile: OFFLINE_PROFILE, jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      transportBinding: { source: DEVNET_SOURCE, chainIdentity, network } } } : {}),
  };
}

function prompt({ item = listing, terms = termsFor(item), shown = terms, origin = own.origin,
  id = 'pur_example', issued = now, end = issued + 300_000, termsHash = sha256Hex(canonicalize(terms)) } = {}) {
  const binding = approvalBinding({
    terms: shown, id, termsHash, accountId: shown.buyer.accountId,
    state: { protocol: { agreement: { hash: '1'.repeat(64) }, commitment: { contentHash: '2'.repeat(64), signer: shown.seller.claim } } },
  });
  const text = purchaseApprovalChallengeText({
    origin, purpose: own.purpose, address: shown.buyer.wallet, binding, nonce: 'example',
    issuedAt: iso(issued), expiresAt: iso(end),
  });
  return { message: encode(text), listing: json(item), terms: json(terms) };
}

const textOf = parts => new TextDecoder().decode(parts.message);
function change(parts, name, value) {
  const text = textOf(parts).split('\n').map((line, i) => {
    if (i === 0 && name === 'requester') return value;
    return line.startsWith(`${name}: `) ? `${name}: ${value}` : line;
  }).join('\n');
  return { ...parts, message: encode(text) };
}
function set(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((p, k) => p[k], obj)[last] = value;
  return obj;
}
function accepted(answer, context = '') {
  assert.equal(answer.ok, true, `${context} ${answer.error?.code ?? ''} ${answer.field ?? ''}`);
  assert.ok(Object.isFrozen(answer) && Object.isFrozen(answer.value));
  return answer.value;
}
function refused(answer, code, field, context = '') {
  assert.equal(answer.ok, false, `${context} expected ${code} ${field ?? ''}`);
  assert.deepEqual(answer.error, { code, cause: 'invalid', effect: 'none', next: 'stop' }, context);
  assert.equal(answer.field, field, context);
  assert.ok(Object.isFrozen(answer) && Object.isFrozen(answer.error));
  assert.match(answer.words, /^This text was not signed: /);
}

test("accepts today's approval text and shows each line with its source", async () => {
  assert.deepEqual(PAGE_NETWORK, { format: 'dacs-page-network/v1', name: network, chainIdentity, profileHash: 'public', nodeEndpoint: null });
  assert.ok(Object.isFrozen(PAGE_NETWORK));
  for (const [withJob, origin] of [[true, own.origin], [false, own.origin], [true, 'https://dacs-app.example'], [true, 'https://portal.example:8443']]) {
    const parts = prompt({ terms: termsFor(listing, withJob), origin });
    const answer = accepted(await checkPrompt(parts, { ...own, origin }), origin);
    const text = textOf(parts);
    assert.equal(answer.text, text);
    assert.equal(answer.hash, digest(parts.message));
    assert.equal(answer.expiresAt, now + 300_000);
    assert.deepEqual(answer.listing, listing);
    assert.ok(Object.isFrozen(answer.listing.pricing.price) && Object.isFrozen(answer.lines) && answer.lines.every(Object.isFrozen));
    assert.deepEqual(answer.lines.map(({ name, from }) => [name, from]), Object.entries(sources).filter(([k]) => withJob || !k.startsWith('dacs-')));
    assert.equal([...text.split('\n').slice(0, 4), ...answer.lines.map(({ name, value }) => `${name}: ${value}`)].join('\n'), text);
  }
  assert.equal(contentHash(listing), '253effa4a8b532d53401e1bfa7c678901551a73fbf596fdabcafcb1bee5250f3');
});

const marker = 'changed-by-site';
function changes() {
  const parts = prompt();
  const fields = { requester: 'ORIGIN', origin: 'ORIGIN', purpose: 'ORIGIN', address: 'WALLET',
    network: 'NETWORK', 'network-identity': 'NETWORK', rail: 'NETWORK', 'issued-at': 'TIME', 'expires-at': 'TIME' };
  return ['requester', ...Object.keys(sources)].map(name => {
    const value = name === 'issued-at' ? iso(now + 300_001) : name === 'expires-at' ? iso(now - 1) : marker;
    const kind = fields[name] ?? (sources[name] === 'seller' ? 'LISTING' : 'TERMS');
    const base = name === 'issued-at' ? prompt({ end: now + 600_000 }) : parts;
    return { name, value, parts: change(base, name, value), code: `PROMPT-${kind}`, field: name === 'operation' ? 'commitment' : name };
  });
}

test('refuses every changed line it can check and names it', async () => {
  const allowed = [];
  for (const { name, parts, code, field } of changes()) {
    const answer = await checkPrompt(parts, own);
    if (answer.ok) allowed.push(name);
    else refused(answer, code, field, name);
  }
  assert.deepEqual(allowed, unchecked);
});

const changedTerms = [
  ['buyer.wallet', `0x${'cd'.repeat(32)}`, 'address', 'WALLET'],
  ['price.amount', '35', 'amount'], ['price.amountOs', '35000000000', 'amount-os'],
  ['listing.listingId', 'different', 'listing'], ['listing.version', 2, 'listing'],
  ['listing.contentHash', '0'.repeat(64), 'listing-hash'], ['network', 'different', 'network', 'NETWORK'],
  ['domain.chainIdentity', '3'.repeat(64), 'network-identity', 'NETWORK'],
  ['seller.payee', wallet, 'payee'], ['rail', 'different', 'rail', 'NETWORK'],
  ['seller.claim', kit.data.seller.identity.presentedBy, 'seller'],
];

test('refuses a host that rebuilds the whole text around one changed term', async () => {
  for (const [key, value, field, code = 'LISTING'] of [...changedTerms,
    ['profile', 'different', 'profile', 'PROFILE'], ['domain.mode', 'different', 'commitment', 'TERMS']]) {
    const terms = set(termsFor(listing, field !== 'seller'), key, value);
    let parts = prompt({ terms });
    if (field === 'network-identity') parts = change(prompt({ terms, shown: termsFor() }), field, `genesis ${value}`);
    refused(await checkPrompt(parts, own), `PROMPT-${code}`, field, key);
  }
  const seller = set(termsFor(), 'seller.claim', kit.data.seller.identity.presentedBy);
  refused(await checkPrompt(prompt({ terms: seller }), own), 'PROMPT-LISTING', 'dacs-commitment-signer');
  for (const key of ['buyer.accountId', 'protocol.jobId', 'approvalEnd', 'listing.anchor.locator']) {
    accepted(await checkPrompt(prompt({ terms: set(termsFor(), key, marker) }), own), key);
  }
  accepted(await checkPrompt(prompt({ terms: set(termsFor(), 'domain.mode', marker), shown: termsFor() }), own));
  accepted(await checkPrompt(prompt({ id: 'pur_another' }), own));
});

test('refuses terms that differ from the text in one field', async () => {
  const shown = termsFor();
  for (const [key, value, field] of changedTerms) {
    const parts = prompt({ terms: set(termsFor(), key, value), shown });
    refused(await checkPrompt(parts, own), 'PROMPT-TERMS', field, key);
  }
  const honest = prompt({ shown });
  const terms = set(termsFor(), 'listing.anchor.locator', marker);
  refused(await checkPrompt({ ...honest, terms: json(terms) }, own), 'PROMPT-TERMS', 'terms-hash');
  accepted(await checkPrompt(honest, own));
});

test('refuses a Listing that its seller did not sign', async () => {
  const forged = set(structuredClone(listing), 'pricing.price.amount', '35');
  refused(await checkPrompt(prompt({ item: forged }), own), 'LISTING-SIGNATURE', 'listing');
  const upper = 'did:demos:agent:' + listing.signature.signer.slice(-64).toUpperCase();
  for (const [path, value] of [
    ['signature', undefined], ['signature.value', kit.data.signature.value], ['listingId', 'another'],
    ['signature.signer', kit.data.signature.signer], ['signature.algorithm', 'other'], ['signature.value', listing.signature.value.slice(0, -1) + 'h'],
  ]) {
    const item = set(structuredClone(listing), path, value);
    refused(await checkListing(json(item), own.verify), 'LISTING-SIGNATURE', 'listing', path);
  }
  const changed = set(structuredClone(listing), 'seller.identity.presentedBy', upper);
  changed.signature.signer = upper;
  for (const [item, verify] of [[changed, async () => true], [listing, async () => { throw Error(marker); }],
    [listing, async () => 'yes'], [listing, undefined]]) {
    refused(await checkListing(json(item), verify), 'LISTING-SIGNATURE', 'listing');
  }
  refused(await checkListing(encode('bad'), own.verify), 'INVALID-JSON', 'listing');
  refused(await checkListing(json(null), own.verify), 'SIGNING-RECORD-INVALID', 'listing');
  for (const [path, value] of [['pricing.kind', 'other'], ['pricing.price.currency', 'other'], ['pricing.price.amount', '34.00']]) {
    const item = set(structuredClone(listing), path, value);
    const parts = prompt({ item, terms: termsFor(), shown: termsFor() });
    refused(await checkPrompt(parts, { ...own, verify: async () => true }), 'PROMPT-LISTING', 'listing', path);
  }
  const samePrice = set(termsFor(), 'price', termsFor(kit.data).price);
  refused(await checkPrompt(prompt({ item: kit.data, terms: samePrice }), own), 'PROMPT-LISTING', 'dacs-commitment-signer');
  const other = accepted(await checkPrompt(prompt({ item: kit.data }), own));
  assert.equal(other.lines.find(l => l.name === 'seller').value, kit.data.signature.signer);
});

test('ignores a verdict sent along by the host', async () => {
  const forged = set(structuredClone(listing), 'pricing.price.amount', '35');
  refused(await checkPrompt({ ...prompt({ item: forged }), verified: true, ok: true }, own), 'LISTING-SIGNATURE', 'listing');
  accepted(await checkPrompt({ ...prompt(), ok: false, verified: false }, own));
});

test('refuses text in any other form', async () => {
  const parts = prompt();
  const text = textOf(parts);
  const lines = text.split('\n');
  for (const bad of [
    lines.slice(0, -1), [...lines, 'extra: value'], [...lines, lines.at(-1)], lines.toSpliced(5, 2, lines[6], lines[5]),
    lines.with(4, 'origin: '), lines.toSpliced(11, 1), lines.with(2, marker), lines.with(1, marker), lines.with(3, marker),
    [...lines, ''], lines.with(16, 'unknown: value'), lines.with(5, lines[6]),
  ]) refused(await checkPrompt({ ...parts, message: encode(bad.join('\n')) }, own), 'PROMPT-FORM');
  for (const message of [
    encode('\uFEFF' + text), encode(text.replace('a', 'а')), encode(text + '\u202e'), encode(text.replaceAll('\n', '\r\n')),
    Uint8Array.of(0xff), text, undefined, Object.create(Uint8Array.prototype), new Proxy(parts.message, {}),
    new Uint8ClampedArray(parts.message), new Uint8Array(1_048_577).fill(65),
  ]) refused(await checkPrompt({ ...parts, message }, own), 'PROMPT-UNREADABLE');
  for (const key of ['listing', 'terms']) {
    refused(await checkPrompt({ ...parts, [key]: encode('{"x":1,"x":1}') }, own), 'DUPLICATE-MEMBER', key);
  }
  for (const [terms, field] of [[null, 'address'], [23, 'address'], [set(termsFor(), 'price.amount', ['34']), 'amount'],
    [set(termsFor(), 'seller.payee', {}), 'payee']]) {
    refused(await checkPrompt(prompt({ terms, shown: termsFor() }), own), 'PROMPT-TERMS', field);
  }
});

test('refuses an approval outside its time', async () => {
  for (const [from, until, field] of [
    [-1, 0, 'expires-at'], [-1, 1], [300_000, 400_000], [300_001, 400_000, 'issued-at'],
    [0, 900_000], [0, 900_001, 'expires-at'], [300_000, 1_200_000], [240_000, 180_000, 'expires-at'], [1, 1, 'expires-at'],
  ]) {
    const answer = await checkPrompt(prompt({ issued: now + from, end: now + until }), own);
    if (field) refused(answer, 'PROMPT-TIME', field, `${from} to ${until}`);
    else accepted(answer);
  }
  refused(await checkPrompt(change(prompt(), 'issued-at', iso(now).replace('.000', '')), own), 'PROMPT-TIME', 'issued-at');
  const feb = Date.parse('2026-03-02T00:00:00.000Z');
  const impossible = change(prompt({ issued: feb }), 'expires-at', '2026-02-30T00:05:00.000Z');
  refused(await checkPrompt(impossible, { ...own, now: () => feb }), 'PROMPT-TIME', 'expires-at');
  for (const clock of [() => NaN, () => Infinity, () => { throw Error(marker); }]) {
    const answer = await checkPrompt(prompt(), { ...own, now: clock });
    refused(answer, 'PROMPT-TIME', 'issued-at');
    assert.ok(answer.words.includes('this page cannot confirm that the approval is valid now.'));
  }
});

test('names the first check that fails', async () => {
  let parts = prompt({ terms: set(termsFor(), 'profile', marker) });
  for (const [field, code] of [
    ['profile', 'PROFILE'], ['commitment', 'TERMS'], ['account', 'TERMS'], ['terms-hash', 'TERMS'], ['amount', 'LISTING'],
    ['listing', 'SIGNATURE'], ['expires-at', 'TIME'], ['network', 'NETWORK'], ['address', 'WALLET'], ['origin', 'ORIGIN'],
  ]) {
    if (field === 'listing') parts.listing = json({});
    else if (field !== 'profile') parts = change(parts, field, marker);
    refused(await checkPrompt(parts, own), code === 'SIGNATURE' ? 'LISTING-SIGNATURE' : `PROMPT-${code}`, field);
  }
});

test('the wallet signs only after the checked text was approved', async t => {
  const parts = prompt(), text = textOf(parts);
  for (const [message, decision, after, count, code] of [
    [text, true, now, 1], [text, false, now, 0], [text, 'yes', now, 0],
    [textOf(change(parts, 'origin', marker)), true, now, 0, 'PROMPT-ORIGIN'],
    [textOf(change(parts, 'amount', '1 DEM')), true, now, 0, 'PROMPT-LISTING'],
    [text, true, now + 300_000, 0, 'PROMPT-TIME'], [text + '\ud800', true, now, 0, 'PROMPT-UNREADABLE'],
    [text, true, NaN, 0, 'PROMPT-TIME'], [text, true, -Infinity, 0, 'PROMPT-TIME'],
  ]) {
    const signed = [], shown = [];
    class CountingDemos {
      newMnemonic() { return randomUUID(); }
      async connectWallet() {}
      getAddress() { return wallet; }
      disconnect() {}
      async signMessage(value) { signed.push(value); return { type: 'ed25519', data: '00'.repeat(64) }; }
    }
    const page = { ...own, now: () => shown.length ? after : now };
    const approve = approvePrompt(parts, page, async answer => { shown.push(answer); return decision; });
    const session = createSdkWalletSession({ DemosCtor: CountingDemos, approve });
    await session.create();
    const result = await session.request({ method: 'sign', params: [message] });
    assert.deepEqual(signed, count ? [text] : []);
    assert.equal(result.success, Boolean(count));
    if (!count) assert.equal(result.error.code, 'user_rejected');
    assert.equal(shown.length, code === 'PROMPT-TIME' ? 2 : 1);
    if (code) assert.equal(shown.at(-1).error.code, code);
    if (shown[0].ok) assert.equal(shown[0].value.text, message);
  }
  const shown = [];
  const handle = approvePrompt(parts, own, async answer => { shown.push(answer); return true; });
  assert.equal(await handle({ method: 'sendTransaction', message: text }), false);
  assert.equal(shown.length, 0);
  const encodeSpy = t.mock.method(TextEncoder.prototype, 'encode');
  for (const message of ['x'.repeat(1_048_577), null]) {
    assert.equal(await handle({ method: 'sign', message }), false);
    assert.equal(shown.length, 1);
    refused(shown.pop(), 'PROMPT-UNREADABLE');
  }
  assert.equal(encodeSpy.mock.callCount(), 0);
});

test('a refusal repeats nothing the host sent', async () => {
  for (const { name, value, parts, code, field } of changes()) {
    if (unchecked.includes(name)) continue;
    const answer = await checkPrompt(parts, own);
    refused(answer, code, field, name);
    assert.ok(!JSON.stringify(answer).includes(value), name);
  }
});

function startFor(item = listing, terms = termsFor(item)) {
  const id = 'pur_example', expiresAt = iso(now + 600_000);
  const presentedBy = `did:demos:agent:${wallet.slice(2)}`;
  const sessionNonce = digest(`dacs-chatgpt-plugin:${id}:${terms.protocol.jobId}:${presentedBy}:${now}`);
  const bundle = { bundleVersion: '1', presentedBy, presentedAt: now, sessionNonce, claims: [{ ref: presentedBy }] };
  return {
    wallet, now, verify: own.verify, view: { id, expiresAt, terms, termsHash: digest(canonicalize(terms)) },
    start: { intent: { id: 'example-record-id', expiresAt }, listing: item,
      identity: { bundle }, agreement: { generatedAt: now }, wallet: { plannedNonce: 1 } },
  };
}

function mismatch(field) {
  return error => {
    assert.ok(error instanceof IntentMismatch);
    assert.equal(error.field, field);
    assert.match(error.message, /^Nothing was signed: /);
    assert.ok(!error.message.includes(marker));
    return true;
  };
}

const twoSidedTerms = () => set(termsFor(), 'protocol.partyCheck', 'two-sided');
function simulatedTerms(terms = termsFor()) {
  terms.domain.mode = 'simulated-fixture';
  terms.protocol.profile = FIXTURE_PROFILE;
  delete terms.protocol.transportBinding;
  return terms;
}

test('a two-sided purchase start accepts only the network, profile and seller signature it can check', async t => {
  const names = ['network', 'domain.network', 'protocol.transportBinding.network'];
  const chains = ['domain.chainIdentity', 'protocol.transportBinding.chainIdentity'];
  for (const paths of [names, chains, ...[...names, ...chains, 'rail', 'domain.rail'].map(key => [key])]) {
    const terms = twoSidedTerms();
    for (const path of paths) set(terms, path, chains.includes(path) ? 'c'.repeat(64) : marker);
    await assert.rejects(buildIntent(startFor(listing, terms)), mismatch('network'), paths.join());
  }
  await assert.rejects(buildIntent(startFor(listing, simulatedTerms(twoSidedTerms()))), mismatch('network'));
  for (const path of ['profile', 'protocol.profile']) {
    await assert.rejects(buildIntent(startFor(listing, set(twoSidedTerms(), path, marker))), mismatch('profile'));
  }
  const forged = set(structuredClone(listing), 'pricing.price.amount', '35');
  for (const input of [startFor(forged, twoSidedTerms()), startFor(kit.data, termsFor()), startFor(forged, termsFor()), startFor(listing, set(termsFor(), 'listing.contentHash', '0'.repeat(64)))]) {
    await assert.rejects(buildIntent(input), mismatch('listing'));
  }
  const decode = t.mock.method(globalThis, 'atob');
  // Only a two-sided purchase needs the check of the seller's signature. An ordinary one compares the Listing hash, as in Phase 0.
  await assert.rejects(buildIntent({ ...startFor(listing, twoSidedTerms()), verify: undefined }), mismatch('listing'));
  assert.ok((await buildIntent({ ...startFor(listing, termsFor()), verify: undefined })).draft);
  assert.ok((await buildIntent(startFor(forged))).draft);
  assert.equal(decode.mock.callCount(), 0);
  assert.ok((await buildIntent(startFor(listing, twoSidedTerms()))).draft);
});

test('an ordinary purchase start accepts the test profiles and networks of Phase 0', async () => {
  const other = termsFor();
  for (const path of ['network', 'domain.network', 'protocol.transportBinding.network']) set(other, path, 'test-network');
  for (const path of ['domain.chainIdentity', 'protocol.transportBinding.chainIdentity']) set(other, path, 'c'.repeat(64));
  const intent = await buildIntent(startFor(listing, set(other, 'profile', 'older-profile')));
  assert.deepEqual([intent.network.name, intent.network.chainIdentity, 'partyCheck' in intent], ['test-network', 'c'.repeat(64), false]);

  const start = { ...startFor(listing, simulatedTerms()), verify: undefined };
  const simulated = await buildIntent(start);
  assert.deepEqual([simulated.profile, simulated.network.chainIdentity, simulated.writes], ['fixture', null, []]);
  assert.match(describeIntent(simulated), /^Network: demos-testnet · demos-native:DEM \(SIMULATED fixture chain\)$/m);
  const changed = { ...start, start: { ...start.start, listing: { ...listing, listingVersion: 2 } } };
  await assert.rejects(buildIntent(changed), mismatch('listing'));

  for (const [path, value] of [['domain.network', marker], ['protocol.transportBinding.network', marker], ['rail', marker], ['domain.rail', marker],
    ['domain.chainIdentity', 'c'.repeat(64)], ['protocol.transportBinding.chainIdentity', 'c'.repeat(64)]]) {
    await assert.rejects(buildIntent(startFor(listing, set(termsFor(), path, value))), mismatch('network'), path);
  }
  await assert.rejects(buildIntent(startFor(listing, set(termsFor(), 'protocol.profile', marker))), mismatch('profile'));
});

test('an ordinary purchase start shows the Phase 0 text', async () => {
  const dialog = describeIntent(await buildIntent(startFor()));
  const lines = dialog.split('\n');
  assert.ok(lines.includes(`Listing: ${listing.listingId}, version 1`));
  assert.ok(lines.includes(`Network: demos-testnet · demos-native:DEM · chain ${chainIdentity} (explicit independently supplied source pin; single node, finality not established)`));
  assert.ok(lines.includes('Price: 34 DEM (34000000000 OS), paid later in a separate approval'));
  assert.doesNotMatch(dialog, /The site supplies|credentials|fixed in this page/);
});

test('the purchase start shows the Agreement that will be signed', async () => {
  const intent = await buildIntent(startFor(listing, twoSidedTerms()));
  const draft = intent.draft.value;
  const dialog = describeIntent(intent);
  const other = { ...intent, listing: {}, price: {}, seller: {}, network: {}, job: marker,
    agreement: {}, identity: { ...intent.identity, bundleHash: marker } };
  assert.equal(describeIntent(other), dialog);
  for (const value of [
    `Listing: ${listing.listingId}, version 1 (signed by the seller below; this does not show who the seller is)`,
    draft.listingRef.contentHash, draft.terms.payoutBindings[0].payeeAddress, draft.parties[1].primaryClaim,
    'Price: 34 DEM (34000000000 OS)', draft.terms.deliverable.hash, draft.terms.deliverable.schemaUrl,
    iso(draft.generatedAt), iso(draft.terms.deadline), draft.jobId, ...draft.parties.map(p => p.bundleHash),
    `Network: demos-testnet · demos-native:DEM · chain ${chainIdentity} (fixed in this page; the current state of the chain is not checked here)`,
    'The site supplies the purchase number, account, job and the planned wallet write number.',
    'This page cannot independently confirm these details or whether the Listing is still offered.', 'seller’s credentials',
    'This page cannot check the seller’s credentials or whether the seller is on your list for this version. Before you pay, confirm that both checks passed.',
  ]) assert.ok(dialog.includes(value), value);
  assert.doesNotMatch(dialog, /the app’s session key/);
  const agreementHash = digest(canonicalize(draft));
  assert.deepEqual(await agreementMessage(intent, draft, { ...intent.identity, now }),
    { agreementHash, message: `dacs-payee-bound-agreement:v1:${agreementHash}` });
});

test('the purchase start refuses an Agreement draft that differs in one field', async () => {
  const intent = await buildIntent(startFor());
  const draft = intent.draft.value;
  for (const [path, field, value = marker] of [
    ['payeeBoundAgreementVersion', 'agreement'], ['jobId', 'job'], ['listingRef.listingId', 'listing'],
    ['listingRef.version', 'version', 2], ['listingRef.contentHash', 'hash'], ['terms.price.amount', 'price', '35'],
    ['terms.price.currency', 'price'], ['terms.rail.railId', 'network'], ['terms.payoutBindings.0.payeeAddress', 'seller'],
    ['terms.payoutBindings.0.phaseIndex', 'agreement', 3], ['terms.deliverable.hash', 'deliverable'],
    ['generatedAt', 'agreement', now + 1], ['terms.deadline', 'deadline', draft.terms.deadline + 1],
    ['parties.0.primaryClaim', 'parties'], ['parties.1.primaryClaim', 'seller'],
    ['parties.0.bundleHash', 'parties'], ['parties.1.bundleHash', 'parties'],
    ['parties.0.vetRecordRef', 'vet'], ['parties.1.vetRecordRef', 'vet'],
  ]) {
    const copy = set(structuredClone(draft), path, value);
    await assert.rejects(agreementMessage(intent, copy, { ...intent.identity, now }), { name: 'IntentMismatch', field }, path);
  }
  const agreementHash = digest(canonicalize(draft));
  const content = {
    kind: DEVNET_CREATE_KIND, artifactKind: 'Agreement', jobId: intent.job, logicalAddress: `dacs3:agreement:${intent.job}`,
    owner: intent.buyer, wallet, contentHash: agreementHash, network, chainIdentity, nonce: 1, debit: { totalOs: '1' },
  };
  const create = exactStorageBytes => checkAgreementCreate(intent, { ...content, exactStorageBytes }, { agreementHash, spentOs: 0n });
  const stored = JSON.stringify({ ...draft, signatures: [] });
  assert.deepEqual(await create(stored), { totalOs: 1n });
  for (const bytes of [`{"jobId":"different",${stored.slice(1)}`, '\uFEFF' + stored, stored.padEnd(MAX_INPUT_BYTES + 1),
    null, 'null', JSON.stringify({ ...draft, jobId: marker })]) await assert.rejects(create(bytes), mismatch('agreement'));
});

test('the page modules load nothing from Node', async () => {
  const { default: ts } = await import('typescript');
  const seen = new Set();
  const allowed = ['@kynesyslabs/dacs/canonical', '@kynesyslabs/dacs/ingress/v1', '@kynesyslabs/dacs/wire/node-endpoint'];
  function visit(url) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const file = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest);
    function walk(node) {
      if (ts.isIdentifier(node)) assert.notEqual(node.text, 'Buffer', url.pathname);
      if (ts.isCallExpression(node)) assert.notEqual(node.expression.text, 'require', url.pathname);
      const spec = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        ? node.arguments[0] : node.moduleSpecifier;
      if (spec) {
        assert.ok(ts.isStringLiteral(spec), url.pathname);
        const name = spec.text;
        assert.ok(allowed.includes(name) || /^\.{1,2}\//.test(name), name);
        visit(new URL(allowed.includes(name) ? import.meta.resolve(name) : name, url));
      }
      ts.forEachChild(node, walk);
    }
    walk(file);
  }
  visit(new URL('../src/public/ingress/check.mjs', import.meta.url));
  visit(new URL('../src/public/portal-intent/intent.mjs', import.meta.url));
  for (const file of ['check.mjs', 'intent.mjs', 'deep-freeze.mjs', 'hash.js', 'rawJson.js', 'signing-bytes.js', 'node-endpoint.js']) {
    assert.ok([...seen].some(href => href.endsWith('/' + file)), file);
  }
  assert.ok(seen.size >= 26, String(seen.size));
});

function rawExample(input) {
  switch (input.nonBytesKind) {
    case 'string': return input.value;
    case 'uint16array': return new Uint16Array([123, 125]);
    case 'proxy-uint8array': return new Proxy(encode('{}'), {});
    case 'borrowed-prototype': return Object.create(Uint8Array.prototype);
    default: return input.rawHex === undefined ? encode(input.rawUtf8Text) : Buffer.from(input.rawHex, 'hex');
  }
}

async function signingExample({ id, input, want }) {
  const record = input.fixture ? listing : 'record' in input ? input.record : 'value' in input ? input.value : input;
  const captured = accepted(capture(encode(input.rawUtf8Text ?? JSON.stringify(record))), id);
  const answer = signingBytes(captured, input.domain ?? 'dacs-listing:v1:', input.recordType ?? 'Listing');
  if (answer.ok) {
    assert.equal(answer.value.recordHash, want.recordHash, id);
    assert.equal(Buffer.from(answer.value.bytes).toString('hex'), want.signedBytesHex, id);
    const key = input.publicKeyHex ?? actors()['actor-seller'].publicKeyHex;
    const proof = input.fixture ? listing.signature.value : want.signature;
    assert.equal(await own.verify(Buffer.from(key, 'hex'), Buffer.from(proof, 'base64url'), answer.value.bytes), true, id);
  }
  return answer;
}

// The shared prompt describes a purchase. Render its fields with the host's challenge builder.
function promptExample({ listing: item, prompt: p }) {
  const terms = termsFor(item, false);
  terms.profile = p.profile === PHASE1_PROFILE_REVISION ? PURCHASE_PROFILE : p.profile;
  terms.network = p.network;
  terms.buyer.wallet = p.wallet;
  terms.listing.listingId = p.listingId;
  terms.listing.contentHash = p.listingHash;
  terms.price.amount = p.price;
  const shown = { ...terms, price: termsFor(item).price };
  const page = { ...own, origin: 'https://app.example/', now: () => 1_790_000_000_000,
    wallet: '0xdacf55dbac10e66779fc71849515ffce36b45b9596d32c7194870690f7e7dac0' };
  const parts = prompt({ item, terms, shown, origin: p.origin, issued: p.notBefore, end: p.expiresAt });
  if (p.text !== `Approve purchase of Example Market Report for ${item.pricing.price.amount} ${p.currency}.`) {
    parts.message = encode(textOf(parts).split('\n').with(2, p.text).join('\n'));
  }
  return checkPrompt(parts, page);
}

test('gives the expected answer for every shared example', async () => {
  const rules = ['bytes.raw', 'bytes.hash', 'prompt.approval', 'sign.pair', 'sign.cross-domain', 'sign.two-part',
    'sign.unknown-pair', 'sign.hash-tag', 'sign.record-invalid'];
  const rows = [];
  for (const rule of rules) {
    for (const ex of examples(rule)) {
      const { id, input, want } = ex;
      let answer, canonicalSha256 = null;
      if (rule.startsWith('bytes.')) {
        answer = capture(rawExample(input), input.options ?? { expectedHash: input.expectedHash });
        if (answer.ok) {
          canonicalSha256 = answer.value.canonicalHash;
          assert.equal(canonicalSha256, want.canonicalSha256, id);
          if (want.canonicalUtf8Hex) assert.equal(Buffer.from(answer.value.canonical()).toString('hex'), want.canonicalUtf8Hex, id);
          if (want.rawByteLength) assert.equal(answer.value.size, want.rawByteLength, id);
          if (want.unsignedListingBytes) {
            const unsigned = { ...answer.value.value };
            delete unsigned.signature;
            assert.equal(encode(canonicalize(unsigned)).length, want.unsignedListingBytes, id);
          }
        }
      } else if (rule === 'prompt.approval') answer = await promptExample(input);
      else {
        answer = await signingExample(ex);
        if (answer.ok) canonicalSha256 = answer.value.recordHash;
      }
      const unsupported = PHASE1_OFF_SIGNING_CASES.includes(id);
      const outcome = unsupported ? 'unsupported' : answer.ok ? 'accepted' : 'refused';
      const cause = unsupported ? 'unsupported-kind' : answer.error?.cause ?? null;
      if (unsupported) assert.equal(answer.error?.code, 'SIGNING-PAIR-NOT-LISTED', id);
      else {
        assert.equal(outcome, ex.expected, id);
        assert.equal(answer.error?.code ?? null, ex.word ?? null, id);
        assert.equal(cause, ex.cause ?? null, id);
      }
      rows.push({ consumer: 'browser', caseId: id, exampleSha256: exampleHash(ex), outcome, cause, canonicalSha256, calls: [] });
    }
  }
  assert.deepEqual(rows.map(row => row.caseId).sort(), examples().filter(ex => rules.includes(ex.rule)).map(ex => ex.id).sort());
  assert.equal(rows.filter(row => row.outcome === 'unsupported').length, 21);
  const coverage = rows.filter(row => !row.caseId.startsWith('sign.'));
  checkResultRows('browser', coverage);
  const run = resultRun('browser');
  if (run) writeResultFile({
    formatVersion: RESULT_FILE_VERSION, producer: 'browser', group: 'browser', source: 'source-checkout',
    manifestSha256: manifest().examplesSha256, contractSha256: run.contractSha256, artifacts: run.artifacts, rows: coverage,
  });
});

test('refuses a Listing outside its period when the text names no Agreement', async () => {
  const { notBefore: first, notAfter: last } = listing.validity;
  for (const [time, withJob, ok] of [[first - 1, false, false], [first, false, true], [last, false, true],
    [last + 1, false, false], [last + 1, true, true]]) {
    const parts = prompt({ terms: termsFor(listing, withJob), issued: time });
    const answer = await checkPrompt(parts, { ...own, now: () => time });
    if (ok) accepted(answer);
    else {
      refused(answer, 'PROMPT-LISTING', 'listing');
      assert.ok(answer.words.includes('the signed Listing is invalid for this approval or does not match the approval text.'));
    }
  }
  for (const validity of [{ notBefore: first }, undefined, { notBefore: null }, { notBefore: first, notAfter: null }, []]) {
    const item = { ...listing, validity };
    if (validity === undefined) delete item.validity;
    const parts = prompt({ item, terms: termsFor(item, false) });
    const answer = await checkPrompt(parts, { ...own, verify: async () => true });
    if (validity?.notBefore === first && validity.notAfter === undefined) accepted(answer);
    else refused(answer, 'PROMPT-LISTING', 'listing');
  }
});

test('accepts a Listing that was read from the test network', async () => {
  const binding = kit.metadata.networkBinding;
  assert.equal(binding.network, PAGE_NETWORK.name);
  assert.equal(binding.chainIdentity, PAGE_NETWORK.chainIdentity);
  const item = kit.data;
  const time = item.validity.notBefore + 3_600_000;
  const page = { ...own, now: () => time };
  const answer = accepted(await checkPrompt(prompt({ item, issued: time }), page));
  assert.equal(answer.lines.find(l => l.name === 'listing-hash').value, '098a64e8835790f9e2aed8c47c98fcbd77f9fb06578860c0c63972f8bfb55ae5');
  assert.equal(answer.lines.find(l => l.name === 'amount').value, '1 DEM');
  const changed = set(structuredClone(item), 'pricing.price.amount', '2');
  refused(await checkPrompt(prompt({ item: changed, issued: time }), page), 'LISTING-SIGNATURE', 'listing');
});
