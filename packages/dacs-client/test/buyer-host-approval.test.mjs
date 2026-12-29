// The host approval channel, the child approval step and the paid-send authorizer, over real child processes. This file is also the
// child: run with a mode argument it opens the approval step on descriptor 4 (or a raw socket there) and follows line commands on stdin,
// answering each on stdout. A raw socket stands in for one end only where a case needs bytes the real other end never sends.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { agreementRequest } from './helpers/tp1-node-fixture.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';
import { openScriptedApprovalChannel } from './helpers/scripted-approval-channel.mjs';
const { createPaidSendAuthorizer, openChildApprovalStep, openHostApprovalChannel } = await import('@kynesyslabs/dacs-client');

const CHILD = fileURLToPath(import.meta.url);
const FEE = Object.freeze({ feeCeilingOs: '50000000000' });
const CONTENT_MAX = 262144, REQUEST_FRAME_MAX = 262208, ANSWER_FRAME_MAX = 4096, MAX_ID = Number.MAX_SAFE_INTEGER;
const bytes = text => Buffer.byteLength(text);
const requestFrame = (id, request, pad = '') => `{"type":"approval-preview",${pad}"id":${id},"request":${canonicalize(request)}}\n`;
const answerFrame = (id, answer, pad = '') => `{"type":"approval-answer","id":${id},"answer":${JSON.stringify(answer)}}${pad}\n`;
const receipt = (type, id, request) => ({ type, id, requestSha256: sha256Hex(canonicalize(request)) });
const lineOf = frame => `${JSON.stringify(frame)}\n`;
async function confirm(host, n, id, request) {
  assert.deepEqual(await host.frame(n), receipt('approval-take', id, request));
  host.socket.write(lineOf(receipt('approval-confirm', id, request)));
}
const hasCode = code => error => { assert.equal(error?.code ?? error?.message, code, error?.stack); return true; };
/** The extra member of each execute call the scripted node saw: its confirmations and broadcasts. */
const effectsOf = w => w.node.calls.filter(row => row.body?.method === 'execute').map(row => row.body.params[0].extra);

/** Calls `handle(command)` for each JSON line on stdin and prints its result with the command's tag; `exit` runs `cleanup` and ends the child. */
function serve(handle, cleanup = async () => {}) {
  createInterface({ input: process.stdin }).on('line', async line => {
    const command = JSON.parse(line);
    if (command.op === 'exit') { await cleanup(); process.exit(0); }
    const result = await handle(command);
    process.stdout.write(`${JSON.stringify({ tag: command.tag, ...result })}\n`);
  });
}

// Pause reads at the request or at the take, before the next reply can arrive.
function askPaused(step, request, atConfirmation) {
  const write = mock.method(Socket.prototype, 'write', { times: 1 });
  const answer = step.approval(request);
  const socket = write.mock.calls[0].this;
  if (atConfirmation) {
    const send = socket.write;
    mock.method(socket, 'write', function (...args) { socket.pause(); return send.apply(socket, args); }, { times: 1 });
  } else socket.pause();
  return { answer, resume: () => socket.resume() };
}

// Advance the child's deadline independently of dispatching its timeout callback.
function confirmationClock() {
  let time = performance.now();
  const now = mock.method(performance, 'now', () => time);
  mock.timers.enable({ apis: ['setTimeout'] });
  return {
    advance(ms, runTimers) { time += ms; if (runTimers) mock.timers.tick(ms); },
    restore() { mock.timers.reset(); now.mock.restore(); },
  };
}

async function stepChild() {
  const state = { stopped: false };
  let step, clock;
  try { step = openChildApprovalStep({ fd: 4, stopped: () => state.stopped }); } catch (error) { return process.stdout.write(`${JSON.stringify({ tag: 'open', error: error.message })}\n`); }
  process.stdout.write(`${JSON.stringify({ tag: 'open', ok: true })}\n`);
  serve(async ({ op, request, ms }) => {
    if (op === 'stop') { state.stopped = true; return {}; }
    if (op === 'close') { step.close(); return {}; }
    if (op === 'freeze') { clock = confirmationClock(); return {}; }
    if (op === 'tick' || op === 'deadline') {
      clock.advance(ms, op === 'tick');
      await new Promise(resolve => setImmediate(resolve));
      return {};
    }
    const cyclic = {};
    cyclic.self = cyclic;
    try { return { result: await step.approval(op === 'ask-cyclic' ? cyclic : request) }; } catch (error) { return { error: error.code }; }
  });
}

async function rawChild() {
  const socket = new Socket({ fd: 4, readable: true, writable: true });
  let received = 0;
  createInterface({ input: socket }).on('line', line => process.stdout.write(`${JSON.stringify({ tag: `received-${++received}`, line })}\n`));
  socket.on('end', () => process.stdout.write(`${JSON.stringify({ tag: 'ended', received })}\n`));
  socket.on('error', () => {});
  serve(({ base64 }) => new Promise(resolve => socket.write(Buffer.from(base64, 'base64'), () => resolve({}))));
}

async function paidCreateChild() {
  const cleanups = [], t = { after: fn => cleanups.push(fn), mock };
  let stop = false, paused, puts = 0;
  const stopped = () => stop;
  const journalWrap = journal => ({ ...journal, put(...args) { puts++; return journal.put(...args); } });
  const w = await keystoreWorld(t, keystoreDir(t).file(), { stopped }, { journalWrap }), counts = await buildCountingSigns(t, w), create = await agreementRequest(w, { complete: true });
  const step = openChildApprovalStep({ fd: 4, stopped }), previews = [], authorized = { count: 0 };
  // Forwarding spies: they see the real preview and authorization and change nothing.
  const view = { preparePaidWrite: async (...args) => { const preview = await w.session.wallet.preparePaidWrite(...args); previews.push(preview); return preview; },
    authorizePaidWrite: (...args) => { authorized.count++; return w.session.wallet.authorizePaidWrite(...args); } };
  const signedBefore = counts.inSign, journalBefore = JSON.stringify(await w.journal.entries());
  const putsBefore = puts;
  const marks = async () => ({ authorized: authorized.count, signed: counts.inSign - signedBefore, effects: effectsOf(w), broadcasts: w.node.broadcasts.length,
    journalUnchanged: JSON.stringify(await w.journal.entries()) === journalBefore });
  serve(async ({ op }) => {
    if (op === 'marks') return marks();
    if (op === 'puts') return { saved: puts - putsBefore };
    if (op === 'stop' || op === 'expire' || op === 'resume') {
      if (op === 'stop') stop = true;
      else if (op === 'expire') w.clock.advance(previews[0].expiresAt - w.clock.now());
      paused.resume();
      return {};
    }
    const approval = async content => {
      if (op === 'pay') return step.approval(content);
      if (op === 'hold') {
        const hold = Promise.withResolvers();
        paused = { answer: await step.approval(content), resume: hold.resolve };
        process.stdout.write(`${JSON.stringify({ tag: 'answered' })}\n`);
        await hold.promise;
      } else if (op === 'pause-confirm') {
        const clock = confirmationClock();
        try {
          paused = askPaused(step, content, true);
          return await paused.answer;
        } finally { clock.restore(); }
      } else paused = askPaused(step, content, false);
      return paused.answer;
    };
    const authorizePaidSend = createPaidSendAuthorizer({ approval, stopped });
    let permit;
    try { permit = await authorizePaidSend(view, create, FEE); } catch (error) {
      return { answer: await paused?.answer, declined: error.code, ...(await marks()) };
    }
    const beforeSend = await marks(), sent = await inPlainPass(w, () => w.session.wallet.request(create, { paidApproval: permit }));
    return { answer: await paused?.answer, content: canonicalize(previews[0].content), storageBytes: previews[0].content.content.storageBytes, beforeSend, success: sent.success, ...(await marks()) };
  }, async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
}

/** A launched child: `call(command)` resolves its tagged answer; `opened` its first line; `exited` its exit. */
function driver(child) {
  const arrived = new Map(), waiting = new Map();
  let next = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    const value = JSON.parse(line);
    if (waiting.has(value.tag)) { waiting.get(value.tag)(value); waiting.delete(value.tag); } else arrived.set(value.tag, value);
  });
  const reply = tag => (arrived.has(tag) ? Promise.resolve(arrived.get(tag)) : new Promise(resolve => waiting.set(tag, resolve)));
  const exited = new Promise(resolve => child.once('exit', resolve));
  return { child, reply, exited, opened: reply('open'),
    call(command) { const tag = `call-${++next}`; child.stdin.write(`${JSON.stringify({ tag, ...command })}\n`); return reply(tag); },
    ask(request) { return this.call({ op: 'ask', request }); },
    write(text) { return this.call({ base64: Buffer.from(text).toString('base64') }); },
    async exit() { child.stdin.write(`${JSON.stringify({ op: 'exit' })}\n`); await exited; } };
}
const CHILD_STDIO = Object.freeze(['pipe', 'pipe', 'inherit', 'ignore']);
const launchWith = (t, launcher, mode = 'step') => {
  const d = driver(launcher(process.execPath, [CHILD, mode], { stdio: [...CHILD_STDIO] }));
  t.after(() => d.child.kill());
  return d;
};
const launch = (t, channel, mode, start = spawn) => launchWith(t, channel.attach(start), mode);
/** A step child whose descriptor 4 the test holds itself, reading each request line the child writes there. */
function rawHost(t) {
  const d = launchWith(t, rawSpawn, 'step'), socket = d.child.stdio[4], frames = [], waiting = [];
  createInterface({ input: socket }).on('line', line => { frames.push(JSON.parse(line)); waiting.shift()?.(); });
  return Object.assign(d, { socket, async frame(n) { while (frames.length < n) await new Promise(resolve => waiting.push(resolve)); return frames[n - 1]; } });
}
const rawSpawn = (file, args, options) => spawn(file, args, { ...options, stdio: [...options.stdio.slice(0, 4), 'pipe'] });
/** An answer source whose answers the test gives: `next()` resolves the next call {request, resolve}. */
function answerQueue() {
  const calls = [], waiting = [];
  let read = 0;
  return { calls,
    answer(request) { return new Promise(resolve => { calls.push({ request, resolve }); waiting.shift()?.(); }); },
    async next() { while (calls.length <= read) await new Promise(resolve => waiting.push(resolve)); return calls[read++]; } };
}
async function scripted(t, options) {
  const opened = await openScriptedApprovalChannel(options);
  t.after(() => opened.channel.close());
  return opened;
}
/** Approval content whose canonical JSON is exactly `size` bytes, with escaped quotes and backslashes and multibyte text. */
function contentOf(size) {
  const request = { method: 'sign', text: 'TEST "quoted" \\ back é ü 中 ' };
  request.text += 'a'.repeat(size - bytes(canonicalize(request)));
  assert.equal(bytes(canonicalize(request)), size);
  return request;
}

const MODES = { step: stepChild, raw: rawChild, 'paid-create': paidCreateChild };
if (MODES[process.argv[2]]) await MODES[process.argv[2]]();
else {
  test('the child step resolves true only for the exact answer true and refuses every other reply', async t => {
    const host = rawHost(t);
    assert.deepEqual(await host.opened, { tag: 'open', ok: true });
    for (const [n, answer, expected] of [[1, true, true], [2, false, false], [3, 1, false], [4, 'true', false]]) {
      const pending = host.ask({ method: 'sign', n });
      assert.deepEqual(await host.frame(n === 1 ? 1 : n + 1), { type: 'approval-preview', id: n, request: { method: 'sign', n } });
      host.socket.write(answerFrame(n, answer));
      if (expected) await confirm(host, 2, n, { method: 'sign', n });
      assert.equal((await pending).result, expected, JSON.stringify(answer));
    }
    for (const reply of ['{"type":"approval-answer","id":1', '{"type":"approval-answer","id":1,"answer":true,"extra":1}']) {
      const malformed = rawHost(t), pending = malformed.ask({ method: 'sign' });
      await malformed.frame(1);
      malformed.socket.write(`${reply}\n`);
      assert.equal((await pending).result, false, reply);
      assert.equal((await malformed.ask({ method: 'sign' })).result, false, 'the step stays closed');
    }
    const missing = launchWith(t, spawn);
    assert.deepEqual(await missing.opened, { tag: 'open', error: 'approval_step_invalid' });
    const closedSlot = rawHost(t);
    await closedSlot.opened;
    closedSlot.socket.destroy();
    assert.equal((await closedSlot.ask({ method: 'sign' })).result, false, 'a closed slot answers no');
    const queue = answerQueue(), { channel, asked } = await scripted(t, { answer: queue.answer }), child = launch(t, channel);
    await child.call({ op: 'stop' });
    assert.equal((await child.ask({ method: 'sign' })).result, false);
    assert.equal(asked().length, 0, 'a stopped step asks nothing');
    const silent = await openHostApprovalChannel({ stopped: () => false, answer: () => new Promise(() => {}) });
    t.after(() => silent.close());
    const waiting = launch(t, silent), unanswered = waiting.ask({ method: 'sign' });
    await waiting.opened;
    await waiting.call({ op: 'close' });
    assert.equal((await unanswered).result, false, 'close settles a waiting request false');
  });

  test('overlapping child requests are answered only by their own ids', async t => {
    const host = rawHost(t), first = host.ask({ method: 'sign', n: 'first' }), second = host.ask({ method: 'sign', n: 'second' });
    const frames = [await host.frame(1), await host.frame(2)];
    assert.deepEqual(frames.map(frame => frame.id).sort(), [1, 2]);
    const idOf = n => frames.find(frame => frame.request.n === n).id;
    host.socket.write(answerFrame(idOf('second'), true) + answerFrame(idOf('first'), false));
    await confirm(host, 3, idOf('second'), { method: 'sign', n: 'second' });
    assert.deepEqual([(await first).result, (await second).result], [false, true]);
    host.socket.write(answerFrame(idOf('first'), true));
    assert.equal((await host.ask({ method: 'sign', n: 'third' })).result, false, 'a late answer for a settled id closes the step');
  });

  test('approval frames carry the full bounded payload and refuse excess bytes', async t => {
    const { channel, asked } = await scripted(t, { answer: () => true }), child = launch(t, channel), largest = contentOf(CONTENT_MAX);
    assert.equal((await child.ask(largest)).result, true);
    assert.deepEqual(asked(), [largest]);
    assert.equal((await child.ask(contentOf(CONTENT_MAX + 1))).error, 'approval_request_too_large');
    assert.equal((await child.call({ op: 'ask-cyclic' })).error, 'approval_request_invalid');
    assert.equal(asked().length, 1, 'refused content is not written or asked');
    await child.exit();
    // The largest id with the largest content fits, and so does a frame padded to the exact request frame limit.
    const longest = requestFrame(MAX_ID, largest);
    assert.equal(bytes(longest), bytes(canonicalize(largest)) + 61);
    const padded = requestFrame(7, largest, ' '.repeat(REQUEST_FRAME_MAX - bytes(requestFrame(7, largest))));
    assert.equal(bytes(padded), REQUEST_FRAME_MAX);
    for (const [frame, id] of [[longest, MAX_ID], [padded, 7]]) {
      const raw = launch(t, channel, 'raw');
      await raw.write(frame);
      const line = (await raw.reply('received-1')).line;
      assert.deepEqual(JSON.parse(line), { type: 'approval-answer', id, answer: true });
      assert.ok(bytes(`${line}\n`) <= ANSWER_FRAME_MAX);
      await raw.exit();
    }
    assert.equal(asked().length, 3);
    const over = launch(t, channel, 'raw');
    await over.write(requestFrame(7, largest, ' '.repeat(REQUEST_FRAME_MAX + 1 - bytes(requestFrame(7, largest)))));
    await over.reply('ended');
    assert.equal(asked().length, 3, 'an oversized request frame closes the socket and asks nothing');
    await over.exit();
    // A request split inside a multibyte character still arrives whole.
    const split = launch(t, channel, 'raw'), text = Buffer.from(requestFrame(1, { method: 'sign', text: 'TEST é' })), cut = text.indexOf(Buffer.from('é')) + 1;
    const arrived = new Promise(resolve => split.child.stdio[4].once('data', resolve));
    await split.call({ base64: text.subarray(0, cut).toString('base64') });
    await arrived;
    await split.call({ base64: text.subarray(cut).toString('base64') });
    await split.reply('received-1');
    assert.deepEqual(asked().at(-1), { method: 'sign', text: 'TEST é' });
    // Answer frames: exactly 4 KiB is read, one byte more closes the step.
    for (const [size, expected] of [[ANSWER_FRAME_MAX, true], [ANSWER_FRAME_MAX + 1, false]]) {
      const host = rawHost(t), pending = host.ask({ method: 'sign' });
      await host.frame(1);
      host.socket.write(answerFrame(1, true, ' '.repeat(size - bytes(answerFrame(1, true)))));
      if (expected) await confirm(host, 2, 1, { method: 'sign' });
      assert.equal((await pending).result, expected, `${size} bytes`);
    }
  });

  /** A built keystore world and forwarding spies on its default wallet view. */
  async function paidWorld(t) {
    const w = await keystoreWorld(t, keystoreDir(t).file()), counts = await buildCountingSigns(t, w), previews = [], authorized = [];
    const view = { preparePaidWrite: async (...args) => { const preview = await w.session.wallet.preparePaidWrite(...args); previews.push(preview); return preview; },
      authorizePaidWrite: async (...args) => { authorized.push(args); return w.session.wallet.authorizePaidWrite(...args); } };
    return Object.assign(w, { counts, previews, authorized, view });
  }

  test('one paid send asks once and gets one permit bound to its wallet view and request', async t => {
    const w = await paidWorld(t), asked = [], authorizePaidSend = createPaidSendAuthorizer({ approval: content => { asked.push(content); return true; }, stopped: () => false });
    const request = w.request(), permit = await authorizePaidSend(w.view, request, FEE);
    assert.deepEqual({ asked, previews: w.previews.length, authorized: w.authorized.length }, { asked: [w.previews[0].content], previews: 1, authorized: 1 });
    // A second paid send makes a fresh preview and asks again (before the first is sent: a sent transfer is read back before another preview).
    const second = await authorizePaidSend(w.view, request, FEE);
    assert.notEqual(second, permit);
    assert.notEqual(w.previews[1].prepared, w.previews[0].prepared);
    assert.deepEqual({ asked: asked.length, previews: w.previews.length, authorized: w.authorized.length }, { asked: 2, previews: 2, authorized: 2 });
    assert.equal((await inPlainPass(w, () => w.session.wallet.request(request, { paidApproval: permit }))).success, true);
    assert.equal(w.counts.inSign, 1);
    const otherView = w.session.walletFactory({ anchorJournal: w.journal });
    assert.equal((await inPlainPass(w, () => otherView.request(request, { paidApproval: second }))).error?.code, 'paid_approval_mismatch');
    assert.equal((await inPlainPass(w, () => w.session.wallet.request({ ...request, id: 'TEST-other' }, { paidApproval: second }))).error?.code, 'paid_approval_mismatch');
    assert.equal((await inPlainPass(w, () => w.session.wallet.request(request, { paidApproval: permit }))).error?.code, 'paid_approval_used');
    assert.deepEqual({ signed: w.counts.inSign, broadcasts: w.node.broadcasts.length }, { signed: 1, broadcasts: 1 });
  });

  test('a stopped, declined or malformed paid send makes no permit', async () => {
    const stop = { value: false }, made = [];
    const wallet = { preparePaidWrite: async () => { made.push('prepare'); return { content: { TEST: 'content' }, prepared: {} }; }, authorizePaidWrite: async () => { made.push('authorize'); return {}; } };
    const refusedWith = async (approval, code, calls, walletArg = wallet, options = FEE) => {
      made.length = 0;
      await assert.rejects(createPaidSendAuthorizer({ approval, stopped: () => stop.value })(walletArg, { method: 'sendTransaction' }, options), hasCode(code));
      assert.deepEqual(made, calls, code);
    };
    stop.value = true;
    await refusedWith(() => true, 'writes_stopped', []);
    stop.value = false;
    await refusedWith(() => { stop.value = true; return true; }, 'writes_stopped', ['prepare']);
    stop.value = false;
    for (const answer of [() => false, () => 'yes', () => 1, () => { throw new Error('TEST-host'); }, async () => { throw new Error('TEST-host'); }]) await refusedWith(answer, 'paid_send_declined', ['prepare']);
    for (const [walletArg, options] of [[{}, FEE], [{ preparePaidWrite: wallet.preparePaidWrite }, FEE], [wallet, { feeCeilingOs: '0' }], [wallet, { feeCeilingOs: 50000000000 }], [wallet, null]]) {
      await refusedWith(() => true, 'paid_send_input_invalid', [], walletArg, options);
    }
    for (const options of [{}, { approval: () => true }, { approval: () => true, stopped: async () => false }, { approval: 'yes', stopped: () => false }]) {
      assert.throws(() => createPaidSendAuthorizer(options), { name: 'TypeError', message: 'paid_authorizer_invalid' });
    }
  });

  test('a large Agreement CREATE receives one host answer and one bound permit', async t => {
    const queue = answerQueue(), { channel, asked } = await scripted(t, { answer: queue.answer }), child = launch(t, channel, 'paid-create');
    const paid = child.call({ op: 'pay' }), call = await queue.next();
    assert.deepEqual(await child.call({ op: 'marks' }), { tag: 'call-2', authorized: 0, signed: 0, effects: [], broadcasts: 0, journalUnchanged: true }, 'nothing before the answer');
    call.resolve(true);
    const result = await paid, content = canonicalize(asked()[0]);
    assert.equal(asked().length, 1);
    assert.equal(content, result.content, 'the host saw the whole preview');
    assert.ok(bytes(content) > ANSWER_FRAME_MAX && bytes(requestFrame(1, asked()[0])) > ANSWER_FRAME_MAX && bytes(content) <= CONTENT_MAX, `${bytes(content)} bytes`);
    assert.ok(result.storageBytes <= 24 * 1024);
    assert.equal(typeof asked()[0].content.exactCreate, 'string');
    assert.equal(typeof asked()[0].content.exactStorageBytes, 'string');
    assert.equal(asked()[0].content.feeCeilingOs, FEE.feeCeilingOs);
    assert.deepEqual(result.beforeSend, { authorized: 1, signed: 0, effects: [], broadcasts: 0, journalUnchanged: true });
    assert.deepEqual({ success: result.success, authorized: result.authorized, signed: result.signed, effects: result.effects, broadcasts: result.broadcasts },
      { success: true, authorized: 1, signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 });
    await child.exit();
    const declining = answerQueue(), refused = await scripted(t, { answer: declining.answer }), fresh = launch(t, refused.channel, 'paid-create'), answer = fresh.call({ op: 'pay' });
    (await declining.next()).resolve(false);
    assert.deepEqual(await answer, { tag: 'call-1', declined: 'paid_send_declined', authorized: 0, signed: 0, effects: [], broadcasts: 0, journalUnchanged: true });
    await fresh.exit();
  });

  test('the scripted channel attaches one child at slot 4 and records each request once', async t => {
    const { channel, asked } = await scripted(t, { answer: request => request.n === 1 }), child = launch(t, channel), spawned = [];
    const counting = (...args) => { spawned.push(args); return spawn(...args); };
    assert.deepEqual([(await child.ask({ method: 'sign', n: 1 })).result, (await child.ask({ method: 'sign', n: 2 })).result], [true, false]);
    assert.deepEqual(asked(), [{ method: 'sign', n: 1 }, { method: 'sign', n: 2 }]);
    assert.throws(() => channel.attach(counting), hasCode('approval_child_attached'));
    await child.exit();
    const launcher = channel.attach(counting), next = launchWith(t, launcher);
    assert.throws(() => launcher(process.execPath, [CHILD, 'step'], { stdio: [...CHILD_STDIO] }), hasCode('approval_child_attached'));
    assert.equal(spawned.length, 1);
    await next.exit();
    const stop = { value: false }, stoppable = await scripted(t, { stopped: () => stop.value, answer: () => true });
    stop.value = true;
    assert.throws(() => stoppable.channel.attach(counting), hasCode('writes_stopped'));
    await channel.close();
    assert.throws(() => channel.attach(counting), hasCode('approval_channel_closed'));
    assert.equal(spawned.length, 1);
    const refusing = await openHostApprovalChannel({ stopped: () => false });
    t.after(() => refusing.close());
    assert.equal((await launch(t, refusing).ask({ method: 'sign' })).result, false, 'without an answer source every request is refused');
  });

  test('one channel gives each restarted child fresh streams and approvals', async t => {
    const queue = answerQueue(), { channel, asked } = await scripted(t, { answer: queue.answer }), starts = [];
    const start = (file, args, options) => { starts.push(options.stdio); return spawn(file, args, options); };
    const a = launch(t, channel, 'step', start);
    a.ask({ method: 'sign', child: 'A' });
    const aCall = await queue.next(), aSocket = a.child.stdio[4];
    const aClosed = new Promise(resolve => aSocket.once('close', resolve));
    await a.exit();
    await aClosed;
    const b = launch(t, channel, 'step', start);
    assert.notEqual(b.child.stdio[4], aSocket);
    assert.deepEqual(starts, [[...CHILD_STDIO, 'pipe'], [...CHILD_STDIO, 'pipe']]);
    const bFirst = b.ask({ method: 'sign', child: 'B', n: 1 }), bCall = await queue.next();
    aCall.resolve(true);
    bCall.resolve(false);
    assert.equal((await bFirst).result, false, "A's late answer never reaches B");
    const bSecond = b.ask({ method: 'sign', child: 'B', n: 2 });
    (await queue.next()).resolve(true);
    assert.equal((await bSecond).result, true);
    assert.deepEqual(asked(), [{ method: 'sign', child: 'A' }, { method: 'sign', child: 'B', n: 1 }, { method: 'sign', child: 'B', n: 2 }]);
    const bLast = b.ask({ method: 'sign', child: 'B', n: 3 }), lastCall = await queue.next(), closing = channel.close();
    assert.equal(channel.close(), closing);
    await closing;
    assert.equal((await bLast).result, false);
    lastCall.resolve(true);
    await b.exit();
    assert.throws(() => channel.attach(start), hasCode('approval_channel_closed'));
    assert.equal(starts.length, 2);
  });

  test('failed launches and broken streams leave no reusable approval', async t => {
    const stop = { value: false }, queue = answerQueue(), { channel } = await scripted(t, { stopped: () => stop.value, answer: queue.answer }), spawned = [];
    const counting = (...args) => { spawned.push(args); return spawn(...args); };
    assert.throws(() => channel.attach('TEST-start'), { name: 'TypeError', message: 'approval_start_invalid' });
    assert.throws(() => channel.attach(counting)(process.execPath, [CHILD, 'step'], { stdio: ['pipe', 'pipe', 'inherit'] }), { name: 'TypeError', message: 'approval_start_invalid' });
    const startFailure = new Error('TEST-start-failed');
    assert.throws(() => channel.attach(() => { throw startFailure; })(process.execPath, [], { stdio: [...CHILD_STDIO] }), error => error === startFailure);
    const failed = channel.attach(spawn)('/nonexistent/TEST-node', [], { stdio: [...CHILD_STDIO] });
    assert.equal((await new Promise(resolve => failed.once('error', resolve))).code, 'ENOENT');
    if (failed.stdio[4] !== null && !failed.stdio[4].closed) await new Promise(resolve => failed.stdio[4].once('close', resolve));
    assert.ok(failed.stdio[4] === null || failed.stdio[4].destroyed, 'no live stream after a failed spawn');
    const live = launch(t, channel, 'step', counting), pending = live.ask({ method: 'sign' }), call = await queue.next();
    await live.call({ op: 'close' });
    assert.equal((await pending).result, false);
    assert.throws(() => channel.attach(counting), hasCode('approval_child_attached'), 'a running child keeps the channel after its stream ends');
    call.resolve(true);
    await live.exit();
    const stopping = launch(t, channel, 'step', counting), stopped = stopping.ask({ method: 'sign' });
    const stoppedCall = await queue.next();
    stop.value = true;
    stoppedCall.resolve(true);
    assert.equal((await stopped).result, false, 'a stop while the answer is pending refuses it');
    await stopping.exit();
    assert.throws(() => channel.attach(counting), hasCode('writes_stopped'));
    stop.value = false;
    const reserved = channel.attach(counting);
    stop.value = true;
    assert.throws(() => reserved(process.execPath, [CHILD, 'step'], { stdio: [...CHILD_STDIO] }), hasCode('writes_stopped'));
    stop.value = false;
    const uninvoked = channel.attach(counting);
    await channel.close();
    assert.throws(() => uninvoked(process.execPath, [CHILD, 'step'], { stdio: [...CHILD_STDIO] }), hasCode('approval_channel_closed'));
    assert.equal(spawned.length, 2, 'only the two valid launches spawned');
  });

  test('the host channel asks the given answer source once per request and refuses without one', async t => {
    const seen = [], counted = await openHostApprovalChannel({ stopped: () => false, answer: request => { seen.push(request); return true; } });
    t.after(() => counted.close());
    const child = launch(t, counted);
    assert.equal((await child.ask({ method: 'sign', n: 1 })).result, true);
    assert.equal((await child.ask({ method: 'sign', n: 2 })).result, true);
    assert.deepEqual(seen, [{ method: 'sign', n: 1 }, { method: 'sign', n: 2 }]);
    const omitted = await openHostApprovalChannel({ stopped: () => false });
    t.after(() => omitted.close());
    assert.equal((await launch(t, omitted).ask({ method: 'sign', n: 3 })).result, false);
    assert.equal(seen.length, 2);
    for (const answer of ['yes', {}]) assert.throws(() => openHostApprovalChannel({ stopped: () => false, answer }), { name: 'TypeError', message: 'approval_channel_invalid' });
    const later = await openHostApprovalChannel({ stopped: () => false, answer: () => true });
    t.after(() => later.close());
    assert.equal((await launch(t, later).ask({ method: 'sign' })).result, true);
  });

  test('a busy host confirms one yes and serves a waiting request and a new request', async t => {
    const queue = answerQueue(), { channel, asked } = await scripted(t, { answer: request => request.n === 3 ? true : queue.answer(request) });
    const child = launch(t, channel), socket = child.child.stdio[4], write = socket.write, confirmations = [];
    t.mock.method(socket, 'write', function (chunk, ...args) {
      const result = write.call(socket, chunk, ...args);
      const frame = JSON.parse(chunk);
      // Keep the host in this turn after writing yes while the child can send its take.
      if (frame.type === 'approval-answer' && frame.id === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_300);
      if (frame.type === 'approval-confirm') confirmations.push(frame);
      return result;
    });
    const first = child.ask({ n: 1 }), second = child.ask({ n: 2 });
    const yes = await queue.next(), waiting = await queue.next();
    yes.resolve(true);
    const one = await first;
    waiting.resolve(true);
    const two = await second, three = await child.ask({ n: 3 });
    assert.deepEqual([one.result, two.result, three.result], [true, true, true]);
    assert.deepEqual(asked(), [{ n: 1 }, { n: 2 }, { n: 3 }]);
    assert.deepEqual(confirmations, asked().map((request, i) => receipt('approval-confirm', i + 1, request)));
    await child.exit();
  });

  test('the host checks close and stop when the child takes a yes', async t => {
    for (const action of ['close', 'stop']) {
      let stopped = false;
      const queue = answerQueue(), { channel } = await scripted(t, { stopped: () => stopped, answer: queue.answer });
      const child = launch(t, channel), pending = child.ask({ n: 1 }), call = await queue.next();
      const taking = Promise.withResolvers();
      child.child.stdio[4].prependOnceListener('data', () => {
        if (action === 'close') channel.close();
        else stopped = true;
        taking.resolve();
      });
      call.resolve(true);
      await taking.promise;
      assert.equal((await pending).result, false, action);
      await child.exit();
    }
  });

  test('the host confirms one matching take per yes and refuses unknown, declined and repeated takes', async t => {
    const request = { n: 1, method: 'sign' }, take = receipt('approval-take', 1, request);
    for (const mode of ['unknown', 'declined', 'digest', 'extra', 'repeat', 'reuse', 'pending']) {
      const { channel, asked } = await scripted(t, { answer: () => mode === 'pending' ? new Promise(() => {}) : mode !== 'declined' });
      const raw = launch(t, channel, 'raw');
      await raw.write(requestFrame(1, request));
      if (mode !== 'pending') assert.equal((await raw.reply('received-1')).line + '\n', answerFrame(1, mode !== 'declined'));
      if (mode === 'repeat' || mode === 'reuse') {
        await raw.write(lineOf(take));
        assert.deepEqual(JSON.parse((await raw.reply('received-2')).line), receipt('approval-confirm', 1, request));
      }
      const invalid = { unknown: { ...take, id: 2 }, digest: receipt('approval-take', 1, { ...request, n: 2 }), extra: { ...take, extra: true } };
      await raw.write(mode === 'reuse' ? requestFrame(1, request) : lineOf(invalid[mode] ?? take));
      const expected = mode === 'repeat' || mode === 'reuse' ? 2 : 1;
      const end = await Promise.race([raw.reply('ended'), raw.reply(`received-${expected + 1}`)]);
      assert.equal(end.received, expected, mode);
      if (mode === 'pending') assert.equal((await raw.reply('received-1')).line + '\n', answerFrame(1, false));
      assert.deepEqual(asked(), [request]);
      await raw.exit();
    }
  });

  test('a child stopped after its preview closes without taking the answer', async t => {
    const host = rawHost(t), pending = host.ask({ n: 1 });
    await host.frame(1);
    await host.call({ op: 'stop' });
    const ended = new Promise(resolve => host.socket.once('end', () => resolve('end')));
    host.socket.write(answerFrame(1, true));
    assert.equal(await Promise.race([ended, host.frame(2)]), 'end');
    assert.equal((await pending).result, false);
  });

  test('the child requires the matching confirmation while its stop is off', async t => {
    const request = { n: 1, method: 'sign' }, confirmed = receipt('approval-confirm', 1, request);
    for (const mode of ['early', 'end', 'stop', 'id', 'digest', 'extra', 'answer', 'deadline']) {
      const host = rawHost(t), pending = host.ask(request);
      await host.frame(1);
      if (mode === 'deadline' || mode === 'stop') await host.call({ op: 'freeze' });
      if (mode !== 'early') {
        host.socket.write(answerFrame(1, true));
        assert.deepEqual(await host.frame(2), receipt('approval-take', 1, request));
      }
      if (mode === 'stop') await host.call({ op: 'stop' });
      if (mode === 'deadline') await host.call({ op: 'deadline', ms: 10_000 });
      const wrong = { id: { ...confirmed, id: 2 }, digest: receipt('approval-confirm', 1, { ...request, n: 2 }), extra: { ...confirmed, extra: 1 } };
      if (mode === 'end') host.socket.end();
      else host.socket.write(mode === 'answer' ? answerFrame(1, true) : lineOf(wrong[mode] ?? confirmed));
      assert.equal((await pending).result, false, mode);
      await host.exit();
    }
  });

  test('the child refuses silence after a take and closes the step', { timeout: 10000 }, async t => {
    const host = rawHost(t), request = { n: 1 }, pending = host.ask(request);
    await host.frame(1);
    await host.call({ op: 'freeze' });
    host.socket.write(answerFrame(1, true));
    assert.deepEqual(await host.frame(2), receipt('approval-take', 1, request));
    let answered = false;
    pending.then(() => { answered = true; });
    await host.call({ op: 'tick', ms: 9_999 });
    assert.equal(answered, false);
    await host.call({ op: 'tick', ms: 1 });
    assert.equal((await pending).result, false);
    assert.equal((await host.ask(request)).result, false);
  });

  test('a repeated confirmation refuses the other pending call', async t => {
    const host = rawHost(t), request = { n: 1 }, first = host.ask(request), second = host.ask(request);
    await host.frame(2);
    host.socket.write(answerFrame(1, true) + answerFrame(2, true));
    assert.deepEqual(await host.frame(3), receipt('approval-take', 1, request));
    assert.deepEqual(await host.frame(4), receipt('approval-take', 2, request));
    host.socket.write(lineOf(receipt('approval-confirm', 1, request)).repeat(2));
    assert.deepEqual([(await first).result, (await second).result], [true, false]);
  });

  test('a child exit drops its yes and a new child can take concurrent answers in reverse order', async t => {
    const queue = answerQueue(), { channel } = await scripted(t, { answer: queue.answer });
    const raw = launch(t, channel, 'raw');
    await raw.write(requestFrame(1, { n: 0 }));
    (await queue.next()).resolve(true);
    assert.equal((await raw.reply('received-1')).line + '\n', answerFrame(1, true));
    await raw.exit();
    const next = launch(t, channel, 'raw');
    await next.write(lineOf(receipt('approval-take', 1, { n: 0 })));
    assert.equal((await next.reply('ended')).received, 0);
    await next.exit();
    const child = launch(t, channel), requests = Array.from({ length: 64 }, (_, n) => ({ n }));
    const pending = requests.map(request => child.ask(request)), calls = [];
    for (const request of requests) {
      const call = await queue.next();
      assert.deepEqual(call.request, request);
      calls.push(call);
    }
    for (const call of calls.reverse()) call.resolve(call.request.n % 2 === 0);
    assert.deepEqual((await Promise.all(pending)).map(reply => reply.result), requests.map(request => request.n % 2 === 0));
    await child.exit();
  });

  test('an approval peer using the 0.1.0-alpha.2 request type is refused in either direction', { timeout: 10000 }, async t => {
    const request = { method: 'sign' }, { channel, asked } = await scripted(t, { answer: () => true });
    const raw = launch(t, channel, 'raw');
    await raw.write(lineOf({ type: 'approval-request', id: 1, request }));
    assert.equal((await raw.reply('received-1')).line + '\n', answerFrame(1, false));
    assert.deepEqual(asked(), []);
    const host = rawHost(t), pending = host.ask(request), frame = await host.frame(1);
    // The alpha.2 host answers false for any other request type.
    assert.notEqual(frame.type, 'approval-request');
    host.socket.write(answerFrame(frame.id, frame.type === 'approval-request'));
    assert.equal((await pending).result, false);
  });

  test('a paid child refuses a sent answer at close and signs nothing on resume, stop or expiry', async t => {
    for (const op of ['resume', 'stop', 'expire']) {
      let stopped = false;
      const queue = answerQueue(), { channel } = await scripted(t, { stopped: () => stopped, answer: queue.answer });
      const child = launch(t, channel, 'paid-create'), paid = child.call({ op: 'pause' });
      (await queue.next()).resolve(true);
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(child.child.stdio[4].bytesWritten > 0, 'the host wrote the answer before close');
      stopped = op === 'stop';
      await channel.close();
      await child.call({ op });
      assert.deepEqual(await paid, { tag: 'call-1', answer: false, declined: 'paid_send_declined', authorized: 0,
        signed: 0, effects: [], broadcasts: 0, journalUnchanged: true });
      assert.equal((await child.call({ op: 'puts' })).saved, 0);
      await child.exit();
    }
  });

  test('a host stop before the take keeps the paid child from authorizing', async t => {
    let stopped = false;
    const queue = answerQueue(), { channel } = await scripted(t, { stopped: () => stopped, answer: queue.answer });
    const child = launch(t, channel, 'paid-create'), paid = child.call({ op: 'pause' });
    (await queue.next()).resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(child.child.stdio[4].bytesWritten > 0);
    stopped = true;
    await child.call({ op: 'resume' });
    assert.deepEqual(await paid, { tag: 'call-1', answer: false, declined: 'paid_send_declined', authorized: 0,
      signed: 0, effects: [], broadcasts: 0, journalUnchanged: true });
    assert.equal((await child.call({ op: 'puts' })).saved, 0);
    await child.exit();
  });

  test('a paid child checks stop and expiry after a confirmed approval', async t => {
    for (const [op, declined, authorized] of [['stop', 'writes_stopped', 0], ['expire', 'paid_approval_expired', 1]]) {
      const { channel } = await scripted(t, { answer: () => true });
      const child = launch(t, channel, 'paid-create'), paid = child.call({ op: 'hold' });
      await child.reply('answered');
      await channel.close();
      await child.call({ op });
      assert.deepEqual(await paid, { tag: 'call-1', answer: true, declined, authorized, signed: 0, effects: [], broadcasts: 0, journalUnchanged: true });
      assert.equal((await child.call({ op: 'puts' })).saved, 0);
      await child.exit();
    }
  });

  test('a paid child reads a confirmation after close and signs once', async t => {
    const { channel, asked } = await scripted(t, { answer: () => true });
    const child = launch(t, channel, 'paid-create'), socket = child.child.stdio[4], write = socket.write;
    const confirmed = Promise.withResolvers();
    t.mock.method(socket, 'write', function (chunk, ...args) {
      const result = write.call(socket, chunk, ...args);
      const frame = JSON.parse(chunk);
      if (frame.type === 'approval-confirm') confirmed.resolve(frame);
      return result;
    });
    const paid = child.call({ op: 'pause-confirm' });
    const frame = await confirmed.promise;
    assert.deepEqual(frame, receipt('approval-confirm', 1, asked()[0]));
    assert.deepEqual(await child.call({ op: 'marks' }), { tag: 'call-2', authorized: 0, signed: 0, effects: [], broadcasts: 0, journalUnchanged: true });
    await channel.close();
    await child.call({ op: 'resume' });
    const { answer, success, authorized, signed, effects, broadcasts } = await paid;
    assert.deepEqual({ answer, success, authorized, signed, effects, broadcasts },
      { answer: true, success: true, authorized: 1, signed: 1, effects: ['confirmTx', 'broadcastTx'], broadcasts: 1 });
    assert.ok((await child.call({ op: 'puts' })).saved > 0);
    await child.exit();
  });

  test('the child accepts a delivered approval and refuses an unsent approval at close', async t => {
    const { channel } = await scripted(t, { answer: () => true });
    const driver = launch(t, channel), socket = driver.child.stdio[4];
    assert.equal((await driver.ask({ n: 1 })).result, true);
    // Keep the second write pending until the host destroys the socket.
    const held = Promise.withResolvers();
    t.mock.method(socket, '_write', chunk => { held.resolve(chunk.toString()); });
    const pending = driver.ask({ n: 2 });
    assert.equal(await held.promise, answerFrame(2, true));
    assert.ok(socket.writableLength > 0);
    await channel.close();
    assert.equal(socket.destroyed, true);
    assert.equal((await pending).result, false);
    await driver.exit();
  });

  test('closing the host channel destroys the socket after a short timeout when a child stops reading', async t => {
    let answered = 0;
    const channel = await openHostApprovalChannel({ stopped: () => false, answer: () => { answered += 1; return answered === 1; } });
    const source = [
      "import { Socket } from 'node:net';",
      "const s = new Socket({ fd: 4, readable: false, writable: true });",
      "s.on('error', () => {});",
      "const frames = Array.from({ length: 2500 }, (_, i) => JSON.stringify({ type: 'approval-preview', id: i + 1, request: { method: 'sign' } }) + '\\n').join('');",
      "s.write(frames, () => process.stdout.write('sent\\n'));",
      'setInterval(() => {}, 10000);',
    ].join('\n');
    const child = channel.attach(spawn)(process.execPath, ['--input-type=module', '-e', source], { stdio: [...CHILD_STDIO] });
    t.after(() => child.kill('SIGKILL'));
    await new Promise(resolve => child.stdout.once('data', resolve));
    for (let i = 0; i < 40 && child.stdio[4].writableLength === 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(child.stdio[4].writableLength > 0, 'host replies fill the unread child socket');
    const started = Date.now();
    const outcome = await Promise.race([channel.close().then(() => 'closed'), new Promise(resolve => setTimeout(() => resolve('timeout'), 3000))]);
    assert.equal(outcome, 'closed', `channel.close() waited ${Date.now() - started}ms`);
    assert.equal(child.stdio[4].destroyed, true);
    const seen = answered;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(answered, seen, 'no answer is created while closing or after close');
  });
}
