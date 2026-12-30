import { writeSync } from 'node:fs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { waitingPurchase, T0, world } from './wire-client-fixture.mjs';

const [file, id, cut] = process.argv.slice(2);
const stop = () => process.kill(process.pid, 'SIGKILL');
const t = { after() {} };
const w = await world(t);
const p = await waitingPurchase(t, w, async (url, { body }) => {
  writeSync(1, sha256Hex(body) + '\n');
  if (cut === 'sent') stop();
  const path = new URL(url).pathname;
  const { requestId, scope } = JSON.parse(body);
  const nonce = sha256Hex(requestId), expiresAt = T0 + 600_000;
  const request = { ...scope, method: 'POST', path, route: path, requestId, bodyHash: sha256Hex(body), wireBodyHash: null, nonce, expiresAt, generation: null };
  const text = canonicalize({ request, sessionNonce: nonce, expiresAt });
  const issuedAt = T0 + (cut === 'late' ? 480_001 : 479_999);
  const { signSessionAnswer } = await import('../../../dacs-seller/src/dacs/seller-session-answer.mjs');
  const proof = await signSessionAnswer({ wire: { signer: w.seller, readSigner: () => w.seller }, publicEndpoint: w.publicEndpoint, path, requestId,
    requestBytes: Buffer.from(body), status: 200, bodyBytes: Buffer.from(text), jobId: scope.jobId, buyer: scope.buyer, now: () => issuedAt });
  if (cut === 'saving') {
    // Let verification finish in time, advancing one millisecond per clock read through validation.
    let time = T0 + 479_997;
    Object.defineProperty(w.state, 'time', { get: () => time++ });
  } else w.state.time = issuedAt;
  return new Response(text, { headers: { 'x-dacs-session-answer': proof } });
});
p.reopen(file);
const row = p.ops.get(p.op.accountId, id);
let signature;
if (cut === 'delegated') {
  signature = w.buyer.sign(Buffer.from(row.state.protocol.delegationMessage)).toString('base64url');
  const transition = p.ops.transition;
  p.ops.transition = (...args) => {
    const saved = transition(...args);
    if (saved.state.protocol.sessionDelegation.signature) queueMicrotask(stop);
    return saved;
  };
} else if (cut !== 'sent') w.state.time = T0 + 479_990;
try {
  const { message } = await p.service.agreementDelegation(row, signature);
  writeSync(1, sha256Hex(message));
} catch (error) {
  if (error.code !== 'context_generated_at') throw error;
  writeSync(1, error.message);
}
stop();
