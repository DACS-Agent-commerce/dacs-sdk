// The seller approvers' testnet Listing admission binder and the admission callback's request boundary, on the approvers and the
// callback themselves: a bind the approvers refuse leaves them unbound, and a request the callback refuses is refused before any
// node read or log write.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactAuthority, T0 } from './helpers/d5-policy-fixtures.mjs';

const { sellerApprovalFromConfig } = await import('../src/cli/config.mjs');
const { createSellerApprovers } = await import('../src/cli/seller-approvers.mjs');
const { createOperatorBuyerAccess } = await import('../src/devnet-demo/buyer-access.mjs');
const { createTestnetListingAdmission, TESTNET_ADMISSION_KINDS } = await import('../src/devnet-demo/testnet-listing-admission.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { seller: fixtureSeller } = await import('./helpers/protocol-fixture.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const JOB = '01J8N4YV7YVYQ4DB7M8T000001', OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T000002';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// A new private directory, removed after the test.
function privateDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-admission-binder-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const listing = fixtureListing(fixtureSeller, { now: T0 });
// The retained stage-5 record of `listing`: an adopted one holds no signed projection, a local one holds its projection.
const stage5Of = (change = {}) => ({ listing, origin: 'adopted', signedProjection: null, reference: { nativeAddress: 'TEST-native-address', transactionRef: { value: 'TEST-tx' } }, ...change });
const transportBinding = Object.freeze({ network: 'TEST-network' });
const sessionOf = (binding = transportBinding) => ({ transport: { transportBinding: binding } });

// The approvers over a new directory, in policy mode, stopped after the test.
async function approversOf(t) {
  const approvers = await createSellerApprovers({ config: { sellerApproval: sellerApprovalFromConfig({ sellerApproval: null }) }, dataDirectory: privateDirectory(t),
    claim: fixtureSeller.claim, listing, buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }), sellerSessions: { durableSessionOf: () => null },
    observePayment: () => null, artifactAuthority, manualApprovalSignal: new AbortController().signal, now: () => T0 });
  t.after(() => approvers.stop().catch(() => {}));
  return approvers;
}
const bindInput = (change = {}) => ({ stage5: stage5Of(), session: sessionOf(), binding: {}, observeIdentity: () => null, ...change });
const refused = (approvers, input) => assert.throws(() => approvers.bindFinalizedAdmission(input), { code: 'seller_capability_unavailable', capability: 'approval' });

test('the approvers refuse to bind a testnet admission before the source binding, to another session, and to a stage-5 record that is not this Listing\'s', async (t) => {
  const approvers = await approversOf(t);
  refused(approvers, bindInput());
  approvers.bindSourceBinding(transportBinding);
  const local = { origin: 'local-stages', signedProjection: { TEST: 'projection' } };
  const cells = {
    'another session\'s transport binding': bindInput({ session: sessionOf({ ...transportBinding }) }),
    'no session': bindInput({ session: undefined }),
    'no stage-5 record': bindInput({ stage5: undefined }),
    'a stage-5 record of another Listing': bindInput({ stage5: stage5Of({ listing: { ...listing, listingId: 'TEST-other-listing' } }) }),
    'a stage-5 record without its reference': bindInput({ stage5: stage5Of({ reference: undefined }) }),
    'a stage-5 record without its transaction reference': bindInput({ stage5: stage5Of({ reference: { nativeAddress: 'TEST-native-address' } }) }),
    'an adopted record with a signed projection': bindInput({ stage5: stage5Of({ signedProjection: {} }) }),
    'a local record without a signed projection': bindInput({ stage5: stage5Of({ origin: 'local-stages', signedProjection: null }) }),
    'a record of an unknown origin': bindInput({ stage5: stage5Of({ origin: 'TEST-origin', signedProjection: null }) }),
  };
  for (const [label, input] of Object.entries(cells)) assert.throws(() => approvers.bindFinalizedAdmission(input), { code: 'seller_capability_unavailable', capability: 'approval' }, label);
  assert.doesNotThrow(() => approvers.bindFinalizedAdmission(bindInput({ stage5: stage5Of(local) })), 'the refused binds left the approvers unbound, and a local record with its projection binds');
  refused(approvers, bindInput());
});

test('the approvers refuse a second testnet admission bind and a bind after stop', async (t) => {
  const approvers = await approversOf(t);
  approvers.bindSourceBinding(transportBinding);
  approvers.bindFinalizedAdmission(bindInput());
  refused(approvers, bindInput());
  const stopped = await approversOf(t);
  stopped.bindSourceBinding(transportBinding);
  await stopped.stop();
  refused(stopped, bindInput());
});

test('the admission callback refuses missing or malformed bytes, a wrong hash or job, another kind and another phase before any node read or log write', async () => {
  const touched = [];
  const watch = (name) => new Proxy({}, { get(_target, key) { touched.push(`${name}.${String(key)}`); return undefined; } });
  const admit = createTestnetListingAdmission({ stage5: stage5Of(), session: watch('session'), binding: watch('binding'), observeIdentity: () => { touched.push('observeIdentity'); },
    admissionLog: { append: async () => { touched.push('append'); } } });
  const bytesOf = (content) => JSON.stringify({ content });
  const kind = TESTNET_ADMISSION_KINDS[0], good = bytesOf({ jobId: JOB, artifactKind: kind });
  const ask = (change) => admit({ jobId: JOB, listingPin: listingPin(listing), requestBytes: good, approvalHash: sha256(good), phase: 'sign-refusal', signal: new AbortController().signal, ...change });
  const cells = {
    'no bytes': { requestBytes: undefined },
    'bytes that are not JSON': { requestBytes: 'TEST not json', approvalHash: sha256('TEST not json') },
    'bytes without content': { requestBytes: '{}', approvalHash: sha256('{}') },
    'a hash of other bytes': { approvalHash: sha256('TEST other bytes') },
    'a request of another job': { jobId: OTHER_JOB },
    'another job named in the bytes': { requestBytes: bytesOf({ jobId: OTHER_JOB, artifactKind: kind }), approvalHash: sha256(bytesOf({ jobId: OTHER_JOB, artifactKind: kind })) },
    'a kind outside the two pre-payment kinds': { requestBytes: bytesOf({ jobId: JOB, artifactKind: 'SettlementEvidence' }), approvalHash: sha256(bytesOf({ jobId: JOB, artifactKind: 'SettlementEvidence' })) },
    'a request with no kind': { requestBytes: bytesOf({ jobId: JOB }), approvalHash: sha256(bytesOf({ jobId: JOB })) },
    'another phase': { phase: 'TEST-phase' },
    'no phase': { phase: undefined },
  };
  for (const [label, change] of Object.entries(cells)) assert.deepEqual(await ask(change), { disposition: 'refused' }, label);
  assert.deepEqual(touched, [], 'each is refused before the session, the binding, the node or the log is touched');
});
