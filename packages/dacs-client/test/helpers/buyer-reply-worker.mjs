await import('../../../../test/wire/privateProfile.mjs');
import { once } from 'node:events';
import { join } from 'node:path';
const { openDatabase, createOperationStore, transaction } = await import('./composed-purchase-store.mjs');
const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');
const { composePurchaseChecks, composeTwoSidedVet } = await import('../../src/host/purchase-checks.mjs');
const { joinTwoSidedVet } = await import('../../src/dacs/two-sided-vet.mjs');
const { createSellerRequestRecords } = await import('../../src/dacs/protocol-purchases.mjs');
const { createSellerSessionCommandClient } = await import('../../src/dacs/seller-session-command-client.mjs');
const { createFsFencedSessionStore } = await import('../../../../dist/agent/fencedSessionStoreFs.js');
const { authenticateInCodeRecipeSnapshot } = await import('../../../../dist/registry/inCodeRecipe.js');
const { ed25519Verify, publicKeyFromRaw } = await import('../../../../dist/crypto/ed25519.js');

const [{ path, id, at, accountId, list, mode }] = await once(process, 'message');
const now = () => at, db = openDatabase(path, { twoSided: true }), store = createSqlitePurchaseStore();
const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now });
const operation = ops.get(accountId, id);
const { terms: { protocol: { wireProfile: currentProfile }, seller: { claim: seller } } } = operation;
const journal = { entriesSync: () => [] }, claimsKey = () => 'TEST';
const ctx = { db, store, ops, now, journal, claimsKey };
const unexpected = () => { throw new Error('unexpected external call'); };
const { twoSidedPorts } = composePurchaseChecks({ ...ctx, accountId, currentProfile, finalResultFrom: 'not-active', chain: { getIdentities: unexpected }, credentialAges: unexpected });
const registryStore = await createFsFencedSessionStore({ dir: join(path, '..', 'registry') });
const signer = list.signature.signer;
const inCode = await authenticateInCodeRecipeSnapshot({
  list, signerKey: { signer, publicKey: Uint8Array.from(Buffer.from(signer.slice(-64), 'hex')) },
  verify: (bytes, signature, key) => ed25519Verify(bytes, signature, publicKeyFromRaw(key)),
});
async function registry({ jobId }) {
  const { record } = await registryStore.load(jobId);
  return { store: registryStore, leaseToken: record.lease, inCode };
}

let reads = 0;
const credentials = { async read(input) {
  reads++;
  if (mode === 'transient' && reads === 1) throw new Error('temporary credential read failure');
  process.send({ reading: true });
  await once(process, 'message');
  return twoSidedPorts.credentials.read(input);
} };
function clientFor(initial) {
  let current = initial;
  const holder = { get: () => current, set: value => { current = value; } };
  const requestRecords = createSellerRequestRecords({ db, ops, holder, now, transaction });
  const connector = { async send(call) {
    call.beforeTransmit();
    process.send({ request: call.body.toString() });
    const [response] = await once(process, 'message');
    return { ...response, body: Buffer.from(response.body) };
  } };
  return createSellerSessionCommandClient({ endpoint: 'https://seller.example.test', seller, connector, requestRecords, now,
    admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped: requestRecords.assertNotStopped });
}
try {
  const localOnly = new Error('test stops at the record writer');
  const write = ({ lastCheck }) => { lastCheck(); throw localOnly; };
  const capability = composeTwoSidedVet({ db, ops, twoSidedPorts: { ...twoSidedPorts, credentials }, registry,
    write, records: { fetch: unexpected }, proofFor: unexpected, clock: () => ({ now: at, uncertainty: 0 }), clientFor });
  const vet = joinTwoSidedVet(capability, { ...ctx, transaction, freeEndedPlans: () => [] });
  const errors = await vet.usePaymentClock(now);
  if (errors.length) throw new Error(JSON.stringify(errors));
  const context = () => vet.context(ops.get(accountId, id), () => new Promise(() => {}));
  try { await context(); }
  catch (error) {
    if (mode !== 'sign' || error.code !== 'vet_signature_required') throw error;
    const { message } = await vet.signature(operation);
    process.send({ message });
    const [answer] = await once(process, 'message');
    try { await vet.signature(operation, Buffer.from(answer, 'base64url')); }
    catch (error) { if (error !== localOnly) throw error; }
    await context();
  }
} catch (error) {
  process.send({ code: error.code, error: error.stack, reads });
} finally {
  db.close();
  process.disconnect();
}
