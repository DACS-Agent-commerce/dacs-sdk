// K14: purchase factories refuse an unsupported Node before building anything.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { admitPublicFactory, assertPurchaseRuntime } from '../src/public-admission.mjs';
import { createProtocolPurchases, createPurchaseService, createListingVerifier, createPublicSellerClient, createSqlitePurchaseStore, createCoordinateStore } from '../src/index.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';

const REFUSED = ['v20.19.0', 'v22.13.0', 'v22.22.1', 'v23.4.0', 'v24.14.0', 'v25.0.0', 'v26.0.0'];
const ADMITTED = ['v22.22.2', 'v22.23.0', 'v24.15.0'];
const isUnsupported = (version) => (error) => error.code === 'runtime_unsupported' && error.message.includes(version);

const setProcessVersion = (version) => Object.defineProperty(process, 'version', { value: version, configurable: true });
function restoreProcessVersionAfter(t) {
  const original = Object.getOwnPropertyDescriptor(process, 'version');
  t.after(() => Object.defineProperty(process, 'version', original));
}

// Every property read on a stand-in counts as one construction step.
function countingStandIns() {
  const count = { reads: 0 };
  const standIn = () => new Proxy({}, { get() { count.reads++; return () => {}; } });
  return { count, options: { db: standIn(), store: standIn(), ops: standIn(), coordinates: standIn(), journal: standIn(), custody: standIn(), signer: standIn() } };
}

// The per-write fee ceiling and the chain fee reader both purchase factories require.
const FEE_CEILING = { feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n } };

function realOptions(t, name) {
  if (name === 'createListingVerifier') return { directory: {}, chain: {} };
  if (name === 'createProtocolPurchases') return { store: createSqlitePurchaseStore(), ...FEE_CEILING };
  const db = openDatabase(':memory:'); t.after(() => db.close());
  return { db, ops: createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => 1 }), coordinates: createCoordinateStore({ db }),
    ...FEE_CEILING, config: {}, store: createSqlitePurchaseStore(), purposes: { APPROVE_PURCHASE: 'TEST-approve' } };
}

const FACTORIES = { createProtocolPurchases, createPurchaseService, createListingVerifier };

test('assertPurchaseRuntime refuses every REFUSED version and admits every ADMITTED version', () => {
  for (const version of REFUSED) assert.throws(() => assertPurchaseRuntime(version), isUnsupported(version), version);
  for (const version of ADMITTED) assert.equal(assertPurchaseRuntime(version), undefined, version);
  for (const malformed of ['', 'v22', 'node-22.22.2', undefined, 22]) assert.throws(() => assertPurchaseRuntime(malformed), { code: 'runtime_unsupported' }, String(malformed));
});

test('the purchase runtime check names its own Node range', () => {
  assert.throws(() => assertPurchaseRuntime('v1.0.0'), (error) => error.message.startsWith('purchases need Node ^22.22.2 || ^24.15.0;'));
});

test('each public purchase factory constructed with valid admission under every REFUSED process.version throws runtime_unsupported naming that version, with SQLite statements, journal, custody and signer constructed 0 times and the journal directory unchanged', async (t) => {
  const { binding, currentLocal } = await bindFixture();
  const directory = mkdtempSync(join(tmpdir(), 'dacs-floor-journal-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  restoreProcessVersionAfter(t);
  for (const version of REFUSED) {
    setProcessVersion(version);
    for (const [name, factory] of Object.entries(FACTORIES)) {
      const { count, options } = countingStandIns();
      assert.throws(() => factory({ ...options, journalDirectory: directory, admission: { binding, currentLocal } }), isUnsupported(version), `${name} ${version}`);
      assert.equal(count.reads, 0, `${name} ${version}`);
    }
  }
  assert.deepEqual(readdirSync(directory), []);
});

test('under every ADMITTED version each public purchase factory gets past the runtime check and finishes construction', async (t) => {
  const { binding, currentLocal } = await bindFixture();
  restoreProcessVersionAfter(t);
  for (const version of ADMITTED) {
    setProcessVersion(version);
    for (const [name, factory] of Object.entries(FACTORIES)) {
      const built = factory({ ...realOptions(t, name), admission: { binding, currentLocal } });
      assert.equal(typeof built, 'object', `${name} ${version}`);
    }
  }
});

test('a purchase action reads process.version on every call: an object constructed under an admitted version refuses each REFUSED one without running the action', async (t) => {
  const { binding, currentLocal } = await bindFixture();
  restoreProcessVersionAfter(t);
  let runs = 0;
  setProcessVersion(ADMITTED[0]);
  const built = admitPublicFactory(() => ({ act: async () => { runs++; } }), { purchase: true })({ admission: { binding, currentLocal } });
  await built.act();
  assert.equal(runs, 1, 'the action runs under the admitted version');
  for (const version of REFUSED) {
    setProcessVersion(version);
    await assert.rejects(built.act(), isUnsupported(version), version);
  }
  assert.equal(runs, 1);
  setProcessVersion(ADMITTED[0]);
  await built.act();
  assert.equal(runs, 2, 'the action runs again once the version is admitted');
});

test('the public seller client refuses every REFUSED process.version with runtime_unsupported before reading its options, and constructs under every ADMITTED version', async (t) => {
  const { binding, currentLocal } = await bindFixture();
  restoreProcessVersionAfter(t);
  const { count, options } = countingStandIns();
  for (const version of REFUSED) {
    setProcessVersion(version);
    assert.throws(() => createPublicSellerClient({ admission: { binding, currentLocal }, publicEndpoint: 'https://seller.example.test', authentication: options.signer }), isUnsupported(version), version);
  }
  assert.equal(count.reads, 0);
  const authentication = { request: async () => assert.fail('nothing is signed at construction'), verifyResponse: async () => assert.fail('nothing is verified at construction') };
  for (const version of ADMITTED) {
    setProcessVersion(version);
    const client = createPublicSellerClient({ admission: { binding, currentLocal }, publicEndpoint: 'https://seller.example.test', authentication });
    assert.equal(client.origin, 'https://seller.example.test', version);
  }
});

const workflow = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const stepStart = (name) => {
  const start = workflow.indexOf(`- name: ${name}`);
  assert.ok(start >= 0, name);
  return start;
};
// The text of the CI step called `name`, up to the next step.
const step = (name) => {
  const start = stepStart(name);
  const next = workflow.indexOf('\n      - ', start + 1);
  return workflow.slice(start, next < 0 ? undefined : next);
};

test('CI runs the packed read-only Listing test on Node 20.19.0 between the Node 20.19.0 and 22.13.0 setups', () => {
  const name = 'Package smoke (read-only Listing verifies on Node 20.19.0)';
  const smoke = step(name);
  assert.match(smoke, /\n\s+if: matrix\.node-version == '22'\n/);
  assert.match(smoke, /\n\s+run: DACS_READ_ONLY_NODE20=1 node --test packages\/dacs-client\/test\/read-only-listing-packed\.test\.mjs\n?$/);
  assert.ok(stepStart('Use Node 20.19.0 for the buyer refusal check') < stepStart(name), 'the step runs after Node 20.19.0 is set up');
  assert.ok(stepStart(name) < stepStart('Use Node 22.13.0 for the buyer refusal check'), 'the step runs before Node 22.13.0 is set up');
});

test('CI asserts the packed refusal on Node 20.19.0 and 22.13.0 and constructs each packed factory at the engine floor', () => {
  const smoke = step('Package smoke (buyer root)');
  assert.doesNotMatch(smoke, /\n\s+if:/, 'the packed-root smoke runs on both build-test legs');
  assert.match(smoke, /canonicalize/);
  assert.doesNotMatch(smoke, /runtime_unsupported/, 'the supported legs make no refusal assertion');
  for (const version of ['20.19.0', '22.13.0']) {
    const setup = step(`Use Node ${version} for the buyer refusal check`);
    assert.match(setup, new RegExp(`node-version: "${version.replaceAll('.', '\\.')}"`), version);
    const label = version === '20.19.0' ? 'Node 20' : `Node ${version}`;
    const refusal = step(`Package smoke (buyer purchase factories refuse ${label} with runtime_unsupported)`);
    assert.match(refusal, new RegExp(`test "\\$\\(node --version\\)" = v${version.replaceAll('.', '\\.')}`), version);
    assert.match(refusal, /node refuse-runtime\.mjs/, version);
  }
  const script = step('Package smoke (buyer purchase factories refuse Node 20 with runtime_unsupported)');
  assert.match(script, /runtime_unsupported/);
  assert.match(script, /process\.version/);
  assert.match(step("Use this leg's Node again after the refusal checks"), /node-version: \$\{\{ matrix\.node-version \}\}/);
  const floor = step('Check both packed JavaScript entry points at the engine floor');
  for (const name of Object.keys(FACTORIES)) assert.match(floor, new RegExp(`c\\.${name}\\(`), name);
  for (const name of ['createProtocolPurchases', 'createPurchaseService']) {
    assert.match(floor, new RegExp(`c\\.${name}\\([^\\n]*\\bchain\\b[^\\n]*\\bfeeCeilingOs\\b`), `${name} is given the fee reader and the fee ceiling it requires`);
  }
  assert.match(floor, /chain = \{ getTransactionFees: [^\n]*feeCeilingOs = c\.PAID_WRITE_FEE_CEILING_OS/, 'the ceiling is the exported testnet value and the chain reads fees');
});
