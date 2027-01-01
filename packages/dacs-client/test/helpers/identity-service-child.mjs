// The parent owns cleanup of both fixture directories across the process stop.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { delegatedPurchase, world } from './wire-client-fixture.mjs';

const t = { after() {} }, w = await world(t);
const seller = async (_url, { body }) => {
  const { scope, requestId } = JSON.parse(body), path = DACS_SELLER_SESSION_PATHS.bootstrap;
  const sessionNonce = 'c'.repeat(64), expiresAt = w.state.time + 600000;
  const request = { ...scope, requestId, method: 'POST', path, route: path, bodyHash: sha256Hex(body), wireBodyHash: null,
    nonce: sessionNonce, expiresAt, generation: null };
  const text = canonicalize({ request, sessionNonce, expiresAt });
  const { signSessionAnswer } = await import('../../../dacs-seller/src/dacs/seller-session-answer.mjs');
  const proof = await signSessionAnswer({ wire: { signer: w.seller, readSigner: () => w.seller }, publicEndpoint: w.publicEndpoint,
    path, requestId, requestBytes: Buffer.from(body), status: 200, bodyBytes: Buffer.from(text), jobId: scope.jobId, buyer: scope.buyer, now: () => w.state.time });
  return new Response(text, { headers: { 'content-type': 'application/json', 'x-dacs-session-answer': proof } });
};
const p = await delegatedPurchase(t, w, { seller });
const { delegation } = await p.service.identityRequest(p.get(), w.buyer.address);
const signature = w.buyer.sign(Buffer.from(delegation.message)).toString('base64url');
await new Promise(resolve => process.send({ path: p.db.location(), id: p.op.id, journal: w.requests.path, signature }, resolve));
await p.service.agreementDelegation(p.get(), signature);
process.kill(process.pid, 'SIGKILL');
