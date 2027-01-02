import { canReplaceClosingBuild } from './closing-build.mjs';
// A retained commitment stays in the artifact journal. Its close belongs to the
// exact signed CREATE, including after the next job reuses the account number.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS, savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { classifyDispatchHistory, createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { isProvenUnsignedAbsence } from '../dacs/native-dem-delivery-consumer.mjs';
import { deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { commitmentKey, commitmentWindow } from './commitment-window.mjs';
import { commitmentSweep } from './commitment-sweep.mjs';
import { longWindow } from './commitment-blocks.mjs';
import { checkChainRoute, closedCommitmentProof } from './never-signed-line.mjs';
import { takeWindow } from './locked-window.mjs';
import { operationOf, replacementIdOf } from './retained-create-recovery.mjs';

const closers = new WeakMap();
const KIND = 'FinalityCommitmentRecord';
const invalid = () => { throw new Error('the retained commitment cannot be matched to its signed bytes'); };
const isSupersededRow = (row) => row?.stage === 'failed' && row.failure?.supersededByHash !== undefined;

export function trackCommitments({ session, claim, chain, stateLock, withheldReopen, approve, authenticate, unsignedProof }, retryNow) {
  const { address: owner, transport, artifactJournal: journal } = session;
  const { pins, journal: source } = transport;
  const { network, chainIdentity } = pins;
  if (chain && !chain.checkRoute) chain = { ...chain, checkRoute: checkChainRoute.bind(null, chain) };
  const lane = nativeWalletLaneKey(pins, owner);
  const history = createEffectHistoryReader(source);
  const listings = new Map();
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
    let referenceBlock = content.reference_block;
    const include = (number) => {
      if (number == null) return;
      if (!Number.isSafeInteger(number) || number < 0) invalid();
      referenceBlock = Math.max(referenceBlock, number);
    };
    for (const record of records) {
      if (record.state === 'confirm-acknowledged' && record.artifactHash === signed.artifactHash) include(record.confirmation?.response?.data?.reference_block);
    }
    for (const value of [transfer, current]) {
      const kept = value?.expiredCommitment ?? value;
      if (same(kept)) include(kept.storageWriteReferenceBlock);
    }
    return { scope: { operationId, lane, hash }, tx, request, wallets, transfer, current, neverRuns, observed,
      referenceBlock, historyStatus: classifyDispatchHistory(records).status,
      confirmationAsked: records.some(record => record.state === 'confirm-started') };
  }

  // The proof is saved before retiring any reservation. Every step is repeatable.
  // Until the last save the original intent still fences nextCreateNonce.
  async function retire(key, row, { tx, request, wallets, transfer, current: laneRow }) {
    const { hash } = tx;
    const transferKey = `devnet/native-transfer/${hash}`;
    const targets = [[transferKey, transfer], [lane, laneRow]];
    const read = async ([name, expected]) => {
      const current = await source.get(name);
      if (!isDeepStrictEqual(current ?? null, expected ?? null)) invalid();
      if (current?.hash !== hash) return;
      if (current.stage === 'observed' || !isDeepStrictEqual(current.signedTransaction, tx)) invalid();
      return current;
    };
    for (const target of targets) await read(target);
    await chain.checkRoute();
    requireOwnership();
    await approve.releaseUnsent?.(request, 'never-executed');
    for (const target of targets) {
      const [name] = target;
      const current = await read(target);
      // The manual wallet checks each signed history entry against its transfer.
      // A confirmation can leave only history, so keep its proof at that hash too.
      if (!current && (name !== transferKey || transfer != null)) continue;
      await chain.checkRoute();
      requireOwnership();
      await source.put(name, { stage: 'failed', commitmentClose: row.commitmentClose,
        expiredCommitment: current ?? { hash, signedTransaction: tx } });
    }
    for (const [name, wallet] of wallets) {
      await journal.withWalletLock(name, async () => {
        if (!isDeepStrictEqual(await journal.get(name), wallet)) invalid();
        await chain.checkRoute();
        requireOwnership();
        await journal.put(name, { stage: 'expired', commitmentClose: row.commitmentClose, expiredCommitment: wallet });
      });
    }
    if (!isDeepStrictEqual(row, await journal.get(key))) invalid();
    await chain.checkRoute();
    requireOwnership();
    const { input, inputHash, transaction, supersedes, commitmentClose, ...evidence } = row;
    await journal.put(key, { stage: 'expired', input, inputHash, transaction, ...(supersedes ? { supersedes } : {}), commitmentClose,
      expiredCommitment: { ...evidence, hash, signedTransaction: tx } });
  }

  const locked = (key, work) => transport.withWalletNonceLock({ owner, network, chainIdentity }, () => journal.withWalletLock(key, work));

  // A commitment that was asked for and has no signed bytes ends on the seller's own proof that nothing was signed for its address.
  // Every publication takes the wallet's number lock first, so nothing is signed between that proof and the end.
  async function endUnsigned(key, row, turn) {
    if (!turn || !unsignedProof || row.commitmentClose) return;
    const { input, transaction: { content } } = row, { logicalAddress, artifact } = input;
    if (key !== commitmentKey(content) || content.data[1].metadata.logicalAddress !== logicalAddress
      || logicalAddress !== `dacs3:commit:${artifact.jobId}` || row.inputHash !== sha256Hex(canonicalize(input))) invalid();
    await transport.withWalletNonceLock({ owner, network, chainIdentity }, async () => {
      requireOwnership();
      turn.check();
      let proof;
      try { proof = await unsignedProof({ logicalAddress, artifactKind: KIND }); }
      catch (error) {
        // A review that cannot read the proof withdraws the decision. A first look keeps its retry delay.
        if (!ended.has(artifact.jobId)) throw error;
        return;
      }
      if (!isProvenUnsignedAbsence(proof)) return;
      if (!isDeepStrictEqual(row, await journal.get(key)) || commitmentWindow(journal, artifact).remaining() > 0) return;
      requireOwnership();
      turn.end(row, recordedFor(operationOf(key).operationId));
    });
  }

  // A decision based on a number alone is pending for the sweep, including on restart.
  function forReview(row) {
    const close = row?.commitmentClose;
    return close?.resolved && close.numberUsedBy && !close.observed
      ? { ...row, commitmentClose: { ...close, resolved: false } } : row;
  }

  // Also called with the publication locks already held by an explicit resume.
  async function close(key, turn, snapshot) {
    requireOwnership();
    let row = await journal.get(key);
    turn?.check();
    if (snapshot && !isDeepStrictEqual(forReview(row), snapshot)) return;
    if (row?.input?.artifactKind !== KIND || (!turn && row.commitmentClose?.resolved) || ['verified', 'expired'].includes(row.stage)) return;
    if (!row.commitmentClose && commitmentWindow(journal, row.input.artifact).remaining() > 0) return;
    const kept = await retained(key, row);
    if (!kept) return endUnsigned(key, row, turn);
    const { tx, scope, referenceBlock } = kept;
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
          if (!status && (!again || again.observed || !again.neverRuns)) return;
          invalid();
        }
        if (status && (await withheldReopen.eligibility(scope)).status !== status) invalid();
        turn.check();
        return work();
      });
    };
    const save = async (change, replace = false) => {
      requireOwnership();
      const last = await journal.get(key);
      turn?.check();
      if (!isDeepStrictEqual(last, row)) invalid();
      const block = change.closingBlock, saved = row.commitmentClose?.closingBlock;
      const renew = canReplaceClosingBuild(saved?.build, block?.build);
      if (block && (!block.build || !Number.isSafeInteger(block.number)
          || (saved && ((!renew && saved.build !== block.build) || !(block.number > saved.number))))) invalid();
      // Preserve the transaction identity, never the old checked range or decision.
      const prior = renew ? { hash: row.commitmentClose.hash, nonce: row.commitmentClose.nonce, reason: 'waiting for confirmed blocks' }
        : replace ? (saved ? { closingBlock: saved } : {}) : row.commitmentClose;
      row = { ...row, commitmentClose: { ...prior, ...change } };
      await journal.put(key, row);
      if (!isDeepStrictEqual(await journal.get(key), row)) invalid();
    };
    const close = row.commitmentClose;
    // A closing block saved without its node build proves nothing and is not replaced. The status says so.
    if (!kept.observed && close?.closingBlock && !close.closingBlock.build) return;
    // An approval decision or a shorter window needs a fresh close for the retained hash.
    const incomplete = close?.resolved && close.neverRuns && !close.proven;
    const short = close?.proven === true && close.nonce === tx.content.nonce && Number.isSafeInteger(close.closingBlock?.number)
      && close.closingBlock.number >= 0 && close.closingBlock.number < referenceBlock + EXECUTION_WINDOW_BLOCKS;
    if (turn && !close?.observed && (close?.numberUsedBy || (!kept.observed && (incomplete || short)))) {
      return recheck(() => source.withWalletLock(`devnet/commitment-send/${tx.hash}`, async () => {
        if (commitmentWindow(journal, row.input.artifact).remaining() > 0) return;
        await save({ hash: tx.hash, nonce: tx.content.nonce, reason: 'waiting for closing block',
          ...(kept.observed ? { resolved: true, observed: true } : {}) }, true);
      }));
    }
    if (kept.observed) {
      if (!row.commitmentClose || row.commitmentClose.resolved) return;
      return recheck(() => save({ resolved: true, observed: true }));
    }
    const currentOrder = async () => {
      if (!row.supersedes && (await history.readOperation({ lane, ...operationOf(key, { hash: tx.hash }) })).length) return false;
      return isDeepStrictEqual(row, await journal.get(key)) && commitmentWindow(journal, row.input.artifact).remaining() <= 0;
    };
    const confirmOrder = async () => {
      if (!(await currentOrder())) return;
      requireOwnership();
      turn.check();
      turn.end(row, conflictsWith(tx.hash));
    };
    if (row.commitmentClose?.proven) {
      const { closingBlock, nonce, head, needed, sent } = row.commitmentClose;
      if (row.commitmentClose.proven !== true || nonce !== tx.content.nonce || !Number.isSafeInteger(referenceBlock) || referenceBlock < 0
        || !Number.isSafeInteger(closingBlock?.number) || closingBlock.number < referenceBlock + EXECUTION_WINDOW_BLOCKS || !/^[0-9a-f]{64}$/.test(closingBlock.hash)
        || !savedWindowBuild(String(closingBlock.build).split(' ')[0])
        || kept.historyStatus === 'unavailable' || ((kept.confirmationAsked || kept.historyStatus === 'earlier-possible') && sent !== true)
        || !Number.isSafeInteger(needed) || needed !== closingBlock.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS + (sent ? 1 : 0)
        || !Number.isSafeInteger(head) || head < needed) invalid();
    }
    if (row.commitmentClose?.resolved) {
      if (turn && kept.neverRuns && row.commitmentClose.neverRuns && row.commitmentClose.proven === true && !row.commitmentClose.observed) {
        return recheck(confirmOrder);
      }
      return;
    }
    // A busy lane leaves the veto pending. Save it before any further search for this hash.
    const remember = async () => {
      requireOwnership();
      if (!listings.has(tx.hash)) return;
      const claim = await takeWindow(journal, 'commitment', tx.hash, row.commitmentClose.closingBlock,
        tx.content.reference_block, turn?.turnDeadline);
      await claim.remember(listings.get(tx.hash));
      listings.delete(tx.hash);
    };
    if (listings.has(tx.hash)) return turn ? locked(key, remember) : remember();
    if (turn && !turn.read) return;
    // Older confirmation-only closes may have saved reference + 11 before recording their send status.
    const stale = () => kept.confirmationAsked && kept.historyStatus === 'never-transmitted'
      && row.commitmentClose.closingBlock && row.commitmentClose.sent !== true;
    const shortClose = () => !stale() && row.commitmentClose.closingBlock &&
      !longWindow(tx.content.reference_block, row.commitmentClose.closingBlock);
    const direct = () => shortClose() && row.commitmentClose.lockNext?.hash === tx.hash;
    // Scheduling only. This may run after the timer, but cannot change a
    // decision or transfer any observations from preflight to the proof.
    const schedule = async fresh => {
      requireOwnership();
      if (!shortClose() || !isDeepStrictEqual(row, await journal.get(key))) return;
      const lockNext = { hash: tx.hash, fresh };
      if (!isDeepStrictEqual(row.commitmentClose.lockNext, lockNext)) {
        await journal.put(key, { ...row, commitmentClose: { ...row.commitmentClose, lockNext } });
        if (fresh) turn.handoff();
      }
    };
    // A listing is saved after a read that failed too. When that save fails, its error is the answer.
    const saveListing = async () => {
      if (!listings.has(tx.hash)) return;
      try { await locked(key, remember); }
      catch (error) {
        if (error?.code === 'journal-busy') turn.afterOrders(() => locked(key, remember));
        throw error;
      }
    };
    const preflight = async (work, onTimeout) => {
      let answer;
      try { answer = await turn.read(work, onTimeout); }
      catch (error) { await saveListing(); throw error; }
      await saveListing();
      return answer;
    };
    const proof = (sent, record, checkpoint, timeoutJournal) => closedCommitmentProof({ chain, pins, address: owner, tx, referenceBlock, sent,
      onListing: checkpoint && (point => { if (!listings.has(tx.hash)) listings.set(tx.hash, point); }),
      closingBlock: stale() ? undefined : row.commitmentClose.closingBlock,
      timeoutJournal, turnDeadline: turn.turnDeadline, onAdvance: turn.progress, resetWindow: direct() && row.commitmentClose.lockNext.fresh,
      checked: row.commitmentClose.checked, save: record, checkpoint }, turn.signal);
    const checkpoint = status => checked => recheck(async () => {
      await save({ checked });
      turn.progress();
    }, status);
    // The signed bytes and the complete window must still agree under both publication locks.
    // A restart between saves repeats this check before completing the remaining rows.
    const finish = async (sent, change) => {
      const targets = [kept.transfer, kept.current];
      const archive = targets.some(value => value?.hash === tx.hash && isSupersededRow(value));
      const retiring = targets.some(value => value?.expiredCommitment?.hash === tx.hash && value.commitmentClose);
      // The locked read already consumed the old window. Keep only the identity and the new close.
      const fresh = await proof(sent, async (closingBlock, needed) => {
        if (needed === undefined || archive || retiring) invalid();
        const { hash, nonce } = row.commitmentClose;
        await save({ hash, nonce, sent, closingBlock, head: closingBlock.number, needed, reason: 'waiting for confirmed blocks' }, true);
        turn.progress();
      }, undefined, journal);
      if (turn.turnDeadline.aborted || fresh.timedOut) return schedule(false);
      turn.check();
      if (!fresh.proven || row.commitmentClose.nonce !== tx.content.nonce
        || !isDeepStrictEqual(kept, await retained(key, row)) || !(await currentOrder())) return;
      await chain.checkRoute(turn.signal);
      requireOwnership();
      turn.check();
      if (change) {
        const completed = kept.neverRuns && !archive ? { resolved: true, neverRuns: true } : {};
        await save({ ...change, ...completed, proven: fresh.proven, head: fresh.head, needed: fresh.needed });
        turn.progress();
        if (completed.resolved) return confirmOrder();
      }
      turn.check();
      await retire(key, row, kept);
    };
    if (row.commitmentClose?.proven) {
      if (!turn) return;
      const { sent } = row.commitmentClose;
      const ready = await preflight(async () => !longWindow(tx.content.reference_block, row.commitmentClose.closingBlock)
        || (await proof(sent, invalid, checkpoint())).proven);
      if (ready) return recheck(() => finish(sent));
      return;
    }
    const { status } = await withheldReopen.eligibility(scope);
    if (status !== 'never-transmitted' && status !== 'earlier-possible') return;
    if (!row.commitmentClose) {
      // A transport timeout can leave the request running under this lock.
      await recheck(() => source.withWalletLock(`devnet/commitment-send/${tx.hash}`, async () => {
        if (!(await currentOrder())) invalid();
        return save({ hash: tx.hash, nonce: tx.content.nonce, reason: 'waiting for closing block' });
      }), status);
    }
    if (!turn) return;

    // The durable mark fences every send throughout these unlocked reads.
    const sent = kept.confirmationAsked || status === 'earlier-possible';
    if (direct()) {
      turn.charge();
      return recheck(() => finish(sent, { sent, reason: 'proof recorded' }), status);
    }
    const handoff = () => shortClose() && locked(key, () => schedule(true));
    const result = await preflight(() => proof(sent, (closingBlock, needed) => {
      turn.check();
      return recheck(async () => {
        if (stale()) needed ??= closingBlock.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS + 1;
        await save(needed === undefined ? { closingBlock, sent } : { closingBlock, needed, head: closingBlock.number, sent });
        turn.progress();
      }, status);
    }, checkpoint(status)), handoff);
    if (result.timedOut && shortClose()) return handoff();
    turn.check();
    // Never relabel a saved pre-upgrade block when a read failed before recording the new head.
    if (stale()) return;
    const change = { sent, reason: result.reason ?? 'proof recorded', head: result.head ?? null, needed: result.needed ?? null, proven: result.proven === true };
    if (result.proven) return recheck(() => finish(sent, change), status);
    if (Object.keys(change).some(field => row.commitmentClose[field] !== change[field])) await recheck(async () => {
      const advanced = result.head > (row.commitmentClose.head ?? -1);
      await save(change);
      if (advanced) turn.progress();
    }, status);
  }

  const ended = new Map();
  // An inclusion or replacement can be saved separately from the artifact.
  // Check all cached decisions against one snapshot before taking any locks. A snapshot that can't be read withdraws them:
  // the review under lock confirms each one again.
  const included = new Set(), operations = new Set();
  let watched = false, unread = false;
  const conflictsWith = hash => { watched = true; return () => unread || included.has(hash) || operations.has(replacementIdOf(hash)); };
  const recordedFor = operationId => { watched = true; return () => unread || operations.has(operationId); };
  async function entries() {
    included.clear();
    operations.clear();
    unread = false;
    if (watched) {
      try {
        for (const [key, record] of await source.entries()) {
          if (record?.stage === 'observed') included.add(record.hash);
          // An unsigned end needs the operation absent on every lane, just as in the full proof.
          if (!key.startsWith('eb/')) continue;
          const id = record?.operationId;
          if (record?.lane === lane || (typeof id === 'string' && id.startsWith('demo/artifact/'))) operations.add(id);
        }
      } catch { unread = true; }
    }
    let rows;
    try { rows = await journal.entries(); }
    catch (error) { unpaid?.begin(null); throw error; }
    unpaid?.begin(rows);
    for (const [key, row] of rows) if (key.startsWith('demo/wallet/') && row?.included) included.add(row.hash);
    return rows.map(([key, row]) => [key, forReview(row)]);
  }
  let unpaid;
  const sweep = commitmentSweep({ entries }, async (key, row, turn) => {
    requireOwnership();
    if (row.stage === 'verified') {
      await unpaid?.check({ key, row, artifacts: journal, chain, pins, transport }, turn);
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
// The journal records expiry. Before using it to close an order, the host also checks
// both commitment operations. A completed answer needs the full unpaid proof.
export const expiredAgreement = (journal, jobId, readCommitment) => {
  const hash = closers.get(journal)?.ended.get(jobId);
  if (!hash || readCommitment === undefined) return hash;
  try {
    const open = path => ['none', 'pending', 'ended'].includes(readCommitment(path)?.state);
    return open(paths.commitments) && open(paths.commitmentSignature) ? hash : undefined;
  } catch { return undefined; }
};
