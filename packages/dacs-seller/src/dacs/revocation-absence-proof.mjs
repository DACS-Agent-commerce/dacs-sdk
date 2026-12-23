// Decides whether a Demos node's `getStorageProof` answer shows a Listing's revocation marker as written, using only
// an operator-pinned finality checkpoint. The answer is trusted only when all of these hold:
// - the anchor block and its parent hash to their stated hashes and link to each other;
// - the parent is exactly the pinned checkpoint block;
// - a quorum of the pinned validators signed the anchor (the node's signer pool, shard and message rules);
// - the node's finalized head is that anchor;
// - the one storage entry is committed under the anchor's storage root.
// A committed record at the marker's address is `present`. Every other outcome is `unproven` with a short cause,
// including a proof that the address is empty: a marker can sit at another nonce's address, so one empty address
// never shows that a Listing is not revoked. The function is synchronous, reads nothing else and keeps nothing.
import { createHash } from 'node:crypto';
import { ed25519Verify, logicalToStorageProgramName, publicKeyFromRaw } from '@kynesyslabs/dacs';
import { nodeJcs } from './revocation-proof-encoding.mjs';
import { verifyRevocationStorage } from './revocation-proof-storage.mjs';

const MAX_CONTENT_BYTES = 65_536;
const MAX_SIGNATURES = 256;
const MAX_VALIDATORS = 256;
const ACTIVE_STATUS = '2';
const MARKER_PREFIX = 'dacs1-revoked:';
const HEX64 = /^[0-9a-f]{64}$/;
const WRITER = /^0x[0-9a-f]{64}$/;
const IDENTITY = /^(?:0x)?([0-9a-f]{64})$/;
const SIGNATURE = /^(?:0x)?([0-9a-f]{128})$/;
const DECIMAL = /^[0-9]+$/;
const UTC_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{3})?Z$/;
const PIN_MEMBERS = ['chainIdentity', 'checkpoint', 'trusted', 'rules', 'source', 'pinnedAt'];
const CHECKPOINT_MEMBERS = ['height', 'blockHash'];
const VALIDATOR_MEMBERS = ['identity', 'stake', 'status', 'validAt'];
const RULE_MEMBERS = ['shardSize', 'commitLock'];
const FINAL = 'final';
const INDETERMINATE = 'indeterminate';
const INVALID = 'invalid';

const isPlainObject = (value) => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const hasMembers = (value, required, optional = []) => isPlainObject(value)
  && required.every((member) => Object.hasOwn(value, member))
  && Object.keys(value).every((member) => required.includes(member) || optional.includes(member));
const isHeight = (value) => Number.isSafeInteger(value) && value >= 0;
const isHex64 = (value) => typeof value === 'string' && HEX64.test(value);
const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const quorumThreshold = (shardSize) => Math.floor((shardSize * 2) / 3) + 1;
const unproven = (cause) => Object.freeze({ disposition: 'unproven', cause });

/** The 64 lower-case hex digits of an Ed25519 identity spelled with or without `0x`, or null. */
function decodeIdentity(text) {
  const match = typeof text === 'string' ? IDENTITY.exec(text) : null;
  return match ? match[1] : null;
}

/** The 128 lower-case hex digits of an Ed25519 signature spelled with or without `0x`, or null. */
function decodeSignature(text) {
  const match = typeof text === 'string' ? SIGNATURE.exec(text) : null;
  return match ? match[1] : null;
}

/** Whether `text` is a UTC time `YYYY-MM-DDTHH:mm:ss(.sss)?Z` naming a real calendar instant. */
function isUtcTime(text) {
  const match = typeof text === 'string' ? UTC_TIME.exec(text) : null;
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  // setUTCFullYear takes the year literally; Date.UTC would map years 0-99 onto 1900-1999.
  const time = new Date(0);
  time.setUTCFullYear(year, month - 1, day);
  time.setUTCHours(hour, minute, second, 0);
  return time.getUTCFullYear() === year && time.getUTCMonth() === month - 1 && time.getUTCDate() === day
    && time.getUTCHours() === hour && time.getUTCMinutes() === minute && time.getUTCSeconds() === second;
}

function validatorValid(row) {
  return hasMembers(row, VALIDATOR_MEMBERS) && decodeIdentity(row.identity) !== null
    && typeof row.stake === 'string' && DECIMAL.test(row.stake)
    && (row.status === null || typeof row.status === 'string')
    && (row.validAt === null || isHeight(row.validAt));
}

/** The committee's identities without `0x`, or null when it is not a list of distinct identities. */
function parseCommittee(committee) {
  if (!Array.isArray(committee)) return null;
  const keys = committee.map(decodeIdentity);
  return keys.includes(null) || new Set(keys).size !== keys.length ? null : keys;
}

/** The operator pin with its committee decoded, or null when any member is missing, extra or malformed. */
function parsePin(pin) {
  if (!hasMembers(pin, PIN_MEMBERS) || !isHex64(pin.chainIdentity)) return null;
  if (typeof pin.source !== 'string' || pin.source.length === 0 || !isUtcTime(pin.pinnedAt)) return null;
  const { checkpoint, trusted, rules } = pin;
  if (!hasMembers(checkpoint, CHECKPOINT_MEMBERS) || !isHeight(checkpoint.height) || !isHex64(checkpoint.blockHash)) return null;
  if (!hasMembers(trusted, ['validators']) || !Array.isArray(trusted.validators)) return null;
  if (trusted.validators.length > MAX_VALIDATORS || !trusted.validators.every(validatorValid)) return null;
  if (!hasMembers(rules, RULE_MEMBERS, ['committee'])) return null;
  if (!Number.isSafeInteger(rules.shardSize) || rules.shardSize < 1 || typeof rules.commitLock !== 'boolean') return null;
  const committee = Object.hasOwn(rules, 'committee') ? parseCommittee(rules.committee) : undefined;
  if (committee === null) return null;
  return { chainIdentity: pin.chainIdentity, checkpoint, validators: trusted.validators, rules: { ...rules, committee } };
}

/** `{number, hash, content}` of a block whose exact content bytes hash to its stated hash, or null. */
function parseBlock(block) {
  if (!isPlainObject(block) || !isHeight(block.number) || !isHex64(block.hash)) return null;
  const text = block.contentBytes;
  if (typeof text !== 'string' || !text.isWellFormed() || Buffer.byteLength(text, 'utf8') > MAX_CONTENT_BYTES) return null;
  if (sha256Hex(Buffer.from(text, 'utf8')) !== block.hash) return null;
  let content;
  try {
    content = JSON.parse(text);
  } catch {
    return null;
  }
  return isPlainObject(content) ? { number: block.number, hash: block.hash, content } : null;
}

/** The signature map as `[identity, signature]` hex pairs, or null when it is too large or has a malformed entry. */
function parseSignatures(signatures) {
  if (!isPlainObject(signatures)) return null;
  const entries = Object.entries(signatures);
  if (entries.length > MAX_SIGNATURES) return null;
  const pairs = entries.map(([key, signature]) => [decodeIdentity(key), decodeSignature(signature)]);
  return pairs.every(([key, signature]) => key !== null && signature !== null) ? pairs : null;
}

/** The hash-checked, linked anchor and parent, the anchor's storage root and the sole proof entry, or null. */
function parseReply(reply) {
  if (!isPlainObject(reply) || !Array.isArray(reply.proofs) || reply.proofs.length !== 1) return null;
  const [entry] = reply.proofs;
  const anchor = parseBlock(reply.anchor);
  const parent = parseBlock(reply.anchorParent);
  if (!isPlainObject(entry) || !anchor || !parent) return null;
  const { round, signedMessage } = reply.anchor;
  const signatures = parseSignatures(reply.anchor.signatures);
  if (!(round === null || isHeight(round)) || !signatures) return null;
  if (anchor.content.number !== anchor.number || anchor.number !== parent.number + 1) return null;
  if (Object.hasOwn(parent.content, 'number') && parent.content.number !== parent.number) return null;
  if (anchor.content.previousHash !== parent.hash || reply.asOfBlock !== parent.number) return null;
  const tables = anchor.content.native_tables_hashes;
  const storageRoot = isPlainObject(tables) ? tables.native_storage_programs : undefined;
  if (!isHex64(storageRoot)) return null;
  return { anchor: { ...anchor, round, signedMessage, signatures }, parent, storageRoot, entry };
}

/** The set of identities (as pinned) of validators with active status whose `validAt` is at or below `height`. */
function activeIdentities(validators, height) {
  return new Set(validators
    .filter((row) => row.status === ACTIVE_STATUS && row.validAt !== null && row.validAt <= height)
    .map((row) => row.identity));
}

/**
 * The identities the anchor's committee is drawn from, spelled as pinned: the active validators in the parent's
 * peerlist, or every active validator when the peerlist names nobody or fewer active validators than the shard's
 * quorum while more are active.
 */
function signerPool(parentContent, rules, active) {
  const peerlist = Array.isArray(parentContent.peerlist) ? parentContent.peerlist : [];
  const listed = peerlist.filter((entry) => typeof entry === 'string' && entry.length > 0).map((entry) => entry.toLowerCase());
  const eligible = listed.length > 0 ? [...new Set(listed.filter((identity) => active.has(identity)))] : [...active];
  const undersized = eligible.length < quorumThreshold(rules.shardSize) && active.size > eligible.length;
  return undersized ? [...active] : eligible;
}

function signatureValid(message, key, signature) {
  let publicKey;
  try {
    publicKey = publicKeyFromRaw(Buffer.from(key, 'hex'));
  } catch {
    return false;
  }
  return ed25519Verify(message, Buffer.from(signature, 'hex'), publicKey);
}

/**
 * Whether valid signatures of distinct `members` (identities without `0x`) over the anchor's expected message reach
 * the shard's quorum. Under the commit lock the message is the round's precommit, which needs a positive round.
 */
function countQuorum(anchor, members, rules) {
  if (rules.commitLock && !(Number.isSafeInteger(anchor.round) && anchor.round > 0)) return false;
  const message = rules.commitLock ? `demos-precommit:${anchor.number}:${anchor.round}:${anchor.hash}` : anchor.hash;
  if (anchor.signedMessage !== message) return false;
  const bytes = Buffer.from(message, 'utf8');
  const signers = new Set();
  for (const [key, signature] of anchor.signatures) {
    if (members.has(key) && !signers.has(key) && signatureValid(bytes, key, signature)) signers.add(key);
  }
  return signers.size >= quorumThreshold(rules.shardSize);
}

function validatorSetHash(validators) {
  let text;
  try {
    text = nodeJcs(validators);
  } catch {
    return null;
  }
  return typeof text === 'string' ? sha256Hex(Buffer.from(text, 'utf8')) : null;
}

/**
 * The node's finality verdict for the anchor: `final`, `invalid` or `indeterminate`. The trusted-parent lookup is
 * built here from the pinned checkpoint alone, so a reply or caller can never supply it.
 */
function verifyRevocationFinality(proof, pin) {
  const { anchor, parent } = proof;
  const { checkpoint, validators, rules } = pin;
  const trustedBlockHash = (height) => (height === checkpoint.height ? checkpoint.blockHash : undefined);
  if (parent.content.validator_set_hash !== validatorSetHash(validators)) return INVALID;
  const active = activeIdentities(validators, Math.max(parent.number - 1, 0));
  if (rules.committee) {
    const activeKeys = new Set([...active].map(decodeIdentity));
    return countQuorum(anchor, new Set(rules.committee.filter((key) => activeKeys.has(key))), rules) ? FINAL : INVALID;
  }
  const parentTrusted = trustedBlockHash(parent.number) === parent.hash;
  if (active.size > rules.shardSize && !parentTrusted) return INDETERMINATE;
  const pool = signerPool(parent.content, rules, active);
  if (pool.length > rules.shardSize) return INDETERMINATE;
  return countQuorum(anchor, new Set(pool.map(decodeIdentity)), rules) ? FINAL : INVALID;
}

/** Whether the node's finalized head is synced and is exactly the quorum-verified anchor. */
function checkHead(head, anchor) {
  return isPlainObject(head) && head.nodeSynced === true && head.number === anchor.number
    && head.checkedThroughBlock === anchor.number && head.hash === anchor.hash;
}

function inputsValid({ chainIdentity, writer, logicalAddress }) {
  return isHex64(chainIdentity) && typeof writer === 'string' && WRITER.test(writer)
    && typeof logicalAddress === 'string' && logicalAddress.startsWith(MARKER_PREFIX) && logicalAddress.length > MARKER_PREFIX.length;
}

/**
 * Checks a node `getStorageProof` reply for the revocation marker at one native storage address.
 * `chainIdentity` is the lower-case 64-hex chain the pin must name; `writer` the seller's native address
 * (`0x` plus 64 lower-case hex); `logicalAddress` the marker's `dacs1-revoked:` logical address; `trustedFinality`
 * the operator pin `{chainIdentity, checkpoint:{height, blockHash}, trusted:{validators}, rules:{shardSize,
 * commitLock, committee?}, source, pinnedAt}`; `currentHead` the node's `getFinalizedHead` reply.
 * @returns {{disposition: 'present', height: number, blockHash: string} | {disposition: 'unproven', cause: string}}
 * `present` when the finalized parent block (its height and hash are returned) commits a record owned by `writer`
 * with the marker's program name, deleted or not. Otherwise `unproven` with the first failing cause:
 * `input_invalid`, `trust_pin_invalid`, `chain_mismatch`, `proof_malformed`, `checkpoint_mismatch`,
 * `finality_unproven`, `head_mismatch`, `proof_invalid`, `marker_address_determinism_unresolved` (the address holds
 * no record) or `marker_mismatch`. Never throws for malformed input.
 */
export function verifyRevocationMarkerProof(reply, options) {
  const { chainIdentity, writer, logicalAddress, trustedFinality, currentHead } = isPlainObject(options) ? options : {};
  if (!inputsValid({ chainIdentity, writer, logicalAddress })) return unproven('input_invalid');
  const pin = parsePin(trustedFinality);
  if (!pin) return unproven('trust_pin_invalid');
  if (pin.chainIdentity !== chainIdentity) return unproven('chain_mismatch');
  const proof = parseReply(reply);
  if (!proof) return unproven('proof_malformed');
  const { anchor, parent, storageRoot, entry } = proof;
  if (parent.number !== pin.checkpoint.height || parent.hash !== pin.checkpoint.blockHash) return unproven('checkpoint_mismatch');
  if (verifyRevocationFinality(proof, pin) !== FINAL) return unproven('finality_unproven');
  if (!checkHead(currentHead, anchor)) return unproven('head_mismatch');
  const storage = verifyRevocationStorage(entry, { storageRoot, expectedAddress: entry.storageAddress });
  if (storage.status === 'absent') return unproven('marker_address_determinism_unresolved');
  if (storage.status !== 'present') return unproven('proof_invalid');
  const { owner, programName } = storage.record;
  if (owner !== writer || programName !== logicalToStorageProgramName(logicalAddress)) return unproven('marker_mismatch');
  return Object.freeze({ disposition: 'present', height: parent.number, blockHash: parent.hash });
}
