// Unshipped test helper: an order's commitment the node refused, which can never run and whose account number is still unused, so its one
// replacement is due at that number. The anchor runs over the isolated wallet of anchor-isolated-fixture.mjs, which signs a write exactly as it is asked to.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as core from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { anchorFixture, recordCommitmentApprovals, signSdkCreate } from './anchor-isolated-fixture.mjs';
import { seller } from './protocol-fixture.mjs';
import { countTries, provableEnds } from './transport-tries.mjs';
import { nativePaymentContent, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { rc35IncludedStatus } from '../../../../test/helpers/rc35-node-answer.mjs';

export const JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW', START = 1800000000000, HOUR_MS = 3_600_000;
const ADDRESS = core.finalityCommitmentAddress(JOB);

/** The CREATE of `request` signed by the seller: the same request gives the same bytes. */
export function signedOf(request, referenceBlock) {
  const signed = structuredClone(request.transaction);
  if (referenceBlock !== undefined) signed.content.reference_block = referenceBlock;
  signed.hash = core.sha256Hex(JSON.stringify(signed.content));
  signed.signature = { type: 'ed25519', data: `0x${seller.signBytes(Buffer.from(signed.hash)).toString('hex')}` };
  return signed;
}

/** The dispatch history's row that says `operationId` signed `signed`, as [key, record]. */
export function signedRow({ source, owner }, operationId, signed) {
  const lane = nativeWalletLaneKey(source.pins, owner), bytes = Buffer.from(JSON.stringify(signed)), artifactHash = core.sha256Hex(bytes);
  return [`eb/${encodeURIComponent(lane)}/${artifactHash}/TEST-pass/signed`, { lane, artifactHash, passId: 'TEST-pass', state: 'signed', operationId, bytes: bytes.toString('base64') }];
}

/** Opens the two durable wallet journals in `directory`; `mode` is 'create' the first time and 'open' after that. */
export async function durableJournals(directory, mode) {
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const [journal, sourceJournal] = ['artifacts', 'wallet'].map((name) => openDurableWalletJournal({ path: join(directory, `${name}.sqlite`), mode }));
  return { journals: { journal: { ...journal }, sourceJournal: { ...sourceJournal } }, close() { journal.close(); sourceJournal.close(); } };
}

// A list of signed writes, kept in `file` too when there is one, so another process finds it.
function writesIn(file) {
  const writes = file && existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  return { writes, add(signed) { writes.push(signed); if (file) appendFileSync(file, `${JSON.stringify(signed)}\n`); } };
}

/**
 * The world `w` of the replacement. `w.publish()` publishes the commitment stamped with the clock's time over a newly opened anchor, as a
 * started seller does; `w.clock.time` is that clock. `w.asked` are the replacement writes the operator was asked for, `w.keyed` the ones
 * the key signed, `w.chain` the ones that were sent. `w.cut(point)` ends the process at that point of the next request, by `stop`, which
 * throws by default. `w.row()` is the order's saved row as [key, row]. `lost: false` leaves the first commitment unmade. `journals`
 * replaces the memory journals; `recorded` signs with the SDK's edits and keeps the approvals; with `directory`, what was signed and sent is kept there, and a world whose `journals` already hold the
 * refused commitment goes on from it. `policy` opens the anchor as a seller in policy mode does, whose ledger and not the saved row says that
 * the key was asked: a row left by a stop at the key then has no request mark and is asked for again. `vetMode` 'counterparty' opens it as the
 * two-sided seller does, which marks its request; an ordinary seller, the default, does not.
 */
export async function replacementWorld({ lost = true, journals = {}, time = START, directory = null, recorded = false, policy = false, vetMode, stop = (point) => { throw new Error(`TEST the process ended: ${point}`); } } = {}) {
  const clock = { time }, w = await anchorFixture({ signRpc: async () => 'TEST rpc authentication', now: () => clock.time, vetMode, ...journals });
  const { writes: keyed, add: addKeyed } = writesIn(directory && join(directory, 'keyed.jsonl')), { writes: chain, add: addSent } = writesIn(directory && join(directory, 'chain.jsonl'));
  const row = async () => (await w.journal.entries()).find(([, value]) => value?.input?.logicalAddress === ADDRESS);
  const kept = (await row())?.[1], keptHash = kept?.supersedes?.hash ?? kept?.hash ?? (await w.journal.get('demo/wallet/lane'))?.hash;
  const refused = new Set(keptHash ? [keptHash] : []);
  let cut = null;
  const ends = (point) => { if (cut === point) { cut = null; stop(point); } };
  w.source.observeBinding = async () => {};
  w.source.binding = async ({ hash }) => {
    if (recorded && keyed.some(tx => tx.hash === hash) && !chain.some(tx => tx.hash === hash)) {
      throw Object.assign(new Error('TEST no transport record'), { code: 'not_issued' });
    }
    return { disposition: refused.has(hash) ? 'pending' : 'included' };
  };
  w.source.recoverStorageWrite = async () => { throw new Error('TEST nothing is sent again here'); };
  countTries(w.source);
  // Track account numbers explicitly named by `use(nonce)`, placed in a confirmed block of the right window.
  const namedNonces = new Map();
  let caseProofRead = w.controls.proofRead;
  const usedTx = (nonce) => {
    const info = namedNonces.get(nonce);
    if (!info) return null;
    const content = nativePaymentContent({ from: w.owner, to: `0x${'d'.repeat(64)}`, amount: '1', nonce, timestamp: START - HOUR_MS });
    return nodeTransactionAnswer({ hash: info.hash, content, signature: { type: 'ed25519', data: `0x${'0'.repeat(128)}` } }, { blockNumber: info.blockNumber });
  };
  const usedTxByHash = (hash) => {
    for (const nonce of namedNonces.keys()) {
      const tx = usedTx(nonce);
      if (tx?.hash === hash) return tx;
    }
    return null;
  };
  const blockHash = (number) => String(number).padStart(64, 'b');
  // Installed inside provableEnds(w) via controls.proofRead so a case's own proofRead always runs first and wins.
  Object.defineProperty(w.controls, 'proofRead', {
    configurable: true,
    enumerable: true,
    get: () => async (message, data) => {
      const told = await caseProofRead?.(message, data);
      if (told !== undefined) return told;
      if (message === 'getTransactionHistory' && data?.address === w.owner) {
        const start = data?.start ?? 0, limit = data?.limit ?? 10;
        const rows = [...namedNonces.keys()].map(usedTx).filter(Boolean);
        return { result: 200, response: rows.slice(start, start + limit), require_reply: false, extra: null };
      }
      const other = data?.hash ? usedTxByHash(data.hash) : null;
      if (other && message === 'getTransactionStatus') {
        const head = namedNonces.get(other.content.nonce)?.head ?? 28;
        return rc35IncludedStatus(other.blockNumber, head);
      }
      if (other && message === 'getTxByHash') return { result: 200, response: other, require_reply: false, extra: '' };
      if (message === 'getBlockByNumber' && data?.blockNumber > 0) {
        const ordered_transactions = [...namedNonces.values()].filter((info) => info.blockNumber === data.blockNumber).map((info) => info.hash);
        if (ordered_transactions.length > 0) {
          return { result: 200, response: { number: data.blockNumber, status: 'confirmed', hash: blockHash(data.blockNumber), content: { previousHash: blockHash(data.blockNumber - 1), ordered_transactions } }, require_reply: false, extra: null };
        }
      }
      return undefined;
    },
    set: (fn) => { caseProofRead = fn; },
  });
  const { use: baseUse, over } = provableEnds(w);
  const use = (nonce, { blockNumber = 28, head = Math.max(28, blockNumber), named = true } = {}) => {
    baseUse(nonce);
    if (named) namedNonces.set(nonce, { hash: w.controls.usedBy.get(nonce), blockNumber, head });
    else namedNonces.delete(nonce);
  };
  w.controls.reader.read = async () => {
    const sent = chain.at(-1);
    return { status: 'present', artifact: sent.content.data[1].data, receipt: { contentHash: core.contentHash(sent.content.data[1].data), transactionRef: { value: sent.hash } }, demosEvidence: {} };
  };
  w.controls.reader.verifyReceipt = async () => 'valid';
  const { put } = w.journal;
  w.journal.put = async (key, value) => {
    const saves = value?.supersedes && value.stage === 'intent';
    if (saves) ends('before the save');
    await put(key, value);
    if (saves) ends('after the save');
  };
  w.controls.approval = async () => { ends('while the operator is asked'); };
  if (recorded) recordCommitmentApprovals(w);
  if (policy) w.controls.reconcileApprovals = async () => ({ released: [], held: [] });
  if (recorded && directory) {
    // The decisions of every process over this directory, as the seller's approval ledger keeps them.
    const { writes: decisions, add } = writesIn(join(directory, 'approvals.jsonl')), { approval, approvedCreateRequests } = w.controls;
    w.controls.approval = async (input) => { await approval(input); add((await approvedCreateRequests()).at(-1)); };
    w.controls.approvedCreateRequests = async () => structuredClone(decisions);
  }
  const keep = async (signed, stage) => {
    await w.journal.put('demo/wallet/lane', { stage, hash: signed.hash, signedTransaction: signed });
    await w.sourceJournal.put(`source/${signed.hash}`, { stage: 'signed', hash: signed.hash, signedTransaction: signed });
  };
  w.controls.request = async (request) => {
    ends('when the key is asked');
    const first = lost && refused.size === 0;
    const signed = recorded ? await signSdkCreate(request.transaction, { referenceBlock: first ? 1 : 28 }) : signedOf(request, first ? 1 : undefined);
    if (lost && refused.size === 0) {
      refused.add(signed.hash);
      await keep(signed, 'broadcast-started');
      return { success: false, error: { code: 'broadcast_rejected' } };
    }
    addKeyed(signed);
    ends('after the signature');
    await w.sourceJournal.put(...signedRow(w, `demo/replacement/${[...refused][0]}`, signed));
    ends('after the signature is recorded');
    await keep(signed, 'broadcast-accepted');
    addSent(signed);
    w.controls.nonce = signed.content.nonce;
    return { success: true, data: { hash: signed.hash } };
  };
  const publish = async () => w.open().publish({ logicalAddress: ADDRESS, artifact: await w.artifact(JOB), artifactKind: 'FinalityCommitmentRecord', authorize: async () => true });
  if (lost && refused.size === 0) {
    clock.time = time - HOUR_MS;
    await publish();
    clock.time = time;
  }
  if (lost) await over();
  w.captured.length = 0;
  // The replacement starts at the head of the original proof. Its last block is 39 and its proof runs through 55.
  // A directory's chain goes on from the first process, which starts at START.
  if (recorded) w.controls.proofRead = message => message === 'getLastBlockNumber' && clock.time >= (directory ? START : time) + HOUR_MS
    ? { result: 200, response: 55, require_reply: false, extra: null } : undefined;
  if (chain.length) w.controls.nonce = chain.at(-1).content.nonce;
  return { ...w, clock, use, keyed, chain, row, publish, lostHash: [...refused][0], get asked() { return w.captured; }, cut: (point) => { cut = point; } };
}

/** What one account number was given: the different content bytes of `writes` at each number, as `{ [nonce]: count }`. */
export function contentsPerNumber(writes) {
  const found = {};
  for (const { content, transaction } of writes) {
    const write = content ?? transaction.content;
    (found[write.nonce] ??= new Set()).add(JSON.stringify(write));
  }
  return Object.fromEntries(Object.entries(found).map(([nonce, contents]) => [nonce, contents.size]));
}
