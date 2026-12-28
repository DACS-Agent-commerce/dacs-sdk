// A command world and a paid world whose hosts sign with the seller's real key (openSellerKey over a key file), so every answer passes the
// key's own body checks, and the broken proposals whose refusal follows from their signed body alone.
import { canonicalize, identityBundleHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { importSellerKey } from './seller-key-fixture.mjs';

// The seller key module is loaded through the fixture's loader spy before anything that imports it.
await importSellerKey();
const { countedKeyRoles } = await import('./counted-key-roles.mjs');
const { effectCommand, mint, openContext, proposalOf, purchaseWorld, restart } = await import('./delegated-command-world.mjs');
const { paidDelegatedHostWorld } = await import('./delegated-host.mjs');
const { buyer, testWallet } = await import('./protocol-fixture.mjs');

/**
 * A purchase world (delegated-command-world.mjs) started with the real key. `key.asked` lists the read-only purposes asked for a
 * `delegated-refusal`, a `refusal` or any other answer, in order, and `key.evidence` what came with each `delegated-refusal`. Around a
 * delegated refusal's signature, while set, `key.stop` runs right before it and may throw, `key.live(live)` answers the key in place of
 * the host's own `live` check, and `key.signed` runs right after it. `again(options)` restarts the host over the same files with the same key.
 */
export async function realKeyWorld(t, options) {
  const w = await purchaseWorld(t, options), roles = await countedKeyRoles(t);
  const key = { asked: [], evidence: [], stop: null, live: null, signed: null };
  const signer = { claim: roles.key.claim, sign: roles.key.sign, integritySigner: roles.key.integritySigner, readOnlyAnswerSigner: async (request) => {
    key.asked.push(request.purpose);
    if (request.purpose !== 'delegated-refusal') return roles.key.readOnlyAnswerSigner(request);
    key.evidence.push(request.evidence);
    const role = await roles.key.readOnlyAnswerSigner(key.live === null ? request : { ...request, live: () => key.live(request.live) });
    return { claim: role.claim, sign: async (bytes) => { key.stop?.(); const signature = await role.sign(bytes); key.signed?.(); return signature; } };
  } };
  const again = (changes = {}) => restart(w, { signer, ...changes });
  await again();
  return Object.assign(w, { key, signer, again });
}

/**
 * A paid delegated world (delegated-host.mjs, with its `options`) whose host signs with the real key. `key.asked` lists the read-only
 * purposes the host asked the key for, in order, and `key.signed` those the key signed under.
 */
export async function realKeyPaidWorld(t, options = {}) {
  const roles = await countedKeyRoles(t), key = { asked: [], signed: [] };
  const signer = { claim: roles.key.claim, sign: roles.key.sign, integritySigner: roles.key.integritySigner, readOnlyAnswerSigner: async (request) => {
    key.asked.push(request.purpose);
    const role = await roles.key.readOnlyAnswerSigner(request);
    return { claim: role.claim, sign: async (bytes) => { const signature = await role.sign(bytes); key.signed.push(request.purpose); return signature; } };
  } };
  return Object.assign(await paidDelegatedHostWorld(t, { ...options, capabilities: (built) => ({ ...built, signer }) }), { key });
}

const signatureOf = (bundle, signWith) => signWith.signBytes(Buffer.from(`dacs-bundle-presentation:v1:${identityBundleHash(bundle)}`, 'utf8')).toString('base64url');

/** The broken proposals by name: `{ status, error, broken(request, w) }`, `broken` returning the payload to send for the good `request`. */
export const BROKEN_PROPOSALS = Object.freeze({
  'another job': { status: 409, error: 'peer_job_mismatch', broken: (request) => ({ ...request, jobId: '01J8N4YV7YVYQ4DB7M8T4CZZZZ' }) },
  'another proposal hash': { status: 409, error: 'peer_proposal_mismatch', broken: (request) => ({ ...request, transportIdentity: { ...request.transportIdentity, proposalHash: 'f'.repeat(64) } }) },
  'a bundle that is not normative': { status: 422, error: 'buyer_bundle_invalid', broken: (request) => ({ ...request, buyerIdentityBundle: { ...request.buyerIdentityBundle, bundleVersion: '9' } }) },
  'a bundle another key signed': { status: 422, error: 'buyer_bundle_unauthenticated', broken: (request) => {
    const { presentation, ...unsigned } = request.buyerIdentityBundle;
    const signature = signatureOf(request.buyerIdentityBundle, testWallet(99));
    return { ...request, buyerIdentityBundle: { ...unsigned, presentation: { ...presentation, signatures: presentation.signatures.map((entry) => ({ ...entry, signature })) } } };
  } },
});

/** Session `n` of the world with its context open and its good proposal `request`: `{ s, request }`. */
export async function openPurchase(w, n = 1) {
  const s = await mint(w, n);
  await openContext(w, s);
  return { s, request: await proposalOf(w, s) };
}
/** The proposal command of session `s` under `requestId` with `payload`. */
export const proposalCommand = (s, payload, requestId = 'TEST-proposal') => effectCommand(s, DACS_SELLER_HTTP_PATHS.proposals, requestId, payload);
/** The one text a final refusal of `request` is signed in. */
export const refusalText = (request, error, message) => canonicalize({ request, result: { answer: { error, ...(message === undefined ? {} : { message }) } } });
export { buyer };
