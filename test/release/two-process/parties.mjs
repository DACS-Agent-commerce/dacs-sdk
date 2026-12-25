// Per-run fixture wallets, the seller's private directory with its published Listing, and the buyer's private files. Every key and
// passphrase is random and lives only in owner-only files of the run's scratch directory.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from "@kynesyslabs/dacs";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { PAID_WRITE_FEE_CEILING_OS } from "@kynesyslabs/dacs-client";
import { keystoreOf } from "../../../packages/dacs-client/test/helpers/keystore-world.mjs";
import { railSteward } from "../../../packages/dacs-seller/test/helpers/rail-authority-fixture.mjs";
import { summaryFor } from "../../../packages/dacs-seller/test/fixtures/listings.mjs";
import { listingTermsFromConfig } from "../../../packages/dacs-seller/src/cli/config.mjs";
import { deriveWalletIdentity, generateWalletMnemonic, validateMnemonic } from "../../../packages/dacs-seller/src/cli/node-identity.mjs";
import { publishListingStage, readListingPublication } from "../../../packages/dacs-seller/src/cli/listing-publication-record.mjs";
import { loadServiceProducer } from "../../../packages/dacs-seller/src/cli/service-producer.mjs";
import { SELLER_KEY_ALGORITHM, SELLER_KEY_FORMAT, openSellerKey } from "../../../packages/dacs-seller/src/seller-key.mjs";
import { attachIdentityPresentation, attachListingSignature, buildListingDraft, buildUnsignedIdentityBundle, listingSigningMessage, logicalListingAddress }
  from "../../../packages/dacs-seller/src/dacs/listing.mjs";
import { buildStorageProgramCreatePayload, deriveStorageAddress } from "../../../packages/dacs-seller/src/dacs/wallet-transactions.mjs";
import { signedCreateContent, signedTransaction } from "../../helpers/node-transaction-answer.mjs";

export const SELLER_ORIGIN = "https://seller.example.invalid", BUYER_ORIGIN = "https://buyer.example.invalid";
const LAST_IDENTITY_BLOCK = 2, DAY_MS = 86_400_000, MINUTE_MS = 60_000, BUYER_MANDATE_CAP_OS = "200000000000";
// The fixture's own limits: 50 DEM for one seller write, and an hourly allowance far above one run's writes.
const SELLER_POLICY = Object.freeze({ mode: "policy", maxWriteTotalOs: "50000000000", maxWritesPerHour: 1000, maxTotalOsPerHour: "50000000000000" });
const RECEIPT_FEE_CEILINGS = Object.freeze({ payFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS, anchorFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
const LISTING = Object.freeze({ listingId: "fixture-report", displayName: "Fixture seller", title: "Fixture report", description: "One fixed text report.",
  category: "reports.fixture", tags: ["fixture"], priceDem: "25", deadlineSecAfterCommit: 3600 });
const write = (path, value) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { flag: "wx", mode: 0o600 });

/** Creates one random wallet and returns its phrase, address and claim. */
export async function createWallet() {
  const mnemonic = await generateWalletMnemonic(), { address, claim, privateKey } = await deriveWalletIdentity(mnemonic);
  privateKey.fill(0);
  return { mnemonic, address, claim };
}

const openKey = (dataDirectory, claim) => openSellerKey({ filePath: join(dataDirectory, "seller-key.json"), dataDirectory, keyFormat: SELLER_KEY_FORMAT,
  listingSeller: claim, validateMnemonic, derive: async mnemonic => {
    const identity = await deriveWalletIdentity(mnemonic);
    return { claim: identity.claim, ed25519PrivateKey: identity.privateKey, cleanup: () => identity.privateKey.fill(0) };
  } });

// A report has the same size for every job, because each member that differs has a fixed length.
async function reportSize(service, claim) {
  const produce = await loadServiceProducer(service, claim), listing = { listingId: LISTING.listingId, listingVersion: 1, offering: { title: LISTING.title } };
  const listingRef = { listingId: listing.listingId, version: 1, contentHash: contentHash(listing) };
  return Buffer.byteLength(canonicalize(produce({ agreement: { jobId: "0".repeat(26), listingRef }, listing, settlementId: "demos:" + "0".repeat(64) })));
}

/** Writes the seller's key, signs its Listing and that Listing's CREATE, and stores all five publication stages. */
export async function prepareSeller({ dataDirectory, wallet, rpcUrl, enrollmentAttestationKey }) {
  mkdirSync(dataDirectory, { mode: 0o700 });
  const keyPath = join(dataDirectory, "seller-key.json"), { address, claim, mnemonic } = wallet, record = TP1_APPROVED_IDENTITY_RECORD;
  write(keyPath, { format: SELLER_KEY_FORMAT, algorithm: SELLER_KEY_ALGORITHM, mnemonic });
  const service = { kind: "fixed-text", text: "A report from the fixture seller." };
  const config = { rpcUrl, keyPath, enrollmentAttestationKey, publicOrigin: SELLER_ORIGIN, listener: { mode: "proxy", host: "127.0.0.1", port: 0 },
    receiptFeeCeilings: RECEIPT_FEE_CEILINGS, sellerApproval: SELLER_POLICY, listing: LISTING, service };
  const key = await openKey(dataDirectory, claim), now = Date.now();
  try {
    const sign = text => key.sign(Buffer.from(text)), terms = { ...listingTermsFromConfig(config, claim) };
    delete terms.seller;
    const times = { listingVersion: 1, notBefore: now - MINUTE_MS, notAfter: now + DAY_MS };
    const unsigned = buildUnsignedIdentityBundle({ address, presentedAt: now, sessionNonce: randomBytes(32).toString("hex") });
    const presentationSignature = sign(unsigned.message).toString("base64url");
    const draft = buildListingDraft({ ...terms, ...times, identityBundle: attachIdentityPresentation(unsigned, presentationSignature), expectedSizeBytes: await reportSize(service, claim) });
    const listing = attachListingSignature(draft, sign(listingSigningMessage(draft)).toString("base64url"));
    const logicalAddress = logicalListingAddress(listing), programName = logicalToStorageProgramName(logicalAddress), nonce = 1;
    const payload = buildStorageProgramCreatePayload({ from: address, storageAddress: deriveStorageAddress(address, programName, nonce), programName,
      logicalAddress, signedListing: listing, nonce, timestamp: now });
    const { network, chainIdentity, pinVersion } = record;
    payload.content.data[1].metadata = { logicalAddress, artifactKind: "Listing", contentHash: contentHash(listing), envelopeHash: sha256Hex(canonicalize(listing)),
      networkBinding: { network, chainIdentity, pinVersion } };
    const content = signedCreateContent({ ...payload.content, network, chainIdentity }, { referenceBlock: LAST_IDENTITY_BLOCK });
    const transaction = signedTransaction(content, text => "0x" + sign(text).toString("hex")), signedProjection = structuredClone(transaction);
    const stages = [{ ...times, terms: listingTermsFromConfig(config, claim), presentedAt: now, unsignedIdentityBundle: unsigned.bundle,
      bundleHash: unsigned.bundleHash, message: unsigned.message }, { presentationSignature }, { draft }, { signature: listing.signature },
    { origin: "local-stages", listing, logicalAddress, listingVersion: 1, reference: { nativeAddress: content.to, transactionRef: { kind: "demos-storage-program", value: transaction.hash } },
      signedProjection, contentHash: contentHash(listing), observedAt: now }];
    for (const [index, fields] of stages.entries()) await publishListingStage(dataDirectory, LISTING.listingId, index + 1, fields);
    await readListingPublication(dataDirectory, LISTING.listingId);
    const summary = { ...summaryFor(listing, content.to, { observedAt: now }), transactionReadiness: { disposition: "unassessed", reason: "independent verification required" } };
    return { config, listing, transaction, summary, railAuthority: railSteward(randomBytes(32).toString("hex")).railAuthority() };
  } finally { key.close(); }
}

/** Writes the buyer's keystore, passphrase file and driver config, and returns the driver input for `listing`. */
export function prepareBuyer({ directory, wallet, node, listing, summary }) {
  const passphrase = randomBytes(64).toString("hex"), passphraseFile = join(directory, "passphrase"), configPath = join(directory, "buyer.json");
  const buyerKeystorePath = join(directory, "buyer-keystore.json"), durableStoreDir = join(directory, "buyer-store"), chainRpcOrigin = new URL(node.launch.endpoint).origin;
  mkdirSync(durableStoreDir, { mode: 0o700 });
  write(passphraseFile, passphrase);
  write(buyerKeystorePath, keystoreOf(wallet.mnemonic, { passphrase, address: wallet.address }));
  const { listingId, version, contentHash: hash } = summary;
  write(configPath, { buyerKeystorePath, buyerAddress: wallet.address, buyerPassphraseFd: "3", durableStoreDir, chainRpcOrigin, directoryOrigin: chainRpcOrigin,
    publicOrigin: BUYER_ORIGIN, listingId, trustedNode: node.trustedNode, buyerMandateCapOs: BUYER_MANDATE_CAP_OS });
  const input = { sellerOrigin: listing.seller.publicEndpoint, buyerPublicOrigin: BUYER_ORIGIN, pinnedIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    listing: { listingId, version, seller: listing.seller.identity.presentedBy, contentHash: hash, endpoint: listing.seller.publicEndpoint, provenance: { source: "fixture-kit" } } };
  return { configPath, passphraseFile, input, durableStoreDir };
}
