// Unshipped test helper: one ordered event log of what a seller world does that a test can observe from outside the host:
// its replay node's reads, its payment reads, its approvals and their settlements, its transaction signatures and the
// test's own marks. In a direct world it also sees each authority read the host's stages make, each stop check and each
// test-owned current-authorization check, and classes each call of the seller's signer by its site.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sha256Hex } from '@kynesyslabs/dacs';
import { spyTransactionSignatures } from './seller-node-wallet-world.mjs';
import { currentPassContext } from '../../../dacs-client/src/wallet/pass-context.mjs';

// The nodeCall message, or the execute stage, of a request row of the replay node.
const messageOf = (row) => row.body?.params?.[0]?.message || row.body?.params?.[0]?.extra;
// The stack depth one authority read's classification needs: the chain from the reader to its caller is about twelve frames.
const READ_STACK_FRAMES = 64;
// Frames between an authority read and the code that asked for it: this file, the kit reader's plumbing and the built wire.
const PLUMBING_FRAMES = Object.freeze(['/test/helpers/seller-publish-trace.mjs', '/src/dacs/authority-reader.mjs', '/src/dacs/bounded-call.mjs',
  '/src/dacs/host-stages.mjs', '/dist/wire/profile.js']);
// The read class of the first caller frame past the plumbing, in this order; any other caller is an `other-read`.
const READ_CALLERS = Object.freeze([['kit-read', '/packages/dacs-seller/src/dacs/effect-boundary.mjs'],
  ['qualify-read', '/packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs'], ['client-read', '/packages/dacs-client/']]);
// The signer classes a stack frame decides, in precedence order; the pass's operation id decides the rest.
const SIGNER_FRAMES = Object.freeze([['agent-sign', '/src/dacs/agent-effect-signer.mjs'], ['rpc-sign', '/src/devnet-demo/storage-write-recovery.mjs']]);
const SIGNER_OPERATIONS = Object.freeze([['listing-sign', 'listing-signature-'], ['vet-sign', 'vet-signature-'], ['presentation-sign', 'presentation-']]);
// The events that are an effect on the node or the key: a transaction signature, an execute stage, an RPC-authentication signature.
const EFFECT_EVENTS = Object.freeze(['sign', 'node:confirmTx', 'node:broadcastTx', 'rpc-sign']);
/** The gated phases of a CREATE pass, each named for the event that ends it. */
export const GATED_PHASES = Object.freeze(['sign', 'confirmTx', 'broadcastTx']);
const PHASE_EFFECT = Object.freeze({ sign: 'sign', confirmTx: 'node:confirmTx', broadcastTx: 'node:broadcastTx' });
// The phase that follows each effect event in a CREATE pass.
const PHASE_AFTER = Object.freeze({ sign: 'confirmTx', 'node:confirmTx': 'broadcastTx', 'node:broadcastTx': null });
// The refusals of the anchor's prerequisites, which no row may pass by: the signing-check gate, the nonce lane and qualification.
const PREREQUISITE_CODES = Object.freeze(['nonce_lane_unavailable', 'deployment_unqualified']);
const SIGNING_GATE_MESSAGE = 'the wallet cannot check this write right before it signs';
/** The connection id the stages' local connection reads once the trace has replaced the connection. */
export const REPLACED_CONNECTION_ID = 'TEST-replaced';

// The file of each stack frame of `stack`, or null for a native frame such as `new Promise (<anonymous>)`.
const framesOf = (stack) => stack.split('\n').slice(1).map((line) => /\(?((?:file|node):[^()]*?):\d+:\d+\)?$/.exec(line.trim())?.[1] ?? null);

function stackNow() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = READ_STACK_FRAMES;
  try { return new Error().stack; } finally { Error.stackTraceLimit = limit; }
}

// The read class and caller file of an authority read whose stack is `stack`.
function readClassOf(stack) {
  const file = framesOf(stack).find((frame) => frame !== null && !frame.startsWith('node:') && !PLUMBING_FRAMES.some((plumbing) => frame.endsWith(plumbing))) ?? null;
  const known = READ_CALLERS.find(([, path]) => file?.includes(path));
  return { name: known ? known[0] : 'other-read', file };
}

/** The class of one signer call: a stack frame of its site first, then its pass's operation id by prefix, else `signer-other`. */
function signerClassOf(stack, operationId) {
  const frames = framesOf(stack);
  const site = SIGNER_FRAMES.find(([, path]) => frames.some((frame) => frame?.endsWith(path)));
  if (site) return site[0];
  return SIGNER_OPERATIONS.find(([, prefix]) => operationId?.startsWith(prefix))?.[0] ?? 'signer-other';
}

const passOperationId = () => currentPassContext().operationId ?? null;
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

/**
 * A new trace. `after(fn)`, when given (a test's `t.after`), runs `fn` when the test ends; a held read's release is registered
 * with it. Its members:
 * - `events()`: the log so far, a new array of strings in log order: `mark:<name>`, `node:<message>`, `pay:<message>`, `sign`,
 *   `approve`, `settle`, the read classes `kit-read`, `client-read`, `qualify-read`, `other-read` and `test-read`, `stop`, `ca` and
 *   the signer classes `agent-sign`, `rpc-sign`, `listing-sign`, `vet-sign`, `presentation-sign` and `signer-other`;
 * - `asTest(fn)` returns what `fn()` returns (a promise when `fn` is async); every authority read made while it runs, including
 *   in the promise reactions it starts, is a `test-read` whatever its stack;
 * - `onEvent({ event, operationId }, fn, { once = true })` runs `fn({ event, index, operationId })` synchronously in the call
 *   that logs a matching event, after it is in the log (`index` is its position in `events()`) and before the read,
 *   signature, stop answer or node answer it stands for. `event` is one exact event name; `operationId`, when given, must
 *   equal the client pass context's operation id at that moment (null outside a pass). With `once` it runs for the first
 *   matching event only. Callbacks run in registration order; one that throws makes the logging call throw the same error.
 *   Returns `unregister()`;
 * - `when(event, callback)` runs `callback()` once, synchronously, right after the next `event` is logged;
 * - `eventDetails()`: a new array as long as `events()`, whose entry `i` is `{ operationId }` for event `i` when it is a `sign`, a
 *   read class or a signer class, and null for any other event. `operationId` is the client pass context's (null outside a pass),
 *   except for `agent-sign`, which runs under no client pass and carries `signature-<sha256 of the bytes signed>`;
 * - `otherReadFiles({ since })`: the caller file of each `other-read` logged at log index `since` or later, in log order;
 * - `mark(name)` appends `mark:<name>`;
 * - `watchNode(node)` appends `node:<message>` for each read a `replayNode` records in `node.reads`, in that order, or
 *   `pay:<message>` when a predicate given to `payReads` accepts the read's request row; the returned `unwatch()` ends it;
 * - `payReads(predicate)`: `predicate(row)` is asked for each watched read with the request row the node answers
 *   (`{ url, body, headers, signal }`); the returned `unregister()` ends it;
 * - `approval(inner)` returns an approval double that appends `approve`, then calls `inner` and returns or throws what it
 *   does. It keeps `inner.retained`, `inner.confirm` and `inner.approvedCreateRequests`, and has a `settle` only when `inner` has one: each call of it awaits
 *   `inner.settle` with the same arguments, then appends `settle`;
 * - `spySignatures(mocker)` (await it) appends `sign` after each transaction signature of a Node composition built after
 *   the call, through `spyTransactionSignatures`, and resolves that spy's list of signed nonces;
 * - `wrapSigner(sign)` returns a function that appends the call's signer class, then returns or throws what `sign` does for
 *   the same bytes;
 * - `wrapStop(stopped)` and `wrapCheck(check)` return functions that append `stop` or `ca`, then return or throw what the
 *   given function does;
 * - `delegate(port)` returns the frozen port `{ authority, connectionAuthority, artifactAnchor, finalize, close }` a host's
 *   stages are opened over: each `connectionAuthority` call appends its read class, by the first caller frame past the
 *   reader's plumbing, then calls the port's own; `authority` has the port's members, except that its `context()` follows
 *   the connection state; the other members are the port's. Each call starts the connection state over as the port's own;
 * - `switchConnection()` replaces the connection: from then on the delegate's `authority.context()` is the port's with
 *   `connectionId: 'TEST-replaced'`; `restoreConnection()` makes it the port's own again. Each throws TypeError when the
 *   connection is already in the state it moves to;
 * - `baseline()`: the log's length now, the `since` of a later window;
 * - `createWindows(operationId, { since })`: the CREATE pass of `operationId` after `since`, as `{ S, sign, confirmTx, broadcastTx }`,
 *   each the events of that window in order (see `createWindows` below);
 * - `recoveryWindows(operationId, { since })`: the recovery pass of `operationId` after `since`, as `{ S, confirm, resend }`
 *   (see `recoveryWindows` below);
 * - `holdKitRead(phase)`: holds the next gated kit read of `phase` (`sign`, `confirmTx` or `broadcastTx`) before it reaches the
 *   port's reader, and returns `{ reached, release }`: `reached` resolves when the read is held, `release()` lets it go;
 * - `fenceReached()`: read between event-loop turns, the fence the newest CREATE pass has asked for: `kit fence` once its
 *   admission kit read is answered, `session fence` once it has then read the connection again, which the boundary does under
 *   the kit fence with nothing awaited before it asks for the session's; null before those and from the next logged event on.
 *   It logs nothing;
 * - `finalStopIndex(phase)`: in the log's last CREATE, the index among the phase's `stop` events of the last `stop` read before
 *   the phase's effect event: the gate's final stop check, except on a pass that carries an approval hold, where that last
 *   `stop` is the hold's read (see `assertCalibratedTail`);
 * - `clientFinalCheckIndex(phase)` (`confirmTx` or `broadcastTx`): in the log's last CREATE, the index among the phase's `stop`
 *   events of the client boundary's final check, which comes before the gate: the last `stop` before the phase's kit read
 *   that the pass's check (`ca`) directly follows;
 * - `stopAt(phase, callback, { index })`: runs `callback()` inside the stop call of `phase` with that index, once, before the
 *   stop check answers; `clearStop()` disarms it;
 * - `armed()`: true while a `holdKitRead` hold or a `stopAt` stop waits for its call.
 */
export function createPublishTrace({ after = null } = {}) {
  const log = [], details = [], payPredicates = new Set(), testScope = new AsyncLocalStorage(), triggers = [], otherReads = new Map();
  let held = null, barrier = null, connection = 'port', fenceReached = null;
  // Every event source logs through here, so a trigger runs in the call that logs its event, before what that call does next.
  const record = (name, detail = null) => {
    fenceReached = null;
    log.push(name);
    details.push(detail);
    const index = log.length - 1, operationId = passOperationId();
    for (const trigger of [...triggers]) {
      if (trigger.event !== name || (trigger.operationId !== undefined && trigger.operationId !== operationId)) continue;
      if (trigger.once) triggers.splice(triggers.indexOf(trigger), 1);
      trigger.fn({ event: name, index, operationId });
    }
  };
  const onEvent = ({ event, operationId } = {}, fn, { once = true } = {}) => {
    if (typeof event !== 'string' || typeof fn !== 'function') throw new TypeError('onEvent needs an event name and a callback');
    const trigger = { event, operationId, fn, once };
    triggers.push(trigger);
    return () => { const at = triggers.indexOf(trigger); if (at >= 0) triggers.splice(at, 1); };
  };
  const classOf = (row) => ([...payPredicates].some((predicate) => predicate(row)) ? 'pay' : 'node');
  const isAdmissionRead = (at) => log[at] === 'kit-read' && details[at].operationId === null;

  // The phase of a CREATE pass the next event falls in, and how many `stop` events that phase has so far. A pass's
  // gated sign phase opens at its admission kit read (the one made before the client pass opens, so with no operation id).
  function phaseNow() {
    let stops = 0;
    for (let at = log.length - 1; at >= 0; at--) {
      if (isAdmissionRead(at)) return { phase: 'sign', stops };
      if (log[at] in PHASE_AFTER) return { phase: PHASE_AFTER[log[at]], stops };
      if (log[at] === 'stop') stops++;
    }
    return { phase: null, stops };
  }

  const approval = (inner) => {
    const approve = (...args) => { record('approve'); return inner(...args); };
    approve.retained = inner.retained;
    approve.confirm = inner.confirm;
    if (typeof inner.approvedCreateRequests === 'function') approve.approvedCreateRequests = inner.approvedCreateRequests;
    if (typeof inner.filingApprovals === 'function') approve.filingApprovals = inner.filingApprovals;
    if (typeof inner.releaseUnsent === 'function') approve.releaseUnsent = inner.releaseUnsent;
    if (typeof inner.reconcile === 'function') approve.reconcile = inner.reconcile;
    if (typeof inner.settle === 'function') {
      approve.settle = async (...args) => { try { return await inner.settle(...args); } finally { record('settle'); } };
    }
    return approve;
  };

  const wrapSigner = (sign) => (bytes) => {
    const name = signerClassOf(stackNow(), passOperationId());
    record(name, { operationId: name === 'agent-sign' ? `signature-${sha256Hex(bytes)}` : passOperationId() });
    return sign(bytes);
  };

  const wrapStop = (stopped) => (...args) => {
    const { phase, stops } = phaseNow();
    record('stop');
    if (barrier !== null && barrier.phase === phase && barrier.index === stops) {
      const { callback } = barrier;
      barrier = null;
      callback();
    }
    return stopped(...args);
  };

  // The admission read's own `answer`, unchanged. Only promise steps are left between it and the pass's kit fence request.
  function admissionAnswer(answer) {
    answer.then(() => { fenceReached = 'kit fence'; }, () => {});
    return answer;
  }

  function readAuthority(connectionAuthority, args) {
    const { name, file } = testScope.getStore() === true ? { name: 'test-read', file: null } : readClassOf(stackNow());
    const operationId = passOperationId(), { phase } = phaseNow();
    if (name === 'other-read') otherReads.set(log.length, file);
    record(name, { operationId });
    if (name === 'kit-read' && operationId === null) return admissionAnswer(connectionAuthority(...args));
    if (name !== 'kit-read' || held?.phase !== phase) return connectionAuthority(...args);
    const { gate, reached } = held;
    held = null;
    reached.resolve();
    return gate.promise.then(() => connectionAuthority(...args));
  }

  function holdKitRead(phase) {
    if (!GATED_PHASES.includes(phase)) throw new TypeError(`no gated phase ${phase}`);
    const gate = deferred(), reached = deferred();
    held = { phase, gate, reached };
    after?.(() => gate.resolve());
    return { reached: reached.promise, release: () => gate.resolve() };
  }

  // The log index of the event that opens `phase` in the pass whose event is at `at`: its admission read for `sign`, else
  // the previous phase's effect event.
  function phaseOpening(phase, at) {
    const opens = phase === 'sign' ? (index) => isAdmissionRead(index) : (index) => log[index] === (phase === 'confirmTx' ? 'sign' : 'node:confirmTx');
    let start = at;
    while (start >= 0 && !opens(start)) start--;
    return start;
  }
  const stopsBetween = (from, to) => log.slice(from + 1, to).filter((event) => event === 'stop').length;

  function finalStopIndex(phase) {
    const effect = log.lastIndexOf(PHASE_EFFECT[phase]);
    const finalStop = log.lastIndexOf('stop', effect);
    if (effect < 0 || finalStop < 0) throw new TypeError(`the log has no ${phase} phase with a stop check`);
    return stopsBetween(phaseOpening(phase, finalStop), finalStop);
  }

  function clientFinalCheckIndex(phase) {
    if (phase !== 'confirmTx' && phase !== 'broadcastTx') throw new TypeError(`the client boundary has no final check in ${phase}`);
    const read = log.lastIndexOf('kit-read', log.lastIndexOf(PHASE_EFFECT[phase]));
    const start = phaseOpening(phase, read);
    const passEvents = [];
    for (let at = start + 1; at < read; at++) if (isPassEvent(log[at])) passEvents.push(at);
    const finalCheck = passEvents.findLast((at, position) => log[at] === 'stop' && log[passEvents[position + 1]] === 'ca');
    if (read < 0 || finalCheck === undefined) throw new TypeError(`the log has no ${phase} phase with the client's final check`);
    return stopsBetween(start, finalCheck);
  }

  function delegate(port) {
    connection = 'port';
    const context = () => {
      if (fenceReached === 'kit fence') fenceReached = 'session fence';
      return connection === 'port' ? port.authority.context() : { ...port.authority.context(), connectionId: REPLACED_CONNECTION_ID };
    };
    return Object.freeze({ authority: Object.freeze({ ...port.authority, context }), artifactAnchor: port.artifactAnchor, finalize: port.finalize,
      close: port.close, connectionAuthority: (...args) => readAuthority(port.connectionAuthority, args) });
  }

  function moveConnection(from, to, refusal) {
    if (connection !== from) throw new TypeError(refusal);
    connection = to;
  }

  return Object.freeze({
    events: () => [...log],
    eventDetails: () => [...details],
    otherReadFiles: ({ since }) => [...otherReads].filter(([at]) => at >= since).map(([, file]) => file),
    mark: (name) => { record(`mark:${name}`); },
    asTest: (fn) => testScope.run(true, fn),
    onEvent,
    when: (event, callback) => { onEvent({ event }, () => callback()); },
    // The replay node records a read synchronously when its intercept is called, so the entries it added are known at once.
    watchNode(node) {
      const intercept = node.intercept;
      let watching = true;
      node.intercept = (row) => {
        const recorded = node.reads.length, answer = intercept(row);
        if (watching && node.reads.length > recorded) record(`${classOf(row)}:${messageOf(row)}`);
        return answer;
      };
      return () => { watching = false; };
    },
    payReads(predicate) {
      payPredicates.add(predicate);
      return () => { payPredicates.delete(predicate); };
    },
    approval,
    spySignatures: (mocker) => spyTransactionSignatures(mocker, () => { record('sign', { operationId: passOperationId() }); }),
    wrapSigner,
    wrapStop,
    wrapCheck: (check) => (...args) => { record('ca'); return check(...args); },
    delegate,
    switchConnection: () => moveConnection('port', 'replaced', 'connection already replaced'),
    restoreConnection: () => moveConnection('replaced', 'port', 'connection not replaced'),
    baseline: () => log.length,
    createWindows: (operationId, { since }) => createWindows(log, details, operationId, since),
    recoveryWindows: (operationId, { since }) => recoveryWindows(log, details, operationId, since),
    holdKitRead,
    fenceReached: () => fenceReached,
    finalStopIndex,
    clientFinalCheckIndex,
    stopAt(phase, callback, { index }) {
      if (!GATED_PHASES.includes(phase) || !Number.isSafeInteger(index) || index < 0) throw new TypeError('stopAt needs a gated phase and a stop index');
      barrier = { phase, callback, index };
    },
    clearStop: () => { barrier = null; },
    armed: () => held !== null || barrier !== null,
  });
}

// The pass log of `operationId`: `next(from, matches)` is the first index from `from` whose entry `matches`, or the log's
// length; `window(from, to)` is the events from `from` to `to` inclusive, less those attributed to another pass's operation id.
function passLog(log, details, operationId) {
  const ownPass = (at) => details[at] === null || details[at].operationId === null || details[at].operationId === operationId;
  return {
    next: (from, matches) => { for (let at = from; at < log.length; at++) if (matches(at)) return at; return log.length; },
    window: (from, to) => log.slice(from, to + 1).filter((_, offset) => ownPass(from + offset)),
  };
}

// The windows of the CREATE pass of `operationId` after log index `since`:
// - S: from `since` to the pass's admission kit read, the first kit read after `since`, inclusive;
// - sign: after that read to the pass's `sign` event (the one whose operation id is `operationId`), inclusive;
// - confirmTx: after it to the next `node:confirmTx`; broadcastTx: after that to the next `node:broadcastTx`.
// A window that never closes runs to the end of the log.
function createWindows(log, details, operationId, since) {
  const { next, window } = passLog(log, details, operationId);
  const admission = next(since, (at) => log[at] === 'kit-read');
  const signed = next(admission + 1, (at) => log[at] === 'sign' && details[at].operationId === operationId);
  const confirmed = next(signed + 1, (at) => log[at] === 'node:confirmTx');
  const broadcast = next(confirmed + 1, (at) => log[at] === 'node:broadcastTx');
  return Object.freeze({ S: window(since, admission), sign: window(admission + 1, signed), confirmTx: window(signed + 1, confirmed),
    broadcastTx: window(confirmed + 1, broadcast) });
}

// The windows of the recovery pass of `operationId` after log index `since`, whose first RPC-authentication signature comes
// before its confirmation:
// - S: from `since` to just before the pass's first `rpc-sign` (the one whose operation id is `operationId`);
// - confirm: from that `rpc-sign` to the next `node:confirmTx`, inclusive; resend: after it to the next `node:broadcastTx`.
// A window that never closes runs to the end of the log.
function recoveryWindows(log, details, operationId, since) {
  const { next, window } = passLog(log, details, operationId);
  const firstSign = next(since, (at) => log[at] === 'rpc-sign' && details[at].operationId === operationId);
  const confirmed = next(firstSign, (at) => log[at] === 'node:confirmTx');
  const resent = next(confirmed + 1, (at) => log[at] === 'node:broadcastTx');
  return Object.freeze({ S: window(since, firstSign - 1), confirm: window(firstSign, confirmed), resend: window(confirmed + 1, resent) });
}

// The events a CREATE pass makes itself; a node read other than an execute stage is the reply to one of them.
const isPassEvent = (event) => !(event.startsWith('node:') || event.startsWith('pay:') || event.startsWith('mark:')) || EFFECT_EVENTS.includes(event);

/**
 * Asserts the calibrated tail of each gated phase of `windows` (from `createWindows`): S holds exactly one kit read, the phase
 * holds exactly one, and the pass events after it (node reads other than the execute stages left out) are exactly `stop`,
 * `ca`, `ca` and the phase's effect event: the gate's final stop check, the kit's synchronous check and the gate's own check,
 * with nothing awaited before the effect. Every other `stop` and `ca` of the phase comes before its kit read. With `phases`,
 * only those phases are asserted. With `approvalHold` (a pass that carries the anchor's approval hold as its approvalRef), the
 * kit's synchronous check also reads the stop once, for the hold's revision, right after the gate's final stop check.
 */
export function assertCalibratedTail(windows, { phases = GATED_PHASES, approvalHold = false } = {}) {
  assert.equal(windows.S.filter((event) => event === 'kit-read').length, 1, `S holds one kit read: ${windows.S.join(' ')}`);
  const tail = approvalHold ? ['stop', 'stop', 'ca', 'ca'] : ['stop', 'ca', 'ca'];
  for (const phase of phases) {
    const events = windows[phase].filter(isPassEvent), read = events.lastIndexOf('kit-read');
    assert.equal(events.filter((event) => event === 'kit-read').length, 1, `F(${phase}) holds one kit read: ${events.join(' ')}`);
    assert.deepEqual(events.slice(read + 1), [...tail, PHASE_EFFECT[phase]], `the ${phase} tail after its kit read: ${events.join(' ')}`);
  }
}

/**
 * Asserts that every authority read `trace` logged after log index `since` is a `kit-read`, `client-read` or `qualify-read`;
 * an `other-read` fails with its caller's file.
 */
export function assertReadsClassified(trace, { since }) {
  const others = trace.otherReadFiles({ since });
  assert.deepEqual(others, [], `authority reads from outside the kit boundary, the client and qualification: ${others.join(', ')}`);
}

// Each link of an error's cause chain.
const causeChain = (error) => { const chain = []; for (let link = error; link instanceof Error && !chain.includes(link); link = link.cause) chain.push(link); return chain; };

/**
 * Asserts that `outcome` is a refusal with `code` and not one of the anchor's prerequisite refusals (the signing-check gate's
 * `not-authorized`, `nonce_lane_unavailable`, `deployment_unqualified`). `outcome` is a rejection's error, whose cause chain
 * must hold `code`, or a resolved `{ status: 'indeterminate', reason }`, whose reason must start `<code>:`; with
 * `historyCause` (the cause a test read from the session history's held, withheld or unknown record, for an answer that
 * carries the client's own code) that cause is compared instead.
 * With `trace`, the effect events (`EFFECT_EVENTS`) after log index `since` must be exactly `allow` (counts by event name,
 * zero for every event it leaves out).
 */
export function assertOwnRefusal(outcome, code, { trace = null, since = 0, allow = {}, historyCause = null } = {}) {
  if (outcome instanceof Error) {
    const chain = causeChain(outcome);
    assert.ok(chain.some((link) => link.code === code), `the refusal's cause chain holds ${code}: ${chain.map((link) => `${link.code}: ${link.message}`).join(' <- ')}`);
    assert.ok(!chain.some((link) => PREREQUISITE_CODES.includes(link.code) || (link.code === 'not-authorized' && link.message.startsWith(SIGNING_GATE_MESSAGE))),
      `the refusal is not a prerequisite's: ${outcome.message}`);
  } else {
    assert.equal(outcome?.status, 'indeterminate', `a resolved refusal is indeterminate: ${JSON.stringify(outcome)}`);
    const reasonCode = String(outcome.reason).split(':')[0];
    assert.equal(historyCause ?? reasonCode, code, `the refusal: ${outcome.reason}`);
    assert.ok(!PREREQUISITE_CODES.includes(reasonCode) && !String(outcome.reason).startsWith(`not-authorized: ${SIGNING_GATE_MESSAGE}`), `not a prerequisite's: ${outcome.reason}`);
  }
  if (trace === null) return;
  const effects = Object.fromEntries(EFFECT_EVENTS.map((name) => [name, trace.events().slice(since).filter((event) => event === name).length]));
  assert.deepEqual(effects, Object.fromEntries(EFFECT_EVENTS.map((name) => [name, allow[name] ?? 0])), 'the effects after the baseline');
}
