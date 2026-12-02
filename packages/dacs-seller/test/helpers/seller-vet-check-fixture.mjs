// Unshipped test child: the production seller host world with one Vet role's artifact CREATE published without its pass check.
// The only argument is the role, `seller` or `buyer`; seller-vet-check-hook.mjs is registered for it before any other module
// loads, so the host and its Vet provider run the changed agreement-context.mjs. The child drives one job to its commit
// request, which runs both Vet CREATEs first, and sends one IPC message:
// - `role` and `refusal`: the role it changed and the message of the job run's refusal (null when the run did not refuse);
// - `effects`: in order, each Vet signature, approval, transaction signature, confirmTx and broadcastTx, with its operation id;
// - `sent`: the logical addresses the node was asked to confirm and to broadcast, in order;
// - `addresses` and `readBack`: each role's Vet address and the anchor's retained readback status there;
// - `steps`: per role, each Vet step the party Vet store kept, with its state and the codes its publish calls failed with.
// The parent gives the child its own TMPDIR, so the one party Vet store found under it is this world's.
import { register } from 'node:module';

const [role] = process.argv.slice(2);
register('./seller-vet-check-hook.mjs', import.meta.url, { data: { role } });

const JOB_ID = '01J8N4YV7YVYQ4DB7M8TVVVVVV';
const EFFECTS = new Set(['vet-sign', 'approve', 'sign', 'node:confirmTx', 'node:broadcastTx']);
const VET_STORE = 'party-vet.sqlite';

const { mock } = await import('node:test');
const { existsSync, readdirSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { default: DatabaseSync } = await import('better-sqlite3');
const { compositeVerificationAddress } = await import('@kynesyslabs/dacs');
const { ENDPOINT, T0 } = await import('./seller-node-wallet-world.mjs');
const { shippedEvidenceReader } = await import('./shipped-build-evidence.mjs');
const { buyer } = await import('./protocol-fixture.mjs');
const { createSellerSessionHostWorld } = await import('./seller-session-host-world.mjs');

// Each role's kept Vet steps in the one party Vet store under this process's TMPDIR, read while the world still holds it open.
function keptSteps() {
  const stores = readdirSync(tmpdir()).map((name) => join(tmpdir(), name, VET_STORE)).filter((path) => existsSync(path));
  if (stores.length !== 1) throw new Error(`TEST expected one party Vet store under TMPDIR, found ${stores.length}`);
  const db = new DatabaseSync(stores[0], { readonly: true });
  try {
    const rows = db.prepare('SELECT value FROM jobs').all().map((row) => JSON.parse(row.value)).filter((value) => value.jobId === JOB_ID);
    const stepsOf = (party) => rows.flatMap((value) => Object.values(value.ops?.[party]?.steps ?? {}).map((step) => ({ state: step.state,
      publishCauses: (step.provenance?.entries ?? []).filter((entry) => entry.stage === 'publish').map((entry) => entry.result?.cause?.code ?? null) })));
    return { seller: stepsOf('seller'), buyer: stepsOf('buyer') };
  } finally { db.close(); }
}

const cleanups = [];
const world = await createSellerSessionHostWorld({ after: (cleanup) => { cleanups.push(cleanup); }, mock },
  { readDeploymentEvidence: shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } }) });
let refusal = null;
try {
  await world.job.runTo('commitment', { jobId: JOB_ID });
} catch (error) { refusal = error.message; }
const events = world.trace.events(), details = world.trace.eventDetails();
const addresses = { seller: compositeVerificationAddress(JOB_ID, world.signer.claim), buyer: compositeVerificationAddress(JOB_ID, buyer.claim) };
const readBack = {};
for (const [party, logicalAddress] of Object.entries(addresses)) {
  readBack[party] = (await world.port.artifactAnchor.readRetained({ logicalAddress, artifactKind: 'CompositeVerificationRecord' })).status;
}
const addressOf = (transaction) => transaction.content.data[1].metadata.logicalAddress;
const result = { role, refusal, addresses, readBack, steps: keptSteps(),
  effects: events.flatMap((event, at) => (EFFECTS.has(event) ? [{ event, operationId: details[at]?.operationId ?? null }] : [])),
  sent: { confirmed: world.node.confirms.map(addressOf), broadcast: world.node.broadcasts.map(addressOf) } };
await new Promise((resolve, reject) => { process.send(result, (error) => (error ? reject(error) : resolve())); });
for (const cleanup of cleanups) await cleanup();
process.disconnect();
