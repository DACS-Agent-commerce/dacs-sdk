// The kit's operation guard: while it is off, the kit signs and sends nothing.
// The off-state cases run in a probe child under the held preload
// (helpers/kit-guard-fixture-held.mjs), so they hold whatever the shipped switch
// says; the cases that flip the guard run the probe under the admitted preload
// (helpers/kit-guard-fixture.mjs); the cases about the shipped switch itself run
// with neither.
// The client's purchase-admission hook is installed first, before any kit or client module links, so the returned-capability
// worlds that lift the client's purchase hold reach the test double rather than the shipped hold constant.
import { setPurchaseAdmission } from '../../dacs-client/test/helpers/tp1-node-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ALSO_CONSTRUCTORS, EXPORT_CLASSIFICATION, NO_CAPABILITY, OTHER_GUARDS, RETURNED_CLASSIFICATION, SIGNED_RELAY_CLASSIFICATION } from './helpers/kit-guard-classification.mjs';
import { GUARD_SITES, SEPARATELY_PROBED_GUARD_ENTRIES, probeNodeOptions, runProbe } from './helpers/kit-guard-sites.mjs';

const packageDirectory = fileURLToPath(new URL('../', import.meta.url));
const fixtureUrl = new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href;
const heldFixtureUrl = new URL('./helpers/kit-guard-fixture-held.mjs', import.meta.url).href;
const PROBE_TIMEOUT_MS = 120000;
const GUARD_CODE = 'kit_operation_guard_off';
const GUARD_EXPORTS = ['KIT_OPERATION_GUARD', 'KitOperationGuardError', 'assertKitOperationAdmitted', 'kitOperationAdmitted'];
// Exported only by the fixture loader's copy of the guard.
const LOADER_SETTER = 'setKitOperationGuardForTest';
const NOT_SHIPPED = ['src/devnet-demo/operator-custody.mjs', 'src/devnet-demo/seller-issuance.mjs'];
function privateDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-kit-guard-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const snapshot = (directory) => readdirSync(directory, { recursive: true }).sort().map((name) => {
  const stat = statSync(join(directory, name));
  return [name, stat.mode, stat.mtimeMs, stat.isFile() ? readFileSync(join(directory, name)).toString('base64') : null];
});
const sourceFiles = () => readdirSync(join(packageDirectory, 'src'), { recursive: true }).filter((name) => name.endsWith('.mjs')).map((name) => `src/${name}`).sort();
const sourceOf = (file) => readFileSync(join(packageDirectory, file), 'utf8');
const withoutComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const functionNames = (module) => Object.entries(module).filter(([, value]) => typeof value === 'function').map(([name]) => name).sort();
// The exports a classification row does not name, and the names it holds that the module no longer exports.
const classificationDrift = (exported, { effect, pure, role = [] }) => {
  const classified = [...Object.keys(effect), ...role, ...pure];
  return { unclassified: exported.filter((name) => !classified.includes(name)), stale: classified.filter((name) => !exported.includes(name)) };
};
const isPlainObject = (value) => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
// The function members a capability hands out: `()` for a function, else each own enumerable function member, and the function
// members of a plain object member as `<key>.<inner>`, one level deep. Data (strings, Maps, arrays, getters that answer data) is skipped.
const returnedMembers = (value) => {
  if (typeof value === 'function') return ['()'];
  if (value === null || typeof value !== 'object') return [];
  const members = [];
  for (const [key, member] of Object.entries(value)) {
    if (typeof member === 'function') members.push(key);
    else if (isPlainObject(member)) for (const [inner, nested] of Object.entries(member)) if (typeof nested === 'function') members.push(`${key}.${inner}`);
  }
  return members.sort();
};
// A row's drift against the capability it classifies; an `as` member is enumerated against the row it names, its findings prefixed.
const capabilityDrift = (capability, row) => {
  const delegated = Object.entries(row.as ?? {});
  const own = returnedMembers(capability).filter((member) => !delegated.some(([key]) => member.startsWith(`${key}.`)));
  const drift = classificationDrift(own, row);
  for (const [key, rowKey] of delegated) {
    if (!isPlainObject(capability[key])) { drift.stale.push(key); continue; }
    const inner = capabilityDrift(capability[key], RETURNED_CLASSIFICATION[rowKey]);
    drift.unclassified.push(...inner.unclassified.map((member) => `${key}.${member}`));
    drift.stale.push(...inner.stale.map((member) => `${key}.${member}`));
  }
  return drift;
};
const CONSTRUCTOR_NAME = /^(create|open|take|compose|late)/;
// The constructors the two rules name, as '<file>#<export>', for a classification of exports by file.
const namedConstructors = (classification, also) => Object.entries(classification).flatMap(([file, { effect, pure }]) => [...Object.keys(effect), ...pure]
  .filter((name) => CONSTRUCTOR_NAME.test(name) || also.includes(name)).map((name) => `${file}#${name}`));
// The named constructors with neither a row nor a NO_CAPABILITY entry.
const missingRows = (named, rows, noCapability) => named.filter((key) => {
  const [file, name] = key.split('#');
  return !Object.hasOwn(rows, key) && !(noCapability[file] ?? []).includes(name);
});

test('while the guard is off, startSellerHost refuses kit_operation_guard_off before it reads options or opens any file', () => {
  const { refusal, optionReads, fsCalls } = runProbe('startWithHostileOptions', { guard: 'held' });
  assert.deepEqual({ name: refusal.name, code: refusal.code, entry: refusal.entry }, { name: 'KitOperationGuardError', code: GUARD_CODE, entry: 'startSellerHost' });
  assert.deepEqual(optionReads, [], 'no option was read');
  assert.deepEqual(fsCalls, [], 'no file was opened, created or inspected');
});

test('while the guard is off, every directly reachable effect entry of the packed source refuses before it reads, signs or sends', () => {
  const answer = runProbe('effectEntries', { guard: 'held' });
  assert.deepEqual(Object.keys(answer.refused).sort(), [...new Set(Object.values(GUARD_SITES).flat())].filter((entry) => !SEPARATELY_PROBED_GUARD_ENTRIES.includes(entry)).sort(), 'every guarded entry was reached');
  for (const [entry, refusal] of Object.entries(answer.refused)) assert.deepEqual({ name: refusal?.name, code: refusal?.code, entry: refusal?.entry }, { name: 'KitOperationGuardError', code: GUARD_CODE, entry }, entry);
  assert.deepEqual(answer.effects, { signs: 0, sends: 0 });
  assert.deepEqual(answer.directoryHintNetwork, { lookups: 0, connects: 0, requests: 0, socketWrites: 0 }, 'the refused Directory hint looked up, connected, requested and wrote nothing');
  assert.equal(answer.readable.anchorIntentKept, false, 'the refused durable-state anchor kept no intent');
  assert.deepEqual(Object.fromEntries(Object.entries(answer.refusedWithoutInput).map(([entry, refusal]) => [entry, refusal?.code])),
    Object.fromEntries(['anchor', 'createSellerAgent', 'createSellerAgentClient', 'createSellerHttpHandler'].map((entry) => [entry, GUARD_CODE])), 'the guard refuses without a request or options too');
  assert.equal(answer.signsBeforeStore, 0, 'the entries refused before the store opened signed nothing');
  assert.ok(answer.storeSignaturesAtOpen.length >= 1 && answer.storeSignaturesAfterWrite.length > answer.storeSignaturesAtOpen.length, 'the store keeps signing its own local records while off: when it creates a new store and when it updates an authenticated record');
  assert.ok(answer.storeSignaturesAfterWrite.every(Boolean), 'every store signature carries the local-record domain prefix');
  assert.equal(answer.keySignatures, 0, 'the refused seller key sign made no cryptographic signer call');
  assert.equal(answer.delegatedKeySignatures, 0, 'the refused delegated key sign made no cryptographic signer call');
  assert.equal(answer.readable.readyFalseSigned, 1, 'a read-only role still signs ready:false discovery while off');
  assert.equal(answer.walletRequests, 0);
  assert.equal(answer.anchorJournalRows, 0, 'the refused publish stored no intent');
  assert.equal(answer.readable.durableState, 'function', 'the durable store stays readable');
  assert.equal(answer.readable.signedProjection, null, 'the wallet journal stays readable');
  assert.equal(answer.readable.evidenceConsumerWithoutAnchor, 'function', 'the read-only payment evidence consumer is still constructed without anchorEvidence');
  assert.notEqual(answer.readable.anchorRead, GUARD_CODE, 'the artifact anchor stays readable');
});

// These entry points return a guard refusal. Check each release path with the switch held.
async function checkedRefusals() {
  const guard = await import('../src/kit-operation-guard.mjs');
  const setGuard = Reflect.get(guard, LOADER_SETTER);
  const fail = () => assert.fail('guarded operation ran');
  const host = { account: 'test', nodeKey: 'n', subnet: 'test', connectSocket: fail, listJobs: fail,
    processJob: fail, now: fail, setTimer: fail, clearTimer: fail, onError: fail };
  /** @type {[string, string, string[]][]} */
  const sites = [
    ['src/dacs/negotiation/decisions.mjs', 'talkDecision', ['review', 'sendAnswer', 'sendStop']],
    ['src/dacs/negotiation/recovery.mjs', 'talkRecovery', ['recoverTalkJob']],
    ['src/dacs/negotiation/loop.mjs', 'talkLoop', ['runTalks']],
    ['src/dacs/negotiation/worker.mjs', 'talkLoop', ['runTalks']],
  ];
  const checked = new Set();
  const initial = guard.KIT_OPERATION_GUARD;
  setGuard('off');
  try {
    for (const [file, guard, names] of sites) {
      const module = await import(pathToFileURL(join(packageDirectory, file)).href);
      for (const [source, check] of OTHER_GUARDS[guard]) assert.ok(sourceOf(source).includes(check), guard);
      for (const name of names) {
        assert.deepEqual(EXPORT_CLASSIFICATION[file].effect[name], [guard]);
        assert.deepEqual(await module[name](host), { ok: false, code: GUARD_CODE }, name);
        checked.add(file + '#' + name);
      }
    }
  } finally { setGuard(initial); }
  return checked;
}

test('report escaping and local talk approvals are classified as non-signing, non-sending helpers', () => {
  assert.ok(EXPORT_CLASSIFICATION['src/cli/report-limits.mjs'].pure.includes('escapeRawControls'));
  const approvals = EXPORT_CLASSIFICATION['src/cli/talk-approvals.mjs'];
  assert.ok(approvals.pure.includes('requestTalkAction'));
  assert.ok(approvals.pure.includes('talkReport'));
});

test('every function exported by a shipped module is classified as an effect entry or as pure, and an unclassified export fails', async () => {
  const modules = sourceFiles().filter((file) => !NOT_SHIPPED.includes(file));
  const everyExport = new Set();
  const withFunctions = [];
  for (const file of modules.filter((name) => name !== 'src/index.mjs')) {
    const module = await import(pathToFileURL(join(packageDirectory, file)).href);
    for (const value of Object.values(module)) if (typeof value === 'function') everyExport.add(value);
    const names = functionNames(module).filter((name) => name !== LOADER_SETTER);
    if (names.length) withFunctions.push(file);
    if (names.length) assert.deepEqual(classificationDrift(names, EXPORT_CLASSIFICATION[file] ?? { effect: {}, pure: [] }), { unclassified: [], stale: [] }, `${file} export classification drifted`);
  }
  assert.deepEqual(Object.keys(EXPORT_CLASSIFICATION).sort(), withFunctions, 'a module with no function export is still classified');
  const index = await import(pathToFileURL(join(packageDirectory, 'src/index.mjs')).href);
  for (const [name, value] of Object.entries(index)) if (typeof value === 'function') assert.ok(everyExport.has(value), `${name} is re-exported from a classified module`);
  assert.deepEqual(classificationDrift(['guarded', 'forgotten'], { effect: { guarded: [] }, pure: ['gone'] }), { unclassified: ['forgotten'], stale: ['gone'] });

  const named = new Set(Object.values(GUARD_SITES).flat());
  const refusals = await checkedRefusals();
  for (const [file, row] of Object.entries(EXPORT_CLASSIFICATION)) for (const [name, reached] of Object.entries(row.effect)) {
    for (const entry of reached) assert.ok(named.has(entry) || refusals.has(file + '#' + name), `${file} ${name} reaches ${entry}, which no module guards`);
  }
  for (const [file, entries] of Object.entries(GUARD_SITES)) {
    const source = sourceOf(file);
    assert.match(source, /import \{[^}]*\bassertKitOperationAdmitted\b[^}]*\} from '\.{1,2}\/kit-operation-guard\.mjs'/, `${file} imports the guard`);
    for (const entry of entries) assert.ok(source.includes(`assertKitOperationAdmitted('${entry}')`), `${file} guards ${entry}`);
  }
  const guarding = modules.filter((file) => file !== 'src/kit-operation-guard.mjs' && sourceOf(file).includes('assertKitOperationAdmitted('));
  assert.deepEqual(guarding, Object.keys(GUARD_SITES).sort(), 'every module that calls the guard is listed with its entries');
});

test('payment CREATE journal writes name their guards, including supersession and restoration of a kept row', async (t) => {
  const { default: Database } = await import('better-sqlite3');
  const { createReplacements } = await import('../src/dacs/payment-evidence-replacements.mjs');
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE journal_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE evidence_creates (logical_address TEXT, tx_hash TEXT, nonce INTEGER,
      signed_transaction TEXT, superseded_at INTEGER, nonce_free INTEGER)`);
  const hash = 'a'.repeat(64);
  db.prepare('INSERT INTO evidence_creates VALUES (?, ?, 1, ?, NULL, 0)').run('order', hash, 'fixture');
  const replacements = createReplacements({ db, table: 'evidence_creates', now: () => 1, readTimeoutMs: 1000,
    readState: async () => ({ state: 'applied' }) });
  replacements.supersede('order', hash, { neverExecuted: true });
  assert.equal(replacements.live('order'), null);
  assert.equal(replacements.isEnded('order', hash), true);
  await replacements.landedAfterAll('order', null, null, undefined, { progress: [], preliminary: false });
  assert.equal(replacements.live('order').txHash, hash);

  const guarded = (key, member, guard) => {
    const row = RETURNED_CLASSIFICATION['src/dacs/' + key];
    assert.equal(row.pure.includes(member), false, member);
    assert.ok(row.effect[member]?.includes(guard), member + ' reaches ' + guard);
  };
  const key = 'payment-evidence-replacements.mjs#createReplacements';
  guarded(key, 'supersede', 'signedCreate.locked');
  guarded(key, 'landedAfterAll', 'signedCreate.locked');
  guarded(key, 'prepareSave', 'replacements.prepareSave');
  for (const journal of ['payment-evidence-wallet-journal.mjs#createSignedCreateJournal',
    'payment-evidence-wallet-journal.mjs#createPaymentEvidenceWalletJournal', 'deliverable-wallet-journal.mjs#createDeliverableWalletJournal']) {
    guarded(journal, 'clearHeldWrite', 'signedCreate.locked');
  }
  guarded('payment-create-admission.mjs#createPaymentAdmissions', 'keep', 'signedCreate.locked');
  const markers = 'payment-create-markers.mjs#createPaymentCreateMarkers';
  guarded(markers, 'keepPrepared', 'signedCreate.locked');
  guarded(markers, 'sendDecision', 'signedCreate.locked');
  guarded(markers, 'markedSend', 'paymentCreate.markedSend');
});

test('every capability a shipped constructor returns, whatever its export class, is classified as an effect entry guarded at each call, a closed non-effect signing role, or pure; an unclassified returned method, including one added to a constructor whose export is pure, fails', async (t) => {
  const { returnedCapabilities } = await import('./helpers/kit-returned-capabilities.mjs');
  const capabilities = await returnedCapabilities(t);
  const noCapability = Object.entries(NO_CAPABILITY).flatMap(([file, names]) => names.map((name) => `${file}#${name}`));
  assert.deepEqual([...capabilities.keys()].sort(), [...Object.keys(RETURNED_CLASSIFICATION), ...noCapability].sort(), 'every classified constructor was built, and only those');
  const exportsOf = (file) => [...Object.keys(EXPORT_CLASSIFICATION[file]?.effect ?? {}), ...(EXPORT_CLASSIFICATION[file]?.pure ?? [])];

  // Completeness: every export the name rule or ALSO_CONSTRUCTORS names, in any export class, has a row or a NO_CAPABILITY entry.
  const named = namedConstructors(EXPORT_CLASSIFICATION, ALSO_CONSTRUCTORS);
  assert.deepEqual(missingRows(named, RETURNED_CLASSIFICATION, NO_CAPABILITY), [], 'every constructor the two rules name has a row or a NO_CAPABILITY entry');
  for (const name of ALSO_CONSTRUCTORS) assert.ok(named.some((key) => key.endsWith(`#${name}`)), `${name} is an export of a classified module`);
  for (const key of noCapability) {
    assert.ok(!Object.hasOwn(RETURNED_CLASSIFICATION, key), `${key} is not both a row and a NO_CAPABILITY entry`);
    assert.ok(exportsOf(key.split('#')[0]).includes(key.split('#')[1]), `${key} names an existing export`);
    assert.deepEqual(returnedMembers(capabilities.get(key)), [], `${key} hands out no function`);
  }
  const injectedExports = { ...EXPORT_CLASSIFICATION, 'src/dacs/answer-signers.mjs': { effect: {}, pure: ['createAnswerSigners', 'createInjected', 'injectedHelper'] } };
  assert.deepEqual(missingRows(namedConstructors(injectedExports, [...ALSO_CONSTRUCTORS, 'injectedHelper']), RETURNED_CLASSIFICATION, NO_CAPABILITY),
    ['src/dacs/answer-signers.mjs#createInjected', 'src/dacs/answer-signers.mjs#injectedHelper'], 'a new constructor of a pure module, by name or by the named list, has no row and fails');

  // Each row's members, against the guards they reach: kit guard entries, or a guard named in OTHER_GUARDS whose check is in its source.
  for (const [name, sites] of Object.entries(OTHER_GUARDS)) for (const [file, text] of sites) assert.ok(sourceOf(file).includes(text), `${file} makes the ${name} check`);
  const guarded = new Set([...Object.values(GUARD_SITES).flat(), ...Object.keys(OTHER_GUARDS)]);
  for (const [key, row] of Object.entries(RETURNED_CLASSIFICATION)) {
    const [file, constructor] = key.split('#');
    assert.ok(exportsOf(file).includes(constructor.split('.')[0]), `${key} names an existing export`);
    assert.deepEqual(capabilityDrift(capabilities.get(key), row), { unclassified: [], stale: [] }, `${key} returned-member classification drifted`);
    for (const [member, entries] of Object.entries(row.effect)) for (const entry of entries) assert.ok(guarded.has(entry), `${key} ${member} reaches ${entry}, which no module guards`);
  }
  const rowOf = (key) => RETURNED_CLASSIFICATION[key];
  const PROVIDER = 'src/devnet-demo/agreement-context.mjs#createDevnetDemoAgreementContextProvider', PORT = 'src/devnet-demo/seller-wallet-session.mjs#createSellerWalletSession';
  const ROUTE = 'src/dacs/seller-context-route.mjs#createWireSellerContextRoute', ANSWERS = 'src/dacs/answer-signers.mjs#createAnswerSigners';
  const injected = () => {};
  assert.deepEqual(classificationDrift(returnedMembers({ ...capabilities.get(PROVIDER), injected }), rowOf(PROVIDER)).unclassified, ['injected'], 'an extra provider member');
  const port = capabilities.get(PORT);
  assert.deepEqual(classificationDrift(returnedMembers({ ...port, artifactAnchor: { ...port.artifactAnchor, injected } }), rowOf(PORT)).unclassified, ['artifactAnchor.injected'], 'a nested extra member');
  const FINALIZED = `${PORT}.finalize()`, session = capabilities.get(FINALIZED);
  assert.deepEqual(capabilityDrift({ ...session, paymentEvidence: { ...session.paymentEvidence, injected } }, rowOf(FINALIZED)).unclassified, ['paymentEvidence.injected'],
    'an extra member of a capability another row covers');
  const SESSION_CAPABILITIES = 'src/cli/testnet-capabilities.mjs#buildSessionCapabilities', hooked = capabilities.get(SESSION_CAPABILITIES);
  assert.deepEqual(capabilityDrift({ ...hooked, injected, agreementAnchor: { ...hooked.agreementAnchor, injected } }, rowOf(SESSION_CAPABILITIES)).unclassified,
    ['agreementAnchor.injected', 'injected'], 'an extra session capability or Agreement anchor member, whose export is pure');
  for (const key of [ROUTE, ANSWERS]) {
    assert.deepEqual(classificationDrift(returnedMembers({ ...capabilities.get(key), injected }), rowOf(key)).unclassified, ['injected'], `an extra member of ${key}, whose export is pure`);
  }
  assert.deepEqual(classificationDrift(returnedMembers({}), rowOf(ANSWERS)).stale, ['signAnswer'], 'a row naming a member the capability lacks is stale');
  assert.ok(EXPORT_CLASSIFICATION['src/dacs/seller-context-route.mjs'].pure.includes('createWireSellerContextRoute') && EXPORT_CLASSIFICATION['src/dacs/answer-signers.mjs'].pure.includes('createAnswerSigners'),
    'both constructors are pure exports');
  assert.ok(rowOf(ROUTE).effect.handleContext.includes('agreementContextProvider.resolveBuyer') && !rowOf(ROUTE).pure.includes('handleContext'), 'the context route\'s handleContext is an effect member');
  assert.ok(rowOf(ANSWERS).effect.signAnswer.includes('effectBoundary') && !rowOf(ANSWERS).pure.includes('signAnswer'), 'signAnswer is an effect member');
});

test('every method of the client-only signed relay is classified by whether it runs the purchase hold', async (t) => {
  const { relayFixture } = await import('../../dacs-client/test/helpers/lease-relay.mjs');
  const { relay, node } = await relayFixture(t);
  const row = SIGNED_RELAY_CLASSIFICATION;
  assert.deepEqual(capabilityDrift(relay, row), { unclassified: [], stale: [] }, 'signed relay returned-member classification drifted');
  assert.deepEqual(capabilityDrift({ ...relay, giveBackLease: undefined, injected() {} }, row), { unclassified: ['injected'], stale: ['giveBackLease'] });

  const hold = ['clientPurchaseHold'];
  assert.ok(Object.hasOwn(OTHER_GUARDS, 'clientPurchaseHold'));
  assert.deepEqual(row.effect, { walletBinding: hold, giveBackLease: hold, rpc: hold });
  assert.deepEqual(row.role, []);
  assert.deepEqual([...row.pure].sort(), ['binding', 'close']);

  const address = '0x' + '1'.repeat(64), hash = '2'.repeat(64);
  const lease = { address, leaseHash: hash }, bind = { phase: 'bind', address }, readback = { phase: 'readback', address, hash };
  // An admitted call sees the missing lease. A held call cannot establish whether it ended.
  assert.deepEqual(await relay.giveBackLease(lease), { ended: false, reason: 'unknown-lease' });
  setPurchaseAdmission('held');
  const before = node.calls.length;
  await assert.rejects(relay.walletBinding(bind, {}), { code: 'profile_not_admitted' });
  await assert.rejects(relay.rpc({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }, {}), { code: 'profile_not_admitted' });
  assert.deepEqual(await relay.giveBackLease(lease), { ended: false, reason: 'unreadable' });
  assert.equal(node.calls.length, before, 'no node request while held');

  // Only readback can reach the empty journal through binding. Close still takes effect while held.
  for (const request of [bind, { phase: 'signature', address, binding: {} }, { phase: 'broadcast', address, leaseId: 'unused', hash }, { phase: 'release', address, leaseId: 'unused' }]) {
    await assert.rejects(relay.binding(request), { code: 'keyless_relay_write_refused' }, request.phase);
  }
  await assert.rejects(relay.binding(readback), { code: 'not_issued' });
  await relay.close();
  await assert.rejects(relay.binding(readback), { code: 'transport_closed' });
});

test('an environment variable, a CLI argument or a host option naming the guard changes nothing', () => {
  const answer = runProbe('namedGuardInputs', { guard: 'held', environment: { DACS_KIT_GUARD: 'testnet-tp1' }, args: ['--guard=testnet-tp1'] });
  assert.equal(answer.environment, 'testnet-tp1', 'the probe did carry the environment variable');
  assert.deepEqual(answer.argv, ['namedGuardInputs', '--guard=testnet-tp1']);
  assert.equal(answer.admitted, false);
  assert.equal(answer.refusal.code, GUARD_CODE, 'refused as the guard, not as an unknown option');
});

test("a guard value other than exactly testnet-tp1 refuses: empty, upper case, 'on', undefined", () => {
  const answers = runProbe('guardValues', { guard: 'admitted' });
  assert.deepEqual(answers.map(({ value, admitted }) => [value, admitted]), [['testnet-tp1', true], ['', false], ['TESTNET-TP1', false], ['on', false], ['testnet-tp1 ', false], ['undefined', false], ['null', false], ['true', false], ['1', false]]);
  for (const { value, refusal } of answers) assert.equal(refusal?.code ?? null, value === 'testnet-tp1' ? null : GUARD_CODE, value);
  assert.match(sourceOf('src/kit-operation-guard.mjs'), /KIT_OPERATION_GUARD === 'testnet-tp1'/);
});

test('the guard module imports nothing and reads no environment, file or option', () => {
  const code = withoutComments(sourceOf('src/kit-operation-guard.mjs'));
  assert.doesNotMatch(code, /\bimport\b|\brequire\b|\bprocess\b|\benv\b|\bargv\b|\bfs\b|\breadFile|\bglobalThis\b|\bfetch\b|\beval\b|\bFunction\(/);
  assert.match(code, /export const KIT_OPERATION_GUARD = 'testnet-tp1';/);
  assert.deepEqual([...code.matchAll(/^export (?:const|class|function) (\w+)/gm)].map((match) => match[1]).sort(), GUARD_EXPORTS);
});

test('two concurrent starts while off both refuse and neither takes the state lock', (t) => {
  const dataDirectory = privateDirectory(t);
  const { results, entries } = runProbe('concurrentStarts', { guard: 'held', args: [dataDirectory] });
  assert.deepEqual(results.map((refusal) => refusal?.code), [GUARD_CODE, GUARD_CODE]);
  assert.deepEqual(entries, [], 'no lock file or state was created');
});

test('a refused start leaves the data directory byte-identical', (t) => {
  const dataDirectory = privateDirectory(t);
  mkdirSync(join(dataDirectory, 'seller'), { mode: 0o700 });
  writeFileSync(join(dataDirectory, 'seller', 'state.bin'), 'TEST retained state', { mode: 0o600 });
  const before = snapshot(dataDirectory);
  for (let repeat = 0; repeat < 2; repeat++) assert.equal(runProbe('concurrentStarts', { guard: 'held', args: [dataDirectory] }).results[0].code, GUARD_CODE);
  assert.deepEqual(snapshot(dataDirectory), before);
});

test('while off, an artifact read that would recover a pending CREATE stays readback-only and sends nothing', () => {
  const answer = runProbe('artifactReadRecovery', { guard: 'admitted' });
  assert.deepEqual({ resends: answer.admitted.resends, walletRequests: answer.admitted.walletRequests }, { resends: 1, walletRequests: 1 }, 'control: the same read recovers while admitted');
  assert.deepEqual({ resends: answer.off.resends, walletRequests: answer.off.walletRequests }, { resends: 0, walletRequests: 1 }, 'off: the read resends nothing and signs nothing new');
  assert.notEqual(answer.off.status, 'present', 'a pending CREATE is not reported as landed');
});

test('under the unshipped fixture loader the guard admits, and the loader lives outside files and src', () => {
  const answer = runProbe('fixtureAdmits', { guard: 'admitted' });
  assert.deepEqual({ guard: answer.guard, admitted: answer.admitted, startRefusal: answer.startRefusal }, { guard: 'testnet-tp1', admitted: true, startRefusal: 'host_capability_factory_required' });
  assert.deepEqual(answer.exports, [...GUARD_EXPORTS, LOADER_SETTER].sort(), 'only the loader adds the test setter');
  assert.equal(runProbe('namedGuardInputs', { guard: 'shipped' }).admitted, true, 'without the loader the checkout admits');
  const manifest = JSON.parse(sourceOf('package.json'));
  for (const helper of ['kit-guard-fixture.mjs', 'kit-guard-fixture-hook.mjs', 'kit-guard-fixture-register.mjs', 'kit-guard-fixture-held.mjs', 'kit-guard-sites.mjs',
    'kit-guard-admitted-worlds.mjs', 'kit-guard-admitted-worlds-capabilities.mjs', 'kit-guard-admitted-worlds-payments.mjs', 'kit-guard-admitted-worlds-start-resume.mjs', 'kit-guard-world-target.mjs',
    'kit-guard-admitted-worlds-withheld-recorded.mjs', 'kit-guard-client-admitted.mjs']) {
    assert.ok(!sourceFiles().some((file) => file.endsWith(helper)), `${helper} is not under src`);
    assert.ok(!manifest.files.some((entry) => entry.includes(helper) || /(?:^|\/)test(?:\/|$)/.test(entry)), `${helper} is outside files`);
  }
  assert.ok(manifest.files.includes('src/'), 'the guard ships with src');
  const runner = readFileSync(join(packageDirectory, '../../scripts/run-seller-tests.mjs'), 'utf8');
  assert.match(runner, /NODE_OPTIONS/);
  assert.ok(runner.includes(relative(join(packageDirectory, '../..'), fileURLToPath(fixtureUrl)).replaceAll('\\', '/')), 'the runner preloads the loader into every test process');
});

test('the guard fixture loader serves its setter over either shipped declaration, starts at the value it was registered with, and fails on any other declaration', async (t) => {
  const hook = await import('./helpers/kit-guard-fixture-hook.mjs');
  const { registerKitGuardFixture } = await import('./helpers/kit-guard-fixture-register.mjs');
  const offDeclaration = "export const KIT_OPERATION_GUARD = 'off';";
  // Whichever value the checkout ships, the fixtures below start from the 'off' declaration.
  const offSource = sourceOf('src/kit-operation-guard.mjs').replace(/^export const KIT_OPERATION_GUARD = '(?:off|testnet-tp1)';$/m, offDeclaration);
  assert.equal(offSource.split(offDeclaration).length, 2, 'the checkout declares the switch exactly once');
  const admittedSource = offSource.replace(offDeclaration, "export const KIT_OPERATION_GUARD = 'testnet-tp1';");
  const serve = async (url, source) => (await hook.load(url, {}, async () => ({ format: 'module', source, shortCircuit: true }))).source;
  // The trailing comment names the guard URL, so two equal served sources still link as separate modules.
  const linked = (source, url) => import(`data:text/javascript,${encodeURIComponent(`${source}\n// ${url}`)}`);
  let guardCount = 0;
  const registered = async (initial) => {
    const url = `file:///TEST-guard-${guardCount++}.mjs`;
    await hook.initialize({ guardUrls: [url], initial });
    return url;
  };

  for (const [declared, source] of [['off', offSource], ['testnet-tp1', admittedSource]]) for (const initial of ['off', 'testnet-tp1']) {
    const url = await registered(initial);
    const served = await serve(url, source);
    const guard = await linked(served, url);
    assert.equal(guard.KIT_OPERATION_GUARD, initial, `declared ${declared}, registered ${initial}`);
    guard.setKitOperationGuardForTest(initial === 'off' ? 'testnet-tp1' : 'off');
    assert.equal(guard.kitOperationAdmitted(), initial === 'off', `the setter flips the guard declared ${declared}, registered ${initial}`);
    assert.equal(await serve(url, served), served, 'a source already served is returned unchanged');
  }
  assert.equal(await serve('file:///TEST-unregistered.mjs', offSource), offSource, 'a module that was not registered loads unchanged');
  const drifted = [offSource.replace(offDeclaration, ''), offSource.replace(offDeclaration, "export const KIT_OPERATION_GUARD = 'on';"),
    offSource.replace(offDeclaration, "export const KIT_OPERATION_GUARD = 'off' ;"), `${offSource}\n${offDeclaration}`, `${admittedSource}\n${offDeclaration}`];
  for (const source of drifted) await assert.rejects(serve(await registered('off'), source), /the guard fixture cannot find the switch declaration in file:\/\/\/TEST-guard-/);

  const first = await registered('off');
  await assert.rejects(hook.initialize({ guardUrls: ['file:///TEST-other.mjs', first], initial: 'testnet-tp1' }), /already serves file:\/\/\/TEST-guard-\d+\.mjs starting at 'off'/);
  assert.equal((await linked(await serve(first, offSource), first)).KIT_OPERATION_GUARD, 'off', 'the first registered value stays in force');
  assert.equal(await serve('file:///TEST-other.mjs', offSource), offSource, 'a refused registration serves none of its URLs');
  await hook.initialize({ guardUrls: [first], initial: 'off' });
  for (const initial of ['on', null, 'TESTNET-TP1']) assert.throws(() => registerKitGuardFixture([], { initial }), TypeError);

  const runnerOptions = process.env.NODE_OPTIONS;
  t.after(() => { if (runnerOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = runnerOptions; });
  process.env.NODE_OPTIONS = [runnerOptions, `--import=${fixtureUrl}`].filter(Boolean).join(' ');
  assert.equal(probeNodeOptions('held').includes(fixtureUrl), false, 'the held child drops the runner\'s admitted preload');
  assert.ok(probeNodeOptions('held').includes(`--import=${heldFixtureUrl}`), 'the held child starts with the held preload');
  const held = runProbe('fixtureAdmits', { guard: 'held' });
  assert.deepEqual({ guard: held.guard, admitted: held.admitted, startRefusal: held.startRefusal }, { guard: 'off', admitted: false, startRefusal: GUARD_CODE });
  assert.deepEqual(held.exports, [...GUARD_EXPORTS, LOADER_SETTER].sort(), 'the held preload serves the test setter');

  const conflict = spawnSync(process.execPath, ['--input-type=module', '-e', [
    `const { registerKitGuardFixture } = await import(${JSON.stringify(new URL('./helpers/kit-guard-fixture-register.mjs', import.meta.url).href)});`,
    "let refusal = null; try { registerKitGuardFixture([], { initial: 'off' }); } catch (error) { refusal = error.message; }",
    `const guard = await import(${JSON.stringify(new URL('../src/kit-operation-guard.mjs', import.meta.url).href)});`,
    'process.stdout.write(JSON.stringify({ refusal, guard: guard.KIT_OPERATION_GUARD }));'].join('\n')],
  { cwd: packageDirectory, encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: probeNodeOptions('admitted') } });
  assert.equal(conflict.status, 0, conflict.stderr);
  const answer = JSON.parse(conflict.stdout);
  assert.match(answer.refusal ?? '', /already serves .*kit-operation-guard\.mjs starting at 'testnet-tp1', not 'off'/, 'a held registration over the admitted preload throws');
  assert.equal(answer.guard, 'testnet-tp1', 'the admitted preload\'s value stays in force');
});
