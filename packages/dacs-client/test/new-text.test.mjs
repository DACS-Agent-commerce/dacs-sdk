import test from 'node:test';
import assert from 'node:assert/strict';
import { assertNewText } from '../src/util/combining.mjs';
import { checkPurchaseInput, checkSelectedListing, verifyNewListing } from '../src/util/purchase-text.mjs';

const marks = n => '\u0315'.repeat(n);
const refused = { code: 'canonical.combining_mark_limit' };

test('purchase input and selected Listings allow thirty consecutive marks', async () => {
  const request = { listingId: marks(30), version: 1, seller: 'seller', wallet: 'buyer', protocol: 'agreement' };
  checkPurchaseInput(request, 'account', 'key');
  for (const field of ['listingId', 'seller', 'wallet', 'protocol']) {
    assert.throws(() => checkPurchaseInput({ ...request, [field]: marks(31) }, 'account', 'key'), refused);
  }
  assert.throws(() => checkPurchaseInput(request, marks(31), 'key'), refused);
  assert.throws(() => checkPurchaseInput(request, 'account', marks(31)), refused);
  const verifier = { async verify(query) {
    checkSelectedListing(query, { title: query.listingId });
    return { listing: { description: query.seller } };
  } };
  await verifyNewListing(verifier, { ...request });
  await assert.rejects(verifyNewListing(verifier, { ...request, listingId: marks(31) }), refused);
  await assert.rejects(verifyNewListing(verifier, { ...request, seller: marks(31) }), refused);
  checkSelectedListing({ ...request }, { title: marks(31) });
});

test('decoded names, values, supplementary characters and unknown characters use one run count', () => {
  for (const mark of ['\u0315', '\u{1d165}', '\u{1faff}']) {
    const run = mark.repeat(30);
    assertNewText({ [run]: [run] });
    assert.throws(() => assertNewText({ [run + mark]: 0 }), refused);
    assert.throws(() => assertNewText([{ a: run + mark }]), refused);
  }
});

test('the run check stops on the first extra mark without a normalization call', t => {
  const text = marks(131072);
  const normalize = t.mock.method(String.prototype, 'normalize');
  const point = t.mock.method(String.prototype, 'codePointAt');
  let error;
  try { assertNewText(text); } catch (cause) { error = cause; }
  const steps = point.mock.callCount(), calls = normalize.mock.callCount();
  t.mock.restoreAll();
  assert.equal(error?.code, refused.code);
  assert.equal(steps, 31);
  assert.equal(calls, 0);
});

test('a saved paid purchase keeps its exact coordinates across reload', () => {
  const request = { listingId: marks(31), seller: 'seller', version: 1, wallet: 'buyer', protocol: 'agreement' };
  const saved = JSON.parse(JSON.stringify({ status: 'payment_handoff', terms: {
    listing: { listingId: request.listingId, version: 1 }, seller: { claim: request.seller }, buyer: { wallet: request.wallet },
  } }));
  checkPurchaseInput(request, 'account', 'key', saved);
  assert.throws(() => checkPurchaseInput({ ...request, protocol: marks(31) }, 'account', 'key', saved), refused);
  assert.throws(() => checkPurchaseInput({ ...request, listingId: marks(32) }, 'account', 'key', saved), refused);
  assert.throws(() => checkPurchaseInput(request, 'account', 'key', null), refused);
  // Unassigned code points inside the table count as one mark each, and Proxy objects are skipped without invoking traps.
  assertNewText('\u{1acf}'.repeat(30));
  assert.throws(() => assertNewText('\u{1acf}'.repeat(31)), refused);
  const proxy = new Proxy({}, { ownKeys() { assert.fail('proxy traps must not run'); } });
  assertNewText(proxy);
});
