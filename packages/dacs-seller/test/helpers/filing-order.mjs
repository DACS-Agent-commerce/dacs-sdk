// One delivered order as its journal rows: five signed CREATEs, each with its history, its transfer and its publication.
// `predecessors` CREATEs of the Deliverable ended by their own full window proof before the last one was included.
// With `ledgerKind` the replaced CREATE of that kind was signed and never sent, so its approval line holds the proof.
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { seller as writer } from './protocol-fixture.mjs';
import { commitmentKey } from '../../src/devnet-demo/commitment-window.mjs';
import { completedGroups } from '../../src/devnet-demo/journal-filing.mjs';

const vet = 'CompositeVerificationRecord';
export const kinds = [vet, 'FinalityCommitmentRecord', 'Deliverable', 'SettlementEvidence'];
export const digest = value => sha256Hex(canonicalize(value));
export const hash = 'b'.repeat(64), build = '1.0.0-rc.33', seller = writer.claim;
const pins = { network: 'test', chainIdentity: 'a'.repeat(64), pinVersion: '1' };
export const lane = nativeWalletLaneKey(pins, writer.address);

export function finishedOrder({ predecessors = 0, ledgerKind = null, jobId = '01JKZHGB5Z01FM7HGPW9C1ZJTK', firstNonce = 1 } = {}) {
  const transport = [], artifacts = [], approvals = [], writes = [], expected = new Map(), previous = [];
  for (const [i, artifactKind] of [vet, ...kinds].entries()) {
    const logicalAddress = jobId + '/' + i, artifact = { jobId, i };
    const input = { writer: seller, artifact, logicalAddress, artifactKind };
    const metadata = { logicalAddress, artifactKind, artifactBinding: { jobId, writer: seller, logicalAddress } };
    const earlier = [], nonce = firstNonce + i;
    for (let count = artifactKind === 'Deliverable' ? predecessors : 0; count >= 0; count--) {
      const content = { network: pins.network, chainIdentity: pins.chainIdentity, from: writer.address, from_ed25519_address: writer.address,
        type: 'storageProgram', data: ['CREATE', { metadata, data: artifact }], reference_block: 10, nonce, timestamp: 100 - count };
      const ledger = artifactKind === ledgerKind && count > 0;
      if (ledger) Object.assign(content, { data: ['storageProgram', content.data[1]], amount: 0, to: 'storage', gcr_edits: [],
        transaction_fee: { network_fee: 1, rpc_fee: 0, additional_fee: 0, rpc_address: null } });
      const tx = signedTransaction(content, text => '0x' + writer.signBytes(Buffer.from(text)).toString('hex'));
      const { hash: id } = tx, key = commitmentKey(content);
      const operationId = earlier.length ? 'demo/replacement/' + earlier.at(-1) : key;
      const bytes = Buffer.from(JSON.stringify(tx)), artifactHash = sha256Hex(bytes);
      const line = { jobId, decision: 'approved', request: { content: { logicalAddress, nonce } } };
      approvals.push(line);
      if (ledger) {
        const debit = { storageFeeDem: '1', sdkGasDem: '1', sellerAmountDem: '0', networkFeeDem: '1', rpcFeeDem: '0',
          additionalFeeDem: '0', totalDem: '3', totalOs: '3000000000', note: '' };
        Object.assign(line.request.content, { debit, wallet: content.from, network: pins.network, chainIdentity: pins.chainIdentity,
          exactCreate: JSON.stringify(content.data[1]), storageAddress: content.to, timestamp: content.timestamp });
        Object.assign(line, { approvalHash: digest(line.request), operationId, neverRuns: true, outcome: 'released', referenceBlock: 10,
          closingBlock: { number: 10 + EXECUTION_WINDOW_BLOCKS, hash, build } });
      }
      for (const [passId, stage] of ledger ? [['p1', 'confirm']] : [['p1', 'confirm'], ['p2', 'dispatch']]) {
        for (const state of ['signed', stage + '-started', stage + '-acknowledged']) {
          const facts = { operationId, lane, kind: 'create', paidWrite: true, debitOs: '0', pinVersion: pins.pinVersion, artifactHash, passId, state };
          if (state === 'signed') facts.bytes = bytes.toString('base64');
          if (state === 'confirm-acknowledged') Object.assign(facts, { confirmation: { result: 200, response: { data: { valid: true, transaction: tx } } }, gasOperation: null });
          transport.push({ history: true, key: ['eb', encodeURIComponent(lane), artifactHash, passId, state].join('/'), facts });
        }
      }
      const intent = { hash: id, signedTransaction: tx, nonce, networkBinding: pins, storageWriteTries: { count: 1, lastAt: 1 } };
      transport.push({ key: 'devnet/native-transfer/' + id, facts: intent });
      if (count) {
        const blockNumber = 12 + EXECUTION_WINDOW_BLOCKS;
        Object.assign(intent, { stage: 'failed', storageWriteReferenceBlock: 12, closing: { build, block: { number: blockNumber, hash } },
          failure: { nonceFence: nonce - 1, blockNumber } });
        earlier.push(id);
        previous.push(intent);
        continue;
      }
      Object.assign(intent, { stage: 'observed', receipt: { hash: id, nonce, blockNumber: 40 } });
      const receipt = { writer: seller, logicalAddress, contentHash: contentHash(artifact), transactionRef: { value: id }, blockRef: { height: '40' }, observedAt: 1 };
      const facts = { input, inputHash: digest(input), hash: id, receipt, stage: 'verified', signedProjection: tx };
      if (earlier.length) facts.supersedes = { hash: earlier.pop(), earlier };
      expected.set(artifactKind, id);
      artifacts.push({ key, facts });
      writes.push({ key, tx, blockNumber: 40 });
    }
  }
  const order = () => ({ seller, expected, kinds: [vet, ...kinds] });
  const groups = () => completedGroups(transport, artifacts, approvals, order);
  return { jobId, groups, order, transport, artifacts, previous, approvals, writes, expected };
}

// The accounting row, the session and the answers of that order, as deliveredOrder reads them.
export function orderRecords({ jobId, expected }) {
  const tx = 'c'.repeat(64), ref = kind => ({ transactionRef: { value: expected.get(kind) } });
  const row = { job: jobId, agreement_hash: 'd'.repeat(64), tx,
    record: JSON.stringify({ jobId, seller, slots: Object.fromEntries([paths.context, paths.proposals, paths.commitments, paths.payments].map(route => [route, 'returned'])) }) };
  const session = { jobId, agreementHash: row.agreement_hash, settlementBound: true, nativeEvidenceWork: { txHash: tx },
    commitment: { anchorReceipt: ref('FinalityCommitmentRecord') }, deliveryReady: { anchorReceipt: ref('Deliverable') },
    deliveryEvidenceWork: { receipt: ref('SettlementEvidence') } };
  const views = { [paths.commitments]: { state: 'completed', outcome: { status: 200 } }, [paths.commitmentSignature]: { state: 'none' },
    [paths.payments]: { state: 'completed', outcome: { status: 200 } } };
  return { row, session, views, source: { seller, artifactKinds: kinds, agent: { durableSessionOf: job => job === jobId ? session : undefined },
    wireOperationView: ({ path }) => views[path] } };
}
