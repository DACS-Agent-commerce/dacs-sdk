// Terminal approval for the testnet buy driver. A message signature is approved only when the person types APPROVE and
// the SHA-256 of the exact canonical bytes shown. The plain wallet view refuses paid and other writes: a hash of the
// request params cannot approve the content the wallet builds later. The paid wallet factory approves a paid write
// only on the complete content the keystore wallet previews, and spends that approval once inside an effect pass.
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { assertTp1Binding } from '@kynesyslabs/dacs/wire';
import { canonicalize, createPaidSendAuthorizer } from '@kynesyslabs/dacs-client';
import { passContext } from '@kynesyslabs/dacs-client/node-wallet';

// The answer line is `APPROVE ` and 64 hex characters; a longer line without a newline is refused, not buffered.
const ANSWER_LINE_MAX_CHARS = 256;
// The effect gate accepts a pass whose deadline is at most this far ahead of its own clock.
const PAID_PASS_WINDOW_MS = 10_000;
const DECIMAL_OS = /^(0|[1-9][0-9]*)$/;
const FORWARDED_REQUESTS = new Set(['sign', 'connect']);
const PASSIVE_VIEW_METHODS = ['getPublicAccount', 'getWriteProfile', 'isLocked', 'lock'];
const REFUSAL_MESSAGE = 'this wallet view has no complete-content approval for this request; nothing was signed or sent';
const DECLINED_MESSAGE = 'the paid write was not approved; nothing was signed or sent';
const AMOUNT_MISMATCH_MESSAGE = 'the payment amount does not equal the agreed price; nothing was signed or sent';

// Every UTF-16 unit outside printable ASCII is shown as \uXXXX, so shown text cannot move the cursor or reorder the display.
export const escapeForTerminal = (text) => text.replace(/[^\x20-\x7e]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const refusal = (code, message) => ({ success: false, data: null, error: { code, message } });
const refusedEnvelope = () => refusal('paid_approval_unavailable', REFUSAL_MESSAGE);
const isDecimalOs = (value) => typeof value === 'string' && DECIMAL_OS.test(value);
const isObject = (value) => value !== null && typeof value === 'object';

/**
 * createTerminalApproval({ input, output, latch }) returns `{ approve, approvedWalletFactory, promptExact, stopped }`.
 * `promptExact(bytesText, note)` shows the text escaped, the note and the text's SHA-256, then resolves true only for the line
 * `APPROVE <hash>`; any other line, end of input, an input error or a latch stop resolves false, once per prompt.
 * `approve(request)` is the wallet's approval callback: it prompts on the canonical request for `sign` and resolves
 * false without a prompt for every other method. `approvedWalletFactory({ session })` returns a synchronous
 * `({ anchorJournal } = {}) => wallet` factory over `session.walletFactory`, whose `request` forwards only `sign` and
 * `connect` and resolves the `paid_approval_unavailable` failure envelope for everything else. `stopped` is
 * `latch.stopped` itself.
 */
export function createTerminalApproval({ input, output, latch }) {
  function promptExact(bytesText, note = '') {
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
      output.write(`${escapeForTerminal(bytesText)}\n${note && `${note}\n`}SHA-256 ${hash}\nType APPROVE ${hash} to approve; anything else refuses: `);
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

// The amount a native transfer signs, read from the shape `buildNativeTransferPayload` builds with OS strings:
// `content.amount` and the send's `args` amount, which must be equal. Undefined for any other shape.
function signedNativeAmount({ amount, data }) {
  const operation = Array.isArray(data) && data.length === 2 && data[0] === 'native' ? data[1] : undefined;
  const args = operation?.nativeOperation === 'send' ? operation.args : undefined;
  return Array.isArray(args) && args.length === 2 && isDecimalOs(amount) && args[1] === amount ? amount : undefined;
}

// The refusal for a paid native transfer whose signed amount is not exactly the agreed amount, or null when the request
// may continue. A request with content of another type (a storage CREATE) moves no amount and is not checked.
function amountRefusal(request, agreedAmountOs) {
  const params = request?.params;
  const mismatch = () => refusal('paid_amount_mismatch', AMOUNT_MISMATCH_MESSAGE);
  if (!Array.isArray(params) || params.length !== 1 || !isObject(params[0])) return mismatch();
  const content = params[0].content;
  if (!isObject(content) || content.type !== 'native') return null;
  const signed = signedNativeAmount(content);
  return signed !== undefined && isDecimalOs(agreedAmountOs) && BigInt(signed) === BigInt(agreedAmountOs) ? null : mismatch();
}

// A binding from bindTp1Profile is deep-frozen, is the very object its session was opened with, and names the digest of
// the connection it was bound with. Requiring that same object and checking its local properties against the owner's
// own connection refuses a missing, plain, copied or foreign binding before any view, while the fresh authority read
// stays in the effect pass's refresh.
const BINDING_KEYS = ['profile', 'recordDigest', 'local', 'localDigest', 'authorityDigest'];
function isOwnBinding(binding, sessionBinding, currentLocal) {
  try {
    return binding === sessionBinding && isObject(binding) && Object.isFrozen(binding) && BINDING_KEYS.every((key) => Object.hasOwn(binding, key))
      && isObject(binding.profile) && Object.isFrozen(binding.profile)
      && isObject(binding.local) && Object.isFrozen(binding.local)
      && typeof binding.localDigest === 'string' && sha256Hex(canonicalize(binding.local)) === binding.localDigest
      && canonicalize(binding.local) === canonicalize(currentLocal);
  } catch { return false; }
}

// Runs one step of the paid path: `{ value }`, or `{ refused }` with the envelope of an error that carries a string code.
// An error without a string code is thrown unchanged.
async function paidStep(work) {
  try {
    return { value: await work() };
  } catch (error) {
    if (typeof error?.code === 'string') return { refused: refusal(error.code, String(error.message)) };
    throw error;
  }
}

const paidWriteNote = (feeCeilingOs) => `Highest fee: ${feeCeilingOs} OS. Only the current block height is still filled in when the wallet signs; everything else stays as shown.`;

/**
 * createRecordWriteApproval({ approval, session, owner, binding, now }) returns the two adapters the two-sided check needs to write the
 * buyer's own check record: `obtainPaidWritePermit(request, members)` shows the exact content on the terminal and gives one permit for it,
 * and `walletFactoryForVet(options, guard)` returns a wallet view that sends only with such a permit, inside one effect pass on the
 * owner's fence. `guard` and the run's stop are checked again in the turn of the signature. A declined prompt gives no permit.
 */
export function createRecordWriteApproval({ approval, session, owner, binding, now }) {
  const limits = new WeakMap();
  async function obtainPaidWritePermit(request, { preparePaidWrite, authorizePaidWrite, feeCeilingOs }) {
    const authorize = createPaidSendAuthorizer({ stopped: approval.stopped,
      approval: (content) => approval.promptExact(canonicalize(content), paidWriteNote(feeCeilingOs)) });
    const permit = await authorize({ preparePaidWrite, authorizePaidWrite }, request, { feeCeilingOs });
    limits.set(permit, feeCeilingOs);
    return permit;
  }
  async function refreshAuthority({ signal }) {
    signal.throwIfAborted();
    await assertTp1Binding(binding, owner.currentLocal());
    signal.throwIfAborted();
  }
  const checkStop = () => { if (approval.stopped() !== false) throw Object.assign(new Error('writes are stopped'), { code: 'writes_stopped' }); };
  function walletFactoryForVet(options, guard) {
    const view = session.walletFactory(options);
    return Object.freeze({ ...view, async request(...args) {
      const feeCeilingOs = limits.get(args[1]?.paidApproval);
      if (args[0]?.method !== 'sendTransaction' || feeCeilingOs === undefined) return view.request(...args);
      const fence = await owner.acquireConnectionFence();
      try {
        const pass = session.effectPass({ fence, deadline: now() + PAID_PASS_WINDOW_MS, refreshAuthority, finalStop: approval.stopped,
          synchronousChecks: [guard, checkStop], feeCeilingOs, context: passContext() });
        return await session.runInEffectPass(pass, () => view.request(...args));
      } finally { fence.release(); }
    } });
  }
  return Object.freeze({ obtainPaidWritePermit, walletFactoryForVet });
}

/**
 * createPaidApprovedWalletFactory({ approval, session, owner, binding, ceilingOs, now }) returns a synchronous
 * `({ anchorJournal } = {}) => wallet` factory over a keystore wallet session. `approval` is the return of
 * createTerminalApproval, `owner` the session's transport owner, `binding` its TP-1 binding, `ceilingOs` the default ceiling
 * for a paid pass (a positive decimal OS amount) and `now` the epoch clock the session was opened with.
 *
 * The wallet's `request(request, { agreedAmountOs, feeCeilingOs })` takes every `sendTransaction` on the paid path. A native transfer
 * must sign exactly `agreedAmountOs` (a decimal OS string), or it resolves the `paid_amount_mismatch` envelope; other
 * content is not amount-checked. The path selects one session view, previews at `feeCeilingOs`, or at `ceilingOs`
 * when no `feeCeilingOs` member is passed, shows its canonical bytes with approval.promptExact, authorizes that exact
 * content into a one-use permit on the same view, and sends once with `{ paidApproval: permit }` inside an effect pass on the owner's fence, which is released on every
 * outcome. The pass refreshes the TP-1 binding, stops on approval.stopped and has a deadline `now() + 10_000`. An optional
 * `approval.synchronousChecks` array gives the pass its synchronous checks: each runs in the same turn as the signature and as
 * each later request, and must throw to refuse; a returned promise is refused, and any other return value is ignored. It gets `{ phase }`, and at `sign` also the `nonce` and
 * `referenceBlock` of the transaction. At `sign` it can run more than once for one signature. A time limit must act only at `sign`:
 * a throw at a later phase no longer undoes the signature and can leave the payment recorded with an unknown outcome.
 *
 * Each refusal resolves `{ success: false, data: null, error: { code, message } }`: paid_approval_unavailable when an
 * input is missing or invalid (no view is made), paid_amount_mismatch, user_rejected for a declined prompt, and the
 * own code of a refused preview, authorization, fence or pass. A step error without a string code is thrown unchanged.
 * The inner request's answer is returned unchanged and its error propagates. `sign` and `connect` are forwarded to one
 * view made on first use, as are getPublicAccount, getWriteProfile, isLocked and lock; any other method is refused.
 */
export function createPaidApprovedWalletFactory({ approval, session, owner, binding, ceilingOs, now }) {
  const usable = typeof approval?.stopped === 'function' && typeof approval.promptExact === 'function'
    && ['walletFactory', 'effectPass', 'runInEffectPass'].every((name) => typeof session?.[name] === 'function')
    && typeof owner?.acquireConnectionFence === 'function' && typeof owner.currentLocal === 'function'
    && isDecimalOs(ceilingOs) && ceilingOs !== '0' && typeof now === 'function';

  async function refreshAuthority({ signal }) {
    signal.throwIfAborted();
    await assertTp1Binding(binding, owner.currentLocal());
    signal.throwIfAborted();
  }

  function checkStop() {
    if (approval.stopped() !== false) throw Object.assign(new Error('writes are stopped'), { code: 'writes_stopped' });
  }

  // The run's own stop comes first; anything but an array is passed on unchanged, so the pass refuses it.
  function withStop(checks = []) {
    return Array.isArray(checks) ? [checkStop, ...checks] : checks;
  }

  async function sendInPass(view, request, permit, feeCeilingOs) {
    const fenced = await paidStep(() => owner.acquireConnectionFence());
    if (fenced.refused) return fenced.refused;
    const fence = fenced.value;
    try {
      const pass = await paidStep(() => session.effectPass({ fence, deadline: now() + PAID_PASS_WINDOW_MS, refreshAuthority,
        finalStop: approval.stopped, synchronousChecks: withStop(approval.synchronousChecks), feeCeilingOs, context: passContext() }));
      if (pass.refused) return pass.refused;
      return await session.runInEffectPass(pass.value, () => view.request(request, { paidApproval: permit }));
    } finally {
      fence.release();
    }
  }

  async function paidRequest(request, anchorJournal, options) {
    // A limit that was passed on is never replaced by the run's own ceiling.
    const limited = options !== undefined && Object.hasOwn(options, 'feeCeilingOs');
    const feeCeilingOs = limited ? options.feeCeilingOs : ceilingOs;
    if (limited && (!isDecimalOs(feeCeilingOs) || feeCeilingOs === '0')) return refusedEnvelope();
    const epoch = usable ? now() : undefined;
    if (!Number.isSafeInteger(epoch) || epoch <= 0) return refusedEnvelope();
    // The binding is checked locally, so an invalid input refuses before a view; the pass's refresh reads authority fresh.
    let currentLocal;
    try { currentLocal = owner.currentLocal(); } catch { return refusedEnvelope(); }
    if (!isOwnBinding(binding, session.binding, currentLocal)) return refusedEnvelope();
    const amountRefused = amountRefusal(request, options?.agreedAmountOs);
    if (amountRefused) return amountRefused;
    const view = session.walletFactory({ anchorJournal });
    const preview = await paidStep(() => view.preparePaidWrite(request, { feeCeilingOs }));
    if (preview.refused) return preview.refused;
    const { content, prepared } = preview.value;
    if (!(await approval.promptExact(canonicalize(content), paidWriteNote(feeCeilingOs)))) return refusal('user_rejected', DECLINED_MESSAGE);
    const authorized = await paidStep(() => view.authorizePaidWrite(prepared, content));
    if (authorized.refused) return authorized.refused;
    return sendInPass(view, request, authorized.value, feeCeilingOs);
  }

  return ({ anchorJournal } = {}) => {
    let passiveView;
    const viewOnce = () => { passiveView ??= session.walletFactory({ anchorJournal }); return passiveView; };
    const request = async (call, options) => {
      if (call?.method === 'sendTransaction') return paidRequest(call, anchorJournal, options);
      return FORWARDED_REQUESTS.has(call?.method) ? viewOnce().request(call) : refusedEnvelope();
    };
    const passive = Object.fromEntries(PASSIVE_VIEW_METHODS.map((name) => [name, (...args) => viewOnce()[name](...args)]));
    return Object.freeze({ request, enforcesFeeCeiling: true, ...passive });
  };
}
