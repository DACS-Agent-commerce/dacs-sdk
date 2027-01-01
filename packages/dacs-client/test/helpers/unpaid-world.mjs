import { createProvenUnpaid } from '../../src/dacs/unpaid-closing.mjs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { buildNativeTransferPayload, createCoordinateStore } from '../../src/dacs/wallet-transactions.mjs';
import { bindingId, DEMOS_NETWORK_BINDING_VERSION } from '../../src/dacs/network-binding.mjs';
import { nativeWalletLaneKey } from '../../src/wallet/effect-history.mjs';
import { createPurchaseOperations } from '../../src/host/purchase-ops.mjs';
import { TWO_SIDED_PURCHASE_SCHEMA } from '../../src/purchase-state-schema.mjs';
import { createSqlitePurchaseStore } from '../../src/seams/purchase-store-not-wired.mjs';
import { transferClaimsKey } from '../../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { configure, DEFAULT_PROFILE, purchaseDatabase } from './purchase-tx-fixtures.mjs';

export { NO_PAYMENT_REQUEST, HANDED_TO_WALLET } from '../../src/dacs/unpaid-closing.mjs';

export function emptyWalletChecks(db, now = Date.now) {
  const journal = { entriesSync: () => [] };
  return { provenUnpaid: createProvenUnpaid({ db, journal, claimsKey, now }) };
}

export const now = () => Date.UTC(2026, 0, 1);
export const claimsKey = address => transferClaimsKey({ network: 'test', chainIdentity: 'chain' }, address);
export const claim = delta => ({ expiresAt: new Date(now() + delta).toISOString() });
const signers = new Map();
function newSender() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = '0x' + Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  signers.set(address, privateKey);
  return address;
}
export const buyer = newSender();
export const other = newSender();
export const signText = (from, message) => sign(null, Buffer.from(message, 'utf8'), signers.get(from)).toString('hex');
export const digest = content => createHash('sha256').update(JSON.stringify(content)).digest('hex');
const network = 'test', chainIdentity = 'c'.repeat(64);
const pins = { network, chainIdentity, pinVersion: 'v1', transportAuthority: 'test', endpoint: 'https://example.invalid/' };
const declaration = { ...pins, bindingVersion: DEMOS_NETWORK_BINDING_VERSION, bindingId: bindingId(pins) };
const networkBinding = { ...declaration, connectionId: 'test', observedAt: now(), expiresAt: now() + 10000,
  source: { kind: 'block-zero-hash', blockNumber: 0, blockHash: chainIdentity, fallbackDocumentation: null } };

export function issuedTransfer(stage, signedTransaction, networkBinding, submissionStage = stage) {
  const { hash, content } = signedTransaction;
  const row = { stage, signedTransaction, hash, nonce: content.nonce, networkBinding };
  if (stage === 'observed') row.receipt = { hash, nonce: content.nonce, blockNumber: 2, blockHash: null,
    payer: content.from, payee: content.to, amount: content.amount, network: networkBinding.network, chainIdentity: networkBinding.chainIdentity,
    attribution: 'tuple-only', finality: 'not-established', commitmentOnChain: false };
  if (content.type === 'storageProgram') {
    row.storageWriteGas = null;
    row.storageWriteReferenceBlock = content.reference_block ?? null;
    if (['broadcast-answered', 'broadcast-accepted'].includes(submissionStage)) {
      row.storageWriteSubmission = submissionStage === 'broadcast-answered' ? 'unknown' : 'accepted';
      row.storageWriteSubmissionProfile = 'hash-or-validator-relay/v3';
    }
  }
  return row;
}

const gas = '1000000000';
const edit = (operation, account, amount, type = 'balance') => ({ type, operation, isRollback: false, account, txhash: '', amount });

export function walletContent(payload) {
  const { from, to, amount } = payload;
  return { ...structuredClone(payload), from_ed25519_address: from,
    transaction_fee: { network_fee: gas, rpc_fee: gas, additional_fee: '0', rpc_address: null },
    gcr_edits: [edit('remove', from, amount), edit('add', to, amount), edit('remove', from, gas), edit('add', from, 1, 'nonce')] };
}

export function signedWrite(content, sign) {
  const hash = digest(content);
  return { content, hash, signature: { type: 'ed25519', data: sign(hash) }, status: '', blockNumber: null };
}

export function transfer(stage, type = 'native', from = buyer, artifact = 'Agreement', options = {}) {
  const storage = type === 'storageProgram';
  const { nonce = 2, timestamp = now(), binding = networkBinding, transportBinding = declaration,
    to = storage ? 'stor-' + '3'.repeat(40) : '0x' + '3'.repeat(64), sign = hash => signText(from || buyer, hash) } = options;
  const content = walletContent(buildNativeTransferPayload({ from, to, nonce, amountOs: storage ? 0 : 1, encoding: 'os-string', timestamp }).content);
  const extras = {};
  content.type = type;
  content.reference_block = 1;
  if (storage) {
    const metadata = { artifactKind: artifact, networkBinding: { ...transportBinding } };
    if (artifact === 'Listing') {
      metadata.artifactBinding = { authority: 'test' };
      extras.storageWriteTries = { count: 0, lastAt: now() };
    }
    const op = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName: options.programName ?? 'test', encoding: 'json',
      data: options.data ?? { phase: artifact === 'SettlementEvidence' ? 'pay-dem' : 'test' }, metadata, acl: { mode: 'public' }, salt: '', storageLocation: 'onchain' };
    Object.assign(content, { data: [type, op], network: binding.network, chainIdentity: binding.chainIdentity });
    content.gcr_edits[0].amount = gas;
    content.gcr_edits[1] = { type, target: to, isRollback: false, txhash: '',
      context: { operation: op.operation, sender: from, data: { variables: op, metadata } } };
  }
  const signedTransaction = signedWrite(content, sign);
  if (stage === 'failed') extras.failure = { withheld: true };
  return structuredClone({ ...issuedTransfer(stage, signedTransaction, binding, options.submissionStage), ...extras });
}
export const intentFor = row => `devnet/native-transfer/${row.hash}`;
export const laneFor = row => nativeWalletLaneKey(row.networkBinding, row.signedTransaction.content.from);
export const key = intentFor(transfer('broadcast-started'));
export const lane = nativeWalletLaneKey(pins, buyer);
export const accountId = 'account';

function connect({ db, store, dir, path }, mode) {
  db.exec('PRAGMA busy_timeout = 5000');
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode });
  const ops = createPurchaseOperations({ db, store, now, handoffSecret: 'fixture'.repeat(6), handoffTtlMs: 60000 });
  const coordinates = createCoordinateStore({ db, now });
  const save = id => coordinates.save({ operationId: id, kind: 'payment', network: 'test', from: buyer,
    nonceFence: 1, expectedNonce: 2, target: 'seller', payload: { amount: '1' } });
  function handout(id) {
    return store.transaction(db, () => {
      save(id);
      ops.transition(id, 'approved', 'payment_handoff', { state: {
        protocol: { session: 'settle-pending', paymentRequest: 'handed to the wallet' },
      } });
    });
  }
  return { db, dir, path, ops, coordinates, save, handout, journal, now, claimsKey, transaction: store.transaction };
}

export function reopen(dir) {
  const path = join(dir, 'state.sqlite'), db = new DatabaseSync(path);
  configure(db, DEFAULT_PROFILE);
  return connect({ db, path, dir, store: createSqlitePurchaseStore() }, 'open');
}

export function world(t) {
  const w = connect(purchaseDatabase(t, DEFAULT_PROFILE, { schema: TWO_SIDED_PURCHASE_SCHEMA }), 'create');
  t.after(() => w.journal.close());
  w.db.exec("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('account','issuer','subject','today')");
  return w;
}

export function purchase(w, status = 'agreement_pending', patch = {}, wallet = buyer) {
  const protocol = { session: status === 'agreement_pending' ? 'vet-pending' : 'settle-pending',
    paymentRequest: 'no payment request yet', ...patch };
  const idempotencyKey = String(w.db.prepare('SELECT count(*) AS n FROM operations').get().n);
  return w.ops.createIdempotent({ accountId, kind: 'purchase', status, idempotencyKey, request: { idempotencyKey },
    terms: { buyer: { wallet } }, termsHash: 'terms', state: { protocol, kept: true },
    expiresAt: new Date(now() + 60000).toISOString() }).operation;
}

export function approved(w) {
  const operation = purchase(w, 'approved');
  const { id } = operation;
  w.db.prepare("INSERT INTO challenges (id,nonce,purpose,binding,message,issued_at,expires_at) VALUES (?,?,'pay','{}','pay','today','later')").run(id, id);
  w.db.prepare("INSERT INTO approvals VALUES (?,?,?,?,'terms','fixture','today')").run(id, id, id, buyer);
  return operation;
}
