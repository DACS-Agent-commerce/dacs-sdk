import { windowNetworkInfo } from './asked-line-world.mjs';
import assert from 'node:assert/strict';
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { classifyDispatchHistory, createEffectHistoryReader, nativeWalletLaneKey, isNativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { deriveStorageAddress } from '../../src/dacs/wallet-transactions.mjs';
import { bindCommitmentWindow, commitmentKey, guardCommitmentPasses } from '../../src/devnet-demo/commitment-window.mjs';
import { expiredAgreement, trackCommitments, sweepCommitments } from '../../src/devnet-demo/commitment-close.mjs';
import { createRetainedCreateRecovery } from '../../src/devnet-demo/retained-create-recovery.mjs';
import { findHeldWrite } from '../../src/devnet-demo/wallet-lane-hold.mjs';
import { seller } from './protocol-fixture.mjs';
import { signedHistory, signedTransaction } from './signed-history.mjs';
import { confirmationFor, requestFor } from './d5-policy-fixtures.mjs';
import { nativePaymentContent, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { rc35IncludedStatus } from '../../../../test/helpers/rc35-node-answer.mjs';

export const pins = { endpoint: 'https://node.invalid', network: 'testnet', chainIdentity: 'a'.repeat(64) };
export const { address } = seller, claim = 'seller', lane = nativeWalletLaneKey(pins, address);
export const kind = 'FinalityCommitmentRecord', wallet = 'demo/wallet/first';
export const ok = (response) => ({ result: 200, response, require_reply: false, extra: null });
export const json = (value) => Response.json(value);

// `steps` adds the edit by which the node steps the account number when the write runs.
export function order(jobId, artifactKind = kind, nonce = 1, reference = 99, { steps = false } = {}) {
  const logicalAddress = (artifactKind === kind ? 'dacs3:commit:' : 'dacs4:deliverable:') + jobId, programName = logicalToStorageProgramName(logicalAddress);
  const artifact = { agreementHash: sha256Hex(jobId), jobId };
  const input = { artifact, logicalAddress, artifactKind, writer: claim };
  const metadata = { logicalAddress, artifactKind, artifactBinding: { writer: claim, jobId } };
  const create = { programName, storageAddress: deriveStorageAddress(address, programName, nonce, ''), metadata, data: artifact };
  const fields = { type: 'storageProgram', network: pins.network, chainIdentity: pins.chainIdentity, from: address, nonce, data: ['storageProgram', create],
    ...(steps ? { gcr_edits: [{ type: 'nonce', operation: 'add', account: address, amount: 1, txhash: '', isRollback: false }] } : {}), reference_block: reference };
  const tx = signedTransaction(fields), { hash, content } = tx;
  const key = commitmentKey(content);
  const intent = { stage: 'issued', input, inputHash: sha256Hex(canonicalize(input)), transaction: { content }, signedTransaction: tx, hash };
  const bytes = Buffer.from(JSON.stringify(tx)), artifactHash = sha256Hex(bytes);
  const record = { lane, operationId: key, kind: 'create', passId: 'p1', artifactHash };
  const entry = (state) => [`eb/${encodeURIComponent(lane)}/${artifactHash}/p1/${state}`, { ...record, state, ...(state === 'signed' ? { bytes: bytes.toString('base64') } : {}) }];
  return { key, hash, tx, intent, entry, transfer: 'devnet/native-transfer/' + hash };
}

/** Another transfer of this wallet at account number `nonce`, as the wallet signs it. */
export const otherWrite = (nonce = 1) => signedTransaction(nativePaymentContent({ from: address, to: `0x${'5'.repeat(64)}`, amount: '1', nonce, timestamp: 7 }));
/** From now on the node says that `tx` used its account number in the confirmed block `block`: number, history, status, body and block agree. */
export function useNumber(node, block, tx = otherWrite()) {
  return Object.assign(node, { number: tx.content.nonce, usedBy: { tx, block } });
}

// A stop follows a durable write, so reopening sees precisely its saved prefix.
// `sessionOf` is the seller's saved order of a job, a fixed price unless a test gives another one.
const fixedPrice = (jobId) => ({ agreementHash: sha256Hex(jobId), agreement: { terms: { deadline: 100_000 } } });
export function shop(stopAt = 0, sent = false, reference = 89, sessionOf = fixedPrice) {
  const first = order('01J8N4YV7YVYQ4DB7M8T000001', kind, 1, reference);
  const { key, tx, intent, entry, transfer, hash } = first;
  const issued = { hash, signedTransaction: tx, nonce: 1, stage: sent ? 'broadcast-accepted' : 'broadcast-started' };
  const source = new Map([entry('signed'), entry('dispatch-started'), entry(sent ? 'dispatch-acknowledged' : 'dispatch-withheld'), [lane, issued], [transfer, issued]]);
  const artifacts = new Map([[key, intent], [wallet, issued]]);
  const node = { now: 40_001, locks: 0, head: 100, number: 0, calls: [], blocks: [], owner: false, name: false, known: true, readbacks: 0 };
  const saved = [];
  let ended, recovery;
  let locked = false, artifactLocked = false, stopped = false, released = false;
  node.ownsBoth = () => locked && artifactLocked;
  node.windowWrites = [];
  function save(key) {
    assert.ok(locked);
    saved.push(key);
    if (saved.length === stopAt) { stopped = true; throw new Error('stop'); }
  }
  function journal(rows) {
    return {
      get: async (name) => {
        if (name.startsWith('dacs/locked-window/')) node.windowRead?.(name, node.ownsBoth());
        return structuredClone(rows.get(name));
      },
      entries: async () => {
        if (locked && rows === source) node.onHistory?.();
        if (node.unread === (rows === source ? 'wallet' : 'artifact')) throw new Error('TEST unreadable journal');
        return structuredClone([...rows]);
      },
      put: async (name, value) => { rows.set(name, structuredClone(value)); save(name); },
      async compareAndPut(name, expected, value) {
        assert.ok(node.ownsBoth());
        await node.beforeWindowWrite?.(value);
        assert.ok(node.ownsBoth());
        assert.deepEqual(rows.get(name), expected);
        rows.set(name, structuredClone(value));
        node.windowWrites.push(value);
      },
      withWalletLock: async (name, work) => {
        assert.ok(locked);
        if (name === `devnet/commitment-send/${hash}` && node.sending) throw new Error('journal-busy');
        if (rows !== artifacts || name !== key) return work();
        artifactLocked = true;
        try { return await work(); } finally { artifactLocked = false; }
      },
    };
  }
  const chainSource = closeSource(pins, tx, node, () => assert.ok(artifacts.get(key).commitmentClose), () => locked);
  function open(retryNow) {
    const connectionId = crypto.randomUUID();
    // As the session's own route check, which answers its connection. A test can let it name another one (`route`) or refuse (`routeLost`).
    const checkRoute = async () => { if (node.routeLost) throw node.routeLost; return node.route ?? connectionId; };
    const chain = { checkRoute, source: { ...chainSource, currentLocal: () => ({ connectionId }) }, readQualifiedBuild: async () => ({ commit: node.commit, connectionGeneration: connectionId }) };
    stopped = false;
    const artifactJournal = journal(artifacts);
    const transport = { pins, journal: journal(source), async withWalletNonceLock(scope, work) {
      assert.equal(nativeWalletLaneKey(scope, scope.owner), lane);
      assert.equal(locked, false);
      node.locks++;
      if (node.atLock !== undefined) node.now = node.atLock;
      node.onLock?.();
      locked = true;
      try { return await work(); } finally { locked = false; }
    },
    async binding() { node.readbacks++; assert.fail('the retained hash has its own proof'); } };
    recovery = createRetainedCreateRecovery({ journal: artifactJournal, signRpc: assert.fail, now: () => 40_001, stopped: assert.fail });
    const history = createEffectHistoryReader(transport.journal);
    // The wallet's rules for its two rows: both name this CREATE, or its own row ended and another write holds the lane row.
    const withheldReopen = { eligibility: async (scope) => {
      const kept = source.get(transfer), current = source.get(lane);
      if ((kept || current?.hash === hash) && (kept?.hash !== hash || current?.hash !== hash)) {
        return { status: kept?.hash === hash && kept.closing && kept.stage === 'failed' && current ? 'earlier-possible' : 'unavailable' };
      }
      return classifyDispatchHistory(await history.readOperation(scope));
    } };
    const approve = { releaseUnsent: async () => { if (!released) { released = true; save('approval'); node.afterApproval?.(); } } };
    const session = { transport, artifactJournal, address };
    bindCommitmentWindow(artifactJournal, sessionOf, () => node.now);
    trackCommitments({ session, claim, chain, stateLock: { held: () => !stopped }, withheldReopen, approve,
      authenticate: async (row, projection) => { node.onAuthenticate?.(); assert.deepEqual(projection, tx); return { request: row.input, neverRuns: node.neverRuns }; } }, retryNow);
    ended = () => expiredAgreement(artifactJournal, intent.input.artifact.jobId);
    return (startup = false, stop) => sweepCommitments(artifactJournal, undefined, startup, stop);
  }
  const held = () => findHeldWrite({ sourceRows: [...source], artifactRows: [...artifacts], isNativeWalletLaneKey });
  async function completeNext(artifactKind = kind) {
    if (held().state !== 'free' || !released) return false;
    const next = order('01J8N4YV7YVYQ4DB7M8T000002', artifactKind);
    const artifactsView = journal(artifacts);
    bindCommitmentWindow(artifactsView, () => ({ agreementHash: next.intent.input.artifact.agreementHash, agreement: { terms: { deadline: 200_000 } } }), () => 40_001);
    artifacts.set(next.key, next.intent);
    source.set(...next.entry('signed'));
    const gate = guardCommitmentPasses({ appendUnderLock: async () => source.set(...next.entry('dispatch-started')) }, artifactsView, createEffectHistoryReader(journal(source)));
    await gate.run(async () => {
      await gate.journal.appendUnderLock(lane, 'dispatch', next.entry('dispatch-started')[1]);
      gate.check();
      node.number = next.tx.content.nonce;
      source.set(lane, { hash: next.hash, stage: 'observed', signedTransaction: next.tx });
      source.set(...next.entry('dispatch-acknowledged'));
    });
    return true;
  }
  return { open, node, recovery: () => recovery, saved, ended: () => ended(), first, source, artifacts, held, completeNext, stopped: () => stopped, released: () => released };
}

// Another order's readback proved the sent CREATE never ran and saved its unused-number end. With `lane`, another write at the
// same number holds the wallet's lane row at that stage; an observed one has used the number.
export function endedUnused({ stopAt = 0, laneStage = null } = {}) {
  const s = shop(stopAt, true), { transfer } = s.first, next = order('01J8N4YV7YVYQ4DB7M8T000002', kind, 1, 99, { steps: true });
  const endedRow = {
    ...s.source.get(transfer),
    stage: 'failed',
    storageWriteTries: { count: 0, lastAt: 1 },
    closing: { build: '1.0.0-rc.33', block: { number: 116, hash: sha256Hex('116') } },
    failure: { blockNumber: 116, nonceFence: 0 },
  };
  s.source.set(transfer, endedRow);
  s.source.set(lane, laneStage ? { hash: next.hash, signedTransaction: next.tx, nonce: 1, stage: laneStage } : endedRow);
  s.node.head = 116;
  if (laneStage === 'observed') useNumber(s.node, 101, next.tx);
  return { s, next };
}

export function keepConfirmation(s) {
  s.source.delete(lane);
  s.source.delete(s.first.transfer);
  s.artifacts.delete(wallet);
  s.source.delete(s.first.entry('dispatch-started')[0]);
  s.source.delete(s.first.entry('dispatch-withheld')[0]);
  s.source.set(...s.first.entry('confirm-started'));
}

export async function proveApprovalEnd(s, sweep) {
  s.node.neverRuns = true;
  s.node.head = 116;
  await sweep();
}

// One approval and its exact signed CREATE as kept by a confirmation-only pass.
export function confirmedLine() {
  const request = requestFor({ artifactKind: kind, walletAddress: address, writer: claim, sourceBinding: pins });
  const tx = signedTransaction({ ...confirmationFor(request).response.data.transaction.content, reference_block: 99 });
  const key = commitmentKey(tx.content), line = { operationId: key, walletAsked: true, referenceBlock: 99, request };
  const rows = signedHistory(tx, { lane, operationId: key, states: ['signed', 'confirm-started', 'confirm-unknown'] });
  return { key, line, tx, rows, journal: { entries: async () => rows } };
}

// Same chain reads for an isolated signed approval and the full wallet world. Only `usedBy` (see useNumber) names who used the number.
export function closeSource(pins, tx, node, checkClose, isLocked) {
  const { hash } = tx;
  return {
    observeIdentity: async options => { node.onIdentity?.(options); return pins.chainIdentity; },
    fetchImpl: async (url, options) => {
      checkClose();
      const locked = isLocked();
      await node.onRead?.(locked, options);
      if (String(url).includes('/storage-program/')) return node.owner ? json({}) : new Response(null, { status: 404 });
      const { message, data } = JSON.parse(options.body).params[0];
      node.calls.push(message);
      if (node.fail === message) throw new Error('unreadable');
      switch (message) {
        case 'getAddressNonce': return json(ok(node.number));
        case 'getLastBlockNumber': return json(ok(node.head));
        case 'getBlockByNumber':
        {
          node.blocks.push({ number: data.blockNumber, locked });
          if (node.missing === data.blockNumber) return json(ok(null));
          if (node.unreadable === data.blockNumber && (!node.onlyLocked || locked)) throw new Error('TEST unreadable block');
          const block = { number: data.blockNumber, status: 'confirmed', hash: sha256Hex(String(data.blockNumber) + (node.fork ?? '')),
            content: { previousHash: sha256Hex(node.otherParentAt === data.blockNumber ? 'other' : String(data.blockNumber - 1) + (node.fork ?? '')), ordered_transactions: data.blockNumber === node.listedAt ? [hash] : [...node.entries?.get(data.blockNumber) ?? [], ...(node.usedBy?.block === data.blockNumber ? [node.usedBy.tx.hash] : [])] } };
          node.editBlock?.(block, locked);
          return json(ok(block));
        }
        case 'getNetworkInfo': return json(ok({ nodeVersion: node.versionInfo ?? windowNetworkInfo().nodeVersion, forks: node.forks ?? (node.known ? windowNetworkInfo().forks : { referenceBlockRoom20: { activated: true } }) }));
        case 'getTransactionHistory':
          if (!node.usedBy) throw new Error(message);
          return json(ok(data.start === 0 ? [nodeTransactionAnswer(node.usedBy.tx, { blockNumber: node.usedBy.block })] : []));
        case 'getTransactionStatus': {
          if (node.usedBy && data.hash === node.usedBy.tx.hash) return json(rc35IncludedStatus(node.usedBy.block, node.head));
          assert.equal(data.hash, hash);
          const state = node.states?.shift() ?? (node.included ? 'included' : 'unknown');
          return json(state === 'unknown'
            ? { result: 404, response: { state, checkedThroughBlock: node.head }, extra: { reason: 'not_found' }, require_reply: false } : ok({ state }));
        }
        case 'getTxByHash':
          if (node.usedBy && data.hash === node.usedBy.tx.hash) return json(ok(nodeTransactionAnswer(node.usedBy.tx, { blockNumber: node.usedBy.block })));
          assert.equal(data.hash, hash);
          if (node.failed) return json(ok({ ...tx, status: 'failed', blockNumber: node.listedAt }));
          return json({ result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: node.head }, require_reply: false });
        case 'searchStoragePrograms':
          assert.equal(data.query, tx.content.data[1].programName);
          return json(ok(node.name ? [{ storageAddress: tx.content.data[1].storageAddress, programName: data.query }] : (node.others ?? []).map(storageAddress => ({ storageAddress, programName: data.query }))));
        default: throw new Error(message);
      }
    },
  };
}
