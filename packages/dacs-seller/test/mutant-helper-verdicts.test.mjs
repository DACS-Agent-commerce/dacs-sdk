// Mutation controls for the seller's write path and the exact bytes of its approval decisions. Each mutant changes one guard in
// a new copy of this package under test/ (its imports then resolve from the package's own node_modules) and runs the one test
// that must catch it, by its exact title, in a child `node --test` that preloads package-under-test.mjs, so the test's src/
// and bin/ come from that copy. Each mapped test first passes against a clean copy, with evidence that it loaded the copy's src/
// files (and, for a test that starts `dacs-seller`, the copy's bin); then it must fail against each of its mutants. Every copy
// is removed after its run, and the checkout's own src/ and bin/ are unchanged afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PACKAGE_PARTS, PACKAGE_UNDER_TEST_ENV, UNDER_TEST_EVIDENCE } from './helpers/package-under-test.mjs';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';

const PACKAGE_DIRECTORY = fileURLToPath(new URL('..', import.meta.url));
const REPOSITORY_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PRELOADS = ['package-under-test.mjs', 'package-under-test-guard.mjs'].map((file) => `--import=${new URL(`./helpers/${file}`, import.meta.url).href}`);
// A child run's bound: above the longest mapped test's own timeout (900 s), so that test reports its own failure first.
const CHILD_BOUND_MS = 1_000_000;
const BIN = '/bin/dacs-seller.mjs';

// The mapped tests, each a test file and one exact test title in it. `bin`: the test starts `dacs-seller` as a child.
const PUBLIC = 'cli-approval-public.test.mjs';
const SWITCHED_OFF = { file: PUBLIC, title: 'a switched-off public write has no line and a non-waivable policy refusal has no ask', bin: true };
const NO_REQUEST = { file: 'request-validation.test.mjs', title: 'request validation refuses no request' };
const EXTRA_CREATE_MEMBER = { file: 'request-validation.test.mjs', title: 'request validation refuses an extra CREATE metadata member as create-bytes' };
const CONFIRMATION_FIELDS = { file: 'seller-policy-delivery-evidence.test.mjs', title: 'confirmed seller write rejects wrong sender, network and chain independently' };
const EFFECT_FENCE = { file: 'helpers/mutant-effect-fence.mjs', title: 'seller effect boundary refuses with operation guard off before any effect callback' };
const OVERLAP = { file: PUBLIC, title: 'two overlapping testnet Listing admissions for one job and pin produce one admission and one sign authority' };
const DELIVERY_READY = { file: PUBLIC, title: 'default seller policy reaches delivery-ready with seven accepted transactions and no delivery evidence CREATE' };
// The same paid job, then a restart over the same data directory: the fenced approval's members must serve the job after payment.
const PAID_THEN_RESTART = { file: PUBLIC, title: 'seller shutdown and startup retain the exact policy ledger and public listener' };
// The fixture node's broadcast answers carry no inclusion proof, so the wallet settles a sent write 'unknown', which writes no
// ledger line; a dropped settle shows only where a write is released unsent.
const UNSENT_RELEASED = { file: PUBLIC, title: 'testnet pre-payment approval requires an admitted Listing and exact named kinds' };
const POLICY_BYTES = { file: PUBLIC, title: 'seller.json null approval starts in policy mode and records exact bytes and hash for every write' };
const MANUAL_BYTES = { file: 'terminal-approval.test.mjs', title: 'manual public start displays the exact request and one APPROVE hash authorizes only that write', bin: true };

// Each mutant: its name, the package file it changes, the exact text it replaces once, and the mapped test (or tests) that must catch it.
const APPROVAL = 'src/devnet-demo/operator-approval.mjs', APPROVERS = 'src/cli/seller-approvers.mjs';
const WRITE_MUTANTS = [
  { name: 'the operation guard admits while off', file: 'src/kit-operation-guard.mjs', from: 'if (!kitOperationAdmitted()) throw new KitOperationGuardError(entry);',
    to: 'return;', caughtBy: SWITCHED_OFF },
  { name: 'the policy skips its request shape check', file: APPROVAL, from: 'if(!requestShapeValid(request,policy))return \'request-shape\';', to: '', caughtBy: NO_REQUEST },
  { name: 'the policy skips its exact CREATE check', file: APPROVAL, from: 'if(!createMatches(row,c,stored,policy)||', to: 'if(', caughtBy: EXTRA_CREATE_MEMBER },
  { name: 'a confirmation from another sender is counted', file: APPROVAL, from: '||c.from!==r.wallet', to: '', caughtBy: CONFIRMATION_FIELDS },
  { name: 'a confirmation on another network is counted', file: APPROVAL, from: '||c.network!==r.network', to: '', caughtBy: CONFIRMATION_FIELDS },
  { name: 'a confirmation on another chain is counted', file: APPROVAL, from: '||c.chainIdentity!==r.chainIdentity', to: '', caughtBy: CONFIRMATION_FIELDS },
  { name: 'the effect boundary skips its guard', file: 'src/dacs/effect-boundary.mjs', from: 'const assertAdmitted = () => assertKitOperationAdmitted(\'effectBoundary\');',
    to: 'const assertAdmitted = () => {};', caughtBy: EFFECT_FENCE },
  { name: 'a fenced request answers a truthy refusal', file: APPROVERS, from: 'process.stderr.write(IN_FLIGHT_LINE);\n      return false;',
    to: 'process.stderr.write(IN_FLIGHT_LINE);\n      return { refused: \'testnet-admission-in-flight\' };', caughtBy: OVERLAP },
  { name: 'the fenced approval drops confirm', file: APPROVERS, from: 'confirm: gated(composed.confirm), ', to: '', caughtBy: [DELIVERY_READY, PAID_THEN_RESTART] },
  { name: 'the fenced approval drops settle', file: APPROVERS, from: 'settle: gated(composed.settle), ', to: '', caughtBy: UNSENT_RELEASED },
  { name: 'the fenced approval drops its retained members', file: APPROVERS, from: 'retained: Object.freeze({', to: 'droppedRetained: Object.freeze({',
    caughtBy: [DELIVERY_READY, PAID_THEN_RESTART] },
];
const DECISION_MUTANTS = [
  { name: 'a policy sign line records other request bytes', file: APPROVAL, from: 'requestBytes:record.bytes,totalOs:JSON.parse(record.bytes)',
    to: 'requestBytes:`${record.bytes} `,totalOs:JSON.parse(record.bytes)', caughtBy: POLICY_BYTES },
  { name: 'a policy sign line records another hash', file: APPROVAL, from: 'const ids={reservationId:randomUUID(),approvalHash:sha(record.bytes),',
    to: 'const ids={reservationId:randomUUID(),approvalHash:sha(`${record.bytes} `),', caughtBy: POLICY_BYTES },
  { name: 'a manual decision line records other request bytes', file: APPROVAL, from: '{format:EVIDENCE_FORMAT,approvalHash,requestBytes,method:copy.method,address:copy.address??null,totalOs',
    to: '{format:EVIDENCE_FORMAT,approvalHash,requestBytes:`${requestBytes} `,method:copy.method,address:copy.address??null,totalOs', caughtBy: MANUAL_BYTES },
  { name: 'a manual decision line records another hash', file: APPROVAL, from: '{format:EVIDENCE_FORMAT,approvalHash,requestBytes,method:copy.method,address:copy.address??null,totalOs',
    to: '{format:EVIDENCE_FORMAT,approvalHash:sha(`${requestBytes} `),requestBytes,method:copy.method,address:copy.address??null,totalOs', caughtBy: MANUAL_BYTES },
];

// The SHA-256 of every file under the checkout's src/ and bin/, by path.
function checkoutDigest() {
  return Object.fromEntries(['src', 'bin'].flatMap((part) => readdirSync(join(PACKAGE_DIRECTORY, part), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [path, createHash('sha256').update(readFileSync(path)).digest('hex')])).sort(([a], [b]) => (a < b ? -1 : 1)));
}

// A new copy of the package's parts under test/, with an empty test/ directory for the start child's own copy, and `mutant`
// (if any) applied: its `from` text must occur exactly once in its file. Returns the copy's root.
function packageCopy(mutant) {
  const copy = mkdtempSync(join(PACKAGE_DIRECTORY, 'test', 'TEST-mutant-'));
  for (const part of PACKAGE_PARTS) cpSync(join(PACKAGE_DIRECTORY, part), join(copy, part), { recursive: true });
  mkdirSync(join(copy, 'test'));
  if (mutant !== null) {
    const path = join(copy, mutant.file), text = readFileSync(path, 'utf8');
    assert.equal(text.split(mutant.from).length, 2, `${mutant.name}: ${mutant.file} holds its text once`);
    writeFileSync(path, text.replace(mutant.from, () => mutant.to));
  }
  return copy;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Runs the mapped test `mapped` alone in a child `node --test` against the package copy `copy`. Resolves its TAP verdict
// `{ ran, failed, output }`: `ran` lists 'ok' or 'not ok' for each top-level result line of that exact title, `failed` the count
// the summary reports.
function runMapped(copy, mapped) {
  const args = ['--experimental-vm-modules', '--test', '--test-concurrency=1', '--test-reporter=tap', `--test-name-pattern=^${escapeRegExp(mapped.title)}$`,
    join(PACKAGE_DIRECTORY, 'test', mapped.file)];
  const env = { ...process.env, [PACKAGE_UNDER_TEST_ENV]: copy, NODE_OPTIONS: [process.env.NODE_OPTIONS, ...PRELOADS].filter(Boolean).join(' ') };
  // Without the parent runner's context, the child runs its file as a test run of its own.
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, args, { cwd: REPOSITORY_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  const bound = setTimeout(() => child.kill('SIGKILL'), CHILD_BOUND_MS);
  return new Promise((resolve) => {
    child.once('close', () => {
      clearTimeout(bound);
      const ran = output.split('\n').map((line) => line.match(/^(ok|not ok) \d+ - (.*)$/)).filter((match) => match?.[2] === mapped.title).map((match) => match[1]);
      resolve({ ran, failed: Number(output.match(/^# fail (\d+)$/m)?.[1] ?? NaN), output });
    });
  });
}

// The evidence lines the runs against `copy` recorded (package-under-test.mjs).
const evidenceOf = (copy) => (existsSync(join(copy, UNDER_TEST_EVIDENCE))
  ? readFileSync(join(copy, UNDER_TEST_EVIDENCE), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

// Runs `mapped` against a clean copy: it must pass alone, having loaded each file `files` from the copy, and when it starts
// `dacs-seller`, that start's bin from inside the copy.
async function assertCleanPass(mapped, files) {
  const copy = packageCopy(null);
  try {
    const verdict = await runMapped(copy, mapped);
    assert.deepEqual([verdict.ran, verdict.failed], [['ok'], 0], `${mapped.title}: passes against a clean copy\n${verdict.output}`);
    const evidence = evidenceOf(copy), copyUrl = pathToFileURL(join(copy, '/')).href;
    const loaded = evidence.filter((entry) => entry.src !== undefined).map((entry) => entry.src);
    for (const file of files) assert.ok(loaded.includes(copyUrl + file), `${mapped.title}: it loaded the copy's ${file}`);
    if (mapped.bin) {
      assert.ok(evidence.some((entry) => entry.entry?.startsWith(join(copy, 'test', 'TEST-start-child-')) && entry.entry.endsWith(BIN)),
        `${mapped.title}: its dacs-seller start ran the copy's bin`);
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

// The mapped tests that must each catch `mutant`: its `caughtBy` is one test or a list of them.
const catchersOf = (mutant) => [mutant.caughtBy].flat();

// Runs the mapped test `mapped` against a copy holding `mutant`: the test must fail.
async function assertCaught(mutant, mapped) {
  const copy = packageCopy(mutant);
  try {
    const verdict = await runMapped(copy, mapped);
    assert.deepEqual([verdict.ran, verdict.failed], [['not ok'], 1], `${mutant.name}: "${mapped.title}" fails against it\n${verdict.output}`);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

// For each mapped test of `mutants`, in order: its clean pass, then each of its mutants caught; the checkout is unchanged after.
async function assertMutantsCaught(t, mutants) {
  const before = checkoutDigest();
  for (const mapped of new Set(mutants.flatMap(catchersOf))) {
    const mine = mutants.filter((mutant) => catchersOf(mutant).includes(mapped));
    await t.test(`clean: ${mapped.title}`, () => assertCleanPass(mapped, [...new Set(mine.map((mutant) => mutant.file))]));
    for (const mutant of mine) await t.test(`mutant: ${mutant.name} (${mapped.title})`, () => assertCaught(mutant, mapped));
  }
  assert.deepEqual(checkoutDigest(), before, 'the checkout\'s src/ and bin/ are unchanged');
}

test('seller write mutants are caught for the switch and every required SDK verifier', (t) => assertMutantsCaught(t, WRITE_MUTANTS));

test('exact seller decision bytes and hash mutants are caught', (t) => assertMutantsCaught(t, DECISION_MUTANTS));

test('a held child under a package copy keeps the copy and serves its guard off, with every admitted preload left out', (t) => {
  const copy = packageCopy(null), runnerOptions = process.env.NODE_OPTIONS;
  t.after(() => {
    rmSync(copy, { recursive: true, force: true });
    if (runnerOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = runnerOptions;
  });
  process.env.NODE_OPTIONS = [runnerOptions, ...PRELOADS].filter(Boolean).join(' ');
  const guardUrl = pathToFileURL(join(copy, 'src', 'kit-operation-guard.mjs')).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `const guard = await import(${JSON.stringify(guardUrl)}); process.stdout.write(JSON.stringify({ guard: guard.KIT_OPERATION_GUARD }));`],
    { cwd: REPOSITORY_ROOT, encoding: 'utf8', env: { ...process.env, [PACKAGE_UNDER_TEST_ENV]: copy, NODE_OPTIONS: heldNodeOptions([guardUrl]) } });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { guard: 'off' });
  assert.ok(evidenceOf(copy).some((entry) => 'entry' in entry), 'the copy\'s preload ran in the held child');
});
