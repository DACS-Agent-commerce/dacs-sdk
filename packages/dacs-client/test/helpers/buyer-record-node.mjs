import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalize, contentHash, logicalToStorageProgramName, partyVetCompositeAddress, rawPublicKey, sha256Hex } from '@kynesyslabs/dacs';
import { nodeInclusionAnswer, nodeStorageAnswer, nodeTransactionAnswer, signedCreateContent } from '../../../../test/helpers/node-transaction-answer.mjs';
import { deriveStorageAddress } from '../../src/dacs/wallet-transactions.mjs';
import { createDevnetAgreementTransport } from '../../src/wallet/devnet-native-transport.mjs';
import { recordPorts } from '../../src/host/two-sided-composition.mjs';
import { recordStore } from './buyer-record-stop.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';

const { pins, valid } = JSON.parse(readFileSync(new URL('../fixtures/sr2-public-creates.json', import.meta.url)));
const now = () => 1790000020000;
const info = { forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 9 },
  signatureDomain: { activationHeight: null, activated: false, currentHeight: 9 } } };
function party() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const hex = Buffer.from(rawPublicKey(publicKey)).toString('hex');
  return { wallet: '0x' + hex, claim: 'did:demos:agent:' + hex, sign: text => sign(null, Buffer.from(text), privateKey) };
}

// One scripted node and wallet lane across purchases. No submitter or wallet factory.
export function buyerNode({ named = false } = {}) {
  const buyer = party(), seller = party(), orders = new Map(), pages = [];
  const state = { pages, requested: [] };
  function purchase(jobId, own, beforeSign) {
    const { claim: evaluatedParty } = own ? seller : buyer, writer = own ? buyer : seller;
    const logicalAddress = partyVetCompositeAddress(jobId, evaluatedParty);
    const body = { recordVersion: '1', jobId, evaluatedParty, bundleHash: sha256Hex('bundle'), requirementHash: sha256Hex('req'),
      freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: 10 };
    const record = { ...body, signature: { algorithm: 'ed25519', signer: writer.claim,
      value: writer.sign('dacs-composite:v1:' + contentHash(body)).toString('base64url') } };
    const content = signedCreateContent({ ...structuredClone(valid.content), from: writer.wallet, nonce: orders.size + 1 },
      { referenceBlock: 5, addressLast: own });
    const op = content.data[1];
    op.programName = logicalToStorageProgramName(logicalAddress);
    op.storageAddress = content.to = deriveStorageAddress(writer.wallet, op.programName, content.nonce);
    op.data = record;
    Object.assign(op.metadata, { logicalAddress, artifactKind: 'CompositeVerificationRecord',
      contentHash: contentHash(record), envelopeHash: sha256Hex(canonicalize(record)) });
    beforeSign?.(op);
    const hash = sha256Hex(JSON.stringify(content));
    const signed = { hash, content, signature: { type: 'ed25519', data: '0x' + writer.sign(hash).toString('hex') } };
    const row = nodeTransactionAnswer(signed, { blockNumber: 7 });
    orders.set(jobId, { terms: { buyer: { wallet: buyer.wallet }, seller: { claim: seller.claim }, protocol: { jobId, partyCheck: 'two-sided' } },
      state: { protocol: { versionAdmission: { jobId, role: 'seller', party: seller.claim, admittedAt: 1 } } } });
    const native = nodeStorageAnswer(signed, named ? { createdByTx: hash, interactionTxs: [hash] } : {});
    Object.assign(state, { row, native, history: [row], status: nodeInclusionAnswer(row),
      block: { number: 7, status: 'confirmed', hash: 'a'.repeat(64), content: { timestamp: 1790000010, ordered_transactions: [hash] },
        validation_data: { TEST: 'observation', chainIdentity: pins.chainIdentity } },
      lane: own ? { approved: { logicalAddress }, hash, signedTransaction: signed, nonce: content.nonce } : null });
    return { jobId, signed, record, logicalAddress, hash, writer: writer.claim };
  }
  async function fetchImpl(url, options) {
    if (!options.body) {
      assert.equal(new URL(url).pathname, '/storage-program/' + state.native.storageAddress);
      return Response.json(state.readNative?.() ?? state.native);
    }
    const { message, data } = JSON.parse(options.body).params[0];
    const { storageAddress, programName } = state.native;
    const answer = {
      getBlockByNumber: () => data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: pins.chainIdentity, content: {} } : state.block,
      getNetworkInfo: () => info, getTransactionStatus: () => state.status,
      getTxByHash() {
        state.requested.push(data.hash);
        return state.row;
      },
      searchStoragePrograms: () => data.query === programName && !data.options.offset ? [{ storageAddress, programName }] : [],
      getTransactionHistory() {
        pages.push(data);
        return state.page ? state.page(data) : state.history.slice(data.start, data.start + data.limit);
      },
    }[message];
    assert.ok(answer, message);
    return Response.json({ result: 200, response: answer() });
  }
  const context = { network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-connection' };
  const journal = { get: async () => state.lane, put: () => assert.fail('write'), entries: async () => [], withWalletLock: (_, run) => run() };
  const sourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected: pins, now, fetchImpl, journal,
    transportOwner: { getContext: () => context, acquireConnectionFence: () => ({ context, release() {} }) } });
  const walletAgreement = { sourceCapability, rpcUrl: pins.endpoint, journal };
  const restart = () => recordPorts({ ...recordStore(), operationFor: job => orders.get(job), walletAgreement, now });
  return { purchase, state, restart, walletAgreement };
}
