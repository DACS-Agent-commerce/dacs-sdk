import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPrivateChain, loadRigProfile } from '@kynesyslabs/dacs/rig';
import { TP1_REFUSED_CHAIN_IDENTITIES, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from '@kynesyslabs/dacs/wire';
import { PAGE_NETWORK, PAGE_NETWORK_FORMAT, validatePageNetwork } from '../packages/dacs-client/src/public/ingress/network.mjs';

const DEFAULT_PAGE_DIR = fileURLToPath(new URL('../packages/dacs-client/src', import.meta.url));
const MAX_RECORD_BYTES = 65536;
const HEX64 = /^[0-9a-f]{64}$/;
const RECORD_ASSIGN = /^export const PAGE_NETWORK = validatePageNetwork\(([\s\S]*?)\);\s*$/gm;
const PUBLIC_EXPR = "{\n  format: PAGE_NETWORK_FORMAT, name: 'demos-testnet', chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, profileHash: 'public', nodeEndpoint: null,\n}";
const RECORD_REL = 'public/ingress/network.mjs';
const PAGE_FILES = ['public/ingress/check.mjs', 'public/portal-intent/intent.mjs', 'util/deep-freeze.mjs', 'util/clock-skew.mjs'];

function assertOwnPageChain(chainIdentity, chainId) {
  if (typeof chainIdentity !== 'string' || !HEX64.test(chainIdentity) || chainIdentity === PAGE_NETWORK.chainIdentity
    || TP1_REFUSED_CHAIN_IDENTITIES.includes(chainIdentity) || TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES.includes(chainIdentity)) {
    throw new Error('own_page_chain_refused');
  }
  try { assertPrivateChain(chainIdentity, chainId); } catch { throw new Error('own_page_chain_refused'); }
}
const recordJson = r => JSON.stringify({ chainIdentity: r.chainIdentity, format: r.format, name: r.name, nodeEndpoint: r.nodeEndpoint, profileHash: r.profileHash });
const sameRecord = (a, b) => a.format === b.format && a.name === b.name && a.chainIdentity === b.chainIdentity && a.profileHash === b.profileHash && a.nodeEndpoint === b.nodeEndpoint;
function expectedForRig(rig, nodeEndpoint) {
  if (!rig || typeof rig.hash !== 'string' || !HEX64.test(rig.hash) || !Array.isArray(rig.rpcOrigins) || rig.rpcOrigins.length === 0) throw new Error('own_page_rig_invalid');
  assertOwnPageChain(rig.chain?.genesisHash, rig.chain?.chainId);
  const endpoint = nodeEndpoint ?? `${rig.rpcOrigins[0]}/`;
  if (!rig.rpcOrigins.some(origin => endpoint === `${origin}/`)) throw new Error('own_page_endpoint_invalid');
  const record = validatePageNetwork({ format: PAGE_NETWORK_FORMAT, name: 'demos-testnet', chainIdentity: rig.chain.genesisHash, profileHash: rig.hash, nodeEndpoint: endpoint });
  if (!record) throw new Error('own_page_record_invalid');
  return record;
}
function renderNetworkSource(template, record) {
  if ([...template.matchAll(RECORD_ASSIGN)].length !== 1) throw new Error('own_page_template_invalid');
  return template.replace(RECORD_ASSIGN, () => `export const PAGE_NETWORK = validatePageNetwork(${recordJson(record)});\n`);
}
function readBoundedBytes(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { throw new Error(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'own_page_missing' : 'own_page_unreadable'); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RECORD_BYTES) throw new Error('own_page_unreadable');
    const buf = Buffer.alloc(stat.size + 1);
    if (readSync(fd, buf) !== stat.size) throw new Error('own_page_unreadable');
    return buf.subarray(0, stat.size);
  } catch { throw new Error('own_page_unreadable'); }
  finally { try { closeSync(fd); } catch { /* ignore */ } }
}
const readBoundedRegularFile = path => new TextDecoder('utf-8', { fatal: true }).decode(readBoundedBytes(path));
export function readPageNetworkFromSource(source) {
  if (typeof source !== 'string') return null;
  const matches = [...source.matchAll(RECORD_ASSIGN)];
  if (matches.length !== 1) return null;
  const expr = matches[0][1].trim();
  if (expr === PUBLIC_EXPR) return PAGE_NETWORK;
  if (!expr.startsWith('{') || !expr.endsWith('}')) return null;
  try {
    const validated = validatePageNetwork(JSON.parse(expr));
    return validated && recordJson(validated) === expr ? validated : null;
  } catch { return null; }
}
export async function checkPackedPageNetwork(files, readEntry) {
  const publicTemplate = readBoundedRegularFile(join(DEFAULT_PAGE_DIR, RECORD_REL));
  const found = [];
  for (const file of files) {
    let text;
    try { text = String(await readEntry(file)); } catch { throw new Error(`page_network_unreadable: ${file}`); }
    if (text.includes(PAGE_NETWORK_FORMAT)) found.push({ file, text });
  }
  if (found.length !== 1) throw new Error(`page_network_count: expected 1, found ${found.length}`);
  if (found[0].text === publicTemplate) return PAGE_NETWORK;
  const record = readPageNetworkFromSource(found[0].text);
  throw new Error(`${record && !sameRecord(record, PAGE_NETWORK) ? 'page_network_not_public' : 'page_network_invalid'}: ${found[0].file}`);
}
export async function writeOwnPageFolder({ file, outDir, nodeEndpoint, loadProfile = loadRigProfile, pageSourceDir = DEFAULT_PAGE_DIR }) {
  if (typeof outDir !== 'string' || outDir.length === 0) throw new Error('own_page_out_invalid');
  const record = expectedForRig(loadProfile(file), nodeEndpoint);
  const target = resolve(outDir);
  try { await lstat(target); throw new Error('own_page_exists'); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  const rendered = renderNetworkSource(await readFile(join(pageSourceDir, RECORD_REL), 'utf8'), record);
  const staging = await mkdtemp(join(dirname(target), '.own-page-tmp-'));
  try {
    for (const dir of ['public/ingress', 'public/portal-intent', 'util']) await mkdir(join(staging, dir), { recursive: true, mode: 0o700 });
    await writeFile(join(staging, RECORD_REL), rendered, { mode: 0o644 });
    for (const rel of PAGE_FILES) await writeFile(join(staging, rel), await readFile(join(pageSourceDir, rel)), { mode: 0o644 });
    await rename(staging, target);
    return record;
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
}
export function assertPageFolderMatchesRig({ pageDir, rig, nodeEndpoint }) {
  if (typeof pageDir !== 'string' || pageDir.length === 0) throw new Error('own_page_missing');
  const expected = expectedForRig(rig, nodeEndpoint);
  const dir = resolve(pageDir);
  const expectedText = renderNetworkSource(readBoundedRegularFile(join(DEFAULT_PAGE_DIR, RECORD_REL)), expected);
  const actualText = readBoundedRegularFile(join(dir, RECORD_REL));
  if (actualText !== expectedText) {
    const record = readPageNetworkFromSource(actualText);
    throw new Error(record && !sameRecord(record, expected) ? 'own_page_mismatch' : 'own_page_record_invalid');
  }
  for (const rel of PAGE_FILES) {
    if (!readBoundedBytes(join(dir, rel)).equals(readBoundedBytes(join(DEFAULT_PAGE_DIR, rel)))) throw new Error('own_page_mismatch');
  }
  return expected;
}
