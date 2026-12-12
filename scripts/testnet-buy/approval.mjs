// Terminal approval for the testnet buy driver. A message signature is approved only when the person types APPROVE and
// the SHA-256 of the exact canonical bytes shown. Paid and other writes are refused at the wallet view: a hash of the
// request params cannot approve the content the wallet builds later, and this view has no complete-content approval.
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { canonicalize } from '@kynesyslabs/dacs-client';

// The answer line is `APPROVE ` and 64 hex characters; a longer line without a newline is refused, not buffered.
const ANSWER_LINE_MAX_CHARS = 256;
const FORWARDED_REQUESTS = new Set(['sign', 'connect']);
const PASSIVE_VIEW_METHODS = ['getPublicAccount', 'getWriteProfile', 'isLocked', 'lock'];
const REFUSAL_MESSAGE = 'this wallet view has no complete-content approval for this request; nothing was signed or sent';

// Every UTF-16 unit outside printable ASCII is shown as \uXXXX, so shown text cannot move the cursor or reorder the display.
const escapeForTerminal = (text) => text.replace(/[^\x20-\x7e]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const refusedEnvelope = () => ({ success: false, data: null, error: { code: 'paid_approval_unavailable', message: REFUSAL_MESSAGE } });

/**
 * createTerminalApproval({ input, output, latch }) returns `{ approve, approvedWalletFactory, promptExact, stopped }`.
 * `promptExact(bytesText)` shows the text escaped and its SHA-256, then resolves true only for the line
 * `APPROVE <hash>`; any other line, end of input, an input error or a latch stop resolves false, once per prompt.
 * `approve(request)` is the wallet's approval callback: it prompts on the canonical request for `sign` and resolves
 * false without a prompt for every other method. `approvedWalletFactory({ session })` returns a synchronous
 * `({ anchorJournal } = {}) => wallet` factory over `session.walletFactory`, whose `request` forwards only `sign` and
 * `connect` and resolves the `paid_approval_unavailable` failure envelope for everything else. `stopped` is
 * `latch.stopped` itself.
 */
export function createTerminalApproval({ input, output, latch }) {
  function promptExact(bytesText) {
    return new Promise((resolve) => {
      if (latch.stopped() || input.readableEnded) { resolve(false); return; }
      const hash = sha256Hex(bytesText);
      const decoder = new StringDecoder('utf8');
      let typed = '', settled = false, unsubscribe;
      const settle = (answer) => {
        if (settled) return;
        settled = true;
        input.off('data', onData);
        input.off('end', onClosed);
        input.off('close', onClosed);
        input.off('error', onClosed);
        input.pause();
        unsubscribe?.();
        resolve(answer);
      };
      const onClosed = () => settle(false);
      const onData = (chunk) => {
        typed += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        const lineEnd = typed.indexOf('\n');
        if (lineEnd === -1) { if (typed.length > ANSWER_LINE_MAX_CHARS) settle(false); return; }
        settle(typed.slice(0, lineEnd).replace(/\r$/, '') === `APPROVE ${hash}`);
      };
      unsubscribe = latch.subscribe(() => settle(false));
      // A stop between the first check and the subscription has already settled the prompt.
      if (settled || latch.stopped()) { settle(false); unsubscribe(); return; }
      output.write(`${escapeForTerminal(bytesText)}\nSHA-256 ${hash}\nType APPROVE ${hash} to approve; anything else refuses: `);
      input.on('data', onData);
      input.on('end', onClosed);
      input.on('close', onClosed);
      input.on('error', onClosed);
      input.resume();
    });
  }

  async function approve(request) {
    if (request?.method !== 'sign') return false;
    let bytesText;
    try { bytesText = canonicalize(request); } catch { return false; }
    return promptExact(bytesText);
  }

  function approvedWalletFactory({ session }) {
    return ({ anchorJournal } = {}) => {
      const view = session.walletFactory({ anchorJournal });
      const request = async (call) => (FORWARDED_REQUESTS.has(call?.method) ? view.request(call) : refusedEnvelope());
      const passive = Object.fromEntries(PASSIVE_VIEW_METHODS.map((name) => [name, (...args) => view[name](...args)]));
      return Object.freeze({ request, ...passive });
    };
  }

  return Object.freeze({ approve, approvedWalletFactory, promptExact, stopped: latch.stopped });
}
