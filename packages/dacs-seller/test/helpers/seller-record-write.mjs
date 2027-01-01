import { canonicalize, compositeVerificationAddress, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../../src/dacs/wallet-transactions.mjs';
import { signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { signedHistory } from './signed-history.mjs';
import { buyer, seller, JOB, NOW } from './protocol-fixture.mjs';

export const pins = { network: 'testnet', chainIdentity: 'a'.repeat(64) };

export function recordWrite(writer = seller, subject = buyer, jobId = JOB, change = () => {}, overallDecision = 'pass') {
  const artifactKind = 'CompositeVerificationRecord';
  const record = { jobId, evaluatedParty: subject.claim, signature: { signer: writer.claim }, overallDecision };
  const logicalAddress = compositeVerificationAddress(jobId, subject.claim);
  const programName = logicalToStorageProgramName(logicalAddress), owner = writer.address;
  const storageAddress = deriveStorageAddress(owner, programName, 3);
  const transaction = buildStorageProgramCreatePayload({ from: owner, storageAddress, programName, logicalAddress,
    signedListing: record, nonce: 3, timestamp: NOW });
  const metadata = transaction.content.data[1].metadata;
  Object.assign(metadata, { artifactKind, artifactBinding: { artifactKind, writer: writer.claim, jobId, logicalAddress },
    contentHash: contentHash(record), envelopeHash: sha256Hex(canonicalize(record)) });
  Object.assign(transaction.content, pins, { from_ed25519_address: owner, amount: '0',
    transaction_fee: { network_fee: '1', rpc_fee: '2', additional_fee: '0', rpc_address: null } });
  change(transaction.content);
  const content = JSON.parse(canonicalize(transaction.content));
  content.gcr_edits = [{ type: 'nonce', txhash: '', amount: 1 }];
  const tx = signedTransaction(content, text => '0x' + writer.signBytes(Buffer.from(text)).toString('hex'));
  const key = 'demo/artifact/' + sha256Hex(canonicalize([pins.network, pins.chainIdentity, writer.claim, logicalAddress]));
  const input = { writer: writer.claim, artifact: record, artifactKind, logicalAddress, receiptContentHash: contentHash(record) };
  const intent = { input, inputHash: sha256Hex(canonicalize(input)), transaction, stage: 'intent', asked: true };
  const history = signedHistory(tx, { lane: nativeWalletLaneKey(pins, owner), operationId: key });
  return { key, history, intent, tx, record, metadata, logicalAddress, storageAddress, programName, owner };
}
