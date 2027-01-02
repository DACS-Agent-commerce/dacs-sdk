import { savedProposal } from './talk-schema.mjs';
import { createPublicKey } from 'node:crypto';
import { canonicalize, ed25519Verify, sha256Hex } from '@kynesyslabs/dacs';
import { directAgreement, finalizeFixedPriceAgreementContributions } from '@kynesyslabs/dacs/negotiate';
import { classifyPurchase, parseRelay } from '@kynesyslabs/dacs/wire';

const refuse = code => ({ ok: false, code });
const plain = value => JSON.parse(canonicalize(value));
const CLAIM = /^did:demos:agent:([0-9a-f]{64})$/;

/** True only for a signature by the key that the claim itself names. */
export function signedByClaim(claim, bytes, value) {
  const [, key] = CLAIM.exec(claim) ?? [], raw = typeof value === 'string' ? Buffer.from(value, 'base64url') : null;
  if (!key || raw?.length !== 64 || raw.toString('base64url') !== value) return false;
  return ed25519Verify(bytes, raw, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key, 'hex').toString('base64url') }, format: 'jwk' }));
}

/** The check of one side's signature on the Agreement. The caller compares the claim with the role. */
export const verifyAgreementContribution = ({ party, algorithm, value, signedBytes }) =>
  algorithm === 'ed25519' && signedByClaim(party, signedBytes, value) ? 'valid' : 'invalid';

/** Both saved signatures belong to the parties of this talk and give the saved final again, byte for byte. */
export async function verifySavedAgreement(row, record, verify = verifyAgreementContribution) {
  const { plan, contributions, finalized } = record?.agreement ?? {};
  if (!plan || !Array.isArray(contributions) || contributions.length !== 2) return false;
  if (['buyer', 'seller'].some(role => contributions.find(part => part?.role === role)?.party !== row.binding?.[role] || !row.binding[role])) return false;
  try { return canonicalize(await finalizeFixedPriceAgreementContributions(plan, contributions, verify)) === canonicalize(finalized); }
  catch { return false; }
}

/** The saved evidence that ends a talk before its closure. */
export function endEvidence(_row, _record, item) {
  if (item?.kind === 'contradiction') return { blocker: true, cause: 'channel-failure' };
  return ['abort-before-closure', 'peer-abort'].includes(item?.kind) ? { blocker: true, cause: 'aborted' } : { blocker: false };
}

/**
 * The saved talk in the form the converter reads. `authority` comes from the seller's own check records and `ends` from the
 * command key, never from the message. Null while one of them is missing.
 */
export function agreementTalk(row, { authority, ends, staged }) {
  const { jobId, entry, signatureSlots: slots, openings, binding: { seller }, reviewTarget, arrivals } = row;
  if (!authority || !ends || !entry?.unsigned || !slots.entry?.signature || !openings?.buyer || !openings.seller) return null;
  const { target, signature } = slots.agreement ?? {}, copy = name => row[name] !== undefined && { [name]: row[name] };
  const { bytes, arrivedAt: observedAt, label, packetId } = staged ?? {}, first = arrivals?.[packetId] ?? observedAt;
  return {
    storeVersion: 1, revision: row.revision, operationId: jobId, binding: { role: 'seller', jobId, authority },
    entry: { ...entry.unsigned, signature: { signatureVersion: '1', signer: seller, algorithm: 'ed25519', value: slots.entry.signature } },
    openings: { buyer: openings.buyer, seller: openings.seller }, paused: row.paused, stopped: row.stopped, B: row.B, lastClock: row.lastClock,
    ends, settings: row.settings, ...copy('terminalCause'), ...copy('closedAt'), ...copy('purchase'), ...copy('agreementApproval'),
    signatureSlots: target ? { agreement: { ...target, ...(signature && { signature: { party: seller, algorithm: 'ed25519', value: signature } }) } } : {},
    ...(reviewTarget?.approval && { reviewTarget: reviewTarget.approval }),
    ...(row.boundHash && { agreementBinding: { agreementHash: row.boundHash, generation: row.boundGeneration }, generation: row.boundGeneration }),
    ...(first !== undefined && { firstArrival: first }),
    ...(staged && { staged: { kind: 'propose', bytes: new Uint8Array(Buffer.from(bytes, 'base64url')), label, observedAt } }),
  };
}

/**
 * The converter over the seller's saved records. `readAuthority(jobId)` and `readEnds(jobId)` are synchronous. A missing reader,
 * an unfinished stop or a changed record gives a refusal. Nothing here signs, sends or saves.
 */
export function createAgreementReader({ talk, lifecycle, now, talkAllowed, readAuthority, readEnds }) {
  const proposals = row => (row?.staged ?? []).filter(savedProposal);
  function hostFor(nowMs, label) {
    return Object.freeze({ role: 'seller', nowMs, talkAllowed: id => talkAllowed(id) === true, verifyAgreementContribution,
      lifecycle: Object.freeze({ load: (role, id) => lifecycle.load(role, id) }),
      talk: Object.freeze({ parseRelay, classifyPurchase, async load(role, id) {
        const loaded = await talk.load(role, id), row = loaded.record;
        if (loaded.status !== 'ok') return { status: loaded.status };
        if (row.closedAt === undefined && (row.heldAbort || row.contradictions?.length)) return { status: 'unavailable' };
        try {
          const record = agreementTalk(row, { authority: readAuthority(id), ends: readEnds(id), staged: label && proposals(row).find(item => item.label === label) });
          return record ? { status: 'ok', record } : { status: 'missing' };
        } catch { return { status: 'unavailable' }; }
      } }) });
  }
  // `bytes` only names the proposal. What is read are the bytes that were saved when it arrived.
  async function convert(nowMs, jobId, operation, input) {
    if (operation !== 'decode') return directAgreement(hostFor(nowMs), jobId, operation, input);
    const label = sha256Hex(input), host = hostFor(nowMs, label), read = await host.talk.load('seller', jobId);
    return read.record?.staged ? directAgreement(host, jobId, 'decode', read.record.staged) : refuse('missing');
  }
  return Object.freeze({
    /** For the worker: the packet, also one that is only good for a refusal, or the refusal with its code. */
    async receive(host, jobId, operation, input) {
      const result = await convert(host.nowMs ?? now, jobId, operation, input);
      return result.ok ? plain(result.value) : refuse(result.code);
    },
    /** For the permission to sign: the checked value or null. */
    async decide(host, jobId, operation, input) {
      const result = await convert(host.nowMs ?? now, jobId, operation, input);
      return result.ok && !result.refusalOnly ? plain(result.value) : null;
    },
    proposalBytes(row, packetId) {
      const saved = proposals(row).find(item => item.packetId === packetId);
      return saved ? new Uint8Array(Buffer.from(saved.bytes, 'base64url')) : null;
    },
    /** Saved proposals that still wait for their first full check. */
    waiting: row => proposals(row).filter(item => item.verdict === undefined)
      .map(({ bytes, arrivedAt }) => ({ kind: 'propose', bytes: new Uint8Array(Buffer.from(bytes, 'base64url')), observedAt: arrivedAt })),
  });
}
