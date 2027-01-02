#!/usr/bin/env node
// The testnet buy driver: one fixed-price TP-1 purchase, driven as the buyer from the client's package entries, against
// the packaged seller started as its own process. The script enforces the run's limits itself, records one closed result
// record, and never retries a step. `buy` creates the run's state directory; `readback` reads a retained purchase after a
// crash or an interrupted run through a passive-only service. It adds no package code.
import { constants } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDemosAgentClaimReference } from '@kynesyslabs/dacs';
import { OFFLINE_AGREEMENT_MODE, PAID_WRITE_FEE_CEILING_OS, isPurchaseInProgress } from '@kynesyslabs/dacs-client';
import { assertFeeCeiling, assertListingWithinLimit, classifyStepError, createRunLatch, armRunDeadline, openPurchasePolicy, validatePurchasePolicy, originProblem } from './testnet-buy/limits.mjs';
import { writeResultRecord } from './testnet-buy/result-record.mjs';
import { startSellerProcess, fetchSellerReady } from './testnet-buy/seller-process.mjs';
import { createTerminalApproval } from './testnet-buy/approval.mjs';
import { composeTestnetBuyer, createInRunPassiveReadback, openBuyerReadback, openBuyerState, readSellerEnrollment, soleRetainedPurchase } from './testnet-buy/buyer.mjs';
import { TOKEN_WINDOW_MS, AGREEMENT_COMMIT_PENDING_MESSAGE, createRunRecord, readbackPurchase, resumePurchase, runPurchase } from './testnet-buy/steps.mjs';
import { PAID_PURCHASE_STATUSES, PURCHASE_SUSPENDED_MESSAGE, acquirePaymentGuard, acquireRunLock, buyerWallet, checkResumeListingMatch, checkResumeMatch, classifySavedPurchase, computeTokenWindowEnd, finishPaidResume, formatMismatchMessage, formatTokenWindowElapsedMessage, hasRunLockFile, hasSavedPurchaseDb, paymentPending, readSavedPurchaseMeta } from './testnet-buy/resume.mjs';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';

/** RUN_USAGE_EXIT and RUN_REFUSAL_EXIT are the two failure exits; 0 is `--help`, a delivered buy, or a delivered re-run from saved status. */
export const RUN_USAGE_EXIT = 2;
export const RUN_REFUSAL_EXIT = 1;

const POLICY_MAX_BYTES = 65_536;
const GAS_OS = 1_000_000_000n;
// From handoff the transfer may have left the wallet, so the retained purchase is read whatever its seller's enrollment says now.
const PAID_STATUSES = PAID_PURCHASE_STATUSES;
const isWindowElapsedFor = (preparedAt, wallNow) => {
  const ms = typeof preparedAt === 'string' ? Date.parse(preparedAt) : NaN;
  const epoch = wallNow();
  return Number.isSafeInteger(epoch) && !Number.isNaN(ms) && new Date(ms).toISOString() === preparedAt && epoch - ms >= TOKEN_WINDOW_MS;
};
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
const BUY_OPTIONS = new Set(['state-dir', 'seller-data-dir', 'rpc', 'transport-authority', 'keystore', 'buyer-address', 'directory-origin',
  'listing-id', 'listing-version', 'seller-claim', 'seller-enrollment-file', 'fee-ceiling-os', 'purchase-policy', 'result']);
// Only a two-sided purchase takes the margin.
const PRIVATE_BUY_OPTIONS = new Set([...BUY_OPTIONS, 'payment-inclusion-margin-ms']);
const READBACK_OPTIONS = new Set(['state-dir', 'rpc', 'transport-authority', 'keystore', 'buyer-address', 'seller-enrollment-file',
  'purchase-policy', 'result']);
const PATH_OPTIONS = new Set(['state-dir', 'seller-data-dir', 'keystore', 'seller-enrollment-file', 'purchase-policy', 'result']);
const USAGE_LINES = [
  'Usage:',
  '  testnet-buy.mjs buy --state-dir <new absolute dir> --seller-data-dir <dir> --rpc <https root> --transport-authority <token>',
  '    --keystore <file> --buyer-address <Demos address> --directory-origin <https origin> --listing-id <id>',
  '    --listing-version <positive integer> --seller-claim <did:demos:agent claim> --seller-enrollment-file <absolute file>',
  '    --fee-ceiling-os <decimal OS> --purchase-policy <absolute config file> --result <new file>',
  '  testnet-buy.mjs readback --state-dir <existing dir> --rpc <https root> --transport-authority <token> --keystore <file>',
  '    --buyer-address <Demos address> --seller-enrollment-file <absolute file> --purchase-policy <absolute config file> --result <new file>',
  '  testnet-buy.mjs limits --config <absolute client config file> [--day <DEM> --purchase <DEM> --fees <DEM>]',
  '  testnet-buy.mjs talk --config <absolute client config file> --seller-claim <did:demos:agent claim> --listing-version <positive integer>',
  '    --seller-enrollment-file <absolute file>',
  '',
  'limits saves spending limits beside the wallet file. They apply to talk only, not buy.',
  'talk negotiates a price with a running seller and completes the purchase at the agreed price.',
  '',
  'Before buying, run dacs-seller session-key --data-dir <seller-data-dir> and set this member in seller.json',
  'using the absolute path to the key in that directory.',
  '  "delegatedSessions": { "encryptionKeyPath": "<seller-data-dir>/seller-session-key.json" }',
  '',
  'After an unknown-outcome, check this same state directory before any new buy. The passive readback command works',
  'only within the original 14-minute token window. A new directory has a separate journal and idempotency key.',
  'Re-running buy with the same --state-dir and a new --result continues its single open purchase without re-signing',
  'saved signatures or repeating a payment, also after the 14-minute token window once a payment may have been sent.',
  'A declined handoff stays open until the same command can prove no payment was issued and cancel it.',
  'A new purchase requires a new state directory, or one whose purchase store and wallet journal are both empty. It is',
  'refused for an unresolved wallet payment or a matching open order. Keep the same keystore directory and state',
  'directories. The purchase lock beside the keystore records where to check earlier handoffs, even across parents.',
].join('\n');
const LISTING_UNVERIFIED_MESSAGE = 'The Listing could not be verified. If it was published in the last few minutes, wait five minutes and run the same command again.';
const NO_WALLET_MESSAGE = 'no wallet configured: pass --keystore <absolute path to the wallet keystore> and --buyer-address <its Demos address>';

const usageError = (message) => Object.assign(new Error(message), { code: 'cli_usage' });
const switched = TP1_PROFILE_REVISION !== 'TP-1';
// The two-sided check of a normal start: this build's own release for the selected network, or a refusal.
const releaseOfStart = async (values) => (await import('./testnet-buy/two-sided.mjs')).startRelease({ vetFeeCeilingOs: values['fee-ceiling-os'] });

function parsePaymentMargin(raw) {
  if (raw === undefined) return undefined;
  const value = typeof raw === 'string' && POSITIVE_INTEGER.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value >= 420_000) {
    throw Object.assign(new Error('this network needs a measured payment inclusion margin (1 through 419999); pass --payment-inclusion-margin-ms'), { code: 'payment_margin_unmeasured' });
  }
  return value;
}

// The result file must live outside the state root, resolved lexically so a root that does not exist yet still counts.
function insideStateRoot(resultPath, stateDir) {
  const root = resolve(stateDir), target = resolve(resultPath);
  return target === root || target.startsWith(`${root}${sep}`);
}

function parseOptions(argv, twoSided) {
  if (!Array.isArray(argv) || argv.length === 0) throw usageError('a command is required');
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true };
  const [command, ...rest] = argv;
  if (command !== 'buy' && command !== 'readback') throw usageError(`unknown command: ${String(command)}`);
  const allowed = command === 'readback' ? READBACK_OPTIONS : twoSided ? PRIVATE_BUY_OPTIONS : BUY_OPTIONS;
  const values = Object.create(null);
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index], value = rest[index + 1];
    if (typeof flag !== 'string' || !flag.startsWith('--')) throw usageError(`unexpected argument: ${String(flag)}`);
    const name = flag.slice(2);
    if (!allowed.has(name)) throw usageError(`unknown option: ${flag}`);
    if (Object.hasOwn(values, name)) throw usageError(`repeated option: ${flag}`);
    if (value === undefined || (typeof value === 'string' && value.startsWith('--'))) throw usageError(`missing value for ${flag}`);
    if (PATH_OPTIONS.has(name) && !isAbsolute(value)) throw usageError(`${flag} must be an absolute path`);
    values[name] = value;
  }
  return { command, values };
}

function checkSelector(command, values) {
  if (command !== 'buy') return;
  if (!values['directory-origin']) throw usageError('--directory-origin is required');
  if (originProblem(values['directory-origin'])) throw usageError('--directory-origin must be a bare public HTTPS origin');
  if (!values['listing-id'] || typeof values['listing-id'] !== 'string') throw usageError('--listing-id is required');
  if (!values['listing-version'] || !POSITIVE_INTEGER.test(values['listing-version']) || !Number.isSafeInteger(Number(values['listing-version']))) {
    throw usageError('--listing-version must be a positive integer');
  }
  if (!values['seller-claim'] || parseDemosAgentClaimReference(values['seller-claim'])?.canonicalIdentity !== values['seller-claim']) {
    throw usageError('--seller-claim must be a canonical did:demos:agent claim');
  }
}

// The checks that must finish before any file, process or socket opens; a missing wallet has its own message.
function checkArguments(command, values) {
  if (!values.keystore || !values['buyer-address']) {
    return { exitCode: RUN_USAGE_EXIT, message: NO_WALLET_MESSAGE };
  }
  values['buyer-address'] = buyerWallet(values['buyer-address']);
  if (command === 'buy' && values['fee-ceiling-os'] !== undefined) assertFeeCeiling(values['fee-ceiling-os']);
  checkSelector(command, values);
  const required = command === 'buy'
    ? ['state-dir', 'seller-data-dir', 'rpc', 'transport-authority', 'fee-ceiling-os', 'purchase-policy', 'result', 'seller-enrollment-file']
    : ['state-dir', 'rpc', 'transport-authority', 'purchase-policy', 'result', 'seller-enrollment-file'];
  for (const name of required) if (!values[name]) throw usageError(`--${name} is required`);
  if (command === 'buy') assertFeeCeiling(values['fee-ceiling-os']);
  if (command === 'buy') parsePaymentMargin(values['payment-inclusion-margin-ms']);
  return null;
}

async function readOwnerOnlyConfig(path) {
  const refuse = (why, options) => Object.assign(new TypeError(`the purchase policy file ${why}`, options ?? undefined), { code: 'purchase_policy_invalid' });
  let handle;
  try {
    handle = await nodeFs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw refuse('is not a regular file readable by its owner only');
    const buffer = Buffer.alloc(POLICY_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > POLICY_MAX_BYTES) throw refuse(`is over ${POLICY_MAX_BYTES} bytes`);
    return buffer.subarray(0, bytesRead);
  } catch (error) {
    if (error?.code === 'purchase_policy_invalid') throw error;
    throw refuse('could not be opened as a file without following links', { cause: error });
  } finally { if (handle !== undefined) await handle.close().catch(() => {}); }
}

async function readPurchasePolicy(path) {
  const bytes = await readOwnerOnlyConfig(path);
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch (cause) {
    throw Object.assign(new TypeError('the purchase policy file is not JSON', { cause }), { code: 'purchase_policy_invalid' });
  }
  return validatePurchasePolicy(parsed);
}

// Reads one passphrase from the terminal with echo off; the typed characters are never written back.
export function readPassphrase({ input, output, latch }) {
  return new Promise((resolvePromise) => {
    let text = '', settled = false, unsubscribe;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      input.off?.('data', onData);
      input.off?.('end', onClosed);
      input.setRawMode?.(false);
      input.pause?.();
      output.write('\n');
      resolvePromise(value);
    };
    const onClosed = () => finish('');
    const onData = (chunk) => {
      for (const character of String(chunk)) {
        if (character === '\n' || character === '\r') { finish(text); return; }
        if (character === '\u0003') { latch.stop('operator-interrupt'); return; }
        if (character === '\u0004') { finish(''); return; }
        if (character === '\u007f' || character === '\b') { text = text.slice(0, -1); continue; }
        text += character;
      }
    };
    unsubscribe = latch.subscribe(() => finish(''));
    if (settled) return;
    input.setRawMode?.(true);
    input.resume?.();
    input.on('data', onData);
    input.on('end', onClosed);
    output.write('Keystore passphrase: ');
  });
}

async function openReadbackStateRoot(stateDir) {
  let info;
  try { info = await nodeFs.stat(stateDir); }
  catch (cause) {
    if (cause?.code === 'ENOENT') throw Object.assign(new Error('the readback state directory does not exist', { cause }), { code: 'state_dir_missing' });
    throw Object.assign(new Error('the readback state directory cannot be read', { cause }), { code: 'state_dir_invalid' });
  }
  if (!info.isDirectory()) throw Object.assign(new TypeError('the readback state path is not a directory'), { code: 'state_dir_invalid' });
}

async function openResultFile(path) {
  try { return await nodeFs.open(path, 'wx', 0o600); }
  catch (cause) {
    if (cause?.code === 'EEXIST') throw Object.assign(new Error('the result file already exists', { cause }), { code: 'result_file_exists' });
    throw Object.assign(new Error('the result file could not be created', { cause }), { code: 'result_file_invalid' });
  }
}

function refusalRecord(record, step, error, latch) {
  record.success = false;
  const { code, causeCode, unknown } = classifyStepError(error);
  record.step(step, unknown ? 'unknown' : 'refused', code, causeCode);
  // Keep the first close failure on the stop. Each failure also has its own step.
  if (record.stop?.reason === 'unknown-outcome') {
    record.stop.closeCode ??= code;
    return;
  }
  const reason = latch.reason() ?? error?.stopReason ?? (unknown ? 'unknown-outcome' : 'refused');
  record.stop = { reason, ...(code === undefined ? {} : { code }), ...(causeCode === undefined ? {} : { causeCode }) };
}

async function finishRecord(handle, record, wallNow) {
  record.endedAt = new Date(wallNow()).toISOString();
  if (record.stop === null) record.stop = { reason: 'none' };
  await writeResultRecord(handle, record);
}

// Names the one startup step a thrown refusal came from, so the record names a closed step value.
async function atStep(step, work) {
  try { return await work(); } catch (error) {
    if (error !== null && typeof error === 'object' && error.step === undefined) error.step = step;
    throw error;
  }
}

// A stop latched before `prepare` starts no further step; the record keeps the latch's own reason.
function stopIfLatched(latch, step) {
  if (!latch.stopped()) return;
  throw Object.assign(new Error('the run stopped before the purchase was prepared'), { code: 'run_stopped', step, stopReason: latch.reason() });
}

async function prepareBuyState(stateDir, output) {
  try {
    await nodeFs.mkdir(stateDir, { mode: 0o700 });
    return { mode: 'buy', runLock: await acquireRunLock(stateDir) };
  } catch (cause) {
    if (cause?.code !== 'EEXIST') {
      if (cause?.code === 'state_dir_busy' || cause?.code === 'state_dir_invalid') throw cause;
      throw Object.assign(new Error('the buy state directory could not be created', { cause }), { code: 'state_dir_invalid' });
    }
  }
  let info;
  try { info = await nodeFs.stat(stateDir); }
  catch (cause) { throw Object.assign(new Error('the buy state directory cannot be read', { cause }), { code: 'state_dir_invalid' }); }
  if (!info.isDirectory()) throw Object.assign(new TypeError('the buy state path is not a directory'), { code: 'state_dir_invalid' });

  let runLock = null;
  if (await hasRunLockFile(stateDir)) runLock = await acquireRunLock(stateDir);
  if (!(await hasSavedPurchaseDb(stateDir))) {
    runLock?.release();
    output.write('The state directory exists and holds no purchase store. This start requested and paid nothing. Use a new state directory; if this one holds a wallet journal, check the wallet\'s payments before starting any new purchase.\n');
    throw Object.assign(new Error('the buy state directory already exists'), { code: 'state_dir_exists' });
  }
  if (runLock === null) runLock = await acquireRunLock(stateDir);
  return { mode: 'resume', runLock };
}

async function runBuy({ values, io, clock, fetchImpl, spawnImpl, latch, record, wallNow, enrollment, privateRun }) {
  const stateDir = values['state-dir'], sellerDataDir = values['seller-data-dir'];
  const selection = { listingId: values['listing-id'], version: Number(values['listing-version']), seller: values['seller-claim'] };
  const wallet = values['buyer-address'];
  const showKind = op => io.stdout.write(`Order kind: ${op.terms.protocol?.partyCheck === 'two-sided' ? 'two-sided' : 'ordinary'}\n`);
  const onHeld = message => io.stdout.write(`${message}\n`);
  const intent = { accountId: `local:${wallet}`, terms: { buyer: { wallet }, seller: { claim: selection.seller }, listing: { listingId: selection.listingId } } };
  const showBlocked = (error) => {
    if (error?.code === 'unresolved_payment') io.stdout.write(`${error.message}\n`);
    throw error;
  };
  const guard = (unpaidId) => acquirePaymentGuard({ stateDir, keystore: values.keystore, intent, unpaidId }).catch(showBlocked);
  let buyer = null, seller = null, paymentGuard = null, runLock = null;
  try {
    // Refuse new directories before creation. For an existing store first identify paid recovery, which cannot pay.
    if (!(await hasSavedPurchaseDb(stateDir))) paymentGuard = await guard();
    const prepared = await prepareBuyState(stateDir, io.stdout);
    runLock = prepared.runLock;
    const { mode } = prepared;
    let policy;
    try {
      policy = await openPurchasePolicy({ stateDir, mode: mode === 'buy' ? 'buy' : 'readback', policy: values.policy });
    } catch (error) {
      if (mode === 'resume' && error?.code === 'purchase_policy_invalid') {
        const saved = readSavedPurchaseMeta(stateDir);
        io.stdout.write(`${formatMismatchMessage('policy', { status: saved?.status, windowElapsed: isWindowElapsedFor(saved?.preparedAt, wallNow) })}\n`);
      }
      throw error;
    }
    let resumeOp = null, tokenWindowEnd = null, resumingExisting = false, late = false;
    if (mode === 'resume') {
      let preState;
      try {
        preState = await openBuyerState({ stateDir, mode: 'resume', validatedPolicy: policy, now: wallNow });
      } catch (error) {
        if (error?.code === 'wallet_journal_not_empty' || error?.code === 'wallet_journal_unreadable') {
          io.stdout.write(`${error.message}\n`);
        }
        throw error;
      }
      try {
        if (preState.emptyPurchase === true) {
          if (enrollment.entriesFor(values['seller-claim']).length === 0) {
            throw Object.assign(new Error('the selected seller is not enrolled'), { code: 'seller_not_enrolled', step: 'seller-start' });
          }
        } else {
          const retained = soleRetainedPurchase(preState);
          resumeOp = preState.ops.get(retained.accountId, retained.operationId);
          if (switched) showKind(resumeOp);
          record.purchaseId = retained.operationId;
          resumingExisting = true;
        }
      } finally {
        preState.close();
      }
    }
    if (resumingExisting) {
      try {
        checkResumeMatch({ operation: resumeOp, selection, buyerAddress: values['buyer-address'], feeCeilingOs: values['fee-ceiling-os'] });
      } catch (error) {
        if (error?.field) {
          io.stdout.write(`${formatMismatchMessage(error.field, { status: resumeOp.status, windowElapsed: isWindowElapsedFor(resumeOp.terms?.preparedAt, wallNow) })}\n`);
        }
        throw error;
      }
      const classified = classifySavedPurchase(resumeOp);
      if (classified.state !== 'open') {
        if (classified.code === 'purchase_already_delivered') {
          io.stdout.write(`${classified.message}\n`);
          record.step('prepare', 'ok', classified.code, classified.status);
          record.stop = { reason: 'none', code: classified.code, causeCode: classified.status };
          record.success = true;
          return;
        }
        if (classified.code !== 'purchase_suspended') io.stdout.write(`${classified.message}\n`);
        const isEnded = classified.state === 'ended';
        record.step('prepare', isEnded ? 'refused' : 'unknown', classified.code, classified.status);
        record.stop = { reason: isEnded ? 'refused' : 'unknown-outcome', code: classified.code, causeCode: classified.status };
        return;
      }
      if (!PAID_STATUSES.has(resumeOp.status) && enrollment.entriesFor(values['seller-claim']).length === 0) {
        throw Object.assign(new Error('the selected seller is not enrolled'), { code: 'seller_not_enrolled', step: 'seller-start' });
      }
      const windowState = computeTokenWindowEnd(resumeOp, { clock, now: wallNow, tokenWindowMs: TOKEN_WINDOW_MS });
      // A payment that was handed out is still read back and reported after the window, for one more window and without its token.
      late = windowState.remainingMs <= 0 && PAID_STATUSES.has(resumeOp.status);
      tokenWindowEnd = late ? clock.now() + TOKEN_WINDOW_MS : windowState.tokenWindowEnd;
      if (windowState.remainingMs <= 0 && !late) {
        io.stdout.write(`${formatTokenWindowElapsedMessage({ status: resumeOp.status, preparedAt: resumeOp.terms.preparedAt, id: resumeOp.id, stateDir, keystore: values.keystore, wallet })}\n`);
        record.step('readback', 'incomplete', 'token_window_elapsed');
        latch.stop('unknown-outcome');
        record.stop = { reason: 'unknown-outcome', code: 'token_window_elapsed' };
        return;
      }
    }

    const isPaidResume = resumingExisting && PAID_STATUSES.has(resumeOp.status);
    const checked = switched && (!resumingExisting || resumeOp.terms.protocol?.partyCheck === 'two-sided');
    const twoSided = checked ? privateRun?.twoSided ?? await releaseOfStart(values).catch((error) => {
      io.stdout.write(`${error.message}${resumingExisting ? ' A payment may already have been sent for the saved purchase. Do not pay again.' : ''}\n`);
      throw error;
    }) : switched ? undefined : privateRun?.twoSided;
    if (!isPaidResume && !paymentGuard) paymentGuard = await guard(resumeOp?.id);
    const passphrase = await readPassphrase({ input: io.stdin, output: switched ? io.stderr : io.stdout, latch });
    stopIfLatched(latch, 'seller-start');
    const approval = createTerminalApproval({ input: io.stdin, output: io.screen, latch });
    buyer = await atStep('seller-start', () => composeTestnetBuyer({ stateDir, mode, rpcUrl: values.rpc,
      transportAuthority: values['transport-authority'], keystorePath: values.keystore, passphrase, buyerAddress: values['buyer-address'],
      feeCeilingOs: values['fee-ceiling-os'], latch, approval, clock, now: wallNow, fetchImpl, directoryOrigin: values['directory-origin'],
      purchasePolicy: policy, sellerEnrollmentFile: values['seller-enrollment-file'], selection,
      paymentInclusionMarginMs: parsePaymentMargin(values['payment-inclusion-margin-ms']) ?? (checked ? twoSided?.paymentInclusionMarginMs : undefined),
      ...(twoSided && { twoSided }) }));
    const startSeller = async () => {
      stopIfLatched(latch, 'seller-start');
      try {
        seller = await atStep('seller-start', () => privateRun ? privateRun.attachSeller({ sellerDataDir, clock })
          : startSellerProcess({ sellerDataDir, stateDir, spawnImpl, clock, fetchImpl: fetchSellerReady }));
      } catch (error) {
        // The seller had started and reported its listener; only its readiness answer is missing.
        if (error?.code === 'seller_not_ready') {
          record.step('seller-start', 'ok');
          error.step = 'seller-ready';
        }
        throw error;
      }
      record.step('seller-start', 'ok');
      record.step('seller-ready', 'ok');
      stopIfLatched(latch, 'seller-ready');
      if (!isPaidResume) return;
      try {
        const verified = await buyer.verifier.verify({ ...selection, fresh: true }).catch(() => null);
        if (verified?.transactable === true) {
          checkResumeListingMatch({ operation: resumeOp, verified });
          await buyer.registerVerifiedSeller(verified, { publicOrigin: seller.publicOrigin });
        } else buyer.retainPaidSeller(resumeOp, { publicOrigin: seller.publicOrigin });
      } catch {
        // Paid purchases can still use the wallet journal and chain if Listing verification fails.
      }
      return seller.publicOrigin;
    };
    // A handed-out payment can be checked and cancelled even if the seller is offline.
    const pending = paymentPending(resumeOp?.status);
    if (!pending) await startSeller();

    if (!isPaidResume) {
      const verified = await atStep('listing-verify', () => buyer.verifier.verify({ listingId: selection.listingId, version: selection.version,
        seller: selection.seller, fresh: true }));
      if (verified?.transactable !== true) throw Object.assign(new Error('the Listing did not verify'), { code: 'listing_verification_failed', step: 'listing-verify' });
      if (verified.listingId !== selection.listingId || verified.version !== selection.version || verified.seller !== selection.seller) {
        throw Object.assign(new Error('the verified Listing differs from the CLI selector'), { code: 'listing_selector_mismatch', step: 'listing-verify' });
      }
      if (resumingExisting) {
        try {
          checkResumeListingMatch({ operation: resumeOp, verified });
        } catch (error) {
          if (error?.field) io.stdout.write(`${formatMismatchMessage(error.field, { status: resumeOp.status, requested: true })}\n`);
          error.step = 'listing-verify';
          throw error;
        }
      }
      record.step('listing-verify', 'ok');
      stopIfLatched(latch, 'listing-verify');

      const fee = await atStep('price-check', () => buyer.readTransactionFees());
      if (typeof fee !== 'bigint' || fee < GAS_OS) throw Object.assign(new TypeError('the fee view is not a non-negative OS fee'), { code: 'transaction_fee_invalid', step: 'price-check' });
      await atStep('price-check', () => assertListingWithinLimit(verified, values['fee-ceiling-os'], fee - GAS_OS));
      record.step('price-check', 'ok');
      stopIfLatched(latch, 'price-check');

      await atStep('discovery-verify', () => buyer.registerVerifiedSeller(verified, { publicOrigin: seller.publicOrigin }));
      record.step('discovery-verify', 'ok');
      stopIfLatched(latch, 'discovery-verify');
    }

    const passiveReadback = createInRunPassiveReadback(buyer);
    if (resumingExisting) {
      const retained = buyer.soleRetainedOperation();
      if (retained.operationId !== resumeOp.id || retained.accountId !== resumeOp.accountId || retained.operation.status !== resumeOp.status) {
        throw Object.assign(new Error('the retained purchase changed during startup'), { code: 'retained_purchase_mismatch' });
      }
      const handoff = { ...selection, accountId: buyer.accountId, walletAddress: buyer.walletAddress,
        publicEndpoint: seller?.publicOrigin, idempotencyKey: 'resume', protocol: OFFLINE_AGREEMENT_MODE };
      await resumePurchase({ buyer, paymentGuard, passiveReadback, latch, record, selection: handoff, clock, retained, tokenWindowEnd, late,
        startSeller: pending ? startSeller : undefined, onHeld });
    } else {
      if (privateRun) await atStep('prepare', () => privateRun.listSeller({ buyer, seller: selection.seller, approval, now: wallNow }));
      else if (checked) {
        // Only the seller selected above and approved by the owner for this buy.
        if (!enrollment.entriesFor(selection.seller).length) throw Object.assign(new Error('the selected seller is not enrolled'), { code: 'seller_not_enrolled' });
        buyer.ownList.add(selection.seller, wallNow());
      }
      const handoff = { ...selection, accountId: buyer.accountId, walletAddress: buyer.walletAddress,
        publicEndpoint: seller.publicOrigin, idempotencyKey: randomUUID(), protocol: OFFLINE_AGREEMENT_MODE };
      await runPurchase({ buyer, paymentGuard, passiveReadback, latch, record, selection: handoff, clock, onHeld, ...(switched && { onPrepared: () => showKind(buyer.soleRetainedOperation().operation) }) });
    }
    if (record.success) paymentGuard?.delivered(record.purchaseId);
    if (record.success && isPaidResume && !paymentGuard) {
      // A busy or unreadable reference remains for the next guarded check.
      await finishPaidResume({ stateDir, keystore: values.keystore, retained: resumeOp, record }).catch(() => false);
    }
  } finally {
    try {
      if (seller?.stop) {
        const stopped = await seller.stop();
        record.seller.exitCode = Number.isInteger(stopped.exitCode) ? stopped.exitCode : null;
        if (stopped.code === 'seller_stop_timeout') {
          record.step('seller-stop', 'refused', stopped.code);
          if (record.stop?.reason === 'unknown-outcome') record.stop.closeCode ??= stopped.code;
          record.success = false;
        } else record.step('seller-stop', 'ok');
      }
    } catch (cause) { refusalRecord(record, 'seller-stop', { code: 'seller_stop_failed', cause }, latch); }
    try { if (buyer !== null) await buyer.close(); }
    catch (cause) { refusalRecord(record, 'seller-stop', { code: 'buyer_close_failed', cause }, latch); }
    paymentGuard?.release();
    runLock?.release();
  }
}

// What the saved status and this run's own steps prove about an order whose run did not end as complete.
function savedOrderMessage(saved, { steps }) {
  if (saved?.status === 'settled_verified') return "The order saved here is paid, but this run did not finish confirming its delivery. Don't start a new one.";
  if (paymentPending(saved?.status)) return "A payment for the order saved here may be on its way. Don't start a new one.";
  const unsent = saved && steps.some(s => s.step === 'prepare' && s.outcome === 'ok') && !steps.some(s => /^payment-(handoff|report)$/.test(s.step) || (s.step === 'agreement-submit' && s.outcome !== 'ok'));
  return unsent ? "No payment was sent for the order saved here. Don't start a new one." : "An order is saved here. It may already be signed or paid. Don't start a new one.";
}

async function runReadback({ values, io, clock, fetchImpl, latch, record, wallNow, enrollment }) {
  const stateDir = values['state-dir'];
  await openReadbackStateRoot(stateDir);
  const policy = await openPurchasePolicy({ stateDir, mode: 'readback', policy: values.policy });
  const passphrase = await readPassphrase({ input: io.stdin, output: io.stdout, latch });
  stopIfLatched(latch, 'readback');
  const opened = await openBuyerReadback({ stateDir, validatedPolicy: policy, keystorePath: values.keystore, passphrase,
    buyerAddress: values['buyer-address'], rpcUrl: values.rpc, transportAuthority: values['transport-authority'],
    sellerEnrollmentFile: values['seller-enrollment-file'], fetchImpl, clock, now: wallNow });
  try {
    record.purchaseId = opened.operationId;
    let inProgress = false;
    if (clock.now() < opened.tokenWindowEnd && !latch.stopped()) {
      // status reads the retained local operation; before the payment handoff, enrollment is checked before any chain observation.
      const retained = await opened.service.status(opened.accountId, opened.operationId, opened.token);
      if (!PAID_STATUSES.has(retained?.operation?.status) && enrollment.entriesFor(retained?.operation?.terms?.seller?.claim).length === 0) {
        throw Object.assign(new Error('the retained seller is not enrolled'), { code: 'seller_not_enrolled' });
      }
      inProgress = isPurchaseInProgress(retained.operation.status);
    } else if (!latch.stopped()) {
      const saved = readSavedPurchaseMeta(stateDir);
      io.stdout.write(`${formatTokenWindowElapsedMessage({ ...saved, id: opened.operationId, stateDir, keystore: values.keystore, wallet: values['buyer-address'] })}\n`);
    }
    const rows = await readbackPurchase({ service: opened.service, accountId: opened.accountId, operationId: opened.operationId,
      token: opened.token, clock, tokenWindowEnd: latch.stopped() ? clock.now() : opened.tokenWindowEnd });
    record.readback = rows;
    const verified = rows.some((row) => row.read === 'verify-deal' && row.result === 'verified');
    const incomplete = rows.some((row) => row.result === 'incomplete');
    const outcome = incomplete || inProgress || verified ? 'incomplete' : (rows[0]?.result ?? 'unknown');
    const code = incomplete ? rows[0]?.code : (inProgress ? 'purchase_in_progress' : (verified ? 'payment_only' : rows[0]?.code));
    record.step('readback', outcome, code, rows[0]?.causeCode);
    // Keep an incomplete read's recovery instruction even if closing the buyer fails.
    if (incomplete) latch.stop('unknown-outcome');
    record.stop = { reason: latch.reason() ?? 'none' };
  } finally {
    try { await opened.close(); }
    catch (cause) { refusalRecord(record, 'readback', { code: 'buyer_close_failed', cause }, latch); }
  }
}

/**
 * runTestnetBuy({ argv, io, clock, fetchImpl, spawnImpl }) runs one command of the driver and resolves the exit code:
 * 0 for `--help`, a buy whose authenticated Deliverable and separately verified passive payment observation both hold, or
 * a re-run on a state directory whose saved purchase is already delivered (`purchase_already_delivered`, from saved status
 * without a new read); 1 for
 * any refusal, stop or unknown outcome after the startup checks (its record is written), and 2 for usage, a missing
 * wallet and every refusal before the result file opens. `io` supplies `{ stdin, stdout, stderr, now }`; `clock` is the
 * monotonic `{ now, setTimer, clearTimer }`; `fetchImpl` is the buyer's network read and `spawnImpl` the seller child.
 * The 30-minute timer is disarmed on every exit, including a thrown seller stop or record write.
 * `privateRun` is given only for a two-sided purchase inside its private network scope.
 */
export async function runTestnetBuy({ argv, io = {}, clock, fetchImpl = globalThis.fetch, spawnImpl = spawn, privateRun = null }) {
  const wallNow = io.now ?? Date.now;
  const input = io.stdin ?? process.stdin, screen = io.stdout ?? process.stdout, errorOutput = io.stderr ?? process.stderr;
  if (argv?.[0] === 'talk' || argv?.[0] === 'limits') {
    const { runTalk } = await import('./testnet-buy/talk.mjs');
    // talk has no fee option. The client's own ceiling stands in, and the saved owner limits still count for every write.
    return runTalk({ argv, io: { stdin: input, stdout: screen, stderr: errorOutput, now: wallNow }, readPassphrase,
      release: async () => switched ? releaseOfStart({ 'fee-ceiling-os': PAID_WRITE_FEE_CEILING_OS }) : null });
  }
  const output = { isTTY: screen.isTTY, told: false, write(text) { this.told ||= /pay again|new purchase|continues this purchase|To order anew|Purchase complete/.test(text); return screen.write(text); } };
  let parsed;
  try {
    parsed = parseOptions(argv, privateRun !== null);
    if (parsed.help) { output.write(`${USAGE_LINES}\n`); return 0; }
    const walletCheck = checkArguments(parsed.command, parsed.values);
    if (walletCheck !== null) { errorOutput.write(`${walletCheck.message}\n`); return walletCheck.exitCode; }
    if (input.isTTY !== true || output.isTTY !== true) {
      errorOutput.write('approval_terminal_required: stdin and stdout must both be a TTY\n');
      return RUN_USAGE_EXIT;
    }
    if (insideStateRoot(parsed.values.result, parsed.values['state-dir'])) throw usageError('--result must not be inside --state-dir');
  } catch (error) {
    errorOutput.write(`${error.code === 'payment_margin_unmeasured' ? error.message : classifyStepError(error).code ?? 'cli_usage'}\n`);
    return RUN_USAGE_EXIT;
  }

  const { command, values } = parsed;
  let policy, enrollment;
  try {
    policy = await readPurchasePolicy(values['purchase-policy']);
    enrollment = await readSellerEnrollment({ file: values['seller-enrollment-file'] });
    if (command === 'buy' && enrollment.entriesFor(values['seller-claim']).length === 0 && !(await hasSavedPurchaseDb(values['state-dir']))) {
      throw Object.assign(new Error('the selected seller is not enrolled'), { code: 'seller_not_enrolled' });
    }
    // A new order needs its check before this command creates a file. An existing store first says which kind its order is.
    if (switched && command === 'buy' && !privateRun?.twoSided && !(await hasSavedPurchaseDb(values['state-dir']))) await releaseOfStart(values);
  } catch (error) {
    errorOutput.write(`${classifyStepError(error).code ?? 'refused'}${error?.code === 'two_sided_release_missing' ? `: ${error.message}` : ''}\n`);
    return RUN_USAGE_EXIT;
  }

  let handle;
  try { handle = await openResultFile(values.result); }
  catch (error) { errorOutput.write(`${error.code}\n`); return RUN_USAGE_EXIT; }

  const latch = createRunLatch();
  const record = createRunRecord(new Date(wallNow()).toISOString());
  const disarm = armRunDeadline({ clock, latch });
  const stopRequested = () => latch.stop('operator-interrupt');
  process.on?.('SIGINT', stopRequested);
  process.on?.('SIGTERM', stopRequested);
  const runValues = { ...values, policy };
  let closeTimes;
  try {
    try {
      closeTimes = privateRun?.watch?.({ record, latch, clock, wallNow });
      if (command === 'buy') await runBuy({ values: runValues, io: { stdin: input, stdout: output, stderr: errorOutput, screen }, clock, fetchImpl, spawnImpl, latch, record, wallNow, enrollment, privateRun });
      else await runReadback({ values: runValues, io: { stdin: input, stdout: output }, clock, fetchImpl, latch, record, wallNow, enrollment });
    } catch (error) {
      if (command === 'readback' && error?.code === 'buyer_readback_window_invalid') {
        record.step('readback', 'incomplete', error.code);
        record.stop = { reason: latch.reason() ?? 'unknown-outcome', code: error.code };
      } else refusalRecord(record, error?.step ?? (command === 'buy' ? 'seller-start' : 'readback'), error, latch);
    }
    await finishRecord(handle, record, wallNow);
    if (record.stop?.code === 'agreement_commit_pending') output.write(`${record.pendingMessage ?? AGREEMENT_COMMIT_PENDING_MESSAGE}\n`);
    if (record.stop?.code === 'purchase_suspended') output.write(`${PURCHASE_SUSPENDED_MESSAGE}\n`);
    if (record.stop?.code === 'listing_verification_failed') output.write(`${LISTING_UNVERIFIED_MESSAGE}\n`);
    if (!record.success && record.stop?.code !== undefined) writeErrorCode(errorOutput, record.stop.code);
    if (record.success && record.steps.some(s => s.step === 'verify-deal-poll' && s.outcome === 'ok' && s.code === 'authenticated_deliverable')) output.write("Purchase complete: the payment is on the chain and the delivery was received and checked. In the result file, 'payment_only' and 'status unknown' describe only the repeated payment reading, not the delivery.\n");
    return record.success ? 0 : RUN_REFUSAL_EXIT;
  } finally {
    disarm();
    process.off?.('SIGINT', stopRequested);
    process.off?.('SIGTERM', stopRequested);
    closeTimes?.();
    await handle.close().catch(() => {});
    const saved = command === 'buy' && !output.told ? readSavedPurchaseMeta(values['state-dir']) : undefined;
    if (saved || (saved === null && record.purchaseId)) output.write(`${savedOrderMessage(saved, record)}\n`);
  }
}

// Diagnostics use the same bounded code-token shape as result records, never exception messages or stacks.
function writeErrorCode(output, code) {
  output.write(`${typeof code === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(code) ? code : 'unknown_error'}\n`);
}

/** main(argv, run) runs the driver, or `run` around it, on the real terminal, clocks, fetch, spawn and wall clock, and sets the process exit code. */
export async function main(argv = process.argv.slice(2), run = runTestnetBuy) {
  let exitCode;
  try {
    exitCode = await run({ argv, io: { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, now: Date.now },
      clock: { now: () => performance.now(), setTimer: (fire, ms) => setTimeout(fire, ms), clearTimer: (timer) => clearTimeout(timer) },
      fetchImpl: globalThis.fetch, spawnImpl: spawn });
  } catch (error) {
    writeErrorCode(process.stderr, classifyStepError(error).code);
    exitCode = RUN_REFUSAL_EXIT;
  }
  process.exitCode = exitCode;
  return exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
