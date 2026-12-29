// Values the seller tests build for a party of a purchase.
import * as core from '@kynesyslabs/dacs';
import { sellerApi as seller } from './seller-internal-api.mjs';

/** The amount in OS (10^9 per DEM) of a DEM amount string such as `'2.5'`. */
export const demToOs = (amount) => { const [whole, fraction = ''] = amount.split('.'); return (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString(); };

/** The party's signed identity presentation. `metadata`, when given, is stored on its first claim before the party signs. */
export const identityFor = (party, presentedAt, sessionSeed, metadata) => {
  const unsigned = seller.buildUnsignedIdentityBundle({ address: party.address, presentedAt, sessionSeed });
  if (metadata !== undefined) {
    unsigned.bundle.claims[0].metadata = metadata;
    unsigned.bundleHash = core.sha256Hex(core.canonicalize(unsigned.bundle));
    unsigned.message = 'dacs-bundle-presentation:v1:' + unsigned.bundleHash;
  }
  return seller.attachIdentityPresentation(unsigned, party.signWallet(unsigned.message));
};
