// verifyRevocationMarkerProof against the stored proofs a pinned Demos node build generated and checked. Positive
// proofs come only from those stored bytes; each negative case starts from a stored control asserted present in the
// same test and changes one input.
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
const quorumThreshold = (shardSize) => Math.floor((shardSize * 2) / 3) + 1;
const flipHex = (hex) => (hex[0] === '0' ? '1' : '0') + hex.slice(1);
const contentOf = (block) => JSON.parse(block.contentBytes);

const CHAIN_IDENTITY = sha256Hex('fixture chain');
const OTHER_CHAIN_IDENTITY = sha256Hex('another fixture chain');
const PIN_SOURCE = 'stored node proof vectors';
const PINNED_AT = '2026-01-01T00:00:00Z';
const OTHER_CLAIM = `did:demos:agent:${sha256Hex('another seller')}`;
const { fixture } = stored;
const WRITER = addressForClaim(fixture.sellerClaim);
const LOGICAL_ADDRESS = `dacs1-revoked:${encodeAddressSegment(fixture.sellerClaim)}:${fixture.listingId}:v${fixture.version}`;
const OTHER_LOGICAL_ADDRESS = `dacs1-revoked:${encodeAddressSegment(fixture.sellerClaim)}:${fixture.listingId}:v${fixture.version + 1}`;

/** A deep copy of a stored vector, after its digest is checked against the manifest. */
function loadVector(name) {
  const recorded = manifest.vectors[name];
  assert.ok(manifest.required.includes(name) && recorded, `${name} is a required manifest vector`);
  const vector = stored.vectors[name];
  assert.ok(vector, `${name} is stored`);
  assert.equal(sha256Hex(JSON.stringify(vector)), recorded.sha256, `${name} matches its manifest digest`);
  return { ...structuredClone(vector), recorded };
}

/** The finalized head a synced node reports for `anchor`, for stored vectors that carry no head. */
const headOf = ({ number, hash, round, signedMessage, signatures }) => ({
  number, hash, round, signedMessage, signatures, nodeSynced: true, checkedThroughBlock: number,
});

/** The verifier's two arguments for a stored vector, with the operator pin completed. */
function callFor(vector, reply = vector.reply) {
  return {
    reply,
    options: {
      chainIdentity: CHAIN_IDENTITY,
      writer: WRITER,
      logicalAddress: LOGICAL_ADDRESS,
      trustedFinality: { chainIdentity: CHAIN_IDENTITY, ...vector.pin, source: PIN_SOURCE, pinnedAt: PINNED_AT },
      currentHead: vector.head ?? headOf(reply.anchor),
    },
  };
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Runs the verifier on deep-frozen arguments and checks they are unchanged afterwards. */
function verify({ reply, options }) {
  const before = JSON.stringify([reply, options]);
  deepFreeze(reply);
  deepFreeze(options);
  const result = verifyRevocationMarkerProof(reply, options);
  assert.equal(JSON.stringify([reply, options]), before, 'the inputs are unchanged');
  return result;
}

const presentAt = (reply) => ({ disposition: 'present', height: reply.anchorParent.number, blockHash: reply.anchorParent.hash });
const unproven = (cause) => ({ disposition: 'unproven', cause });

function assertPresent(name) {
  const vector = loadVector(name);
  assert.deepEqual(verify(callFor(vector)), presentAt(vector.reply), `${name} is present`);
}

/** Asserts the stored control present, then each one-input change unproven with its cause. */
function assertChanges(name, changes) {
  assertPresent(name);
  for (const [label, change, cause] of changes) {
    const call = callFor(loadVector(name));
    change(call);
    assert.deepEqual(verify(call), unproven(cause), `${name}: ${label}`);
  }
}

const anchorOf = (call) => call.reply.anchor;
const pinOf = (call) => call.options.trustedFinality;
const firstSignatureKey = (call) => Object.keys(anchorOf(call).signatures)[0];

function replaceSignatureKey(call, key) {
  const { signatures } = anchorOf(call);
  const first = firstSignatureKey(call);
  const { [first]: signature, ...rest } = signatures;
  anchorOf(call).signatures = { [key]: signature, ...rest };
}

function setFirstSignature(call, signature) {
  anchorOf(call).signatures[firstSignatureKey(call)] = signature;
}

test('the stored fixture inputs are the seller claim writer and the revocation logical address', () => {
  assert.equal(WRITER, fixture.owner);
  assert.equal(LOGICAL_ADDRESS, fixture.logicalAddress);
});

test('a reviewed non-membership proof at one nonce address stays unproven for the Listing', () => {
  const competing = loadVector('nonce-competing');
  assert.deepEqual(verify(callFor(competing, competing.proofs['7'])), presentAt(competing.proofs['7']), 'the marker nonce is present');
  assert.deepEqual(verify(callFor(competing, competing.proofs['8'])), unproven('marker_address_determinism_unresolved'));
  for (const name of ['nonmembership-empty', 'nonmembership-other-leaf']) {
    const vector = loadVector(name);
    assert.equal(vector.reply.proofs[0].record, null, `${name} proves no record`);
    assert.deepEqual(verify(callFor(vector)), unproven('marker_address_determinism_unresolved'), name);
  }
});

test('a reviewed membership proof reports present for an unreadable or ACL-restricted marker', () => {
  for (const name of ['membership-sibling', 'membership-acl']) {
    const vector = loadVector(name);
    const result = verify(callFor(vector));
    assert.deepEqual(result, presentAt(vector.reply), name);
    assert.notEqual(result.height, vector.reply.anchor.number, `${name} reports the proved state block, not the signing anchor`);
    assert.notEqual(result.blockHash, vector.reply.anchor.hash, `${name} reports the proved state block hash`);
  }
  assert.equal(loadVector('membership-acl').reply.proofs[0].record.aclHash.length, 64, 'the ACL marker carries only its ACL hash');
});

test('a changed sibling root block hash certificate or validator set broken parent link wrong asOfBlock indeterminate quorum or commit-lock precommit is unproven', () => {
  const otherParent = loadVector('membership-deleted').reply.anchorParent;
  assertChanges('membership-sibling', [
    ['changed sibling', (call) => { call.reply.proofs[0].siblings[0] = flipHex(call.reply.proofs[0].siblings[0]); }, 'proof_invalid'],
    ['changed storage root', (call) => {
      const content = contentOf(anchorOf(call));
      content.native_tables_hashes.native_storage_programs = flipHex(content.native_tables_hashes.native_storage_programs);
      anchorOf(call).contentBytes = JSON.stringify(content);
    }, 'proof_malformed'],
    ['changed anchor hash', (call) => { anchorOf(call).hash = flipHex(anchorOf(call).hash); }, 'proof_malformed'],
    ['changed parent hash', (call) => { call.reply.anchorParent.hash = flipHex(call.reply.anchorParent.hash); }, 'proof_malformed'],
    ['changed validator set', (call) => { pinOf(call).trusted.validators[0].stake = '1001'; }, 'finality_unproven'],
    ['parent that is not the anchor parent', (call) => { call.reply.anchorParent = structuredClone(otherParent); }, 'proof_malformed'],
    ['wrong asOfBlock', (call) => { call.reply.asOfBlock -= 1; }, 'proof_malformed'],
  ]);
  assertChanges('signer-inactive-control', [
    ['one quorum signature changed', (call) => setFirstSignature(call, flipHex(anchorOf(call).signatures[firstSignatureKey(call)])), 'finality_unproven'],
  ]);
  assertChanges('commit-lock', [
    ['precommit round changed', (call) => { anchorOf(call).round = 1; }, 'finality_unproven'],
    ['bare-hash rule for a precommit header', (call) => { pinOf(call).rules.commitLock = false; }, 'finality_unproven'],
  ]);
  const pairs = [
    ['signer-inactive-control', 'signer-inactive-excluded'],
    ['signer-not-yet-valid-control', 'signer-not-yet-valid-excluded'],
    ['signer-peerlist-control', 'signer-peerlist-excluded'],
    ['duplicate-signer-control', 'duplicate-signer-repeated'],
    ['committee-active-control', 'committee-inactive-excluded'],
    ['pool-large-valid-committee', 'pool-large-no-committee'],
    ['bare-hash', 'bare-hash-wrong-message'],
  ];
  for (const [control, variant] of pairs) {
    assertPresent(control);
    assert.deepEqual(verify(callFor(loadVector(variant))), unproven('finality_unproven'), variant);
  }
  const fallback = loadVector('peerlist-fallback-control');
  const { peerlist } = contentOf(fallback.reply.anchorParent);
  assert.ok(peerlist.length < quorumThreshold(fallback.pin.rules.shardSize), 'the fallback peerlist is below the quorum floor');
  assertPresent('peerlist-fallback-control');
});

test('a malformed overlong wrong-chain wrong-writer stale or unsynced head or missing malformed or mismatched checkpoint is unproven without mutating frozen input', () => {
  const identity = (call) => pinOf(call).trusted.validators[0];
  const setPin = (value) => (call) => { call.options.trustedFinality = value; };
  const otherWriter = addressForClaim(OTHER_CLAIM);
  assertChanges('membership-sibling', [
    ['absent pin', setPin(undefined), 'trust_pin_invalid'],
    ['null pin', setPin(null), 'trust_pin_invalid'],
    ['array pin', setPin([]), 'trust_pin_invalid'],
    ['pin with an unknown member', (call) => { pinOf(call).note = 'extra'; }, 'trust_pin_invalid'],
    ['malformed pin chain identity', (call) => { pinOf(call).chainIdentity = CHAIN_IDENTITY.toUpperCase(); }, 'trust_pin_invalid'],
    ['missing trusted', (call) => { delete pinOf(call).trusted; }, 'trust_pin_invalid'],
    ['validators not an array', (call) => { pinOf(call).trusted.validators = {}; }, 'trust_pin_invalid'],
    ['trusted without validators', (call) => { delete pinOf(call).trusted.validators; }, 'trust_pin_invalid'],
    ['missing rules', (call) => { delete pinOf(call).rules; }, 'trust_pin_invalid'],
    ['rules with an unknown member', (call) => { pinOf(call).rules.trustedBlockHash = 'parent'; }, 'trust_pin_invalid'],
    ['missing source', (call) => { delete pinOf(call).source; }, 'trust_pin_invalid'],
    ['empty source', (call) => { pinOf(call).source = ''; }, 'trust_pin_invalid'],
    ['non-string source', (call) => { pinOf(call).source = 7; }, 'trust_pin_invalid'],
    ['pinnedAt with an offset', (call) => { pinOf(call).pinnedAt = '2026-01-01T00:00:00+01:00'; }, 'trust_pin_invalid'],
    ['pinnedAt that is not a calendar date', (call) => { pinOf(call).pinnedAt = '2026-02-30T00:00:00Z'; }, 'trust_pin_invalid'],
    ['pinnedAt without a time', (call) => { pinOf(call).pinnedAt = '2026-01-01'; }, 'trust_pin_invalid'],
    ['zero shard size', (call) => { pinOf(call).rules.shardSize = 0; }, 'trust_pin_invalid'],
    ['fractional shard size', (call) => { pinOf(call).rules.shardSize = 4.5; }, 'trust_pin_invalid'],
    ['non-boolean commitLock', (call) => { pinOf(call).rules.commitLock = 'true'; }, 'trust_pin_invalid'],
    ['committee not an array', (call) => { pinOf(call).rules.committee = identity(call).identity; }, 'trust_pin_invalid'],
    ['malformed committee entry', (call) => { pinOf(call).rules.committee = ['0xzz']; }, 'trust_pin_invalid'],
    ['duplicate committee entry', (call) => {
      const { identity: key } = identity(call);
      pinOf(call).rules.committee = [key, key.slice(2)];
    }, 'trust_pin_invalid'],
    ['malformed validator identity', (call) => { identity(call).identity = 'validator'; }, 'trust_pin_invalid'],
    ['31-byte validator identity', (call) => { identity(call).identity = identity(call).identity.slice(0, -2); }, 'trust_pin_invalid'],
    ['33-byte validator identity', (call) => { identity(call).identity += '00'; }, 'trust_pin_invalid'],
    ['non-decimal stake', (call) => { identity(call).stake = '1e3'; }, 'trust_pin_invalid'],
    ['numeric status', (call) => { identity(call).status = 2; }, 'trust_pin_invalid'],
    ['fractional validAt', (call) => { identity(call).validAt = 0.5; }, 'trust_pin_invalid'],
    ['negative validAt', (call) => { identity(call).validAt = -1; }, 'trust_pin_invalid'],
    ['negative checkpoint height', (call) => { pinOf(call).checkpoint.height = -1; }, 'trust_pin_invalid'],
    ['malformed checkpoint hash', (call) => { pinOf(call).checkpoint.blockHash = pinOf(call).checkpoint.blockHash.toUpperCase(); }, 'trust_pin_invalid'],
    ['missing checkpoint', (call) => { delete pinOf(call).checkpoint; }, 'trust_pin_invalid'],
    ['other chain', (call) => { call.options.chainIdentity = OTHER_CHAIN_IDENTITY; }, 'chain_mismatch'],
    ['malformed chain identity', (call) => { call.options.chainIdentity = 'chain'; }, 'input_invalid'],
    ['writer without the 0x prefix', (call) => { call.options.writer = WRITER.slice(2); }, 'input_invalid'],
    ['writer spelled as the claim', (call) => { call.options.writer = fixture.sellerClaim; }, 'input_invalid'],
    ['upper-case writer', (call) => { call.options.writer = `0x${WRITER.slice(2).toUpperCase()}`; }, 'input_invalid'],
    ['logical address for another record kind', (call) => { call.options.logicalAddress = 'dacs1-listing:x'; }, 'input_invalid'],
    ['empty logical address', (call) => { call.options.logicalAddress = ''; }, 'input_invalid'],
    ['other writer', (call) => { call.options.writer = otherWriter; }, 'marker_mismatch'],
    ['other Listing version', (call) => { call.options.logicalAddress = OTHER_LOGICAL_ADDRESS; }, 'marker_mismatch'],
    ['malformed signature key', (call) => replaceSignatureKey(call, 'signer'), 'proof_malformed'],
    ['31-byte signature key', (call) => replaceSignatureKey(call, firstSignatureKey(call).slice(0, -2)), 'proof_malformed'],
    ['33-byte signature key', (call) => replaceSignatureKey(call, `${firstSignatureKey(call)}00`), 'proof_malformed'],
    ['63-byte signature', (call) => setFirstSignature(call, anchorOf(call).signatures[firstSignatureKey(call)].slice(0, -2)), 'proof_malformed'],
    ['65-byte signature', (call) => setFirstSignature(call, `${anchorOf(call).signatures[firstSignatureKey(call)]}00`), 'proof_malformed'],
    ['no proof entry', (call) => { call.reply.proofs = []; }, 'proof_malformed'],
    ['two proof entries', (call) => { call.reply.proofs = [call.reply.proofs[0], structuredClone(call.reply.proofs[0])]; }, 'proof_malformed'],
    ['two different proof entries', (call) => {
      const other = loadVector('membership-acl').reply.proofs[0];
      assert.notDeepEqual(other, call.reply.proofs[0], 'the second entry differs from the first');
      call.reply.proofs = [call.reply.proofs[0], other];
    }, 'proof_malformed'],
    ['missing proofs', (call) => { delete call.reply.proofs; }, 'proof_malformed'],
    ['reply that is not an object', (call) => { call.reply = 'reply'; }, 'proof_malformed'],
    ['anchor content that is not JSON', (call) => {
      anchorOf(call).contentBytes = 'not json';
      anchorOf(call).hash = sha256Hex('not json');
    }, 'proof_malformed'],
    ['anchor content with a lone surrogate', (call) => {
      const text = `${anchorOf(call).contentBytes.slice(0, -1)},"note":"\ud800"}`;
      anchorOf(call).contentBytes = text;
      anchorOf(call).hash = sha256Hex(text);
    }, 'proof_malformed'],
    ['fractional anchor number', (call) => { anchorOf(call).number = 1201.5; }, 'proof_malformed'],
    ['negative round', (call) => { anchorOf(call).round = -1; }, 'proof_malformed'],
    ['upper-case anchor hash', (call) => { anchorOf(call).hash = anchorOf(call).hash.toUpperCase(); }, 'proof_malformed'],
    ['upper-case sibling', (call) => { call.reply.proofs[0].siblings[0] = call.reply.proofs[0].siblings[0].toUpperCase(); }, 'proof_invalid'],
    ['proof record at another storage address', (call) => {
      const [entry] = call.reply.proofs;
      const last = entry.storageAddress.at(-1);
      entry.storageAddress = `${entry.storageAddress.slice(0, -1)}${last === '0' ? '1' : '0'}`;
    }, 'proof_invalid'],
    ['absent head', (call) => { call.options.currentHead = undefined; }, 'head_mismatch'],
    ['null head', (call) => { call.options.currentHead = null; }, 'head_mismatch'],
    ['unsynced head', (call) => { call.options.currentHead.nodeSynced = false; }, 'head_mismatch'],
    ['head checked through another block', (call) => { call.options.currentHead.checkedThroughBlock += 1; }, 'head_mismatch'],
    ['head with another hash', (call) => { call.options.currentHead.hash = flipHex(call.options.currentHead.hash); }, 'head_mismatch'],
  ]);
  assert.deepEqual(verify(callFor(loadVector('head-stale'))), unproven('head_mismatch'), 'a stale head');
  const matching = loadVector('head-matching');
  for (const member of ['timestamp', 'ageSeconds', 'signatureCount']) assert.ok(Object.hasOwn(matching.head, member), `the node head has ${member}`);
  assertPresent('head-matching');
  const nullRow = loadVector('validator-null-status-control').pin.trusted.validators.find((row) => row.status === null);
  assert.equal(nullRow?.validAt, null, 'the stored pin has a row with null status and validAt');
  assertPresent('validator-null-status-control');
  const limits = [
    ['anchor-65536-control', 'anchor-65537-over', 'proof_malformed'],
    ['parent-65536-control', 'parent-65537-over', 'proof_malformed'],
    ['signatures-256-control', 'signatures-257-over', 'proof_malformed'],
    ['validators-256-control', 'validators-257-over', 'trust_pin_invalid'],
    ['siblings-256-control', 'siblings-257-over', 'proof_invalid'],
  ];
  for (const [control, over, cause] of limits) {
    assertPresent(control);
    assert.deepEqual(verify(callFor(loadVector(over))), unproven(cause), over);
  }
});

test('a verified record marked isDeleted true still reports present and a wrong owner or program name is unproven', () => {
  assert.equal(loadVector('membership-deleted').reply.proofs[0].record.isDeleted, true);
  assertChanges('membership-deleted', [
    ['writer of another claim', (call) => { call.options.writer = addressForClaim(OTHER_CLAIM); }, 'marker_mismatch'],
    ['logical address of another Listing', (call) => {
      call.options.logicalAddress = `dacs1-revoked:${encodeAddressSegment(fixture.sellerClaim)}:other-listing:v${fixture.version}`;
    }, 'marker_mismatch'],
  ]);
});

test('a valid signed proof whose parent is not the pinned checkpoint stays unproven even when the set fits the shard', () => {
  const vector = loadVector('membership-sibling');
  assert.ok(vector.pin.trusted.validators.length <= vector.pin.rules.shardSize, 'the validator set fits the shard');
  const { anchor, anchorParent } = vector.reply;
  assertChanges('membership-sibling', [
    ['checkpoint one block below the parent', (call) => { pinOf(call).checkpoint.height = anchorParent.number - 1; }, 'checkpoint_mismatch'],
    ['checkpoint at the signing anchor', (call) => { pinOf(call).checkpoint.height = anchor.number; }, 'checkpoint_mismatch'],
    ['checkpoint hash of another block', (call) => { pinOf(call).checkpoint.blockHash = flipHex(anchorParent.hash); }, 'checkpoint_mismatch'],
  ]);
});

test('a signed proof over more staked validators than the shard size is present through the pinned parent and unproven when the pin names another parent', () => {
  const vector = loadVector('staked-over-shard-trusted-parent');
  const { reply, pin, recorded } = vector;
  const { shardSize } = pin.rules;
  assert.equal(recorded.nodeVerdict, 'final');
  assert.equal(recorded.noLookupVerdict, 'indeterminate');
  assert.equal(Object.hasOwn(pin.rules, 'committee'), false, 'no explicit committee');
  const height = Math.max(reply.anchorParent.number - 1, 0);
  const active = pin.trusted.validators.filter((row) => row.status === '2' && row.validAt !== null && row.validAt <= height).map((row) => row.identity);
  assert.ok(active.length > shardSize, 'more active staked validators than the shard size');
  const listed = new Set(contentOf(reply.anchorParent).peerlist.map((entry) => entry.toLowerCase()));
  const overlap = active.filter((key) => listed.has(key)).length;
  assert.ok(overlap >= quorumThreshold(shardSize) && overlap <= shardSize, 'the active peerlist is between the quorum floor and the shard size');
  assert.deepEqual(pin.checkpoint, { height: reply.anchorParent.number, blockHash: reply.anchorParent.hash }, 'the pin names the parent');
  assert.deepEqual(verify(callFor(vector)), presentAt(reply));
  const changes = [
    ['checkpoint hash of another block', (call) => { pinOf(call).checkpoint.blockHash = flipHex(reply.anchorParent.hash); }, 'checkpoint_mismatch'],
    ['checkpoint at another height', (call) => { pinOf(call).checkpoint.height = reply.anchor.number; }, 'checkpoint_mismatch'],
    ['pin lookup member naming the parent', (call) => {
      pinOf(call).checkpoint.blockHash = flipHex(reply.anchorParent.hash);
      pinOf(call).trustedBlockHash = () => reply.anchorParent.hash;
    }, 'trust_pin_invalid'],
  ];
  for (const [label, change, cause] of changes) {
    const call = callFor(loadVector('staked-over-shard-trusted-parent'));
    change(call);
    assert.deepEqual(verify(call), unproven(cause), label);
  }
});
