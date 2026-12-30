// Runs a script as an ES module in a fresh Node process, in its own temporary directory.
// The child gets no NODE_OPTIONS and no --import, --loader or --require, so nothing but the
// script itself registers a resolver or hook. It gets no NODE_USE_ENV_PROXY either: with a proxy
// variable set, Node would print its own warning on the child's stderr. Bare specifiers do not resolve from that
// directory; the script receives file URLs in its arguments instead. It reports its result
// by writing result.json beside itself, which keeps the child's whole stdout and stderr
// available for silence assertions.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const CHILD_TIMEOUT_MS = 120_000;
const FORBIDDEN_ARGUMENT = /^--(?:import|loader|experimental-loader|require)\b/;

// Where Node still marks Web Crypto Ed25519 experimental (23.4.0 and below), the storage-anchor signature check in
// sdk-provider.mjs makes Node itself print this warning and its hint once. That output is Node's, not the child's.
const NODE_ED25519_WARNING = /^\(node:\d+\) ExperimentalWarning: The Ed25519 Web Crypto API algorithm is an experimental feature and might change at any time\n/gm;
const NODE_TRACE_WARNINGS_HINT = /^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n/gm;
export function childOwnStderr(stderr) { return stderr.replace(NODE_ED25519_WARNING, '').replace(NODE_TRACE_WARNINGS_HINT, ''); }

/** Returns `{status, stdout, stderr, result}`; `result` is the parsed result.json, or null when the child wrote none. */
export function runFreshChild(t, source, args = [], { directory: consumerDirectory } = {}) {
  for (const arg of args) assert.doesNotMatch(String(arg), FORBIDDEN_ARGUMENT);
  const directory = consumerDirectory ?? mkdtempSync(join(tmpdir(), 'dacs-client-fresh-child-'));
  if (!consumerDirectory) t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = join(directory, 'child.mjs');
  writeFileSync(script, source);
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_USE_ENV_PROXY;
  const run = spawnSync(process.execPath, [script, ...args], { cwd: directory, env, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  let result = null;
  try { result = JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8')); } catch { /* the child wrote no result */ }
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, result };
}
