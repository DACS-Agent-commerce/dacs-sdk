// A true answer lets the child ask to take that approval. Only the matching confirmation on this socket approves the call.
import { fstatSync } from 'node:fs';
import { Socket } from 'node:net';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { exactKeys } from '../dacs/agreement-context-consumer.mjs';
import { createHostStop, stopRefuses } from '../host-stop.mjs';
import { nonSynchronous } from '../util/sqlite-purchase-admission.mjs';

// Byte limits count UTF-8 bytes; a frame limit includes the frame's closing LF. The request content limit matches the
// wallet's paid-write approval content limit, and the request frame limit leaves room for the envelope with any id.
const APPROVAL_CONTENT_MAX_BYTES = 262144;
const APPROVAL_ANSWER_MAX_BYTES = 4096;
// Allow a busy host or child time to confirm a yes. The 15-minute paid approval window still runs from the preview.
const CONFIRMATION_TIMEOUT_MS = 10_000;
export const APPROVAL_REQUEST_MAX_BYTES = APPROVAL_CONTENT_MAX_BYTES + 64;

const isSocket = fd => { try { return fstatSync(fd).isSocket(); } catch { return false; } };

/** Returns the parsed frame, or undefined for invalid JSON or a malformed field name. */
export function parseFrame(line) {
  try {
    const frame = JSON.parse(line);
    // Envelope keys must be valid Unicode for the canonical key comparison.
    return Object.keys(frame).every(key => key.isWellFormed()) ? frame : undefined;
  } catch { return undefined; }
}

/** Returns the canonical JSON of approval content, rejecting OperationError(approval_request_invalid) or (approval_request_too_large). */
export function approvalContent(request) {
  let content;
  try { content = canonicalize(request); } catch (cause) { throw new OperationError('approval_request_invalid', 'the approval request is not JSON', undefined, { cause }); }
  if (Buffer.byteLength(content) > APPROVAL_CONTENT_MAX_BYTES) throw new OperationError('approval_request_too_large', 'the approval request is over 256 KiB');
  return content;
}

/**
 * Returns a stream `data` listener that cuts the bytes into LF-ended lines and calls `onFrame(text)` for each, while `isLive()`.
 * A line, with its LF, longer than `maxFrameBytes`, or unfinished bytes that already reach it, call `onOverflow()` instead.
 */
export function createFrameReader(maxFrameBytes, { isLive, onFrame, onOverflow }) {
  let buffered = Buffer.alloc(0);
  return chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    for (let end = buffered.indexOf(0x0a); isLive() && end !== -1; end = buffered.indexOf(0x0a)) {
      if (end + 1 > maxFrameBytes) return onOverflow();
      const line = buffered.subarray(0, end).toString('utf8');
      buffered = buffered.subarray(end + 1);
      onFrame(line);
    }
    if (isLive() && buffered.length >= maxFrameBytes) onOverflow();
  };
}

/**
 * openChildApprovalStep({fd, stopped}) returns {approval(request), close()} over the connected socket at descriptor `fd`.
 * `approval(request)` resolves true only for the exact answer `true` followed within ten seconds of the take by a confirmation
 * of this id and the SHA-256 of the canonical request, while the child's stop is off. It resolves false without
 * writing while `stopped()` answers anything but false, after `close()`, or once the ids run out; and false when the host answers
 * anything else, sends a malformed or unknown frame or one over 4 KiB, or the socket ends or fails (which ends every waiting call).
 * It rejects OperationError(approval_request_invalid) for content that is not JSON and (approval_request_too_large) for content over
 * 256 KiB, before writing. `close()` answers every waiting call false and closes the socket; it can be called again.
 * Throws TypeError(approval_step_invalid) unless `fd` is a nonnegative integer naming a socket and `stopped` a synchronous function.
 */
export function openChildApprovalStep({ fd, stopped } = {}) {
  if (!Number.isSafeInteger(fd) || fd < 0 || typeof stopped !== 'function' || nonSynchronous(stopped) || !isSocket(fd)) throw new TypeError('approval_step_invalid');
  const gate = createHostStop(stopped), pending = new Map(), socket = new Socket({ fd, readable: true, writable: true });
  let nextId = 1, closed = false;
  // The socket keeps the process alive only while a call waits for its answer.
  socket.unref();
  function close() {
    if (closed) return;
    closed = true;
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.resolve(false);
    }
    pending.clear();
    socket.destroy();
  }
  function settle(frame) {
    const call = pending.get(frame?.id);
    if (!call) return close();
    let approved = false;
    if (call.timer) {
      if (!exactKeys(frame, ['type', 'id', 'requestSha256']) || frame.type !== 'approval-confirm' || frame.requestSha256 !== call.digest) return close();
      // A busy child can read a queued frame before its timeout callback runs.
      if (stopRefuses(gate) || performance.now() >= call.deadline) return close();
      approved = true;
      clearTimeout(call.timer);
    } else {
      if (!exactKeys(frame, ['type', 'id', 'answer']) || frame.type !== 'approval-answer') return close();
      if (frame.answer === true) {
        if (stopRefuses(gate) || closed) return close();
        call.deadline = performance.now() + CONFIRMATION_TIMEOUT_MS;
        call.timer = setTimeout(close, CONFIRMATION_TIMEOUT_MS);
        socket.write(`${JSON.stringify({ type: 'approval-take', id: frame.id, requestSha256: call.digest })}\n`);
        return;
      }
    }
    pending.delete(frame.id);
    if (pending.size === 0) socket.unref();
    call.resolve(approved);
  }
  socket.on('data', createFrameReader(APPROVAL_ANSWER_MAX_BYTES, { isLive: () => !closed, onFrame: line => settle(parseFrame(line)), onOverflow: close }));
  for (const event of ['end', 'error', 'close']) socket.on(event, close);
  async function approval(request) {
    if (closed || stopRefuses(gate) || nextId > Number.MAX_SAFE_INTEGER) return false;
    const content = approvalContent(request), id = nextId++;
    return new Promise(resolve => {
      pending.set(id, { resolve, digest: sha256Hex(content) });
      socket.ref();
      socket.write(`{"type":"approval-preview","id":${id},"request":${content}}\n`);
    });
  }
  return Object.freeze({ approval, close });
}
