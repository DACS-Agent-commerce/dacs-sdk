// One paid purchase of the delegated buyer world whose buyer is killed and reopened between the payment commands of its two lanes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { canonicalSellerSettlementId, contentHash, paymentEvidenceAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');

await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
const { resignedAnswer } = await import('./resigned-answer.mjs');

const CHILD = fileURLToPath(new URL('../fixtures/alternate-command-lanes-child.mjs', import.meta.url));
export const PAYMENTS = DACS_SELLER_HTTP_PATHS.payments;
const COMMANDS = '/dacs/v1/sessions/commands';
export const ALT_HASH = sha256Hex('TEST-alt-command-lane');
const RAIL = 'demos-native:DEM';
const PHASE = 2;

export const protocolOf = (b, p) => b.stored(p.id).state.protocol;
export const decodeBody = (entry) => JSON.parse(Buffer.from(entry.bodyB64, 'base64url').toString('utf8'));
const bodyOf = (request) => JSON.parse(request.body.toString('utf8'));
export const paymentEntries = (map) => Object.entries(map ?? {}).filter(([, entry]) => entry.route === PAYMENTS);
export const sentPayments = (b) => b.sent(COMMANDS).map(bodyOf).filter((body) => body.body.route === PAYMENTS);
export const altOf = (txHash, blockNumber = 9) => ({
  txHash,
  blockNumber,
  signerDiffers: true,
  observedAt: new Date().toISOString(),
  eligible: true,
});

export function killAfterCheckingLanes(savedBuyer, operationId, expectPrimary, expectAlternate) {
  const child = spawnSync(process.execPath, [...process.execArgv, CHILD, JSON.stringify({
    dbPath: savedBuyer,
    operationId,
    expectPrimary,
    expectAlternate,
  })], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

export function restartAfterKill(b, p, savedBuyer, expectPrimary, expectAlternate) {
  killAfterCheckingLanes(savedBuyer, p.id, expectPrimary, expectAlternate);
  const row = b.db.prepare('SELECT terms FROM operations WHERE id = ?').get(p.id);
  const savedTerms = row.terms, savedHash = b.db.prepare('SELECT terms_hash FROM operations WHERE id = ?').get(p.id).terms_hash;
  const aligned = JSON.parse(savedTerms);
  aligned.protocol.wireProfile = { ...aligned.protocol.wireProfile, chainIdentity: aligned.domain.chainIdentity };
  b.writeStore('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?', JSON.stringify(aligned), contentHash(aligned), p.id);
  b.restart();
  b.writeStore('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?', savedTerms, savedHash, p.id);
}

export function signedAlternateAnswer(b, jobId, txHash) {
  const evAddr = paymentEvidenceAddress(jobId, RAIL, PHASE);
  const settlementId = canonicalSellerSettlementId({ kind: 'demos', txHash });
  return resignedAnswer(b, () => ({
    status: 'payment-evidenced',
    jobId,
    settlementId,
    evidenceAddress: evAddr,
    signedProjection: JSON.stringify({ hash: sha256Hex('TEST-alt-proj'), content: { from: 'TEST-seller' } }),
    delivery: { status: 'delivery-ready', logicalAddress: `dacs4:deliverable:${jobId}` },
  }), 200);
}

export function withheldAnswer(b) {
  const cause = ['explicit', 'resume', 'required'].join('_');
  return resignedAnswer(b, () => ({ error: 'seller_stopped', message: 'TEST stopped', cause }), 503);
}

// `checked` holds the policy, the seller host's inputs and the context source of an order that becomes two-sided once its seller committed.
export async function setupPaid(t, checked = null) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-alt-lanes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const savedBuyer = join(dir, 'state.sqlite');
  const b = await delegatedBuyerWorld(t, { paid: true, savedBuyer, createBuyer: true, ...(checked && { checked: checked.policy, paidHost: checked.paidHost }) });
  const p = b.purchase({ agreementContext: checked?.agreementContext ?? DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: b.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: b.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
  const presentationSignature = b.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: presentationSignature });
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(request.agreementMessage) });
  if (checked) {
    // The seller committed before the buyer's check. Save its admission before approval.
    await b.savedAsChecked(p);
    const { terms, state } = b.stored(p.id);
    assert.equal(terms.protocol.partyCheck, 'two-sided');
    assert.ok(state.protocol.versionAdmission);
  }
  await b.handOff(p);
  return { b, p, savedBuyer, jobId: b.stored(p.id).terms.protocol.jobId };
}
