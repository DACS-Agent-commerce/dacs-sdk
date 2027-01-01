// Seller process control for the testnet buy driver: starts the packaged seller from a state directory, reads its two startup
// lines, waits for the Host-aware readiness answer, and reaps the child on every refusal. The seller's approvals stay its own:
// the driver never answers one, and a manual approval mode is refused before a child starts.
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeRig, matchesRigProfile } from '@kynesyslabs/dacs/rig';
import { START_DRAIN_DEADLINE_MS } from '../../packages/dacs-seller/src/cli/start.mjs';

/** How long the seller gets to report its listener and answer readiness before the run stops: 60 seconds. */
export const SELLER_READY_DEADLINE_MS = 60_000;

const SELLER_CONFIG_FILE = 'seller.json';
const STDERR_FILE = 'seller-stderr.log';
const SELLER_BIN = fileURLToPath(new URL('../../packages/dacs-seller/bin/dacs-seller.mjs', import.meta.url));
// The bounds of the seller's own config reader; the driver reads the same file before it spawns.
const CONFIG_MAX_BYTES = 65_536;
// Bounds of the startup stream: one line, then the whole stream before readiness.
const STDOUT_LINE_MAX_BYTES = 4_096;
const STDOUT_MAX_BYTES = 65_536;
// Bounds of one readiness read: the body, the attempt's own 2 s and the retry interval.
const READY_BODY_MAX_BYTES = 1_024;
const READY_ATTEMPT_TIMEOUT_MS = 2_000;
const READY_POLL_MS = 500;
const READY_STATUS = 200;
// Statuses the Response constructor takes without a body; any other answer carries its bytes.
const BODYLESS_STATUSES = new Set([204, 205]);
// The stop's bound before SIGKILL, on the supplied clock.
const STOP_DEADLINE_MS = START_DRAIN_DEADLINE_MS + 10_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
// URL hostnames retain IPv6 brackets; socket addresses and the loopback set use bare addresses.
const socketHostname = (url) => url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
const PROXY_LISTENER = 'proxy';
const TLS_LISTENER = 'tls';
const POLICY_APPROVAL = 'policy';
const MANUAL_APPROVAL = 'manual';
const realClock = Object.freeze({ now: () => Date.now(), setTimer: setTimeout, clearTimer: clearTimeout });

// A refusal keeps its real cause and names its code; a settled rejection carries the child's outcome beside it.
const refusal = (code, message, cause) => Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code });

// The seller must run on the buyer's network: its seller.json names the active rig profile, or no profile when none is active.
function checkNetworkProfile(selected) {
  if (selected === undefined && !activeRig()) return;
  let same = false, cause;
  try { same = selected?.kind === 'rig' && Object.keys(selected).length === 2 && matchesRigProfile(selected.file); } catch (error) { cause = error; }
  if (!same) throw refusal('seller_config_invalid', 'the seller and buyer must select the same network profile', cause);
}

// The three seller.json fields the driver checks itself, read bounded and without following a link. Only those fields are
// parsed; the seller's own reader admits the rest when it starts. scripts/rig/testnet-buy.mjs also calls it before the driver.
export function readStartupModes(sellerDataDir) {
  const path = join(sellerDataDir, SELLER_CONFIG_FILE);
  let fd, bytes;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw refusal('seller_config_invalid', `${SELLER_CONFIG_FILE} is not a regular file`);
    if (stats.size > CONFIG_MAX_BYTES) throw refusal('seller_config_invalid', `${SELLER_CONFIG_FILE} is over its byte limit`);
    bytes = Buffer.alloc(CONFIG_MAX_BYTES + 1);
    const bytesRead = readSync(fd, bytes, 0, bytes.length, 0);
    if (bytesRead > CONFIG_MAX_BYTES) throw refusal('seller_config_invalid', `${SELLER_CONFIG_FILE} is over its byte limit`);
    bytes = bytes.subarray(0, bytesRead);
  } catch (cause) {
    throw cause?.code === 'seller_config_invalid' ? cause : refusal('seller_config_invalid', `${SELLER_CONFIG_FILE} cannot be read`, cause);
  } finally { if (fd !== undefined) closeSync(fd); }
  let config;
  try { config = JSON.parse(new TextDecoder().decode(bytes)); } catch (cause) { throw refusal('seller_config_invalid', `${SELLER_CONFIG_FILE} is not JSON`, cause); }
  const listener = config?.listener, approval = config?.sellerApproval ?? null;
  if (listener?.mode === TLS_LISTENER) throw refusal('seller_listener_mode_unsupported', 'the seller listener must be a plain proxy listener');
  if (listener?.mode !== PROXY_LISTENER || typeof listener?.host !== 'string') throw refusal('seller_config_invalid', 'seller.json names no proxy listener');
  if (!LOOPBACK_HOSTS.has(listener.host)) throw refusal('seller_listener_not_loopback', 'the seller listener is not on loopback');
  if (approval !== null && typeof approval?.mode !== 'string') throw refusal('seller_config_invalid', 'seller.json names no approval mode');
  if (approval?.mode === MANUAL_APPROVAL) throw refusal('seller_manual_mode_unsupported', 'manual seller approval cannot be answered by the driver');
  if (approval?.mode !== undefined && approval.mode !== POLICY_APPROVAL) throw refusal('seller_config_invalid', 'seller.json names an unknown approval mode');
  checkNetworkProfile(config?.networkProfile);
}

// A sleep on the injected clock.
const sleep = (clock, ms) => new Promise((resolve) => { clock.setTimer(resolve, ms); });

/**
 * The production readiness read: `GET <listening>/ready` over `node:http`, connecting only to the parsed loopback listener and
 * sending the public origin's authority (port included) as `Host`. A 3xx answer, a body over 1 KiB, its own 2 s timer or an
 * aborted supplied signal rejects with code `seller_not_ready`; it never resolves or connects to the public origin. A
 * bodyless answer (204 or 205) resolves with its status and an empty body, so the caller can keep polling; a 3xx answer,
 * 304 included, is still a redirect refusal.
 */
export function fetchSellerReady(listeningReadyUrl, { method = 'GET', headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(listeningReadyUrl); } catch (cause) { reject(refusal('seller_not_ready', 'the readiness URL is malformed', cause)); return; }
    const hostname = socketHostname(url);
    if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(hostname)) { reject(refusal('seller_not_ready', 'readiness is read only from the loopback listener')); return; }
    let settled = false, timer;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      settle(value);
    };
    const abort = (message, cause) => { request.destroy(); finish(reject, refusal('seller_not_ready', message, cause)); };
    const onAbort = () => abort('the readiness read was aborted');
    const request = httpRequest({ hostname, port: url.port, path: `${url.pathname}${url.search}`, method, headers, signal: undefined },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) { response.resume(); abort('the readiness read was redirected'); return; }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > READY_BODY_MAX_BYTES) abort('the readiness body is over its byte limit');
          else chunks.push(chunk);
        });
        response.on('end', () => finish(resolve, new Response(BODYLESS_STATUSES.has(status) ? null : Buffer.concat(chunks), { status, headers: response.headers })));
        response.on('error', (cause) => abort('the readiness read failed', cause));
      });
    request.on('error', (cause) => finish(reject, refusal('seller_not_ready', 'the readiness read failed', cause)));
    timer = setTimeout(() => abort('the readiness read exceeded its 2 s bound'), READY_ATTEMPT_TIMEOUT_MS);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
    request.end();
  });
}

// Resolves true when the child exited within `ms`, false when the timer fired first; with no `ms` it resolves only on exit.
function waitForExit(state, ms) {
  if (state.exited) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer;
    const onExit = () => {
      if (timer !== undefined) state.clock.clearTimer(timer);
      state.exitWaiters.delete(onExit);
      resolve(true);
    };
    state.exitWaiters.add(onExit);
    if (ms !== undefined) timer = state.clock.setTimer(() => { state.exitWaiters.delete(onExit); resolve(false); }, ms);
  });
}

// SIGTERM once, the bounded wait, then SIGKILL and the wait for the exit event; one shared termination closes the stderr fd exactly once.
function terminate(state) {
  if (state.termination === null) {
    state.termination = (async () => {
      let timedOut = false;
      if (!state.exited) {
        state.child.kill('SIGTERM');
        if (!(await waitForExit(state, STOP_DEADLINE_MS))) {
          timedOut = true;
          state.child.kill('SIGKILL');
          await waitForExit(state);
        }
      }
      if (!state.stderrClosed) { state.stderrClosed = true; closeSync(state.stderrFd); }
      return { timedOut, exitCode: state.exitCode, signal: state.signal };
    })();
  }
  return state.termination;
}

// Reads the startup lines until both are seen, the child exits or the deadline passes; then drains later output silently.
function watchStartup(stream, state, deadline) {
  return new Promise((resolve, reject) => {
    let settled = false, consumed = 0, pending = '', listening, publicOrigin, timer;
    const decoding = new TextDecoder();
    const settle = (finish, value) => {
      if (settled) return;
      settled = true;
      state.clock.clearTimer(timer);
      finish(value);
    };
    const fail = (cause) => settle(reject, cause);
    timer = state.clock.setTimer(() => fail(refusal('seller_start_failed', 'the seller did not report its listener within 60 s')), Math.max(0, deadline - state.clock.now()));
    (async () => {
      try {
        for await (const chunk of stream) {
          if (listening !== undefined && publicOrigin !== undefined) continue;
          const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          pending += decoding.decode(bytes, { stream: true });
          let newline;
          while ((newline = pending.indexOf('\n')) >= 0 && (listening === undefined || publicOrigin === undefined)) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            const lineBytes = Buffer.byteLength(line, 'utf8');
            consumed += lineBytes + 1;
            if (lineBytes > STDOUT_LINE_MAX_BYTES) { fail(refusal('seller_output_invalid', 'a seller output line is over its byte limit')); return; }
            if (consumed > STDOUT_MAX_BYTES) { fail(refusal('seller_output_invalid', 'the seller output is over its byte limit')); return; }
            const listenMatch = /^listening: (\S+)$/.exec(line), originMatch = /^public origin: (\S+)$/.exec(line);
            if (listenMatch && listening === undefined) listening = listenMatch[1];
            if (originMatch && publicOrigin === undefined) publicOrigin = originMatch[1];
          }
          // The startup stream ends at the second line: later bytes are drained, never counted or line-checked.
          if (listening !== undefined && publicOrigin !== undefined) { settle(resolve, { listening, publicOrigin }); continue; }
          if (consumed + Buffer.byteLength(pending, 'utf8') > STDOUT_MAX_BYTES) { fail(refusal('seller_output_invalid', 'the seller output is over its byte limit')); return; }
          if (Buffer.byteLength(pending, 'utf8') > STDOUT_LINE_MAX_BYTES) { fail(refusal('seller_output_invalid', 'a seller output line is over its byte limit')); return; }
        }
        if (!settled) settle(reject, refusal('seller_start_failed', 'the seller stopped before it reported its listener'));
      } catch (cause) { fail(typeof cause?.code === 'string' ? cause : refusal('seller_start_failed', 'the seller output could not be read', cause)); }
    })().catch(fail);
  });
}

// The parsed listener and public origin: loopback plain http, and an https origin with no path, query or credentials. Under a rig
// profile the public origin must be one of its seller origins instead.
function checkReportedUrls(listening, publicOrigin) {
  let listener;
  try { listener = new URL(listening); } catch (cause) { throw refusal('seller_output_invalid', 'the seller reported a malformed listening URL', cause); }
  if (listener.protocol !== 'http:') throw refusal('seller_listener_mode_unsupported', 'the seller reported a TLS listener');
  if (!LOOPBACK_HOSTS.has(socketHostname(listener))) throw refusal('seller_listener_not_loopback', 'the seller listener is not on loopback');
  let origin;
  try { origin = new URL(publicOrigin); } catch (cause) { throw refusal('seller_output_invalid', 'the seller reported a malformed public origin', cause); }
  const rig = activeRig();
  if (rig) {
    if (!rig.sellerOrigins.includes(publicOrigin)) throw refusal('seller_output_invalid', 'the seller public origin is not listed in the rig profile');
  } else if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search !== '' || origin.hash !== ''
      || origin.username !== '' || origin.password !== '') throw refusal('seller_output_invalid', 'the seller public origin is not a bare https origin');
  return { listener, origin };
}

// One readiness attempt, aborted after `timeoutMs`; a rejection or any answer but 200 is not readiness.
async function readyAttempt(state, fetchImpl, readyUrl, host, timeoutMs) {
  const controller = new AbortController();
  const timer = state.clock.setTimer(() => controller.abort(refusal('seller_not_ready', 'the readiness attempt exceeded its time bound')), timeoutMs);
  try { return await fetchImpl(readyUrl, { method: 'GET', headers: { host }, redirect: 'error', signal: controller.signal }); }
  catch { return null; }
  finally { state.clock.clearTimer(timer); }
}

// Polls readiness until 200 or the start's 60 s deadline, which also ends a running attempt or retry wait; an early exit stops it at once.
async function waitReady(state, { fetchImpl, listener, origin, deadline }) {
  const readyUrl = new URL('/ready', listener).href, host = origin.host;
  for (;;) {
    if (state.exited) throw refusal('seller_start_failed', 'the seller exited before it answered readiness');
    const attemptMs = deadline - state.clock.now();
    if (attemptMs <= 0) break;
    const answer = await readyAttempt(state, fetchImpl, readyUrl, host, Math.min(READY_ATTEMPT_TIMEOUT_MS, attemptMs));
    const remainingMs = deadline - state.clock.now();
    if (remainingMs <= 0) break;
    if (answer?.status === READY_STATUS) return;
    await sleep(state.clock, Math.min(READY_POLL_MS, remainingMs));
  }
  throw refusal('seller_not_ready', 'the seller did not become ready within 60 s');
}

/**
 * Checks a seller that already runs on this machine, with the same config and address checks and the same readiness wait as a start.
 * Resolves `{ listening, publicOrigin }`. It starts no process and has no `stop()`: that seller ends in its own terminal.
 */
export async function attachSellerProcess({ sellerDataDir, listening, publicOrigin, clock = realClock, fetchImpl = fetchSellerReady }) {
  readStartupModes(sellerDataDir);
  const { listener, origin } = checkReportedUrls(listening, publicOrigin);
  await waitReady({ clock, exited: false }, { fetchImpl, listener, origin, deadline: clock.now() + SELLER_READY_DEADLINE_MS });
  return Object.freeze({ listening, publicOrigin });
}

/**
 * Starts the packaged seller as its own process for one run. The config checks in `readStartupModes` run before anything opens;
 * the child then runs with stdin ignored, stdout piped and stderr in `<stateDir>/seller-stderr.log` (0600). It must report
 * both startup lines and answer `/ready` 200 with the public origin's `Host` within 60 seconds. Resolves
 * `{ listening, publicOrigin, ended(), stop() }` once that answer arrives; `ended()` resolves when the child has exited. Every post-spawn refusal reaps the child and closes the
 * log before rejecting with the primary code plus `{ exitCode, signal }`. `stop()` sends SIGTERM, waits
 * `START_DRAIN_DEADLINE_MS + 10_000`, then SIGKILLs, waits for the child's exit and reports `seller_stop_timeout`; a
 * second call shares the first termination and its outcome.
 */
export async function startSellerProcess({ sellerDataDir, stateDir, spawnImpl = spawn, clock = realClock, fetchImpl = fetchSellerReady }) {
  readStartupModes(sellerDataDir);
  let stderrFd;
  try { stderrFd = openSync(join(stateDir, STDERR_FILE), 'w', 0o600); }
  catch (cause) { throw refusal('seller_start_failed', 'the seller stderr log cannot be opened', cause); }
  let child;
  try { child = spawnImpl(process.execPath, [SELLER_BIN, 'start', '--data-dir', sellerDataDir], { stdio: ['ignore', 'pipe', stderrFd] }); }
  catch (cause) { closeSync(stderrFd); throw refusal('seller_start_failed', 'the seller process did not start', cause); }
  const state = { child, stderrFd, stderrClosed: false, clock, exited: false, exitCode: null, signal: null, exitWaiters: new Set(), termination: null };
  child.once('exit', (exitCode, signal) => {
    if (state.exited) return;
    state.exited = true; state.exitCode = exitCode; state.signal = signal;
    for (const waiter of [...state.exitWaiters]) waiter();
  });
  try {
    const deadline = state.clock.now() + SELLER_READY_DEADLINE_MS;
    const reported = await watchStartup(child.stdout, state, deadline);
    const { listener, origin } = checkReportedUrls(reported.listening, reported.publicOrigin);
    await waitReady(state, { fetchImpl, listener, origin, deadline });
    return Object.freeze({
      listening: reported.listening,
      publicOrigin: reported.publicOrigin,
      ended: () => waitForExit(state),
      stop: async () => {
        const outcome = await terminate(state);
        const result = { exitCode: outcome.exitCode, signal: outcome.signal };
        if (outcome.timedOut) result.code = 'seller_stop_timeout';
        return Object.freeze(result);
      },
    });
  } catch (error) {
    const outcome = await terminate(state);
    throw Object.assign(error, { exitCode: outcome.exitCode, signal: outcome.signal });
  }
}
