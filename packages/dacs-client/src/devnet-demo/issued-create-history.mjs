// What the saved dispatch records of one signed CREATE say about its send.
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from '@kynesyslabs/dacs';
import { agreementRequestHash } from '../dacs/agreement-create-delivery.mjs';
import { ownWalletCall } from '../dacs/own-wallet-delivery.mjs';
import { normalizeDemosAddress } from '../dacs/read-only-address.mjs';
import { activeRig } from '../util/network-selection.mjs';
import { provedCreateEnd } from '../wallet/create-end.mjs';
import { closedCreate, uncalledRequest } from '../wallet/key-calls.mjs';
import { confirmationTransaction } from '../wallet/payload-helpers.mjs';
import { SDK_GAS_OS, signedFeeOs, storageFeeOs } from '../wallet/signed-write-fees.mjs';
import { keyCallLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { samePins } from './payment-attribution.mjs';
import { laneArtifacts } from './payment-dispatch-proof.mjs';

const INTENT_PREFIX = 'devnet/native-transfer/', PAYMENT_KEY_PREFIX = 'devnet/payment-key/';
const TRANSFER_HASH = /^[0-9a-f]{64}$/;
const STAGE = /^((?:recovery-)?(?:confirm|dispatch))-(started|withheld|unknown|acknowledged)$/;

function confirms(answer, signed) {
  const data = answer?.response?.data;
  return answer?.result === 200 && data?.valid === true && isDeepStrictEqual(confirmationTransaction(data, Boolean(activeRig())), signed);
}

/**
 * Reads one journal's payer lane `records` for the CREATE `signed`, saved there as `artifactHash` (undefined when that journal has no copy).
 * Returns null when the lane, or a record of this CREATE, is incomplete in itself or contradicts another one. Otherwise `held` says that a
 * record kept these bytes back, and `sent` that a dispatch was started and not withheld. An unknown answer, or a stop before the answer was
 * saved, contradicts nothing: the caller proves the inclusion on the chain. Neither value proves a send or an end.
 */
export function createDispatch(records, signed, artifactHash) {
  const artifacts = laneArtifacts(records, signed.content.from);
  if (!artifacts) return null;
  const started = new Set(), withheld = new Set(), finished = new Set();
  const history = artifacts.get(artifactHash)?.records ?? [];
  let held = false;
  for (const { state, passId, confirmation, operationId } of history) {
    if (operationId !== history[0].operationId) return null;
    if (state === 'signed' || state === 'observed') continue;
    if (state === 'signed-held') { held = true; continue; }
    const [, stage, end] = STAGE.exec(state) ?? [];
    if (!stage) return null;
    const pass = `${stage}:${passId}`;
    if (end === 'started') { started.add(pass); continue; }
    if (!started.has(pass) || finished.has(pass) || (state === 'confirm-acknowledged' && !confirms(confirmation, signed))) return null;
    finished.add(pass);
    if (end === 'withheld') { held = true; withheld.add(pass); }
  }
  return { held, sent: [...started].some(pass => /^(?:recovery-)?dispatch:/.test(pass) && !withheld.has(pass)) };
}

// A restored record keeps the request itself. The embedded wallet also keeps
// the exact storage plan and debit it showed the buyer. Check both parts.
export function matchesApproval(approved, requestHash, content) {
  const { storageAddress, programName, nonce, storageBytes, storageFeeOs: fee, exactCreate, exactStorageBytes, data, debit, ...request } = approved;
  if (agreementRequestHash(request) !== requestHash) return false;
  if (isDeepStrictEqual(approved, request)) return true;
  const op = request.transaction.content.data[1], cost = storageFeeOs(op.data);
  const fees = content.transaction_fee;
  const networkFeeOs = signedFeeOs(fees.network_fee), rpcFeeOs = signedFeeOs(fees.rpc_fee), additionalFeeOs = signedFeeOs(fees.additional_fee);
  if ([networkFeeOs, rpcFeeOs, additionalFeeOs].includes(null)) return false;
  const total = cost + SDK_GAS_OS + BigInt(networkFeeOs) + BigInt(rpcFeeOs) + BigInt(additionalFeeOs);
  return storageAddress === content.to && programName === op.programName && nonce === content.nonce
    && exactCreate === JSON.stringify(op) && exactStorageBytes === JSON.stringify(op.data) && data === JSON.stringify(content.data)
    && storageBytes === Buffer.byteLength(exactStorageBytes) && fee === String(cost)
    && isDeepStrictEqual(debit, { storageFeeOs: fee, gasOs: String(SDK_GAS_OS), networkFeeOs, rpcFeeOs, additionalFeeOs, totalOs: String(total) });
}

// A destination has its own key-call row, separate from the signed wallet lane.
// Match this purchase's call to its signed bytes. Other calls by this wallet need their own end.
export function readableCall(key, row, pins, signed, claim, intents, calls) {
  const { from, to } = signed.content;
  const [, , address, nativeAddress] = JSON.parse(key.slice(key.indexOf('[')));
  const other = address !== from;
  const lane = keyCallLane({ ...pins, address, nativeAddress });
  if ((key !== lane && key !== walletLaneKey(lane)) || typeof nativeAddress !== 'string' || !/^stor-[0-9a-f]{40}$/.test(nativeAddress)
    || calls.has(lane) || typeof row.requestHash !== 'string' || !TRANSFER_HASH.test(row.requestHash)) return false;
  calls.add(lane);
  const own = nativeAddress === to;
  if (other && (own || normalizeDemosAddress(address) !== address || normalizeDemosAddress(from) === address)) return false;
  if (own !== (row.requestHash === claim.requestHash)) return false;
  if (row.stage === 'key-closed') return !own && closedCreate(row);
  if (other && row.stage === 'request-taken') return Number.isSafeInteger(row.nonce) && row.nonce > 0 && uncalledRequest(row, row.requestHash, row.nonce);
  if (row.stage !== 'key-called' || !row.requestId || typeof row.hash !== 'string' || !TRANSFER_HASH.test(row.hash)
    || !ownWalletCall(row, ['stage', 'requestHash', 'requestId', 'hash', 'nonce', 'referenceBlock'], !other, !other)) return false;
  const intent = intents.get(INTENT_PREFIX + row.hash);
  const tx = own ? signed : intent?.signedTransaction;
  const content = tx ? tx.content : JSON.parse(row.contentJson);
  if (content.type !== 'storageProgram' || content.from !== address || content.to !== nativeAddress
    || content.network !== pins.network || content.chainIdentity !== pins.chainIdentity
    || (tx && tx.hash !== row.hash) || sha256Hex(JSON.stringify(content)) !== row.hash
    || (Object.hasOwn(row, 'contentJson') && row.contentJson !== JSON.stringify(content))
    || (Object.hasOwn(row, 'nonce') && row.nonce !== content.nonce)
    || (Object.hasOwn(row, 'referenceBlock') && row.referenceBlock !== content.reference_block)) return false;
  if (other) return Number.isSafeInteger(row.nonce) && row.nonce > 0 && Number.isSafeInteger(row.referenceBlock) && row.referenceBlock >= 0
    && content.data?.[1]?.operation === 'CREATE_STORAGE_PROGRAM' && (!Object.hasOwn(row, 'closing') || provedCreateEnd(row));
  if (own) return !Object.hasOwn(row, 'closing');
  if (!intent) return provedCreateEnd(row);
  if (intent.stage === 'failed') {
    // The intent must also pass earlierEnd in the source scan.
    return !Object.hasOwn(row, 'closing') || (provedCreateEnd(row) && row.closing.build === intent.closing?.build
      && isDeepStrictEqual(row.closing.block, intent.closing.block));
  }
  if (Object.hasOwn(row, 'closing') || !samePins(intent.networkBinding, pins)) return false;
  const r = intent.receipt;
  return intent.stage === 'observed' && intent.hash === row.hash && intent.nonce === content.nonce
    && r?.hash === row.hash && r.nonce === content.nonce && r.payer === address && r.payee === nativeAddress
    && r.network === pins.network && r.chainIdentity === pins.chainIdentity && Number.isSafeInteger(r.blockNumber) && TRANSFER_HASH.test(r.blockHash);
}

// One issuance answer reads the journal several times, also under the payer
// lock. Every scan and lookup must show the payment key rows of the first read.
export function agreeingKeyRows(journal, firstRows) {
  const isKey = key => key.startsWith(PAYMENT_KEY_PREFIX);
  const first = firstRows.filter(([key]) => isKey(key)), saved = new Map(first);
  const agree = (seen, expected) => {
    if (!isDeepStrictEqual(seen, expected)) throw new Error('the payment key rows disagree with the first read');
  };
  return {
    withWalletLock: (key, work) => journal.withWalletLock(key, work),
    async entries() {
      const rows = await journal.entries();
      agree(rows.filter(([key]) => isKey(key)), first);
      return rows;
    },
    async get(key) {
      const row = await journal.get(key);
      if (isKey(key)) agree(row ?? undefined, saved.get(key));
      return row;
    },
  };
}
