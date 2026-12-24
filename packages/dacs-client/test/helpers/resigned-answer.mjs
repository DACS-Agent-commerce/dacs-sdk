// A changed seller answer that still authenticates: the delegated buyer world's front keeps the host's answer to a command and
// its derived request, and the outer response is signed again with the running host's own seller key.
import { canonicalize } from '@kynesyslabs/dacs';
import { signWireResponse } from '@kynesyslabs/dacs/wire';

const PEER = 'x-dacs-seller-peer', DERIVED = 'x-dacs-derived-request';
const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));

/**
 * Returns a `changeNext` change for delegated buyer world `b`: it keeps the host's answer to a command and its derived request,
 * replaces the result answer with `replace(answer)` and signs the outer response again with the seller's own key under `status`,
 * so the changed answer authenticates.
 */
export const resignedAnswer = (b, replace, status = 200) => async (answer) => {
  const derived = JSON.parse(Buffer.from(answer.headers[DERIVED], 'base64url').toString('utf8')), outer = json(answer.body), { binding } = b.admission, { sellerKey } = b.host.native;
  const text = canonicalize({ ...outer, result: { answer: replace(outer.result.answer) } });
  const peer = await signWireResponse(derived.envelope.payload, status, text, { signer: { claim: sellerKey.claim, sign: (bytes) => sellerKey.sign(bytes) }, binding,
    local: b.admission.currentLocal(), purchaseProfile: binding.profile, now: b.now() });
  return { status, headers: { ...answer.headers, [PEER]: peer }, body: Buffer.from(text) };
};
