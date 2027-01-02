import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { createEffectHistory } from '../../src/dacs/effect-history.mjs';
import { SELLER_WALLET_LANE as lane } from '../../src/devnet-demo/artifact-anchor.mjs';
import { TEST_BINDING, testEffectBoundary, testRunCreate } from './agent-signing.mjs';
import { seller } from './range-listing.mjs';

export { LISTING_PRESENTATION_LANE, dispatchRetainedListingCreate, sellerJournalMode, sellerPublicationAuthority,
  sellerPublications, sellerStageInputs } from '../../src/cli/seller-composition.mjs';

const effects = new URL('../../src/cli/listing-publish-effects.mjs?range', import.meta.url).href;
const ports = new Set(['../dacs/host-stages.mjs', '../devnet-demo/seller-wallet-session.mjs', './seller-composition.mjs']);
let attempt;

// Keep the command's effect opener, stage signers, publisher, dispatch history and authenticated readback.
export async function loseCreateAnswer(state) {
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === effects && ports.has(specifier)) return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  } });
  let openListingPublication;
  try { ({ openListingPublication } = await import(effects)); } finally { hook.deregister(); }
  const sends = [], signatures = [];
  const history = createEffectHistory({ dataDirectory: state.dataDirectory });
  const records = () => history.read(lane);
  const sign = bytes => {
    const text = Buffer.from(bytes).toString('utf8');
    signatures.push(text);
    const value = Buffer.alloc(64, signatures.length);
    state.signatures.set(text, value.toString('base64url'));
    return value;
  };
  state.open = input => {
    attempt = { dataDirectory: state.dataDirectory, sends, records };
    return openListingPublication({ ...input, authorize: async () => true, openKey: async () => ({ claim: seller, sign, close() {} }) });
  };
  state.readPublishedListing = async ({ logicalAddress, signedProjection }) => {
    state.events.push('readback');
    const observation = state.observations?.shift();
    if (observation) throw Object.assign(new Error('Read unavailable'), { observation });
    const tx = JSON.parse(sends[0]);
    assert.deepEqual(signedProjection, tx);
    const listing = tx.content;
    const transactionRef = { kind: 'demos', value: tx.hash };
    return { status: 'present', listing, demosEvidence: { signedTransaction: sends[0] },
      receipt: { receiptVersion: '1', substrate: 'demos', finalityProfile: 'test', logicalAddress, nativeAddress: 'listing',
        contentHash: contentHash(listing), writer: seller, transactionRef, evidence: transactionRef, blockRef: { id: 'block' },
        state: 'finalized', observationDisposition: 'established', observedAt: Date.now() } };
  };
  return { sends, signatures, records };
}

export const sellerListingRailResolution = () => () => ({
  trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
  inCodeDefinitions: [{ railId: 'demos-native:DEM', railVersion: 1, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }],
});

export const openSellerStages = () => ({ close() {}, finalize: () => ({ session: { journalRoom: { bindOpenOrders() {} } } }) });

export async function readListingCreateHistory() {
  const records = await attempt.records();
  const signed = records.find(record => record.state === 'signed');
  return { signed: signed ? { tx: JSON.parse(Buffer.from(signed.bytes, 'base64')) } : null, records, submission: null };
}

export function createSellerWalletSession() {
  const { dataDirectory, sends } = attempt;
  const { effectBoundary } = testEffectBoundary({ dataDirectory });
  const artifactAnchor = {
    verifyReceipt: assert.fail,
    publish({ artifact, logicalAddress }) {
      const op = { operationId: logicalAddress, lane, kind: 'native-transaction', paidWrite: true, debitOs: '1',
        approvalRef: null, k1Rev: null, pinVersion: TEST_BINDING.profile.pinVersion };
      return effectBoundary.pass(op, () => Buffer.from(canonicalize({ hash: sha256Hex(canonicalize(artifact)), content: artifact, signature: 'fixture' })),
        bytes => {
          sends.push(Buffer.from(bytes).toString('utf8'));
          throw new Error('Answer lost');
        });
    },
    async readRetained({ logicalAddress, artifactKind }, { resend, authorizeResend }) {
      assert.equal(artifactKind, 'Listing');
      assert.equal(resend, true);
      authorizeResend();
      const { signed, records } = await readListingCreateHistory();
      assert.equal(records[0].operationId, logicalAddress);
      sends.push(canonicalize(signed.tx));
      return { status: 'present' };
    },
  };
  return { ...testRunCreate({ effectBoundary }), artifactAnchor, close() {} };
}
