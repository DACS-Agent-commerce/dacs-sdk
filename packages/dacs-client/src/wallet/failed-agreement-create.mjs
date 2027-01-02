// Only the bridge reading back a claimed Agreement can request this release. Ordinary storage
// readback (including a wallet relay's copy of a request) has no entry in this map.
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { closingForks, closingVersion, storageWriteAccountNonce } from '@kynesyslabs/dacs/substrate';
import { createEffectHistory, nativeWalletLaneKey } from './effect-history.mjs';
import { destinationOnly, endedCall, endedWrite, provedCreateEnd } from './create-end.mjs';
import { createJournals } from './journal-identity.mjs';
import { closedCreate, nonceLock } from './key-calls.mjs';
import { failureUsesNumber, neverAppliesAgain } from './reference-block-window.mjs';
import { signedContentOf } from './used-number-proof.mjs';
import { keyCallLane, walletLane, walletLaneKey } from './wallet-lane.mjs';
import { createSr2ProgramLookup } from '../dacs/sr2-program-lookup.mjs';
import { fetchBoundedJson } from '../util/http.mjs';

export const failedAgreementReads = new WeakMap();

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const hashOf = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const issued = new Set(['broadcast-started', 'broadcast-answered', 'broadcast-accepted']);
const requireProof = condition => {
  if (!condition) throw new Error('The failed Agreement CREATE is unproven.');
};

// The caller holds the native lane and the number locks. Include bytes retained before
// dispatch, in either journal, as well as a competing intent without a history entry.
async function matchingCalls(stores, source, signed, requestHash, decided) {
  const { pins } = source;
  const { hash, content } = signed, { from, to, nonce } = content;
  const lane = nativeWalletLaneKey(pins, from), anchor = walletLane({ ...pins, address: from });
  const call = keyCallLane({ ...pins, address: from, nativeAddress: to });
  const prefix = anchor.slice(0, -1) + ',', calls = [];
  let unnumberedHeld = false;
  const check = async (tx, record) => {
    const number = storageWriteAccountNonce(tx?.content?.nonce);
    requireProof(number !== null && (number !== nonce || same(tx, signed) || decided || await endedWrite(source, tx, record)));
  };
  for (const store of stores) {
    for (const [key, row] of await store.entries()) {
      if (key === lane || key === anchor || key === walletLaneKey(anchor) || key.startsWith('devnet/native-transfer/')) {
        if (row === null && !key.startsWith('devnet/native-transfer/')) continue;
        const tx = row?.signedTransaction;
        requireProof(typeof tx?.content?.from === 'string');
        if (tx.content.from === from) {
          requireProof(row.hash === tx.hash && row.nonce === tx.content.nonce);
          await check(tx);
        }
      } else if (key.startsWith(prefix) || key.startsWith(walletLaneKey(prefix))) {
        if (closedCreate(row)) continue;
        if (Number.isSafeInteger(row?.nonce) && row.nonce > 0 && row.nonce !== nonce) continue;
        const own = key === call || key === walletLaneKey(call);
        if (!own && decided) continue;
        if (!own && destinationOnly(row)) {
          const intent = await source.journal.get('devnet/native-transfer/' + row.hash);
          if (!endedCall({ ...row, nonce: intent?.nonce }, intent, pins)) unnumberedHeld = true;
          continue;
        }
        if (!own && row?.stage === 'key-called' && row.nonce === nonce && hashOf(row.hash)
          && (provedCreateEnd(row) || endedCall(row, await source.journal.get('devnet/native-transfer/' + row.hash), pins))) continue;
        requireProof(own && row?.stage === 'key-called'
          && row.hash === hash && (!Object.hasOwn(row, 'nonce') || row.nonce === nonce) && row.requestId && row.requestHash === requestHash
          && (!Object.hasOwn(row, 'contentJson') || row.contentJson === JSON.stringify(content)) && (!Object.hasOwn(row, 'referenceBlock') || row.referenceBlock === content.reference_block));
        calls.push({ store, key, row });
      }
    }
    const records = await createEffectHistory({ journal: store }).readLane({ lane });
    const kept = new Set();
    for (const record of records) {
      if (record.state !== 'signed') continue;
      const bytes = Buffer.from(record.bytes, 'base64');
      requireProof(sha256Hex(bytes) === record.artifactHash);
      await check(JSON.parse(bytes.toString('utf8')), record);
      kept.add(record.artifactHash);
    }
    requireProof(records.every(record => kept.has(record.artifactHash)));
  }
  return { calls, unnumberedHeld };
}

// Require the retained address's own 404 before using the same evidence as a fresh plan.
async function absent(plan, node, { endpoint, fetchImpl, timeoutMs, failedOwnerList }) {
  const origin = new URL(endpoint).origin;
  const readProgram = address => fetchBoundedJson(origin + '/storage-program/' + address,
    { fetchImpl, timeoutMs, maxBytes: 1024 * 1024, expectedOrigin: origin });
  try {
    await readProgram(plan.nativeAddress);
    return false;
  } catch (error) {
    if (error?.kind !== 'not-found') throw error;
  }
  await createSr2ProgramLookup({ nodeCall: node, readProgram, failedOwnerList }).assertNoneListed(plan);
  return true;
}

// Check the transaction and the block on the connection that supplied the status.
async function readFailedBlock(row, { pins, binding, context, node, readStatus, failedInBlock, verifiedInclusion, failedStorageWrite }) {
  const { hash, signedTransaction: { content } } = row;
  const status = await readStatus(hash);
  requireProof(failedInBlock(status) || verifiedInclusion(status));
  const body = await node('getTxByHash', { hash });
  requireProof(body?.status === 'failed' && (same(body.content, content) || same(signedContentOf(hash, body, pins), content)));
  let blockHash;
  const answer = await failedStorageWrite(hash, row, binding, status, body, true, block => { blockHash = block.hash; });
  requireProof(answer.disposition === 'failed' && hashOf(blockHash));
  requireProof(binding.connectionId && (await context()).connectionId === binding.connectionId);
  return { status, body, blockHash };
}

// Ordinary readback reports the current observation. It cannot change a decision or release a lane.
export async function readFailedAgreement(row, reads) {
  const { hash, nonce, failure } = row;
  const pending = { disposition: 'pending', hash, nonce, noResend: true };
  if (!reads.kept || !provedCreateEnd(row, reads.pins)) return pending;
  const { status, blockHash } = await readFailedBlock(row, reads);
  if (status.blockNumber !== failure.blockNumber || blockHash !== failure.blockHash
    || (failure.usedByFailure && !reads.failedInBlock(status))) return pending;
  return { disposition: 'failed', hash, nonce, noResend: true, resolved: true, failure };
}

// A failure needs the same forks and named failed status as a native payment. The account
// number is not read. Where the node does not count the failure at that number, closeUnrun
// saves the mark and obtains the shared window proof.
export async function releaseFailedAgreement({ plan, journal: wallet, requestHash }, {
  journal, pins, row, latest, binding, context, recover, node, readStatus, failedInBlock, verifiedInclusion,
  failedStorageWrite, closeUnrun, fateReads, checkRoute, saveIntent, saveLane, fetchImpl, timeoutMs, failedOwnerList,
}) {
  const signed = plan.authorizedTransaction, { hash, content } = signed, { from, nonce } = content;
  const { stores, withLock } = createJournals(wallet, journal);
  const matches = record => record?.hash === hash && record.nonce === nonce && same(record.signedTransaction, signed)
    && ['pinVersion', 'network', 'chainIdentity'].every(key => record.networkBinding?.[key] === pins[key]);
  // The number may already be in use again after a durable release. Only
  // the exact original lane can be completed by this read.
  const decided = provedCreateEnd(row, pins, signed);
  const replaced = decided && hashOf(latest?.hash) && latest.hash !== hash;
  requireProof(matches(row) && (replaced || matches(latest)) && content.type === 'storageProgram'
    && content.data[1].metadata.artifactKind === 'Agreement' && signed.hash === sha256Hex(JSON.stringify(content))
    && content.data[1].metadata.logicalAddress === plan.logicalAddress && content.data[1].programName === plan.programName
    && logicalToStorageProgramName(plan.logicalAddress) === plan.programName && content.to === plan.nativeAddress && plan.owner === from
    && !row.receipt && (replaced || (!latest.receipt && (!latest.closing?.block || same(row.closing, latest.closing)))));
  return withLock(nonceLock(pins, content), async () => {
    const { calls, unnumberedHeld } = await matchingCalls(stores, { journal, pins, fateReads }, signed, requestHash, decided);
    const connection = async () => requireProof(binding.connectionId && (await context()).connectionId === binding.connectionId);
    const missing = () => absent(plan, node, { endpoint: pins.endpoint, fetchImpl, timeoutMs, failedOwnerList });
    const readFailure = () => readFailedBlock(row, { pins, binding, context, node, readStatus, failedInBlock, verifiedInclusion, failedStorageWrite });
    let failed = row;
    if (row.stage !== 'failed') {
      requireProof(issued.has(row.stage) && issued.has(latest.stage));
      const first = await readFailure(), blockNumber = first.status.blockNumber;
      const readRules = async () => {
        const info = await node('getNetworkInfo', {});
        await checkRoute(info);
        requireProof(neverAppliesAgain(info, blockNumber));
        const forks = closingForks(info, content.reference_block, row.closing?.forks);
        requireProof(forks);
        return { build: closingVersion(info), forks, usedByFailure: failureUsesNumber(info, blockNumber) };
      };
      requireProof(failedInBlock(first.status));
      const { build, forks, usedByFailure } = await readRules();
      const failure = { blockNumber, blockHash: first.blockHash, nonceFence: nonce - 1, usedByFailure };
      const verify = async () => {
        requireProof((await recover()).connectionId === binding.connectionId && await missing());
        await connection();
        requireProof(same(await readRules(), { build, forks, usedByFailure }));
        const last = await readFailure();
        requireProof(last.blockHash === first.blockHash && last.status.state === first.status.state
          && canonicalize(last.body) === canonicalize(first.body));
        return failure;
      };
      if (usedByFailure) {
        failed = { ...row, networkBinding: binding, stage: 'failed', closing: { ...(row.closing ?? { build, block: null }), forks }, failure: await verify() };
        await saveIntent(failed);
      } else {
        // A failure that spent its number releases no number. Reuse needs the end of every unnumbered call.
        requireProof(!unnumberedHeld);
        failed = await closeUnrun(from, row, latest, binding, { failedBody: first.body, verify });
        if (failed?.stage !== 'failed') return null;
      }
    } else {
      requireProof(decided && (replaced || issued.has(latest.stage) || same(row, latest)));
      requireProof(await missing());
      await connection();
    }
    // The intent is the durable decision. Finish only its own key call and lane after a stop.
    const { failure, closing } = failed;
    requireProof(provedCreateEnd(failed, pins, signed));
    if (!failure.usedByFailure) {
      const end = { build: closing.build, block: closing.block, proof: { numberUsedBy: null, sameLogicalAddress: false }, forks: closing.forks };
      for (const { store, key, row: call } of calls) {
        if (call.closing) requireProof(same(call.closing, end));
        else {
          const closed = { ...call, closing: end };
          await checkRoute();
          await store.put(key, closed);
          requireProof(same(await store.get(key), closed));
        }
      }
    }
    if (!replaced && !same(latest, failed)) await saveLane(failed);
    return { disposition: 'failed', resolved: true, noResend: true, hash, nonce, failure };
  });
}
