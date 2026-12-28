// Unshipped test helper: the seller's real wallet session over real journal files and the scripted node, with the largest signed
// record of each kind the seller writes and a reader of the rows each write leaves in the two wallet journals.
import { installJournalLimitsHook } from './durable-journal-limits-hook.mjs';

installJournalLimitsHook();
const { setJournalLimits } = await import('./durable-journal-limits.mjs');
const { join } = await import('node:path');
const { DatabaseSync } = await import('node:sqlite');
const { ARTIFACT_SEPARATORS, FINALITY_COMMITMENT_SEPARATOR, canonicalize, compositeVerificationAddress, contentHash, finalityCommitmentAddress, generateCanonicalJobId,
  signComponentArtifact, signedBytes } = await import('@kynesyslabs/dacs');
const { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL, T0, sellerPublications } = await import('./seller-node-wallet-world.mjs');
const { walletSessionWorld } = await import('./seller-wallet-session-world.mjs');
const { fixtureListing } = await import('../fixtures/listings.mjs');
const { buyer } = await import('./protocol-fixture.mjs');
const { createOperatorBuyerAccess } = await import('../../src/devnet-demo/buyer-access.mjs');
const { DEVNET_PURCHASED_REPORT_KIND } = await import('../../src/devnet-demo/deliverable.mjs');
const { MAX_STORAGE_ARTIFACT_BYTES } = await import('../../src/dacs/wallet-transactions.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../../src/dacs/purchase-protocol.mjs');

export { setJournalLimits };
const LONGEST_ID = 128;
const hex = (digit) => digit.repeat(64);

/** The canonical job id number `index`. */
export const jobId = (index) => generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, index) });

// `build(text)` with the longest text for which its canonical bytes fit one storage CREATE.
function largest(build, fill = 'x') {
  const free = MAX_STORAGE_ARTIFACT_BYTES - Buffer.byteLength(canonicalize(build('')), 'utf8');
  const width = Buffer.byteLength(JSON.stringify(fill), 'utf8') - 2;
  return build(fill.repeat(Math.floor(free / width)));
}

const signedComponent = (artifact, separator, signer) => signComponentArtifact(artifact, separator, { signer: signer.claim, algorithm: 'ed25519', sign: signer.signBytes });

/** The largest records of one job the seller writes, by kind, each as the anchor's publish input; `fill` is the repeated text of the report. */
export async function jobRecords(signer, job, { fill = 'x', report: reportText } = {}) {
  const listing = { listingId: 'L'.repeat(LONGEST_ID), version: Number.MAX_SAFE_INTEGER, contentHash: hex('c') };
  const vet = (party) => signedComponent({ recordVersion: '1', jobId: job, evaluatedParty: party, bundleHash: hex('b'), requirementHash: hex('d'), freshness: [], supplementary: [],
    dealSpecific: [], overallDecision: 'pass', generatedAt: T0 }, ARTIFACT_SEPARATORS.CompositeVerificationRecord, signer);
  const commitment = await signedComponent({ finalityCommitmentVersion: '1', jobId: job, agreementHash: hex('a'), listingRef: listing, parties: [buyer.claim, signer.claim],
    pattern: 'fixed-price', createdAt: T0 }, FINALITY_COMMITMENT_SEPARATOR, signer);
  const reportOf = (text) => ({ reportVersion: '1', kind: DEVNET_PURCHASED_REPORT_KIND, jobId: job, agreementHash: hex('a'), listing, title: 'Fixture market report', settlementId: 's'.repeat(LONGEST_ID),
    producer: signer.claim, content: { mediaType: 'text/plain; charset=utf-8', text } });
  const report = reportText === undefined ? largest(reportOf, fill) : reportOf(reportText);
  const deliveryBinding = { version: '1', profile: 'dacs-native-delivery-publication/v1', jobId: job, listing, agreementHash: hex('a'), phase: 'deliver-storage-program', phaseIndex: 3,
    fulfilmentId: 'f'.repeat(LONGEST_ID), purchaseAmount: { amount: '9'.repeat(30), currency: 'DEM' }, payloadHash: contentHash(report) };
  const evidence = await signedComponent({ evidenceVersion: '1', jobId: job, phase: 'deliver-storage-program', outcome: 'success', dacsSdkAuditSourceHash: hex('e'),
    deliverableContentHash: contentHash(report), deliverableAnchor: { kind: 'storage-program', locator: deliverableAddress(job) }, observedAt: T0 }, ARTIFACT_SEPARATORS.SettlementEvidence, signer);
  return {
    buyerVet: { logicalAddress: compositeVerificationAddress(job, buyer.claim), artifact: await vet(buyer.claim), artifactKind: 'CompositeVerificationRecord' },
    sellerVet: { logicalAddress: compositeVerificationAddress(job, signer.claim), artifact: await vet(signer.claim), artifactKind: 'CompositeVerificationRecord' },
    commitment: { logicalAddress: finalityCommitmentAddress(job), artifact: commitment, artifactKind: 'FinalityCommitmentRecord' },
    delivery: { logicalAddress: deliverableAddress(job), artifact: report, artifactKind: 'Deliverable', deliveryBinding },
    evidence: { logicalAddress: deliveryEvidenceAddress(job), artifact: evidence, artifactKind: 'SettlementEvidence' },
  };
}

/** A signed Listing record; `size` 'largest' fills it up to the seller's own Listing limit. */
export function listingRecord(signer, { listingId = 'fixture-report', size = 'small', fill = 'x' } = {}) {
  const build = (url) => {
    const draft = fixtureListing(signer, { now: T0, listingId });
    delete draft.signature;
    if (url !== null) draft.offering.extendedDescriptionUrl = `https://seller.example/${url}`;
    const value = signer.signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('base64url');
    return { ...draft, signature: { algorithm: 'ed25519', signer: signer.claim, value } };
  };
  return { logicalAddress: `dacs1:listing:${listingId}:1`, artifact: size === 'largest' ? largest(build, fill) : build(null), artifactKind: 'Listing' };
}

// The demo artifact publication of the seller fixtures, with or without delivery evidence.
function publicationsFor(deliveryEvidence) {
  const publications = sellerPublications(), { demoArtifactPublication } = publications;
  const artifactKinds = demoArtifactPublication.artifactKinds.filter((kind) => kind !== 'SettlementEvidence');
  return { ...publications, demoArtifactPublication: { ...demoArtifactPublication, artifactKinds: deliveryEvidence ? [...artifactKinds, 'SettlementEvidence'] : artifactKinds } };
}

/** A wallet session world (walletSessionWorld) whose anchor serves every job of the fixture buyer; `deliveryEvidence` also publishes that kind. */
export function roomWorld(t, { deliveryEvidence = false, ...options } = {}) {
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: () => buyer.address });
  return walletSessionWorld(t, { ...options, options: { buyerAccess, publications: publicationsFor(deliveryEvidence), ...options.options } });
}

/** Publishes one record through the port's own anchor; resolves the anchor's answer. */
export const publish = (world, record, options = {}) => world.port.artifactAnchor.publish({ ...record, authorizeSigning: () => true, operationClass: 'job-create',
  currentAuthorization: () => true, ...options });

const rowsOf = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT key, value, bytes FROM records ORDER BY seq').all().map(({ key, value, bytes }) => ({ key, bytes, value: JSON.parse(value) })); } finally { db.close(); }
};
/** Every row of the two wallet journals in `directory`, read from their files: `{ history, native, artifact }`, each `[{ key, bytes, value }]`. */
export function journalRows(directory) {
  const composition = rowsOf(join(directory, COMPOSITION_JOURNAL));
  return { history: composition.filter(({ key }) => key.startsWith('eb/')), native: composition.filter(({ key }) => !key.startsWith('eb/')), artifact: rowsOf(join(directory, ARTIFACT_JOURNAL)) };
}
