// The Node-path wording of the TP-1 texts, selected from the recorded gate results, and the one command that rewrites it.
// A path reads checked only when its recorded evidence is present and valid; with no evidence it reads Blocked.
// `node test/wire/tp1-wording.mjs` rewrites every place from the record; `--check` lists the places that differ and writes nothing.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE = fileURLToPath(import.meta.url);
const HERE = dirname(MODULE);
const ROOT = join(HERE, '..', '..');

export const BLOCKED = 'Blocked: repository package tests have not proved both signature and broadcast refusal';
export const SELLER_CHECKED = "checked by the seller package's tests in this repository and a recorded testnet send run";
export const CLIENT_CHECKED = "checked by the client package's tests in this repository";
export const PLUGIN_SHORT = "checked outside this package by each plugin's own tests";
export const PLUGIN = `${PLUGIN_SHORT}; see the release's qualification manifest`;

/** The check IDs of each Node path, in the order the texts list them. */
export const PATH_KEYS = Object.freeze({
  sellerNode: Object.freeze(['seller-node:signature-refusal', 'seller-node:broadcast-refusal']),
  clientNode: Object.freeze(['client-node:signature-refusal', 'client-node:broadcast-refusal']),
});
const CHECKED = { sellerNode: SELLER_CHECKED, clientNode: CLIENT_CHECKED };
const SEND_PATHS = ['listing-publication', 'vet-create'];
const SELLER_SENDS_UNPROVED = " The seller's Listing and Vet CREATE sends are not proved by repository tests; this path stays Blocked until a testnet send run for them is recorded.";
const G4_GAP = "The wire requires a verifier/orchestrator-owned `readAuthority` for the active connection and each authenticated participant's exact profile and six-module tuple, bound to the job.";
const G4_TP1 = 'Every signed dacs-seller-http/v1 message carries {id, revision, base, chainIdentity, pinVersion}. A trusted local readAuthority independently authenticates the active connection and every participant profile and complete six-module tuple for the exact job before signing or acceptance; evidence is rechecked on reuse. Wire bytes are unchanged.';
const G4_CLOSED_BY = 'Qualify the composition; any path marked Blocked also needs the evidence its state names';

const DECLARATION = 'docs/testnet-profile-tp1.md', REGISTER = 'conformance/tp1-register.json', PROFILE = 'src/wire/profile.ts', PAGE = 'docs/about-the-testnet-release.md';
/** The four files that hold places, relative to the repository root. */
export const PLACE_FILES = Object.freeze([DECLARATION, REGISTER, PROFILE, PAGE]);

/** The static profile string `TESTNET_PROFILE_TP1.network.composition` for seller wording `s` and client wording `c`. */
export const profileComposition = (s, c) => `TP-1 composition: the wire refuses unapproved identities before signing; seller Node retained effect paths: ${s}; client Node retained effect paths: ${c}; ChatGPT browser and stdio paths: ${PLUGIN_SHORT}; composition qualification remains pending.`;

/** The register's `network.composition` object for seller wording `s` and client wording `c`. */
export const registerComposition = (s, c) => ({
  sellerNode: { state: s, checks: [...PATH_KEYS.sellerNode] },
  clientNode: { state: c, checks: [...PATH_KEYS.clientNode] },
  chatgptBrowser: { state: PLUGIN },
  stdio: { state: PLUGIN },
});

const json = JSON.stringify;
const compositionLine = (path, state) => `      "${path}": { "state": ${json(state)}, "checks": ${json(PATH_KEYS[path]).replace(/","/g, '", "')} },`;
// Each place is one or more whole lines; `paths` names the Node paths its text states.
const PLACES = [
  { name: 'declaration G4 row', file: DECLARATION, paths: ['sellerNode', 'clientNode'], render: (s, c) => `| G4 | ${G4_GAP} The SDK side is \`src/wire/profile.ts\` and \`test/wire/authority.test.ts\`. Node authority wiring by path: seller Node: ${s}; client Node: ${c}. ChatGPT browser and stdio: ${PLUGIN_SHORT}. | declaration only | ${G4_CLOSED_BY} |` },
  { name: 'declaration Blocked seller', file: DECLARATION, paths: ['sellerNode'], render: s => `- **Seller Node.** ${s}. Checks: ${PATH_KEYS.sellerNode.join(', ')}.${s === BLOCKED ? SELLER_SENDS_UNPROVED : ''}` },
  { name: 'declaration Blocked client', file: DECLARATION, paths: ['clientNode'], render: (s, c) => `- **Client Node.** ${c}. Checks: ${PATH_KEYS.clientNode.join(', ')}.` },
  { name: 'register G4 summary', file: REGISTER, paths: ['sellerNode', 'clientNode'], render: (s, c) => `      "summary": ${json(`The wire requires independent authenticated connection and participant/session module evidence. Seller Node: ${s}; client Node: ${c}; ChatGPT browser and stdio: ${PLUGIN_SHORT}.`)},` },
  { name: 'register G4 tp1', file: REGISTER, paths: ['sellerNode', 'clientNode'], render: (s, c) => `      "tp1": ${json(`${G4_TP1} Seller Node: ${s}. Client Node: ${c}. ChatGPT browser and stdio: ${PLUGIN_SHORT}.`)},` },
  { name: 'register composition seller', file: REGISTER, paths: ['sellerNode'], render: s => compositionLine('sellerNode', s) },
  { name: 'register composition client', file: REGISTER, paths: ['clientNode'], render: (s, c) => compositionLine('clientNode', c) },
  { name: 'profile composition', file: PROFILE, paths: ['sellerNode', 'clientNode'], render: (s, c) => `    composition: ${json(profileComposition(s, c))},` },
  { name: 'page testnet scope seller', file: PAGE, paths: ['sellerNode'], render: s => `  Seller Node paths: ${s}.` },
  { name: 'page testnet scope client', file: PAGE, paths: ['clientNode'], render: (s, c) => `  Client Node paths: ${c}.` },
  { name: 'page closing seller', file: PAGE, paths: ['sellerNode'], render: s => `seller Node paths: ${s};` },
  { name: 'page closing client', file: PAGE, paths: ['clientNode'], render: (s, c) => `client Node paths: ${c}.` },
];

const isPlain = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasKeys = (value, keys) => isPlain(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

/** Reads the check map beside this module and the approved chain identity from the register under `root`. Throws on a malformed map. */
export function readInputs(root = ROOT) {
  const map = readJson(join(HERE, 'tp1-path-checks.json'));
  const keys = Object.values(PATH_KEYS).flat();
  if (!hasKeys(map, keys)) throw new Error(`the check map must hold exactly ${keys.join(', ')}`);
  for (const key of keys) {
    const entries = map[key];
    if (!Array.isArray(entries) || entries.length === 0) throw new Error(`the check map's ${key} has no declaration`);
    for (const entry of entries) if (!hasKeys(entry, ['file', 'title']) || typeof entry.file !== 'string' || typeof entry.title !== 'string') throw new Error(`the check map's ${key} holds a malformed declaration`);
    if (new Set(entries.map(entry => json([entry.file, entry.title]))).size !== entries.length) throw new Error(`the check map's ${key} repeats a declaration`);
  }
  return { map, chainIdentity: readJson(join(root, REGISTER)).network.record.chainIdentity };
}

/** Reads the recorded results beside this module. */
export const readResults = () => readJson(join(HERE, 'tp1-gate-results.json'));

function checkTestnetRun(run, chainIdentity) {
  if (!hasKeys(run, ['chainIdentity', 'nodeVersion', 'nodeCommit', 'sends', 'reportSha256'])) return 'testnetRun must hold exactly chainIdentity, nodeVersion, nodeCommit, sends and reportSha256';
  if (run.chainIdentity !== chainIdentity) return 'testnetRun.chainIdentity is not the approved chain identity';
  if (typeof run.nodeVersion !== 'string' || run.nodeVersion.trim() === '') return 'testnetRun.nodeVersion is missing';
  if (!/^[0-9a-f]{40}$/.test(run.nodeCommit)) return 'testnetRun.nodeCommit is not 40 lowercase hex';
  if (!/^[0-9a-f]{64}$/.test(run.reportSha256)) return 'testnetRun.reportSha256 is not 64 lowercase hex';
  if (!Array.isArray(run.sends) || run.sends.length !== SEND_PATHS.length || new Set(run.sends.map(send => send?.path)).size !== SEND_PATHS.length) return 'testnetRun.sends must hold one listing-publication and one vet-create send';
  for (const send of run.sends) {
    if (!hasKeys(send, ['path', 'transactionHash', 'controlTransmissions', 'lateChangeTransmissions']) || !SEND_PATHS.includes(send.path)) return 'a testnetRun send is malformed';
    if (!/^[0-9a-f]{64}$/.test(send.transactionHash)) return `the ${send.path} transactionHash is not 64 lowercase hex`;
    if (send.controlTransmissions !== 1 || send.lateChangeTransmissions !== 0) return `the ${send.path} send must count one control transmission and no late-change transmission`;
  }
  return null;
}

function evidenceProblem(path, evidence, { map, chainIdentity }) {
  const keys = path === 'sellerNode' ? ['commit', 'rows', 'testnetRun'] : ['commit', 'rows'];
  if (!hasKeys(evidence, keys)) return `evidence must hold exactly ${keys.join(', ')}`;
  if (typeof evidence.commit !== 'string' || !/^[0-9a-f]{40}$/.test(evidence.commit)) return 'commit is not 40 lowercase hex';
  if (!Array.isArray(evidence.rows) || !evidence.rows.every(row => hasKeys(row, ['key', 'file', 'title', 'passed', 'sensitive']))) return 'rows must each hold exactly key, file, title, passed and sensitive';
  if (!evidence.rows.every(row => row.passed === true && row.sensitive === true)) return 'every row must be passed and sensitive';
  const recorded = evidence.rows.map(row => json([row.key, row.file, row.title]));
  const expected = PATH_KEYS[path].flatMap(key => map[key].map(entry => json([key, entry.file, entry.title])));
  if (new Set(recorded).size !== recorded.length || recorded.length !== expected.length || !expected.every(row => recorded.includes(row))) return 'rows must equal the check map declarations of the path exactly';
  return path === 'sellerNode' ? checkTestnetRun(evidence.testnetRun, chainIdentity) : null;
}

/** Throws an Error naming the path and the cause unless `evidence` is complete, valid evidence for `path` under `inputs`. */
export function validateEvidence(path, evidence, inputs = readInputs()) {
  const problem = evidenceProblem(path, evidence, inputs);
  if (problem !== null) throw new Error(`invalid ${path} evidence: ${problem}`);
}

/** Returns `{sellerNode, clientNode}`, each 'checked' (valid evidence recorded) or 'blocked' (none). Throws on a malformed record or invalid evidence. */
export function stateOf(results, inputs = readInputs()) {
  if (!hasKeys(results, Object.keys(PATH_KEYS))) throw new Error('the recorded results must hold exactly sellerNode and clientNode');
  const states = {};
  for (const path of Object.keys(PATH_KEYS)) {
    const entry = results[path];
    if (!isPlain(entry) || !Object.keys(entry).every(key => key === 'evidence')) throw new Error(`the recorded ${path} may hold only evidence`);
    if (entry.evidence !== undefined) validateEvidence(path, entry.evidence, inputs);
    states[path] = entry.evidence === undefined ? 'blocked' : 'checked';
  }
  return states;
}

/** Returns the wording `{seller, client}` the record selects. Throws as `stateOf` does. */
export function nodeWording(results, inputs = readInputs()) {
  const states = stateOf(results, inputs);
  const wording = path => (states[path] === 'checked' ? CHECKED[path] : BLOCKED);
  return { seller: wording('sellerNode'), client: wording('clientNode') };
}

/** Returns every place as `{name, file, paths, text}`, with the text the record selects. Throws as `stateOf` does. */
export function selectWording(results, inputs = readInputs()) {
  const { seller, client } = nodeWording(results, inputs);
  return PLACES.map(({ name, file, paths, render }) => ({ name, file, paths: [...paths], text: render(seller, client) }));
}

// The start offsets at which `text` stands as whole lines in `content`.
function lineMatches(content, text) {
  const found = [];
  for (let at = content.indexOf(text); at !== -1; at = content.indexOf(text, at + 1)) {
    const end = at + text.length;
    if ((at === 0 || content[at - 1] === '\n') && (end === content.length || content[end] === '\n')) found.push(at);
  }
  return found;
}

/**
 * Rewrites every place under `root` to the text `results` selects, or with `check` writes nothing. Every new text is
 * computed before any file is written. Returns the names of the places that differ(ed) from the selection. Throws, writing
 * nothing, on invalid evidence, an unreadable file, or a place whose text (in any variant) stands in its file other than once.
 */
export function writeWording({ root, results, check = false, inputs = readInputs(root) }) {
  const selected = selectWording(results, inputs);
  const contents = new Map(PLACE_FILES.map(file => [file, readFileSync(join(root, file), 'utf8')]));
  const edits = selected.map((place, index) => {
    const { render } = PLACES[index], content = contents.get(place.file);
    const variants = new Set([BLOCKED, SELLER_CHECKED].flatMap(s => [BLOCKED, CLIENT_CHECKED].map(c => render(s, c))));
    const matches = [...variants].flatMap(variant => lineMatches(content, variant).map(at => ({ at, variant })));
    if (matches.length !== 1) throw new Error(`${place.name}: found ${matches.length} times in ${place.file}; expected once`);
    return { ...place, ...matches[0] };
  });
  const changed = edits.filter(edit => edit.variant !== edit.text);
  if (check) return changed.map(edit => edit.name);
  for (const edit of [...changed].sort((a, b) => b.at - a.at)) {
    const content = contents.get(edit.file);
    contents.set(edit.file, content.slice(0, edit.at) + edit.text + content.slice(edit.at + edit.variant.length));
  }
  for (const file of new Set(changed.map(edit => edit.file))) writeFileSync(join(root, file), contents.get(file));
  return changed.map(edit => edit.name);
}

function runCommand(args) {
  if (!(args.length === 0 || (args.length === 1 && args[0] === '--check'))) {
    process.stderr.write('usage: node test/wire/tp1-wording.mjs [--check]\n');
    return 2;
  }
  const check = args.length === 1;
  let changed;
  try {
    changed = writeWording({ root: ROOT, results: readResults(), check });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  if (changed.length > 0) process.stdout.write(`${changed.join('\n')}\n`);
  else if (!check) process.stdout.write('no place changed\n');
  return check && changed.length > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(MODULE)) process.exitCode = runCommand(process.argv.slice(2));
