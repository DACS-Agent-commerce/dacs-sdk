// Proves that an open sign line, left by a process that is gone, was never signed. "No signature in the wallet's history" is not
// enough alone: the key signs before the history's first record is saved. The proof is therefore the line itself, which has no
// wallet-asked line (wallet-asks.mjs), together with the wallet's whole, checked dispatch history.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { signLineOfThisProcess } from './wallet-asks.mjs';

const HISTORY_ROOT = 'eb/';
const odd = (what) => new Error(`the dispatch history cannot be judged: ${what}`);

// The transaction content of a `signed` record, whose bytes must be the ones its artifact hash names.
function signedContent(record) {
  const bytes = Buffer.from(String(record.bytes), 'base64');
  if (bytes.toString('base64') !== record.bytes || createHash('sha256').update(bytes).digest('hex') !== record.artifactHash) throw odd('a signed record does not hold its own bytes');
  const { content } = JSON.parse(bytes.toString('utf8'));
  if (typeof content?.from !== 'string' || !Number.isSafeInteger(content.nonce)) throw odd('a signed record is no wallet transaction');
  return content;
}

// Whether the history holds a signature of `address` at `nonce`. Every record must be on `lane` and name its operation, and every
// artifact must have its signed bytes; anything else throws.
function numberSigned(rows, { lane, address, nonce }) {
  const unread = new Set(), read = new Set();
  let found = false;
  for (const [key, record] of rows) {
    if (!key.startsWith(HISTORY_ROOT)) continue;
    if (record?.lane !== lane) throw odd('a record is on another lane');
    if (typeof record.operationId !== 'string' || record.operationId === '') throw odd('a record names no operation');
    if (record.state !== 'signed') { unread.add(record.artifactHash); continue; }
    const content = signedContent(record);
    read.add(record.artifactHash);
    found ||= content.from === address && content.nonce === nonce;
  }
  for (const artifactHash of unread) if (!read.has(artifactHash)) throw odd('an artifact has no signed record');
  return found;
}

/**
 * Returns `prove(line, ledgerPath)` for the wallet `address` of a finalized session: `journal` and `pins` are its transport's durable
 * journal and chain, and `stateLock` the seller state lock its data directory is run under. `prove` resolves null when the open sign
 * line `line` (a parsePolicyLedger row of the ledger at `ledgerPath`) was never signed, else why that is not proven:
 * - `writer-running`: this process wrote the line;
 * - `seller-lock-not-held`: this process does not hold the lock of the directory the ledger is in, so another writer may be alive;
 * - `operation-unnamed`: the line names no operation, so its wallet did not promise a wallet-asked line;
 * - `wallet-asked`: the key may have signed;
 * - `signature-recorded`: the history holds a signature under the line's operation or at its wallet number;
 * - `history-unreadable`: the history could not be read whole, or holds a record that cannot be judged.
 * It reads only, uses no clock and never rejects.
 */
export function createNeverSignedProof({ journal, pins, address, stateLock }) {
  const lane = nativeWalletLaneKey(pins, address);
  const lockCovers = (ledgerPath) => {
    try { return stateLock.held() === true && dirname(realpathSync(ledgerPath)) === dirname(stateLock.path); } catch { return false; }
  };
  return async (line, ledgerPath) => {
    if (signLineOfThisProcess(line.reservationId)) return 'writer-running';
    if (!lockCovers(ledgerPath)) return 'seller-lock-not-held';
    if (line.operationId === null || line.request.content.wallet !== address) return 'operation-unnamed';
    if (line.walletAsked) return 'wallet-asked';
    let signed;
    try {
      // One read of the journal, so the operation and the numbers are judged on the same rows.
      const rows = await journal.entries();
      const records = await createEffectHistoryReader({ entries: async () => rows }).readOperation({ lane, operationId: line.operationId });
      signed = numberSigned(rows, { lane, address, nonce: line.request.content.nonce }) || records.length > 0;
    } catch { return 'history-unreadable'; }
    if (signed) return 'signature-recorded';
    return lockCovers(ledgerPath) ? null : 'seller-lock-not-held';
  };
}
