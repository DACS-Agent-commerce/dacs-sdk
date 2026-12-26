// A retained commitment stays in the artifact journal. Its close belongs to the
// exact signed CREATE, including after the next job reuses the account number.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { classifyDispatchHistory, createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { commitmentKey, commitmentWindow } from './commitment-window.mjs';
import { commitmentSweep } from './commitment-sweep.mjs';
import { closedCommitmentProof } from './never-signed-line.mjs';
import { isProvenOnChainFailure, isReleasedRow } from './wallet-lane-hold.mjs';
import { operationOf, replacementIdOf } from './retained-create-recovery.mjs';

const closers = new WeakMap();
const KIND = 'FinalityCommitmentRecord';
const invalid = () => { throw new Error('the retained commitment cannot be matched to its signed bytes'); };

export function trackCommitments({ session, claim, chain, stateLock, withheldReopen, approve, authenticate }, retryNow) {
  const { address: owner, transport, artifactJournal: journal } = session;
  const { pins, journal: source } = transport;
  const { network, chainIdentity } = pins;
  const lane = nativeWalletLaneKey(pins, owner);
  const history = createEffectHistoryReader(source);
  const requireOwnership = () => { if (!stateLock.held()) invalid(); };

  async function retained(key, row) {
    const { operationId } = operationOf(key, row.supersedes);
    const records = await history.readOperation({ operationId, lane });
    const signed = records.find((r) => r.state === 'signed');
    if (!signed) return null;
    const bytes = Buffer.from(signed.bytes, 'base64');
    if (bytes.toString('base64') !== signed.bytes || createHash('sha256').update(bytes).digest('hex') !== signed.artifactHash) invalid();
    const tx = JSON.parse(bytes.toString('utf8')), { hash, content } = tx;
    const { nonce } = content, create = content.data[1], { logicalAddress, artifactBinding } = create.metadata;
    if (key !== commitmentKey(content) || row.inputHash !== sha256Hex(canonicalize(row.input))
      || row.input.writer !== claim || row.input.logicalAddress !== logicalAddress || logicalAddress !== `dacs3:commit:${create.data.jobId}`
      || artifactBinding.writer !== claim || artifactBinding.jobId !== create.data.jobId || create.metadata.artifactKind !== KIND
      || content.from !== owner || content.network !== network || content.chainIdentity !== chainIdentity || !Number.isSafeInteger(nonce) || nonce < 1
      || create.programName !== logicalToStorageProgramName(logicalAddress) || create.storageAddress !== deriveStorageAddress(owner, create.programName, nonce, '')
      || !isDeepStrictEqual(create, row.transaction.content.data[1]) || !isDeepStrictEqual(create.data, row.input.artifact)
      || (row.hash !== undefined && row.hash !== hash) || (row.commitmentClose && row.commitmentClose.hash !== hash)) invalid();
    const sourceRows = await source.entries(), walletRows = await journal.entries();
    for (const [, value] of [...sourceRows, ...walletRows]) {
      if (value?.hash === hash && value.signedTransaction && !isDeepStrictEqual(value.signedTransaction, tx)) invalid();
    }
    const wallets = walletRows.filter(([name, value]) => name.startsWith('demo/wallet/') && value?.hash === hash);
    if (wallets.some(([, value]) => !['broadcast-started', 'broadcast-accepted'].includes(value.stage) || !isDeepStrictEqual(value.signedTransaction, tx))) return null;
    const { request, neverRuns } = await authenticate(row, tx, sourceRows, walletRows);
    const transfer = sourceRows.find(([name]) => name === `devnet/native-transfer/${hash}`)?.[1];
    const current = sourceRows.find(([name]) => name === lane)?.[1];
    const same = (value) => value?.hash === hash && isDeepStrictEqual(value.signedTransaction, tx);
    const observed = same(transfer) && transfer.stage === 'observed'
      && (current?.hash !== hash || (same(current) && current.stage === 'observed'));
    if (!observed && (wallets.some(([, value]) => value.included === true) || [transfer, current].some((value) => same(value) && value.stage === 'observed'))) return null;
    // The transport saves its consumed-number proof on the intent before updating the lane.
    const consumed = same(transfer) && isReleasedRow(transfer) && isProvenOnChainFailure(transfer)
      && transfer.failure.supersededByHash !== hash && (current?.hash !== hash || isDeepStrictEqual(current, transfer));
    if (!consumed && [transfer, current].some((value) => same(value) && isReleasedRow(value))) return null;
    return { scope: { operationId, lane, hash }, tx, request, wallets, transfer, current, neverRuns, observed, historyStatus: classifyDispatchHistory(records).status,
      numberUsedBy: consumed ? transfer.failure.supersededByHash : null };
  }

  // The proof is saved before retiring any reservation. Every step is repeatable.
  // Until the last save the original intent still fences nextCreateNonce.
  async function retire(key, row, { tx, request, wallets, transfer, current: laneRow }) {
    const { hash } = tx;
    const targets = [[`devnet/native-transfer/${hash}`, transfer], [lane, laneRow]];
    const read = async ([name, expected]) => {
      const current = await source.get(name);
      if (!isDeepStrictEqual(current ?? null, expected ?? null)) invalid();
      if (current?.hash !== hash) return;
      if (current.stage === 'observed' || isReleasedRow(current) || !isDeepStrictEqual(current.signedTransaction, tx)) invalid();
      return current;
    };
    for (const target of targets) await read(target);
    requireOwnership();
    await approve.releaseUnsent?.(request, 'never-executed');
    for (const target of targets) {
      const [name] = target;
      const current = await read(target);
      if (!current) continue;
      requireOwnership();
      await source.put(name, { stage: 'failed', commitmentClose: row.commitmentClose, expiredCommitment: current });
    }
    for (const [name, wallet] of wallets) {
      await journal.withWalletLock(name, async () => {
        if (!isDeepStrictEqual(await journal.get(name), wallet)) invalid();
        await journal.put(name, { stage: 'expired', commitmentClose: row.commitmentClose, expiredCommitment: wallet });
      });
    }
    if (!isDeepStrictEqual(row, await journal.get(key))) invalid();
    requireOwnership();
    const { input, inputHash, transaction, supersedes, commitmentClose, ...evidence } = row;
    await journal.put(key, { stage: 'expired', input, inputHash, transaction, ...(supersedes ? { supersedes } : {}), commitmentClose,
      expiredCommitment: { ...evidence, hash, signedTransaction: tx } });
  }

  const locked = (key, work) => transport.withWalletNonceLock({ owner, network, chainIdentity }, () => journal.withWalletLock(key, work));

  // Also called with the publication locks already held by an explicit resume.
  async function close(key, turn, snapshot) {
    requireOwnership();
    let row = await journal.get(key);
    turn?.check();
    if (snapshot && !isDeepStrictEqual(row, snapshot)) return;
    if (row?.input?.artifactKind !== KIND || (!turn && row.commitmentClose?.resolved) || ['verified', 'expired'].includes(row.stage)) return;
    if (!row.commitmentClose && commitmentWindow(journal, row.input.artifact).remaining() > 0) return;
    const kept = await retained(key, row);
    if (!kept) return;
    const { tx, scope } = kept;
    // Resume already owns the publication locks. The sweep takes them only
    // for a write, then authenticates the same intent and dispatch history.
    const recheck = (work, status) => {
      if (!turn) return work();
      turn.check();
      return locked(key, async () => {
        turn.check();
        requireOwnership();
        const again = isDeepStrictEqual(row, await journal.get(key)) ? await retained(key, row) : null;
        if (!isDeepStrictEqual(kept, again)) {
          // Another write of this wallet may have moved its lane row while this look waited. A proof that still stands makes the
          // look a failed one, which changes no decision. Without it the look ends here and confirms nothing.
          if (!status && (!again || again.observed || !(again.neverRuns || again.numberUsedBy))) return;
          invalid();
        }
        if (status && (await withheldReopen.eligibility(scope)).status !== status) invalid();
        turn.check();
        return work();
      });
    };
    if (row.commitmentClose?.proven && !turn) return;
    if (row.commitmentClose?.proven && !kept.observed && !kept.numberUsedBy) {
      const { closingBlock, nonce, head, needed, sent } = row.commitmentClose;
      const reference = tx.content.reference_block;
      if (nonce !== tx.content.nonce || !Number.isSafeInteger(reference) || reference < 0
        || !Number.isSafeInteger(closingBlock?.number) || closingBlock.number < reference || !/^[0-9a-f]{64}$/.test(closingBlock.hash)
        || kept.historyStatus === 'unavailable' || (kept.historyStatus === 'earlier-possible' && sent !== true)
        || !Number.isSafeInteger(needed) || needed !== closingBlock.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS + (sent ? 1 : 0)
        || !Number.isSafeInteger(head) || head < needed) invalid();
      return recheck(() => retire(key, row, kept));
    }
    const save = async (change) => {
      requireOwnership();
      const last = await journal.get(key);
      turn?.check();
      if (!isDeepStrictEqual(last, row)) invalid();
      row = { ...row, commitmentClose: { ...row.commitmentClose, ...change } };
      await journal.put(key, row);
      if (!isDeepStrictEqual(await journal.get(key), row)) invalid();
    };
    if (kept.observed || kept.neverRuns || kept.numberUsedBy) {
      const evidence = kept.observed ? { observed: true } : kept.numberUsedBy ? { numberUsedBy: kept.numberUsedBy } : { neverRuns: true };
      // Either proof of non-execution ends the order, also when the other one was saved. An inclusion never does.
      if (row.commitmentClose?.resolved && kept.observed !== (row.commitmentClose.observed === true)) return;
      if (!row.commitmentClose && (kept.observed || !turn)) return;
      return recheck(async () => {
        if (row.commitmentClose && !row.commitmentClose.resolved) await save({ resolved: true, ...evidence });
        if (!turn || kept.observed) return;
        const artifact = row.input.artifact;
        if (!row.supersedes && (await history.readOperation({ lane, ...operationOf(key, { hash: tx.hash }) })).length) return;
        if (!isDeepStrictEqual(row, await journal.get(key)) || commitmentWindow(journal, artifact).remaining() > 0) return;
        requireOwnership();
        turn.check();
        turn.end(row, conflictsWith(tx.hash));
      });
    }
    if (row.commitmentClose?.resolved) return;
    if (turn && !turn.read) return;
    const { status } = await withheldReopen.eligibility(scope);
    if (status !== 'never-transmitted' && status !== 'earlier-possible') return;
    if (!row.commitmentClose) {
      // A transport timeout can leave the request running under this lock.
      await recheck(() => source.withWalletLock(`devnet/commitment-send/${tx.hash}`, () => {
        if (commitmentWindow(journal, row.input.artifact).remaining() > 0) invalid();
        return save({ hash: tx.hash, nonce: tx.content.nonce, reason: 'waiting for closing block' });
      }), status);
    }
    if (!turn) return;

    // The durable mark fences every send throughout these unlocked reads.
    const sent = status === 'earlier-possible';
    const result = await turn.read(() => closedCommitmentProof({ chain, pins, address: owner, tx, sent,
      closingBlock: row.commitmentClose.closingBlock,
      save: (closingBlock, needed) => {
        turn.check();
        return recheck(async () => {
          await save(needed === undefined ? { closingBlock } : { closingBlock, needed, head: closingBlock.number, sent });
          turn.progress();
        }, status);
      } }, turn.signal));
    turn.check();
    const change = { sent, reason: result.reason ?? 'proof recorded', head: result.head ?? null, needed: result.needed ?? null, proven: result.proven === true };
    if (!Object.keys(change).some(field => row.commitmentClose[field] !== change[field])) return;
    await recheck(async () => {
      const advanced = result.head > (row.commitmentClose.head ?? -1);
      await save(change);
      if (advanced || result.proven) turn.progress();
      if (result.proven) { turn.check(); await retire(key, row, kept); }
    }, status);
  }

  const ended = new Map();
  // An inclusion or replacement can be saved separately from the artifact.
  // Check all cached decisions against one snapshot before taking any locks. A snapshot that can't be read withdraws them:
  // the review under lock confirms each one again.
  const included = new Set(), operations = new Set();
  let watched = false, unread = false;
  const conflictsWith = hash => { watched = true; return () => unread || included.has(hash) || operations.has(replacementIdOf(hash)); };
  async function entries() {
    included.clear();
    operations.clear();
    unread = false;
    if (watched) {
      try {
        for (const [key, record] of await source.entries()) {
          if (record?.stage === 'observed') included.add(record.hash);
          if (key.startsWith('eb/') && record?.lane === lane) operations.add(record.operationId);
        }
      } catch { unread = true; }
    }
    const rows = await journal.entries();
    for (const [key, row] of rows) if (key.startsWith('demo/wallet/') && row?.included) included.add(row.hash);
    return rows;
  }
  let unpaid;
  const sweep = commitmentSweep({ entries }, async (key, row, turn) => {
    requireOwnership();
    if (row.stage === 'verified') {
      await unpaid?.check({ key, row, artifacts: journal, chain, pins }, turn);
      return;
    }
    const artifact = row.input.artifact;
    if (!row.commitmentClose && commitmentWindow(journal, artifact).remaining() > 0) return;
    await close(key, turn, row);
    const after = await journal.get(key);
    if (after?.stage === 'expired' && after.commitmentClose?.proven) turn.end(after);
  }, ended, retryNow);
  closers.set(journal, { close, ended, sweep: async (reader, startup, stop) => {
    unpaid ??= reader;
    unpaid?.begin();
    await sweep(startup, stop);
    unpaid?.report();
  } });
}

export const markClosedCommitment = (journal, key) => closers.get(journal)?.close(key);
export const sweepCommitments = (journal, unpaid, startup = false, stop) => closers.get(journal)?.sweep(unpaid, startup, stop);
export const expiredAgreement = (journal, jobId) => closers.get(journal)?.ended.get(jobId);
