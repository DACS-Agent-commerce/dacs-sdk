// Unshipped test helper: runs the pinned Caddy binary on a Caddyfile plus recorded test-only lines (a global options block
// and lines at the top of the first site block), on two free loopback ports, with Caddy's data and config directories
// inside the work directory. Nothing it adds is shipped; its transcript lists every added line.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

// The line `caddy run` logs once its configuration is loaded and served.
const READY_MESSAGE = 'serving initial configuration';
const START_TIMEOUT_MS = 30_000;
const MAX_LOG_BYTES = 256 * 1024;
const SITE_BLOCK_OPENING = /^\S.*\{\s*$/;

/** A loopback port nothing listens on now: one the kernel gave a server that is closed again. */
export async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// `caddyfile` after a global options block of `global` and the two port lines, with `site` first in its first site block.
function withTestLines(caddyfile, { global, site }, ports) {
  const globalLines = [...global, `http_port ${ports.http}`, `https_port ${ports.https}`];
  const lines = caddyfile.split('\n'), opening = lines.findIndex((line) => SITE_BLOCK_OPENING.test(line));
  if (opening < 0) throw new Error('TEST-caddy-harness:no-site-block');
  lines.splice(opening + 1, 0, ...site.map((line) => `\t${line}`));
  return { text: ['{', ...globalLines.map((line) => `\t${line}`), '}', '', ...lines].join('\n'), added: [...globalLines, ...site] };
}

// Resolves once Caddy logs READY_MESSAGE; rejects with its log if it exits first or is not ready within START_TIMEOUT_MS.
function ready(child, exited) {
  return new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`TEST-caddy-harness:not-ready\n${log}`)); }, START_TIMEOUT_MS);
    child.stderr.on('data', (chunk) => {
      log = `${log}${chunk}`.slice(-MAX_LOG_BYTES);
      if (log.includes(READY_MESSAGE)) { clearTimeout(timer); resolve(); }
    });
    exited.then(({ status, signal }) => { clearTimeout(timer); reject(new Error(`TEST-caddy-harness:exited ${status ?? signal}\n${log}`)); });
  });
}

/**
 * Starts `caddyBinary` (`caddy run`) on `caddyfile` with `testLines` (`{ global: [...], site: [...] }`) added and `http_port` and
 * `https_port` set to free loopback ports, writing the file and Caddy's XDG directories under `work`. Resolves `{ origin,
 * transcript(), close() }`: `origin` is `https://127.0.0.1:<https_port>`, `transcript()` is `{ configFile, addedLines }`, and
 * `close()` stops Caddy and resolves its exit `{ status, signal }`. Rejects when Caddy exits or is not serving within 30 s.
 */
export async function startCaddy({ caddyBinary, caddyfile, work, testLines }) {
  const ports = { http: await freePort(), https: await freePort() };
  const { text, added } = withTestLines(caddyfile, testLines, ports);
  const configFile = join(work, 'Caddyfile');
  writeFileSync(configFile, text);
  const xdg = { XDG_DATA_HOME: join(work, 'caddy-data'), XDG_CONFIG_HOME: join(work, 'caddy-config') };
  for (const directory of Object.values(xdg)) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const child = spawn(caddyBinary, ['run', '--adapter', 'caddyfile', '--config', configFile], { cwd: work, env: { PATH: process.env.PATH, HOME: work, ...xdg },
    stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((resolve) => child.on('exit', (status, signal) => resolve({ status, signal })));
  await ready(child, exited);
  return {
    origin: `https://127.0.0.1:${ports.https}`,
    transcript: () => ({ configFile, addedLines: [...added] }),
    close: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      return exited;
    },
  };
}
