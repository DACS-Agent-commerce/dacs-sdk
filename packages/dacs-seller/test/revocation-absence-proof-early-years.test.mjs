// verifyRevocationMarkerProof accepts an operator pin whose pinnedAt falls in years 0001 to 0099 and still refuses
// early-year stamps that do not name a real calendar instant. Each case starts from the stored membership-sibling
// node vector and changes only pinnedAt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { encodeAddressSegment } from '@kynesyslabs/dacs';
import { addressForClaim } from '../src/dacs/demos-claims.mjs';
import { verifyRevocationMarkerProof } from '../src/dacs/revocation-absence-proof.mjs';

const vectorUrl = (name) => new URL(`./vectors/${name}`, import.meta.url);
const stored = JSON.parse(readFileSync(vectorUrl('revocation-proof-node.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(vectorUrl('revocation-proof-node.manifest.json'), 'utf8'));

const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');
const CHAIN_IDENTITY = sha256Hex('fixture chain');
const { fixture } = stored;
const WRITER = addressForClaim(fixture.sellerClaim);
const LOGICAL_ADDRESS = `dacs1-revoked:${encodeAddressSegment(fixture.sellerClaim)}:${fixture.listingId}:v${fixture.version}`;
const VECTOR = 'membership-sibling';

/** A deep copy of the stored vector, after its digest is checked against the manifest. */
function loadVector() {
  const vector = stored.vectors[VECTOR];
  assert.ok(vector, `${VECTOR} is stored`);
  assert.equal(sha256Hex(JSON.stringify(vector)), manifest.vectors[VECTOR].sha256, `${VECTOR} matches its manifest digest`);
  return structuredClone(vector);
}

/** Runs the verifier on the stored vector with the operator pin dated `pinnedAt`. */
function verifyPinnedAt(pinnedAt) {
  const { reply, pin } = loadVector();
  const { number, hash, round, signedMessage, signatures } = reply.anchor;
  return verifyRevocationMarkerProof(reply, {
    chainIdentity: CHAIN_IDENTITY,
    writer: WRITER,
    logicalAddress: LOGICAL_ADDRESS,
    trustedFinality: { chainIdentity: CHAIN_IDENTITY, ...pin, source: 'stored node proof vectors', pinnedAt },
    currentHead: { number, hash, round, signedMessage, signatures, nodeSynced: true, checkedThroughBlock: number },
  });
}

test('a pin dated in years 0001 to 0099 is accepted like a pin dated in 2026', () => {
  const { anchorParent } = loadVector().reply;
  const present = { disposition: 'present', height: anchorParent.number, blockHash: anchorParent.hash };
  assert.deepEqual(verifyPinnedAt('2026-01-01T00:00:00Z'), present, 'the 2026 control is present');
  for (const pinnedAt of ['0001-01-01T00:00:00Z', '0099-12-31T23:59:59Z', '0050-06-15T12:30:45.123Z', '0004-02-29T00:00:00Z']) {
    assert.deepEqual(verifyPinnedAt(pinnedAt), present, pinnedAt);
  }
});

test('an early-year pinnedAt that is not a real calendar instant is still trust_pin_invalid', () => {
  const invalid = { disposition: 'unproven', cause: 'trust_pin_invalid' };
  for (const pinnedAt of [
    '0001-02-29T00:00:00Z',
    '0050-02-30T00:00:00Z',
    '0099-13-01T00:00:00Z',
    '0001-01-01T24:00:00Z',
    '0001-01-01T00:60:00Z',
  ]) {
    assert.deepEqual(verifyPinnedAt(pinnedAt), invalid, pinnedAt);
  }
});
