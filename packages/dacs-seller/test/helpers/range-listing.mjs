import { contentHash } from '@kynesyslabs/dacs';
import { listingTermsFromConfig } from '../../src/cli/config.mjs';
import { buildListingDraft, buildUnsignedIdentityBundle, logicalListingAddress } from '../../src/dacs/listing.mjs';

export const band = () => ({
  bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 10, maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer',
});
export const seller = 'did:demos:agent:' + '12'.repeat(32);
export const config = (pricing = { band: band() }) => ({
  format: 'dacs-seller-config/v1', dataDirectory: '/TEST', keyPath: '/TEST/seller-key.json',
  rpcUrl: 'https://rpc.example.invalid/', publicOrigin: 'https://seller.example.invalid',
  listener: { mode: 'proxy', host: '127.0.0.1', port: 8080 }, directoryOrigin: null,
  listing: { listingId: 'text', displayName: 'Seller', title: 'A report', description: 'Report text',
    category: 'test.text', tags: ['text'], ...pricing, deadlineSecAfterCommit: 21600 },
  service: { kind: 'fixed-text', text: 'report' }, sellerApproval: { mode: 'policy' },
});

const presentedAt = 1700000000000;
const unsigned = ({ claims, sessionNonce } = {}) => buildUnsignedIdentityBundle({
  address: seller.split(':').at(-1), presentedAt, sessionNonce, claims,
});
const presentationSignature = Buffer.alloc(64, 1).toString('base64url');
const inputFor = bundle => ({
  identityBundle: { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: seller, signature: presentationSignature }] } },
  listingVersion: 1, notBefore: presentedAt - 60000, notAfter: presentedAt + 86400000,
});
// The identity of a Listing published before a Listing's identity could hold no session nonce. Such a draft is read and sized, never signed.
export const draftInput = inputFor(unsigned({ sessionNonce: 'ab'.repeat(32) }).bundle);

export function stageFields(settings = config(), claims = []) {
  const { bundle, bundleHash, message } = unsigned({ claims });
  const input = inputFor(bundle);
  const { listingVersion, notBefore, notAfter } = input;
  const terms = listingTermsFromConfig(settings, seller);
  const draft = buildListingDraft({ ...terms, ...input });
  const signature = { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 2).toString('base64url') };
  const listing = { ...draft, signature };
  return [
    { listingVersion, terms, presentedAt, notBefore, notAfter, unsignedIdentityBundle: bundle, bundleHash, message },
    { presentationSignature }, { draft }, { signature },
    { origin: 'local-stages', listing, logicalAddress: logicalListingAddress(listing), listingVersion,
      reference: { nativeAddress: 'listing', transactionRef: { value: 'cd'.repeat(32) } },
      signedProjection: { record: 'listing' }, contentHash: contentHash(listing), observedAt: presentedAt + 1000 },
  ];
}
