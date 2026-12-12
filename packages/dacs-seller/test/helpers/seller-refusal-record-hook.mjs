// Unshipped test hook and its parent-side checks. Registered by a child entry before any production module loads, the hook
// serves each source file that holds a real caller's own CREATE check with that check wrapped: every refusal it makes is appended
// to the child's refusal record, `{ caller, code, message }`, and then thrown or answered unchanged. A revert mode serves one
// named check removed instead, so a row can show it fails without that check. Every other module loads as read. Each matched text
// must occur exactly once in its file, or the load throws. The parent forks the child, reads the one record it returns over IPC,
// and asserts from it which check refused first.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The global symbol of the child's refusal record, an array the child entry creates before it registers this hook. */
export const REFUSAL_RECORD = 'seller-refusal-record';
// The modes: `record`, or a revert that removes the named caller's check, its revision binding, or the K1 fence.
export const REFUSAL_MODES = Object.freeze(['record', 'revert-check', 'revert-revision', 'revert-k1']);
// A child that has not exited this long after it was forked fails its row.
const CHILD_EXIT_MS = 30_000;
const source = (path) => new URL(`../../src/${path}`, import.meta.url).href;
const recordedPass = (caller, call) => `refusalRecordedPass('${caller}',${call})`;
const ALWAYS = "{operationClass:'job-create',currentAuthorization:()=>true}";
const VET_CALL = "anchor.publish({logicalAddress,artifact,artifactKind:'CompositeVerificationRecord',authorize,authorizeSigning:authorizeSigningFor(job),awaitInclusion:true,...vetCreatePass(job)})";
// The Vet caller is named by the role `produce` runs: `role` is its parameter.
const VET_RECORDED = "refusalRecordedPass(role==='buyer'?'vet-buyer':'vet-seller',vetCreatePass(job))";
const vetCall = (spread) => VET_CALL.replace('...vetCreatePass(job)', `...${spread}`);
const vetReverted = (role) => vetCall(`(role===${JSON.stringify(role)}?${ALWAYS}:${VET_RECORDED})`);
const COMMIT_CALL = '...commitmentCreatePass(jobId,session)';
const DELIVERABLE_CALL = 'const {currentAuthorization}=jobCreatePass(session.jobId,canonicalize(binding),(current)=>current.deliveryAdapter&&canonicalize(current.deliveryAdapter.deliveryBinding));';
const EVIDENCE_CALL = 'const evidencePass=jobCreatePass(session.jobId,ready.evidenceHash,(current)=>current.deliveryEvidenceWork?.evidenceHash);';
const FINAL_STOP = "  const finalStop = async () => {\n    const answer = await stopped();\n    if (answer !== false) throw new OperationError(answer === true ? 'seller_stopped' : 'stop_check_invalid', 'the seller is stopping or its stop check did not answer false');\n  };";
const K1_CHECK = 'return closed ? false : admissionTransaction.runningCheck(jobId, capability.attempt, capability.rev);';

// Per served file: each exact text, and what it becomes in record mode and in each revert mode of its caller (absent: as recorded).
const SERVED = Object.freeze([
  { url: source('devnet-demo/listing.mjs'), texts: [{ caller: 'listing', text: 'const currentAuthorization=running ?? runningAuthorization();',
    record: "const currentAuthorization=refusalRecorded('listing',running ?? runningAuthorization());", 'revert-check': 'const currentAuthorization=()=>true;' }] },
  { url: source('devnet-demo/create-pass.mjs'), texts: [{ caller: 'process-stop', text: FINAL_STOP,
    record: FINAL_STOP.replace('async () => {', "refusalRecordedAsync('process-stop', async () => {").replace(/\};$/, '});'),
    'revert-check': FINAL_STOP.split('\n').map((line) => (line.includes('throw new OperationError') ? '' : line)).join('\n') }] },
  { url: source('dacs/seller-agent.mjs'), texts: [
    { caller: 'commitment', text: COMMIT_CALL, record: `...${recordedPass('commitment', COMMIT_CALL.slice(3))}`, 'revert-check': `...${ALWAYS}`,
      'revert-revision': `...${recordedPass('commitment', 'jobCreatePass(jobId,session.agreementHash,()=>session.agreementHash)')}` },
    { caller: 'deliverable', text: DELIVERABLE_CALL, record: `const {currentAuthorization}=${recordedPass('deliverable', DELIVERABLE_CALL.slice(29, -1))};`,
      'revert-check': 'const {currentAuthorization}={currentAuthorization:()=>true};',
      'revert-revision': `const {currentAuthorization}=${recordedPass('deliverable', 'jobCreatePass(session.jobId,canonicalize(binding),()=>canonicalize(binding))')};` },
    { caller: 'evidence', text: EVIDENCE_CALL, record: `const evidencePass=${recordedPass('evidence', EVIDENCE_CALL.slice(19, -1))};`, 'revert-check': `const evidencePass=${ALWAYS};`,
      'revert-revision': `const evidencePass=${recordedPass('evidence', 'jobCreatePass(session.jobId,ready.evidenceHash,()=>ready.evidenceHash)')};` }] },
  { url: source('devnet-demo/agreement-context.mjs'), texts: [{ caller: 'vet', text: VET_CALL, record: vetCall(VET_RECORDED),
    'revert-check:vet-seller': vetReverted('seller'), 'revert-check:vet-buyer': vetReverted('buyer') }] },
  { url: source('dacs/seller-context-attempt.mjs'), onlyIn: 'revert-k1', texts: [{ caller: 'k1', text: K1_CHECK, 'revert-k1': 'return !closed;' }] },
]);

/** The URL of each source file the hook serves changed. */
export const SERVED_URLS = Object.freeze(SERVED.map((file) => file.url));

// Prepended to every served copy, on its first line so the file's line numbers stay as read. A check that throws or answers
// anything but true is recorded, then the same error is thrown or the same answer returned; an async check is recorded only when
// its promise rejects, and its promise settles as the check's does.
const WRAPPERS = `const refusalRecord=globalThis[Symbol.for('${REFUSAL_RECORD}')];if(!Array.isArray(refusalRecord))throw new Error('TEST the refusal record is not set up');`
  + 'const refusalRecordAdd=(caller,error)=>{refusalRecord.push({caller,code:typeof error?.code===\'string\'?error.code:null,message:String(error?.message??error)});};'
  + 'const refusalRecorded=(caller,check)=>(...args)=>{let answer;try{answer=check(...args);}catch(error){refusalRecordAdd(caller,error);throw error;}'
  + 'if(answer!==true)refusalRecord.push({caller,code:null,message:`answered ${String(answer)}`});return answer;};'
  + 'const refusalRecordedAsync=(caller,check)=>(...args)=>{let pending;try{pending=check(...args);}catch(error){refusalRecordAdd(caller,error);throw error;}'
  + 'return Promise.resolve(pending).catch((error)=>{refusalRecordAdd(caller,error);throw error;});};'
  + 'const refusalRecordedPass=(caller,pass)=>({...pass,currentAuthorization:refusalRecorded(caller,pass.currentAuthorization)});';

let mode = null, caller = null;

/** Receives `{ mode, caller }` from `register(..., { data })`: a mode of REFUSAL_MODES and, for a revert, the caller it applies to. */
export async function initialize(data) {
  if (!REFUSAL_MODES.includes(data?.mode)) throw new TypeError(`the refusal-record hook needs a mode of ${REFUSAL_MODES.join(', ')}, not ${String(data?.mode)}`);
  ({ mode, caller } = data);
}

const servedFile = (url) => SERVED.find((file) => file.url === url && (file.onlyIn === undefined || file.onlyIn === mode));
const servedUrl = (url) => `${url}?refusal-record=${mode}:${caller}`;

/** Resolves each served source file, from every importer, to its one changed copy; everything else unchanged. */
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  return servedFile(resolved.url) ? { ...resolved, url: servedUrl(resolved.url), shortCircuit: true } : resolved;
}

// The replacement of one exact text in the current mode: the revert when it names this text's caller, else the record form.
function replacementOf(entry) {
  const revert = entry[`${mode}:${caller}`] ?? (entry.caller === caller || mode === 'revert-k1' ? entry[mode] : undefined);
  return revert ?? entry.record ?? entry.text;
}

/** Serves the changed copy of a served file; throws unless each of its texts is found exactly once. Every other URL loads unchanged. */
export async function load(url, context, nextLoad) {
  const file = SERVED.find((entry) => servedUrl(entry.url) === url);
  if (file === undefined) return nextLoad(url, context);
  let text = Buffer.from((await nextLoad(file.url, { ...context, format: 'module' })).source).toString('utf8');
  for (const entry of file.texts) {
    const found = text.split(entry.text).length - 1;
    if (found !== 1) throw new Error(`the refusal-record hook found the ${entry.caller} check ${found} times in ${file.url}, not once`);
    text = text.replace(entry.text, () => replacementOf(entry));
  }
  return { format: 'module', source: WRAPPERS + text, shortCircuit: true };
}

/**
 * Forks the child entry `entry` (a URL) with `args` as its one JSON argument and its own temporary directory as TMPDIR, and
 * resolves its one IPC message. Fails the test for no message, a second message, a message of another `kind`, a non-zero
 * exit or no exit within 30 s; a child still running is killed and awaited, and its directory removed, when the test ends.
 */
export async function runRefusalChild(t, { entry, args, kind }) {
  const directory = mkdtempSync(join(tmpdir(), 'refusal-record-'));
  const child = fork(entry, [JSON.stringify(args)], { env: { ...process.env, TMPDIR: directory }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await closed; }
    rmSync(directory, { recursive: true, force: true });
  });
  const messages = [];
  let stderr = '', timer;
  child.on('message', (message) => { messages.push(message); });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('late'), CHILD_EXIT_MS); });
  const ended = await Promise.race([closed, late]);
  clearTimeout(timer);
  assert.notEqual(ended, 'late', `the child did not exit within ${CHILD_EXIT_MS} ms: ${stderr}`);
  assert.deepEqual({ code: ended[0], signal: ended[1] }, { code: 0, signal: null }, `the child exited: ${stderr}`);
  assert.equal(messages.length, 1, `the child sent one result, not ${messages.length}: ${stderr}`);
  const [result] = messages;
  assert.equal(result?.kind, kind, `the child's result is a ${kind}`);
  assert.ok(Array.isArray(result.record) && result.record.every((item) => typeof item?.caller === 'string' && typeof item.message === 'string'
    && (item.code === null || typeof item.code === 'string')), 'the result carries a well-formed refusal record');
  return result;
}

/**
 * Asserts that `record`'s first entry is `caller`'s refusal with `code` (null for an error without one) and, when given,
 * `message`: the named check refused before any other recorded check.
 */
export function assertFirstRefusal(record, { caller, code, message }) {
  assert.ok(record.length > 0, `a check refused: the refusal record is empty, so ${caller} did not refuse`);
  assert.deepEqual({ caller: record[0].caller, code: record[0].code }, { caller, code }, `the first refusal is ${caller}'s ${code}: ${JSON.stringify(record)}`);
  if (message !== undefined) assert.equal(record[0].message, message);
}

// The refusals a CREATE meets before its pass when its prerequisites are missing: the signing-check gate, the nonce lane and
// the deployment qualification.
const SIGNING_GATE_MESSAGE = 'the wallet cannot check this write right before it signs';
const PREREQUISITE_CODES = Object.freeze(['nonce_lane_unavailable', 'deployment_unqualified']);

/**
 * Asserts, without a code, that `chain` (`[{ code, message }]`: a rejection's cause chain or a host answer as one link) holds
 * none of the three prerequisite refusals, and that `effects` (counts by effect name) holds `node:broadcastTx` and each name it
 * holds equals `allow[name] ?? 0`. A name the child cannot observe is left out of `effects`.
 */
export function assertRefusedWithoutEffects(chain, { effects, allow = {} }) {
  for (const link of chain) {
    assert.ok(!PREREQUISITE_CODES.includes(link.code), `the refusal is not the prerequisite ${link.code}`);
    assert.ok(!(link.code === 'not-authorized' && String(link.message).startsWith(SIGNING_GATE_MESSAGE)), 'the refusal is not the signing-check gate\'s');
  }
  assert.ok(Object.hasOwn(effects, 'node:broadcastTx'), 'the broadcasts were counted');
  assert.deepEqual(effects, Object.fromEntries(Object.keys(effects).map((name) => [name, allow[name] ?? 0])), 'the refused CREATE made only its allowed effects');
}
