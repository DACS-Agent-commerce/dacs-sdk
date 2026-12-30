// The seller checks what its wallet signed for an operation, an account number or a wallet from the rows of the
// wallet's dispatch history. Every record must match its key and name its operation, and every artifact must have its signed bytes, which
// hash to its name and hold a wallet transaction. Anything missing, extra or unreadable is "not known", which keeps the caller's hold.
// The history alone never shows that nothing was signed: the key signs before the history's first record is saved. "Unsigned" therefore
// also needs the caller's second record, which must say that the wallet was never asked.
import { sha256Hex } from '@kynesyslabs/dacs';
import { createEffectHistoryReader } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { BARE_HASH_DOMAIN, sameSignatureDomain, signatureDomainFromSavedRecord } from '../dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../dacs/transaction-signature.mjs';
import { indexKeptSignatureDomains, savedSignatureDomainEntries } from './artifact-projection-check.mjs';

const HISTORY_ROOT = 'eb/', WALLET_LANES = 'devnet/native-wallet/';
const MESSAGE_KEYS = ['operationId', 'lane', 'kind', 'paidWrite', 'pinVersion', 'artifactHash', 'bytes', 'passId', 'state'];
const MESSAGE_RELEASE_STATES = new Set(['signed-held', 'dispatch-started', 'dispatch-withheld']);
const MESSAGE_LANE_PATTERN = /^wallet-message:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hasMessageKeys = (record) => record !== null && typeof record === 'object' && !Array.isArray(record)
  && Object.keys(record).length === MESSAGE_KEYS.length && MESSAGE_KEYS.every((key) => Object.hasOwn(record, key));

/** Whether a signed dispatch-history record has the exact shape of a general wallet message signature, made under any pin version. */
export function isWalletMessage(record, bytes) {
  return record?.kind === 'signature' && record.paidWrite === false && record.passId === 'p1'
    && typeof record.pinVersion === 'string' && record.pinVersion !== '' && record.operationId === record.lane
    && MESSAGE_LANE_PATTERN.test(record.lane) && hasMessageKeys(record)
    && /^(?:0x)?[0-9a-f]{128}$/.test(bytes.toString('utf8'));
}

// The lane of one general signature: its signed record, and what the wallet's boundary saved of its release under the same pass. Neither
// can hide a transaction, because the signed bytes are a bare signature and the other records name the same artifact.
function checkMessageLane(records) {
  const signed = records.filter((record) => record.state === 'signed');
  if (signed.length !== 1) throw odd('a record is on a non-wallet lane');
  const [message] = signed, bytes = Buffer.from(String(message.bytes), 'base64');
  if (bytes.toString('base64') !== message.bytes || sha256Hex(bytes) !== message.artifactHash || !isWalletMessage(message, bytes)) {
    throw odd('a record is on a non-wallet lane');
  }
  const release = MESSAGE_KEYS.filter((key) => key !== 'bytes' && key !== 'state');
  for (const { cause, ...record } of records) {
    if (record.state === 'signed') continue;
    if (!MESSAGE_RELEASE_STATES.has(record.state) || (cause !== undefined && typeof cause !== 'string')
      || Object.keys(record).length !== release.length + 1 || release.some((key) => record[key] !== message[key])) throw odd('a record is on a non-wallet lane');
  }
}
const ADDRESS = /^0x[0-9a-f]{64}$/;
export const UNSIGNED = 'unsigned', SIGNED = 'signed', NOT_KNOWN = 'not known';
/** The reason of a whole history without a signature, while no second record says that the wallet was never asked. */
export const WALLET_MAY_BE_ASKED = 'no signature is recorded, and no second record says that the wallet was never asked';
const UNREADABLE = 'the dispatch history cannot be read';

/** The error of a history that cannot be judged; `gap` is the short reason. */
export const odd = (gap) => Object.assign(new Error(`the dispatch history cannot be judged: ${gap}`), { gap });

// The hashes of the transactions a publication's row replaced.
const replacedBy = (row) => [row?.supersedes?.hash, ...(Array.isArray(row?.supersedes?.earlier) ? row.supersedes.earlier : [])];

function intentDomainOf(row) {
  const entries = savedSignatureDomainEntries(row);
  if (entries.length === 0) return undefined;
  let domain, hash;
  for (const entry of entries) {
    if (entry.hash !== undefined) {
      if (hash !== undefined && hash !== entry.hash) return null;
      hash = entry.hash;
    }
    let parsed;
    try { parsed = signatureDomainFromSavedRecord(entry.signatureDomain); } catch { return null; }
    if (domain === undefined) domain = parsed;
    else if (!sameSignatureDomain(domain, parsed)) return null;
  }
  return { hash, signatureDomain: entries[0].signatureDomain, supersedes: row.supersedes };
}

// A replacement overwrites the original intent. Its key still names the first operation and supersedes names every replaced transaction.
function historyDomains(rows) {
  const saved = rows.filter(([key]) => !key.startsWith(HISTORY_ROOT)), byOperation = new Map();
  const remember = (id, row) => byOperation.set(id, byOperation.has(id) ? null : row);
  for (const [key, row] of saved) {
    if (!key.startsWith('demo/artifact/')) continue;
    const intent = intentDomainOf(row);
    if (intent === undefined) continue;
    remember(key, intent);
    for (const lost of replacedBy(row)) if (typeof lost === 'string' && /^[0-9a-f]{64}$/.test(lost)) remember(`demo/replacement/${lost}`, intent);
  }
  return { byHash: indexKeptSignatureDomains(saved, []), byOperation };
}

// Check every signed record before selecting transactions by operation, number or wallet.
function signedTransaction(record, domains) {
  const bytes = Buffer.from(String(record.bytes), 'base64');
  if (bytes.toString('base64') !== record.bytes || sha256Hex(bytes) !== record.artifactHash) throw odd('a signed record does not hold its own bytes');
  let transaction = null;
  try { transaction = JSON.parse(bytes.toString('utf8')); } catch { /* refused below */ }
  const { hash, content, signature } = transaction ?? {};
  if (typeof content?.from !== 'string' || !Number.isSafeInteger(content.nonce)) throw odd('a signed record is no wallet transaction');
  if (!ADDRESS.test(content.from) || content.from !== content.from_ed25519_address) throw odd('a signed record has no matching wallet address');
  if (hash !== sha256Hex(JSON.stringify(content))) throw odd('a transaction hash does not match its content');
  if (signature?.type !== 'ed25519' || typeof signature.data !== 'string') throw odd('a transaction has no readable Ed25519 signature');
  const kept = domains.byHash.get(hash), intent = domains.byOperation.get(record.operationId);
  if (kept === null) throw odd('a saved signature domain is unreadable or disputed');
  if (intent === null) throw odd('the operation has conflicting intents');
  if (intent?.hash !== undefined && intent.hash !== hash && !replacedBy(intent).includes(hash)) throw odd('the intent names another transaction');
  const named = intent && signatureDomainFromSavedRecord(intent.signatureDomain);
  // A replacement may have been signed after activation. Its domain names the new hash only.
  const replaced = intent?.hash !== hash && replacedBy(intent).includes(hash);
  if (kept && named && !replaced && !sameSignatureDomain(kept, named)) throw odd('the saved signature domains disagree');
  const verifies = (domain) => verifyTransactionSignature({ address: content.from, hash, signature: signature.data, domain });
  // A domain saved with the hash must verify. Without it, a bare signature needs no intent, a chain signature needs its own.
  const verified = kept ? verifies(kept) : verifies(BARE_HASH_DOMAIN) || (named && verifies(named));
  if (!verified) throw odd('a wallet signature cannot be verified');
  return transaction;
}

/** The verified transaction content of a signed record in the wallet's journal rows. */
export const signedContent = (record, rows = []) => signedTransaction(record, historyDomains(rows)).content;

export function signedHistoryReader(rows) {
  const domains = historyDomains(rows);
  return record => signedTransaction(record, domains);
}

const namesOperation = ({ operationId }) => typeof operationId === 'string' && operationId !== '';

// The signed transactions of `records` by their artifact hash. Throws `odd` for a gap in them.
function signedIn(records, domains) {
  const unread = new Set(), read = new Map();
  for (const record of records) {
    if (!namesOperation(record)) throw odd('a record names no operation');
    if (record.state === 'signed') read.set(record.artifactHash, signedTransaction(record, domains));
    else unread.add(record.artifactHash);
  }
  for (const artifactHash of unread) if (!read.has(artifactHash)) throw odd('an artifact has no signed record');
  return read;
}

// The records of every lane among the `history` rows. Each key must name its lane, and the client's reader checks each record against its key.
async function lanesOf(history) {
  const lanes = new Map();
  for (const row of history) {
    const end = row[0].indexOf('/', HISTORY_ROOT.length), encoded = end < 0 ? '' : row[0].slice(HISTORY_ROOT.length, end), lane = decodeURIComponent(encoded);
    if (lane === '' || encodeURIComponent(lane) !== encoded) throw odd('a record key names no lane');
    if (!lanes.has(lane)) lanes.set(lane, []);
    lanes.get(lane).push(row);
  }
  for (const [lane, rows] of lanes) {
    await createEffectHistoryReader({ entries: async () => rows }).readOperation({ lane, operationId: lane });
    lanes.set(lane, rows.map(([, record]) => record));
  }
  return lanes;
}

// The one transaction the operation signed for `address`, in a list; none when the whole lane holds no record of it.
async function ofOperation(lanes, { lane, address, operationId, domains }) {
  const records = lanes.get(lane) ?? [];
  signedIn(records, domains);
  for (const [other, kept] of lanes) {
    if (other === lane) continue;
    if (kept.some((record) => record.operationId === operationId)) throw odd('a record of the operation is on another lane');
    if (!other.startsWith(WALLET_LANES)) checkMessageLane(kept);
    else signedIn(kept, domains);
  }
  const own = [...signedIn(records.filter((record) => record.operationId === operationId), domains).values()];
  if (own.length > 1) throw odd('the operation signed two transactions');
  if (own.some(({ content }) => content.from !== address)) throw odd('the operation signed no transaction of this wallet');
  return own;
}

// Every transaction of `address` at `nonce`. The whole history must be on `lane`, but for the lanes of signed messages.
async function atNumber(lanes, { lane, address, nonce, domains }) {
  for (const [other, records] of lanes) if (other !== lane) checkMessageLane(records);
  return [...signedIn(lanes.get(lane) ?? [], domains).values()].filter(({ content }) => content.from === address && content.nonce === nonce);
}

// Every transaction of `address` on any wallet lane; the lanes of signed messages hold no transaction.
async function ofWallet(lanes, { address, domains }) {
  const found = [];
  for (const [lane, records] of lanes) {
    if (lane.startsWith(WALLET_LANES)) found.push(...signedIn(records, domains).values());
    else checkMessageLane(records);
  }
  return found.filter(({ content }) => content.from === address);
}

/**
 * Judges what the wallet `address` signed, from `rows`: the `[key, record]` rows of its journal, or a function that reads them. The question
 * is `operationId` on `lane` (one transaction at most), else the account number `nonce` on `lane`, else the whole wallet. `neverAsked: true`
 * says that the caller's second record is whole and shows that the wallet was never asked for it. Resolves one of
 * - `{ verdict: 'unsigned' }`: the history is whole, holds no signature of it, and `neverAsked`;
 * - `{ verdict: 'signed', transactions }`: the history is whole; each transaction is `{ hash, content }`;
 * - `{ verdict: 'not known', reason, cause }`: everything else, WALLET_MAY_BE_ASKED for a whole history without `neverAsked`.
 * Never rejects and writes nothing.
 */
export async function judgeSigned(rows, { lane, address, operationId, nonce, neverAsked = false }) {
  let found;
  try {
    const entries = typeof rows === 'function' ? await rows() : rows;
    const history = entries.filter(([key]) => key.startsWith(HISTORY_ROOT));
    const search = operationId !== undefined ? ofOperation : nonce !== undefined ? atNumber : ofWallet;
    found = await search(await lanesOf(history), { lane, address, operationId, nonce, domains: historyDomains(entries) });
  } catch (cause) { return { verdict: NOT_KNOWN, reason: cause?.gap ?? UNREADABLE, cause }; }
  if (found.length > 0) return { verdict: SIGNED, transactions: found.map(({ hash, content }) => ({ hash, content })) };
  return neverAsked === true ? { verdict: UNSIGNED } : { verdict: NOT_KNOWN, reason: WALLET_MAY_BE_ASKED, cause: undefined };
}
