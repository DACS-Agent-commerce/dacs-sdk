// Unshipped test helper: the payment-evidence CREATE adapter and its signer reservations over the shared rule-enforcing test node
// (test/helpers/reference-block-node.mjs). A write executes only within ROOM blocks of its reference block (last block reference +
// ROOM + 1) and at most once per account number; out-of-ROOM writes are refused at confirm, broadcast and block creation. The wallet
// signs with a TEST key through node:crypto. No network, no wallet package and no funds.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createReferenceBlockNode } from '../../../../test/helpers/reference-block-node.mjs';
import { recordingApproval } from './payment-evidence-approval-double.mjs';
import { createPaymentEvidenceCreateAdapter } from '../../src/wallet/node-payment-evidence-adapter.mjs';
import { readSigningHead, startApprovalTimer } from '../../src/wallet/paid-approval.mjs';
import { createSignerReservations } from '../../src/wallet/signer-reservation.mjs';

const { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
const ENDPOINT = 'https://node.test/', NETWORK_FEE = 1, RPC_FEE = 1, OS_PER_DEM = 1_000_000_000n;
const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 21)]), format: 'der', type: 'pkcs8' });
/** The wallet's ed25519 signature over `text`, as 0x hex. */
export const signText = text => `0x${sign(null, Buffer.from(text), key).toString('hex')}`;
const digest = text => createHash('sha256').update(text).digest('hex');

/** The trusted pins of the scripted chain, and the wallet's address and claim on it. */
export const pins = { network, chainIdentity, pinVersion, endpoint: ENDPOINT, transportAuthority: 'TEST-authority' };
export const address = `0x${Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('hex')}`;
export const claim = `did:demos:agent:${address.slice(2)}`;
const defaultSigner = { address, signHex: signText };
/** The evidence of the order `label`, as the seller's journal asks the adapter about it. */
export const evidenceOf = label => ({ logicalAddress: `dacs4:payment:TEST-job-${label}:demos-native:DEM:2`, artifact: { TEST: `evidence-${label}` }, writer: claim,
  artifactKind: 'SettlementEvidence', jobId: `TEST-job-${label}`, receiptContentHash: 'e1'.repeat(32) });
/** The logical address the storage CREATE `transaction` writes. */
export const logicalAddressOf = transaction => transaction.content.data[1].metadata.logicalAddress;

/** The shared rule-enforcing test chain configured for this wallet's address and fee schedule. */
export function evidenceChain({ reviewed = false, head = 100, rule = 'new', room10 = rule !== 'old', notFoundMode = '404', expiredMode = 'fail' } = {}) {
  return createReferenceBlockNode({ reviewed, head, rule, room10, notFoundMode, expiredMode, networkFee: NETWORK_FEE, rpcFee: RPC_FEE, address, signHex: signText });
}

/** A journal in memory with the durable journal's interface; every value is stored as a copy. */
export function memoryJournal() {
  const rows = new Map(), queues = new Map();
  return { rows, get: async name => structuredClone(rows.get(name)), put: async (name, value) => { rows.set(name, structuredClone(value)); }, entries: async () => structuredClone([...rows]),
    withWalletLock(name, work) {
      const turn = (queues.get(name) ?? Promise.resolve()).then(work);
      queues.set(name, turn.catch(() => {}));
      return turn;
    } };
}

/**
 * The adapter of one wallet process over `chain` and `journal`, with the approval double `approval`. `signatures` counts its
 * transaction signatures, `causes` keeps why an answer was `pending`, `reservation()` reads the signer's stored record and
 * `readNetworkInfo()` the node's answer.
 */
export function evidenceAdapter({ chain, journal = memoryJournal(), approval = recordingApproval(), handle = chain.handle, fetchImpl = chain.fetchImpl, readQualifiedBuild, transport, signer = defaultSigner }) {
  const { address, signHex: signText } = signer;
  const wallet = { signatures: 0, causes: [], approval, journal };
  const demos = { rpc_url: ENDPOINT, getAddress: () => address, connect: async () => {}, signMessage: async text => ({ type: 'ed25519', data: signText(text) }),
    nodeCall: async (message, data) => (await handle({ method: 'nodeCall', params: [{ message, data }] })).response,
    // Like the SDK behind the effect gate: the block height is read for the signature and is the last member, and the gate's own head read
    // and every check come before the one key call.
    async sign({ content }, { finalContent, signatureDomain, signing }) {
      const operation = content.data[1], os = dem => String(BigInt(dem) * OS_PER_DEM), height = await readSigningHead({ rpc: handle });
      const signed = { ...content, amount: '0', from_ed25519_address: address, transaction_fee: { network_fee: os(NETWORK_FEE), rpc_fee: os(RPC_FEE), additional_fee: '0', rpc_address: null },
        gcr_edits: [{ type: 'balance', operation: 'remove', isRollback: false, account: address, txhash: '', amount: os(1) },
          { type: 'storageProgram', target: content.to, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: address, data: { variables: operation, metadata: operation.metadata } } },
          { type: 'balance', account: address, operation: 'remove', amount: os(1), txhash: '', isRollback: false },
          { type: 'nonce', operation: 'add', account: address, amount: 1, txhash: '', isRollback: false }], reference_block: height };
      const hash = digest(JSON.stringify(signed)), message = `${signatureDomain.activated ? `demos-tx:v1:${signatureDomain.chainId}:` : ''}${hash}`;
      signing.checkContent(signed, finalContent(signed), await signing.readHead(), { hash, message });
      await signing.saveKeyCall(signed);
      signing.keyCallStarts();
      wallet.signatures += 1;
      return { hash, content: signed, signature: { type: 'ed25519', data: signText(message) } };
    } };
  let stamp = 0, time = 1_793_102_400_000;
  const clock = { now: () => { time += 1; return time; } };
  const reservations = createSignerReservations({ journal, pins, openApproval: text => approval.open(text), settleApproval: (ledgerId, outcome, reason, requestText) => approval.settle({ ledgerId, requestText }, outcome, reason) });
  const observer = { observe: async () => {}, readNodeInfo: async message => (await handle({ method: 'nodeCall', params: [{ message, data: {} }] })).response };
  const adapter = createPaymentEvidenceCreateAdapter({ reservations, approval, demos, observer, journal, pins, transportBinding: { TEST: 'binding' }, clock, rpcUrl: ENDPOINT,
    isWalletLocked: () => false, owner: { getContext: async () => ({ ...pins, connectionId: chain.connection }), checkRoute: async () => chain.connection }, fetchImpl, stamps: { next: () => { stamp += 1; return stamp; } }, stopped: () => false,
    recordCause: (_answer, error) => { wallet.causes.push(error); }, readQualifiedBuild, readHead: () => readSigningHead({ rpc: handle }), approvalTimer: () => startApprovalTimer(clock) }, transport);
  return Object.assign(wallet, { adapter, reservations, reservation: () => reservations.current(address), readNetworkInfo: () => observer.readNodeInfo('getNetworkInfo') });
}

/** Every message of an error and its causes, outermost first, as one text. */
export function causeText(error) {
  const messages = [];
  for (let link = error; link instanceof Error; link = link.cause) messages.push(link.message);
  return messages.join(' < ');
}
