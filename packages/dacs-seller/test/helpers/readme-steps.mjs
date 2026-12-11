// Unshipped test helper: reads the README's "Install a testnet seller" section into its numbered steps, with every shell line
// classified by how a test runs it and the substitution it records, the section's one JSON block, and the prose of the steps
// whose instructions are not shell lines. Also builds the Caddy lines a test adds to a copy of the shipped Caddyfile.
import { isAbsolute } from 'node:path';

const SECTION_HEADING = '## Install a testnet seller';
const NEXT_SECTION = /^#{1,2} /;
const STEP_START = /^(\d+)\. /;
const FENCE_OPEN = /^```(\w*)$/;
const FENCE_CLOSE = '```';
const PLACEHOLDER = /<[a-z-]+>/g;
// The steps whose prose a caller needs: funding, the seller.json merge, the template placeholders, and stop and restart.
const PROSE_STEPS = [6, 7, 9, 12];

// The substitution a test records for a line: 1 the registry install in place of the checkout's, 2 enumerated placeholders
// filled, 3 the service start run with a test-only drop-in, 4 a privileged system step, 5 the Caddy test lines.
const REGISTRY = 1, PLACEHOLDERS = 2, SERVICE_START = 3, PRIVILEGED = 4, CADDY = 5;

/** The placeholders the install section may use; each is replaced before its line runs. */
export const INSTALL_PLACEHOLDERS = Object.freeze(['<seller-key-file>', '<testnet-rpc-url>', '<your-domain>', '<listener-port>',
  '<listing-id>', '<listing-display-name>', '<listing-title>', '<listing-description>', '<listing-category>', '<price-dem>',
  '<deadline-seconds>', '<service-text>', '<enrollment-attestation-key>', '<pay-fee-ceiling-os>', '<anchor-fee-ceiling-os>',
  '<node-path>']);

const BIN = '/opt/dacs-seller/node_modules/.bin/dacs-seller';
const TEMPLATES = '/opt/dacs-seller/node_modules/@kynesyslabs/dacs-seller/templates';
// Each shell line the install section may hold: [classification, substitutionKind]. `run` runs as written, `job-setup` is run by
// the CI job's own setup, `privileged-ci` runs as root only on a disposable CI runner, and `release-alternative` is the
// published-package form of the checkout install.
const SHELL_LINES = new Map([
  ['node --version', ['run', null]],
  ['sudo node --version', ['privileged-ci', PRIVILEGED]],
  ['npm ci --no-audit', ['job-setup', null]],
  ['npm run build', ['job-setup', null]],
  ['npm run host:build', ['job-setup', null]],
  ['sudo node scripts/prepare-seller-consumer.mjs /opt/dacs-seller', ['privileged-ci', PRIVILEGED]],
  ['sudo npm install --prefix /opt/dacs-seller @kynesyslabs/dacs-seller@next', ['release-alternative', REGISTRY]],
  ['sudo useradd --system --user-group --home-dir /var/lib/dacs-seller --shell /usr/sbin/nologin dacs-seller', ['privileged-ci', PRIVILEGED]],
  ['sudo install -d -m 0700 -o dacs-seller -g dacs-seller /var/lib/dacs-seller', ['privileged-ci', PRIVILEGED]],
  ['sudo install -m 0600 -o dacs-seller -g dacs-seller <seller-key-file> /var/lib/dacs-seller/seller-key.json', ['privileged-ci', PLACEHOLDERS]],
  [`sudo -u dacs-seller ${BIN} init --data-dir /var/lib/dacs-seller`, ['privileged-ci', PRIVILEGED]],
  [`sudo -u dacs-seller ${BIN} session-key --data-dir /var/lib/dacs-seller`, ['privileged-ci', PRIVILEGED]],
  [`sudo -u dacs-seller ${BIN} listing publish --data-dir /var/lib/dacs-seller`, ['privileged-ci', PRIVILEGED]],
  [`sudo install -m 0644 ${TEMPLATES}/dacs-seller.service /etc/systemd/system/dacs-seller.service`, ['privileged-ci', PRIVILEGED]],
  [`sudo install -m 0644 ${TEMPLATES}/Caddyfile /etc/caddy/Caddyfile`, ['privileged-ci', CADDY]],
  ['sudo systemctl daemon-reload', ['privileged-ci', PRIVILEGED]],
  ['sudo systemctl reload caddy', ['privileged-ci', CADDY]],
  ['sudo systemctl enable dacs-seller', ['privileged-ci', PRIVILEGED]],
  ['sudo systemctl start dacs-seller', ['privileged-ci', SERVICE_START]],
  ['curl --fail --silent --show-error https://<your-domain>/ready', ['run', PLACEHOLDERS]],
]);

const malformed = (detail) => Object.assign(new Error('readme_install_malformed'), { detail });

// The lines of the install section, after its heading and up to the next top-level or second-level heading.
function sectionLines(readmeText) {
  const lines = readmeText.split('\n'), start = lines.indexOf(SECTION_HEADING);
  if (start < 0 || lines.indexOf(SECTION_HEADING, start + 1) >= 0) throw malformed('section heading');
  const end = lines.findIndex((line, index) => index > start && NEXT_SECTION.test(line));
  return lines.slice(start + 1, end < 0 ? lines.length : end);
}

/**
 * The README parts the install documentation owns, as text: `intro` (up to the install heading, with the guard sentence),
 * `install` (the install section) and `custody` (from "Seller key custody" to the end, with Package checks). The host text and
 * API example between them are left out. Throws Error('readme_install_malformed') unless all three are found in that order.
 */
export function readmeOwnedParts(readmeText) {
  const install = readmeText.indexOf(`\n${SECTION_HEADING}\n`), afterInstall = readmeText.indexOf('\n## ', install + 1);
  const custody = readmeText.indexOf('\n### Seller key custody\n');
  if (!(install > 0 && afterInstall > install && custody > afterInstall)) throw malformed('owned parts');
  return { intro: readmeText.slice(0, install), install: readmeText.slice(install, afterInstall), custody: readmeText.slice(custody) };
}

const placeholderKind = (text) => (text.match(PLACEHOLDER) === null ? null : PLACEHOLDERS);

function fenceLines(kind, body) {
  if (kind === 'json') {
    const text = body.join('\n');
    try { JSON.parse(text); } catch { throw malformed('json block'); }
    return [{ kind, text, classification: null, substitutionKind: placeholderKind(text) }];
  }
  return body.filter((line) => line !== '').map((text) => {
    const entry = SHELL_LINES.get(text);
    if (entry === undefined) throw new Error('readme_step_unclassified');
    return { kind, text, classification: entry[0], substitutionKind: entry[1] };
  });
}

/**
 * Reads the README's install section. Returns `{ steps: [{ number, lines: [{ kind, text, classification, substitutionKind }] }] }`
 * in README order: `kind` is 'sh' (one line), 'json' (the whole block) or 'prose' (one line, for steps 6, 7, 9 and 12 only);
 * `classification` is 'run', 'job-setup', 'privileged-ci' or 'release-alternative' for a shell line and null otherwise;
 * `substitutionKind` is 1 to 5 or null. Throws Error('readme_step_unclassified') for a shell line it does not know,
 * Error('readme_placeholder_unknown') for a placeholder not in INSTALL_PLACEHOLDERS, and Error('readme_install_malformed') with a
 * `detail` for a missing or repeated heading, steps out of order, a fence outside a step or of another language, an unclosed
 * fence, or not exactly one JSON block that parses. Nothing is returned when it throws.
 */
export function readmeInstallSteps(readmeText) {
  const steps = [];
  let fence = null;
  for (const line of sectionLines(readmeText)) {
    for (const placeholder of line.match(PLACEHOLDER) ?? []) {
      if (!INSTALL_PLACEHOLDERS.includes(placeholder)) throw new Error('readme_placeholder_unknown');
    }
    const step = steps.at(-1);
    if (fence !== null) {
      if (line !== FENCE_CLOSE) { fence.body.push(line); continue; }
      step.lines.push(...fenceLines(fence.kind, fence.body));
      fence = null;
      continue;
    }
    const opening = FENCE_OPEN.exec(line);
    if (opening !== null) {
      if (step === undefined || !['sh', 'json'].includes(opening[1])) throw malformed('fence');
      fence = { kind: opening[1], body: [] };
      continue;
    }
    const start = STEP_START.exec(line);
    if (start !== null) {
      if (Number(start[1]) !== steps.length + 1) throw malformed('step order');
      steps.push({ number: steps.length + 1, lines: [] });
    }
    const current = steps.at(-1);
    if (line.trim() !== '' && current !== undefined && PROSE_STEPS.includes(current.number)) {
      current.lines.push({ kind: 'prose', text: line, classification: null, substitutionKind: placeholderKind(line) });
    }
  }
  if (fence !== null) throw malformed('unclosed fence');
  if (steps.flatMap((step) => step.lines).filter((line) => line.kind === 'json').length !== 1) throw malformed('json block count');
  return { steps };
}

const MAX_PORT = 65_535;
// Characters that end or quote a Caddyfile token, open or close a block or start a comment, and control characters.
const CADDY_TOKEN_BREAK = /[\s{}"'`#\\\x00-\x1f\x7f]/;

/**
 * The Caddy lines a test adds to a copy of the shipped Caddyfile: `globalBlock`, a global options block that turns off the admin
 * endpoint, certificate automation and OCSP stapling and sets `ports.http` and `ports.https`, and `tlsLine`, the site's
 * `tls <cert> <key>` directive. Throws Error('caddy_test_port_invalid') unless the two ports are distinct integers from 1
 * through 65535, and Error('caddy_test_path_invalid') for a certificate or key path that is not absolute or holds a Caddy token
 * delimiter or control character.
 */
export function caddyTestLines({ ports, cert, key }) {
  const { http, https } = ports ?? {};
  if (![http, https].every((port) => Number.isInteger(port) && port >= 1 && port <= MAX_PORT) || http === https) {
    throw new Error('caddy_test_port_invalid');
  }
  for (const path of [cert, key]) {
    if (typeof path !== 'string' || !isAbsolute(path) || CADDY_TOKEN_BREAK.test(path)) throw new Error('caddy_test_path_invalid');
  }
  const options = ['admin off', 'auto_https disable_certs', 'ocsp_stapling off', `http_port ${http}`, `https_port ${https}`];
  return { globalBlock: ['{', ...options.map((option) => `\t${option}`), '}'].join('\n'), tlsLine: `tls ${cert} ${key}` };
}
