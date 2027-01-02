import { OperationError } from '../client-errors.mjs';
import { isRecord, OS_INTEGER } from '../dacs/chain.mjs';
import { createDemDeliveryContextRouteCaller } from '../dacs/dem-delivery-context-consumer.mjs';
import { createDirectoryClient } from '../dacs/directory.mjs';
import { createNativePaymentEvidenceConsumer } from '../dacs/native-payment-evidence-consumer.mjs';
import { createDevnetNativeCommitmentCapability } from '../devnet-demo/commitment-consumer.mjs';
import { PAID_WRITE_FEE_CEILING_OS } from '../index.mjs';
import { POSITIVE_OS_AMOUNT } from '../public-admission.mjs';
import { normalizeDemosAddress } from '../signatures.mjs';
import { activeRig } from '../util/network-selection.mjs';
import { approvedSourcePolicy, readExpectedPins } from '../wallet/approved-record-pins.mjs';
import { createDevnetDeliveryTransport } from '../wallet/devnet-delivery-transport.mjs';
import { admitTp1Authority, DEVNET_DELIVERY_POLICY, DEVNET_SETTLEMENT_POLICY } from '../wallet/node-wallet-session.mjs';

const OPTION_NAMES = ['hostInputs', 'session', 'owner', 'journal', 'directoryOrigin', 'buyerMandateCapOs'];
const PAYMENT_PHASE_INDEX = 2;
const DELIVERY_PHASE_INDEX = 3;

function hasMethods(value, names) {
  return isRecord(value) && names.every(name => typeof value[name] === 'function');
}

function checkHost(hostInputs) {
  if (!isRecord(hostInputs) || !Object.isFrozen(hostInputs)) throw new TypeError('host_inputs_invalid');
  const { transportAuthority, feeCeilingOs } = hostInputs;
  if (typeof transportAuthority !== 'string' || !transportAuthority) throw new TypeError('transport_authority_invalid');
  if (typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs)) throw new TypeError('fee_ceiling_os_invalid');
}

function checkOptions({ hostInputs, session, owner, journal, directoryOrigin, buyerMandateCapOs }) {
  checkHost(hostInputs);
  if (!isRecord(session)) throw new TypeError('session_invalid');
  if (!isRecord(session.binding)) throw new TypeError('binding_invalid');
  if (!hasMethods(session.effectBoundary, ['signerFor'])) throw new TypeError('effect_boundary_invalid');
  if (!hasMethods(session.wallet, ['getPublicAccount'])) throw new TypeError('session_wallet_invalid');
  if (!hasMethods(owner, ['currentLocal', 'getContext', 'acquireConnectionFence', 'fetchImpl'])) throw new TypeError('owner_invalid');
  if (!hasMethods(journal, ['get', 'put', 'entries', 'withWalletLock'])) throw new TypeError('journal_invalid');
  const rig = activeRig();
  if (rig ? !rig.directoryOrigins.includes(directoryOrigin) : typeof directoryOrigin !== 'string' || !directoryOrigin.startsWith('https://')
    || !URL.canParse(directoryOrigin) || new URL(directoryOrigin).origin !== directoryOrigin) {
    throw new TypeError('directory_origin_invalid');
  }
  if (buyerMandateCapOs === undefined) throw new TypeError('buyer_mandate_cap_required');
  if (typeof buyerMandateCapOs !== 'string' || !OS_INTEGER.test(buyerMandateCapOs)) throw new TypeError('buyer_mandate_cap_malformed');
  if (hostInputs.feeCeilingOs !== PAID_WRITE_FEE_CEILING_OS) throw new TypeError('receipt_fee_ceiling_mismatch');
  const pins = readExpectedPins(session.binding, owner);
  const { endpoint } = pins;
  if (rig ? !rig.rpcOrigins.some(origin => endpoint === `${origin}/`) : !endpoint.startsWith('https://') || !URL.canParse(endpoint) || endpoint !== new URL(endpoint).origin + '/') {
    throw new TypeError('source_endpoint_invalid');
  }
  return pins;
}

function walletAddress(wallet) {
  try {
    const account = wallet.getPublicAccount();
    if (isRecord(account)) return normalizeDemosAddress(account.address);
  } catch (cause) {
    throw new TypeError('session_wallet_invalid', { cause });
  }
  throw new TypeError('session_wallet_invalid');
}

function accessFor(boundAddress) {
  return Object.freeze({
    assertWallet(wallet) {
      if (wallet !== boundAddress) {
        throw new OperationError('buyer_access_closed', 'this buyer accepts only its own opened wallet; this step signed and sent nothing');
      }
    },
  });
}

function createSource({ session, owner, journal }, expected, authority) {
  const { binding, effectBoundary } = session;
  return createDevnetDeliveryTransport({
    admission: { binding, currentLocal: owner.currentLocal },
    expected, transportOwner: owner, journal, boundary: effectBoundary, authorityBinding: binding, fetchImpl: owner.fetchImpl,
    ...approvedSourcePolicy(),
    settlementPublication: {
      policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem',
      railId: 'demos-native:DEM', phaseIndex: PAYMENT_PHASE_INDEX, authority,
    },
    deliveryPublication: {
      policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program',
      phaseIndex: DELIVERY_PHASE_INDEX, authority,
    },
  });
}

/**
 * Builds frozen buyer protocol inputs for one open testnet wallet. The returned close() releases only the source transport.
 * Rejects with TypeError for malformed options or mismatched fees and propagates binding and admission failures.
 */
export async function createBuyerProtocolInputs(options) {
  if (arguments.length !== 1 || !isRecord(options) || Reflect.ownKeys(options).some(name => !OPTION_NAMES.includes(name))) {
    throw new TypeError('buyer_protocol_inputs_options_invalid');
  }
  const expected = checkOptions(options);
  const { session, owner, directoryOrigin, buyerMandateCapOs } = options;
  const { binding, wallet } = session;
  const address = walletAddress(wallet);
  const authority = await admitTp1Authority({ binding, currentLocal: owner.currentLocal });
  const demDeliveryContext = createDemDeliveryContextRouteCaller({ authority, binding });
  const directory = Object.freeze(createDirectoryClient({ origin: directoryOrigin }));
  const receiptFeeCeilings = Object.freeze({
    payFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS, anchorFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
  });
  const nativeSellerCommitment = createDevnetNativeCommitmentCapability({ authority, binding });
  const buyerAccess = accessFor(address);
  const sourceCapability = createSource(options, expected, authority);
  const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl: sourceCapability.pins.endpoint, sourceCapability });
  let closing;
  function close() {
    return closing ??= sourceCapability.close();
  }
  return Object.freeze({
    authority, sourceCapability, nativePaymentEvidence, demDeliveryContext, directory,
    receiptFeeCeilings, buyerMandateCapOs, close, nativeSellerCommitment, buyerAccess,
  });
}
