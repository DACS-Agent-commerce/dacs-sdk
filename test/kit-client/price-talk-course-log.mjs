// Measurement only: what the plain run of the price-talk command did, written to files while it runs. Nothing here answers, decides or
// changes anything. Texts that were signed are kept as their domain and hash only; no key and no passphrase is ever written.
import { createHash, createPublicKey } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';

/** Only the plain run uses the real clock, the rc.35 rules and these files. Every other variant of the course stays as it was. */
export const ordinary = process.argv[3] === 'command-plain';

const root = new URL('../../../out/logs/', import.meta.url);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
let directory = null, openedNs = null;
const roles = new Map(), signed = new Set();
export const counts = { keyCalls: 0, signatures: 0, sends: 0 };

export const sinceOpening = () => (openedNs === null ? null : Number((process.hrtime.bigint() - openedNs) / 1_000_000n) / 1000);
export function startLog() {
  let n = 1;
  while (existsSync(new URL(`course-${n}/`, root))) n += 1;
  directory = new URL(`course-${n}/`, root);
  mkdirSync(directory, { recursive: true });
  writeFileSync(new URL('COURSE.tsv', directory), 'step\twall_s_since_opening\tcpu_s_of_process\tload_1min\tcalls_to_key\tsignatures\tsends\n');
}
const add = (name, text) => { if (directory) appendFileSync(new URL(name, directory), text); };
export const keep = (name, value) => add(name, `${JSON.stringify(value)}\n`);
export const keepFile = (name, value) => { if (directory) writeFileSync(new URL(name, directory), JSON.stringify(value, null, 2)); };

/** The opening: the real clock starts, the chain starts to make blocks. `known` maps a public key in hex to its role. */
export function opened(known) {
  openedNs = process.hrtime.bigint();
  for (const [key, role] of Object.entries(known)) roles.set(key, role);
  mark('opening');
  globalThis.__tpTalk?.start();
}

/** One row of COURSE.tsv. */
export function mark(step) {
  const { user, system } = process.cpuUsage();
  add('COURSE.tsv', [step.replace(/\s+/g, ' '), sinceOpening()?.toFixed(1) ?? '-', ((user + system) / 1e6).toFixed(1), loadavg()[0].toFixed(2), counts.keyCalls, counts.signatures, counts.sends].join('\t') + '\n');
  if (step === "node: buyer's CompositeVerificationRecord executed in a block") globalThis.__tpTalk?.cut('checks before the talk');
  if (step === "node: took seller's FinalityCommitmentRecord") globalThis.__tpTalk?.stop('commitment');
}

const domainOf = (text) => (/^[0-9a-f]{64}$/.test(text) ? 'transaction hash' : /^demos-tx:v1:/.test(text) ? 'transaction hash with domain' : /^[\x20-\x7e]+?:v\d+:/.exec(text)?.[0] ?? 'other text');
function call(source, role, bytes, more = {}) {
  const raw = Buffer.from(bytes), id = `${role}:${sha(raw)}`, again = signed.has(id);
  counts.keyCalls += 1;
  if (!again) { signed.add(id); counts.signatures += 1; }
  keep('keys.ndjson', { at: sinceOpening(), source, role, domain: domainOf(raw.toString('latin1')), sha256: sha(raw), again, ...more });
  // The profile is cut at each first signature of a message of the talk.
  if (!again) globalThis.__tpTalk?.signed(role, domainOf(raw.toString('latin1')));
}
/** A call of node:crypto's sign. The simulated validators and the relay are not part of the purchase and are left out. */
export function keyCall(bytes, key) {
  if (!directory) return;
  const publicKey = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const role = roles.get(publicKey) ?? (openedNs === null ? null : 'session or other key');
  if (role && role !== 'left out') call('node:crypto', role, bytes);
}
/** A call of the wallet SDK's own sign, beneath the client's gate. */
export function sdkKeyCall({ inTransaction, message }) {
  if (openedNs !== null) call('wallet sdk', 'wallet', typeof message === 'string' ? Buffer.from(message) : message ?? Buffer.alloc(0), { inTransaction });
}

/** What the key log of this run holds, so that an end check can count the signatures of both sides, whichever library made them. */
export const keyLog = () => readFileSync(new URL('keys.ndjson', directory), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

export function screen(text) {
  add('SCREEN.txt', text);
  keep('screen.ndjson', { at: sinceOpening(), text });
}
