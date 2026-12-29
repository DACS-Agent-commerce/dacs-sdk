import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSignerReservations } from '../src/wallet/signer-reservation.mjs';
import { signatureDomainFromNetworkInfo } from '../src/dacs/transaction-signature-domain.mjs';
import { args, digest, open, options, recordKey, signed as bareSigned, signer } from './helpers/signer-reservation-world.mjs';

const ED25519_PKCS8_PREFIX = '302e020100300506032b657004220420';
const seed = createPrivateKey({ key: Buffer.concat([Buffer.from(ED25519_PKCS8_PREFIX, 'hex'), Buffer.alloc(32, 2)]), format: 'der', type: 'pkcs8' });
const activeInfo = (chainId = 1337, activationHeight = 0) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } },
  chainId,
});
const inactiveInfo = () => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
});

function signedFor({ nonce = 1, chainId = null } = {}) {
  const content = { type: 'storageProgram', from: signer, nonce, timestamp: 1793102400000, data: ['CREATE', { program: 'TEST-public-evidence' }] };
  const hash = digest(JSON.stringify(content));
  const message = chainId === null ? hash : `demos-tx:v1:${chainId}:${hash}`;
  const data = sign(null, Buffer.from(message, 'utf8'), seed).toString('hex');
  return { txHash: hash, inputDigest: digest('TEST-public-input'), projectionText: JSON.stringify({ content, hash, signature: { type: 'ed25519', data } }) };
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-signer-res-domain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'journal.sqlite');
  const journal = open(path, 'create');
  t.after(() => journal.close());
  const reservations = createSignerReservations({
    ...options(journal),
    openApproval: async () => null,
    settleApproval: async () => {},
  });
  return { path, journal, reservations };
}

async function reserveAndApprove(reservations) {
  const { reservation } = await reservations.reserve(args());
  const intended = await reservations.bindApprovalIntent(reservation, '{"method":"sendTransaction"}');
  return reservations.bindApproval(intended, { ledgerId: 'ledger-1', requestText: '{"method":"sendTransaction"}' });
}

test('signer-reservation bindSigned and current persist and verify active chain-bound signatureDomain', async (t) => {
  const { journal, reservations } = setup(t);
  const approved = await reserveAndApprove(reservations);
  const activeDomain = signatureDomainFromNetworkInfo(activeInfo(1337, 0));
  const chainSigned = signedFor({ nonce: 1, chainId: 1337 });

  // (1) Active form, matching signature: saved with kept domain and re-read cleanly.
  const bound = await reservations.bindSigned(approved, { ...chainSigned, signatureDomain: activeDomain });
  assert.deepEqual(bound.active.signed.signatureDomain, { activated: true, chainId: 1337 });
  const reread = await reservations.current(signer);
  assert.deepEqual(reread, bound);

  // Saved record can be consumed on execution.
  const consumed = await reservations.consume(reread, { status: 'executed', authenticated: true, txHash: chainSigned.txHash, projectionText: chainSigned.projectionText });
  assert.equal(consumed.active, null);
  assert.equal(consumed.floor, 2);
  void journal;
});

test('signer-reservation refuses bare signature under active domain, chain signature under inactive domain, and caller-fabricated domains', async (t) => {
  const { reservations } = setup(t);
  const approved = await reserveAndApprove(reservations);
  const activeDomain = signatureDomainFromNetworkInfo(activeInfo(1337, 0));
  const inactiveDomain = signatureDomainFromNetworkInfo(inactiveInfo());
  const bare = signedFor({ nonce: 1, chainId: null });
  const active = signedFor({ nonce: 1, chainId: 1337 });

  // (2) Active domain refuses bare signature.
  await assert.rejects(reservations.bindSigned(approved, { ...bare, signatureDomain: activeDomain }), { code: 'signer_reservation_invalid' });
  // (6) Inactive domain refuses chain-bound signature.
  await assert.rejects(reservations.bindSigned(approved, { ...active, signatureDomain: inactiveDomain }), { code: 'signer_reservation_invalid' });
  // Caller-chosen plain object or signatureChainId is refused.
  await assert.rejects(reservations.bindSigned(approved, { ...active, signatureDomain: { activated: true, chainId: 1337 } }), { code: 'signer_reservation_invalid' });
  await assert.rejects(reservations.bindSigned(approved, { ...active, signatureChainId: 1337 }), TypeError);

  // Inactive domain accepts bare signature.
  const bound = await reservations.bindSigned(approved, { ...bare, signatureDomain: inactiveDomain });
  assert.deepEqual(bound.active.signed.signatureDomain, { activated: false, chainId: null });
});

test('signer-reservation checks a write signed before the switch in its saved form through its closing, a reopened journal and its end, and the next one in the new form', async (t) => {
  const { path, journal, reservations } = setup(t);
  const bare = signedFor(), saved = { activated: false, chainId: null };
  const inactiveDomain = signatureDomainFromNetworkInfo(inactiveInfo()), activeDomain = signatureDomainFromNetworkInfo(activeInfo(1337, 105));
  const bound = await reservations.bindSigned(await reserveAndApprove(reservations), { ...bare, signatureDomain: inactiveDomain });
  const build = '1.0.0-rc.33', block = { number: 111, hash: 'c'.repeat(64) };
  const marked = await reservations.closeSigned(bound);
  await assert.rejects(reservations.recordClosingBlock(marked, block), { code: 'signer_reservation_invalid' });
  assert.deepEqual(await reservations.current(signer), marked);
  const closed = await reservations.recordClosingBlock(marked, block, build);
  assert.deepEqual(closed.active.signed.signatureDomain, saved);

  // A row that names the new form for the earlier signature is refused and stays held.
  const renamed = structuredClone(closed);
  renamed.active.signed.signatureDomain = { activated: true, chainId: 1337 };
  await journal.put(recordKey(), renamed);
  await assert.rejects(reservations.current(signer), { code: 'signer_reservation_invalid' });
  assert.deepEqual(await journal.get(recordKey()), renamed);
  await journal.put(recordKey(), closed);

  const reopened = open(path);
  t.after(() => reopened.close());
  const later = createSignerReservations({ ...options(reopened), openApproval: async () => null, settleApproval: async () => {} });
  const held = await later.current(signer);
  assert.deepEqual(held, closed);
  await assert.rejects(later.reserve(args('TEST-evidence-b')), { code: 'signer_lane_busy' });
  const proof = { status: 'never-executed', txHash: bare.txHash, projectionText: bare.projectionText, numberUsedBy: null };
  await assert.rejects(later.retireNeverExecuted(held, proof), { code: 'signer_execution_unproven' });
  assert.deepEqual(await later.current(signer), held);
  const ended = await later.retireNeverExecuted(held, { ...proof, build });
  assert.equal(ended.active, null);

  const approved = await reserveAndApprove(later);
  await assert.rejects(later.bindSigned(approved, { ...bare, signatureDomain: activeDomain }), { code: 'signer_reservation_invalid' });
  const next = await later.bindSigned(approved, { ...signedFor({ chainId: 1337 }), signatureDomain: activeDomain });
  assert.deepEqual([next.active.nonce, next.active.signed.signatureDomain], [1, { activated: true, chainId: 1337 }]);
});

test('signer-reservation opens v3 rows without signatureDomain as bare hash and refuses malformed kept signatureDomain without releasing', async (t) => {
  const { journal, reservations } = setup(t);
  const approved = await reserveAndApprove(reservations);
  const bare = bareSigned({ nonce: 1 });

  // (4) Row without signatureDomain member opens as bare hash.
  const bound = await reservations.bindSigned(approved, bare);
  assert.equal(Object.hasOwn(bound.active.signed, 'signatureDomain'), false);
  const reread = await reservations.current(signer);
  assert.equal(reread.active.signed.txHash, bare.txHash);

  // Malformed kept signatureDomain on stored row refuses signer_reservation_invalid and keeps row locked.
  for (const badDomain of [null, 'bare', {}, { activated: true }, { activated: true, chainId: -1 }, { activated: false, chainId: 1337 }, { activated: true, chainId: 1337, extra: 1 }]) {
    const corrupted = structuredClone(bound);
    corrupted.active.signed.signatureDomain = badDomain;
    await journal.put(recordKey(), corrupted);
    await assert.rejects(reservations.current(signer), { code: 'signer_reservation_invalid' }, JSON.stringify(badDomain));
    assert.ok((await journal.get(recordKey())).active !== null, 'row stays held and unreleased');
  }
});
