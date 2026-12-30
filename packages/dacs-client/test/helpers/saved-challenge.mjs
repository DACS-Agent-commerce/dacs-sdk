import assert from 'node:assert/strict';
import { register } from 'node:module';
import '../../../../test/wire/privateProfile.mjs';

register('./approval-release.mjs', import.meta.url, { data: {} });
const { sellerWorld, delegatedPurchase, savedBegin, JOB, T0 } = await import('./wire-client-fixture.mjs');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_HEADER: header, DACS_SELLER_HTTP_PATHS, wireEnvelopeSigningBytes, wireRequestHash } = await import('@kynesyslabs/dacs/wire');
const { commandExpectation } = await import('../../src/dacs/delegated-commands.mjs');
const { buyerPolicyDigest, createTwoSidedVet } = await import('../../src/dacs/two-sided-vet.mjs');
const { verifiedChallengePeer } = await import('../../src/dacs/seller-session-command-client.mjs');
const { sealedSessionAnswer, sessionRequestKey } = await import('../../src/dacs/seller-session-records.mjs');

const encode = value => Buffer.from(canonicalize(value)).toString('base64url');
const sign = (payload, key) => ({ payload, signature: key.sign(wireEnvelopeSigningBytes(payload)).toString('base64url') });
const derived = 'x-dacs-derived-request';
const challenge = { sessionNonce: sha256Hex('challenge'), expiresAt: T0 + 600000 };

function response(f, command) {
  const { request: expected } = commandExpectation({ sessionCommandCapability: { generation: 1 } }, command);
  assert.equal(expected.route, DACS_SELLER_HTTP_PATHS.contextChallenge);
  const request = { ...expected, wireBodyHash: sha256Hex('{}'), nonce: Buffer.alloc(24, 3).toString('base64url'), expiresAt: T0 + 10000 };
  const payload = { version: '1', kind: 'request', method: 'POST', path: request.route, jobId: JOB, buyer: f.buyer.claim,
    seller: f.seller.claim, listingPin: f.pin, profile: f.binding.profile, nonce: request.nonce, expiresAt: request.expiresAt,
    bodyHash: request.wireBodyHash, agreementHash: request.contextScopeHash };
  const envelope = { ...sign(payload, f.session), delegation: f.delegation };
  const body = Buffer.from(canonicalize({ request, result: { answer: challenge } }));
  const peer = sign({ ...payload, kind: 'response', bodyHash: sha256Hex(body), requestHash: wireRequestHash(payload), status: 200 }, f.seller);
  return { status: 200, body, headers: { [header]: encode(peer), [derived]: encode({ request, envelope }) } };
}

// Start just after the identity presentation, with only the challenge left to ask.
export async function pendingChallenge(t) {
  t.mock.method(Date, 'now', () => T0);
  const f = await sellerWorld(t), sent = [], currentProfile = f.binding.profile;
  const purchase = await delegatedPurchase(t, f, {
    configureTerms(terms) {
      terms.network = 'testnet';
      terms.domain = { network: terms.network, chainIdentity: currentProfile.chainIdentity };
      Object.assign(terms.protocol, { partyCheck: 'two-sided', policyDigest: buyerPolicyDigest(currentProfile) });
    },
    protocolPatch: { sessionBegin: savedBegin(f), sessionDelegation: f.delegation, identity: {}, challenge,
      buyerBundle: { sessionNonce: challenge.sessionNonce }, sessionCommandCapability: { token: 'test-capability', generation: 1, expiresAt: challenge.expiresAt } },
    seller: { async send(input) {
      input.beforeTransmit();
      const command = JSON.parse(input.body);
      sent.push(command.requestId);
      return response(f, command);
    } }
  });
  const unused = () => assert.fail('unexpected vet or wallet work');
  purchase.config.twoSidedVet = createTwoSidedVet({ currentProfile, accountId: purchase.op.accountId, ownList: { read: unused },
    clock: () => ({ now: T0, uncertainty: 0 }), registry: unused, credentials: { read: unused }, requirementFor: unused,
    write: unused, signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused } });
  purchase.db.prepare('UPDATE operations SET job_id=? WHERE id=?').run(JOB, purchase.op.id);
  purchase.reopen();
  const accept = () => purchase.service.sessionIdentityAccept(purchase.get());
  return { purchase, accept, sent };
}

export function altered(row, field, change) {
  const copy = structuredClone(row), p = copy.state.protocol;
  const key = sessionRequestKey(p.contextChallenge.requestId), record = p.sellerRequests[key];
  const name = field === 'seller' ? header : derived;
  const value = JSON.parse(Buffer.from(record.answer.headers[name], 'base64url'));
  change(field === 'seller' ? value : value.envelope);
  record.answer.headers[name] = encode(value);
  if (field === 'seller') p.peer = record.answer.headers[name];
  record.answer = sealedSessionAnswer(key, record.path, record.bodyHash, record.answer);
  return copy;
}

export { challenge, verifiedChallengePeer };
