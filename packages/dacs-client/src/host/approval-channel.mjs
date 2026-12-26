// The host side of the approval channel. One channel serves one driver child at a time: each launch gets a fresh socket at
// descriptor 4 with its own buffer and waiting requests, and a later child may attach only after the earlier one exits. An
// answer is written only to the child that asked, and only while that child's socket is still the live one.
import { sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { exactKeys } from '../dacs/agreement-context-consumer.mjs';
import { createHostStop, stopRefuses } from '../host-stop.mjs';
import { nonSynchronous } from '../util/sqlite-purchase-admission.mjs';
import { APPROVAL_REQUEST_MAX_BYTES, approvalContent, createFrameReader, parseFrame } from './child-approval-step.mjs';

const APPROVAL_SLOT = 4;
const SOCKET_CLOSE_TIMEOUT_MS = 1000;
const refuseEveryRequest = () => false;
const refusal = (code, message) => new OperationError(code, message);

// Ends a socket after its last write, destroying it after a short timeout if it does not close.
function dispose(socket) {
  if (!socket.writable) return socket.destroy();
  const timer = setTimeout(() => socket.destroy(), SOCKET_CLOSE_TIMEOUT_MS);
  timer.unref?.();
  socket.once('close', () => clearTimeout(timer));
  socket.end(() => { clearTimeout(timer); socket.destroy(); });
}

function createApprovalChannel({ stopped, answer }) {
  const gate = createHostStop(stopped), sockets = new Set();
  let current = null, closed = false, closing;

  function checkOpen() {
    if (closed) throw refusal('approval_channel_closed', 'the approval channel is closed');
    if (stopRefuses(gate)) throw refusal('writes_stopped', 'writes are stopped; no approval child is launched');
  }
  const release = attachment => { if (current === attachment) current = null; };
  const reply = (scope, id, approved) => {
    if (!scope.retired && scope.socket.writable) scope.socket.write(`${JSON.stringify({ type: 'approval-answer', id, answer: approved })}\n`);
  };
  // Refuses every waiting request of one child, forgets them, and closes its socket; later answers for it are dropped.
  function retire(scope) {
    if (scope.retired) return;
    for (const [id, digest] of scope.pending) if (digest === null) reply(scope, id, false);
    scope.retired = true;
    scope.pending.clear();
    dispose(scope.socket);
  }
  // Each id waits for an answer (null), then for a take (the digest captured before calling the answer source).
  async function ask(scope, id, request, digest) {
    let approved;
    try { approved = (await answer(request)) === true; } catch { approved = false; }
    if (scope.retired) return;
    approved = approved && !stopRefuses(gate);
    if (approved && !scope.retired) scope.pending.set(id, digest);
    else scope.pending.delete(id);
    reply(scope, id, approved);
  }
  function take(scope, frame) {
    const { id, requestSha256 } = frame;
    if (!exactKeys(frame, ['type', 'id', 'requestSha256']) || typeof requestSha256 !== 'string' || scope.pending.get(id) !== requestSha256) return retire(scope);
    if (stopRefuses(gate) || closed || current?.scope !== scope || scope.retired || !scope.socket.writable) return retire(scope);
    scope.pending.delete(id);
    // The child can still accept this confirmation after close if it arrives and the child reads it before its deadline.
    scope.socket.write(`${JSON.stringify({ type: 'approval-confirm', id, requestSha256 })}\n`);
  }
  function admit(scope, frame) {
    const id = frame?.id;
    if (!Number.isSafeInteger(id) || id < 1) return retire(scope);
    if (frame.type === 'approval-take') return take(scope, frame);
    if (id <= scope.lastId) return retire(scope);
    scope.lastId = id;
    // The distinct request type makes a peer without the take exchange refuse at the first frame.
    if (!exactKeys(frame, ['type', 'id', 'request']) || frame.type !== 'approval-preview') return reply(scope, id, false);
    let digest;
    try { digest = sha256Hex(approvalContent(frame.request)); } catch (error) { return error.code === 'approval_request_too_large' ? retire(scope) : reply(scope, id, false); }
    if (stopRefuses(gate) || scope.retired) return reply(scope, id, false);
    scope.pending.set(id, null);
    ask(scope, id, frame.request, digest);
  }
  function bind(attachment, child) {
    const socket = child.stdio[APPROVAL_SLOT], scope = { socket, lastId: 0, pending: new Map(), retired: false };
    attachment.scope = scope;
    sockets.add(socket);
    socket.once('close', () => { sockets.delete(socket); retire(scope); });
    socket.on('data', createFrameReader(APPROVAL_REQUEST_MAX_BYTES, { isLive: () => !scope.retired, onFrame: line => admit(scope, parseFrame(line)), onOverflow: () => retire(scope) }));
    socket.on('end', () => retire(scope));
    socket.on('error', () => retire(scope));
    // A child that never started has no exit to wait for.
    child.on('error', () => { if (child.pid === undefined) { retire(scope); release(attachment); } });
    child.once('exit', () => { retire(scope); release(attachment); });
    if (closed) retire(scope);
  }
  function attach(start) {
    if (typeof start !== 'function') throw new TypeError('approval_start_invalid');
    checkOpen();
    if (current !== null) throw refusal('approval_child_attached', 'an approval child is attached');
    const attachment = { invoked: false };
    current = attachment;
    return function startWithApprovalSlot(file, args, options) {
      if (closed) throw refusal('approval_channel_closed', 'the approval channel is closed');
      if (attachment.invoked) throw refusal('approval_child_attached', 'this launch was already used');
      attachment.invoked = true;
      try {
        checkOpen();
        if (!Array.isArray(options?.stdio) || options.stdio.length !== APPROVAL_SLOT) throw new TypeError('approval_start_invalid');
        const child = start(file, args, { ...options, stdio: [...options.stdio, 'pipe'] });
        bind(attachment, child);
        return child;
      } catch (error) {
        release(attachment);
        throw error;
      }
    };
  }
  function close() {
    closing ??= (async () => {
      closed = true;
      const live = current;
      current = null;
      if (live?.scope) retire(live.scope);
      await Promise.all([...sockets].map(socket => new Promise(resolve => socket.once('close', resolve))));
    })();
    return closing;
  }
  return Object.freeze({ attach, close });
}

/**
 * openHostApprovalChannel({stopped, answer}) resolves a frozen channel {attach(start), close()} for driver children. `attach(start)` reserves
 * the channel and returns a one-use launcher `(file, args, options)` that calls `start` with the four stdio slots of `options.stdio` plus a
 * fresh socket at slot 4, and returns `start`'s child unchanged. Each request the child sends is passed once to `answer(request)` while
 * `stopped()` answers false. The host checks the stop again before answering true and before confirming one matching take. Without `answer`, every request is
 * refused and nothing is asked. Requests are limited to 256 KiB of content in a frame of 256 KiB + 64 bytes; a larger frame closes that
 * child's socket. A child's waiting requests are refused when it exits or its socket ends, and the next attach is allowed after its exit.
 * `attach` throws TypeError(approval_start_invalid) for a `start` that is not a function, and OperationError(approval_channel_closed),
 * (writes_stopped) or (approval_child_attached) while a child is attached; the launcher throws the same codes, TypeError(approval_start_invalid)
 * without four stdio slots, or `start`'s own error, and a failed launch frees the channel. `close()` refuses waiting requests, closes every
 * socket and resolves once they are closed. It neither waits for an answer nor ends a child. No take is confirmed after `close()`
 * is called. After one second the host destroys any socket still holding unsent frames.
 * Throws TypeError(approval_channel_invalid) unless `stopped` is a synchronous function
 * and `answer`, when given, a function.
 */
export function openHostApprovalChannel({ stopped, answer } = {}) {
  if (typeof stopped !== 'function' || nonSynchronous(stopped) || (answer !== undefined && typeof answer !== 'function')) throw new TypeError('approval_channel_invalid');
  return Promise.resolve(createApprovalChannel({ stopped, answer: answer ?? refuseEveryRequest }));
}
