// Buyer sessions a host builds itself, for `openCompletedBuyerWorld`'s `hostSession` option: its own TP-1 binding over the connection
// owner, the authority token of that binding, the keyless purchase source and the tie of the binding to the wallet journal. The world's
// Node wallet composition then only signs and sends. Each takes `{ owner, journal, buyer, sources, feeCeilingOs, tied }` and resolves
// `{ binding, authority, source, close() }`; `close` ends the tie first. With `tied: false` the host ties nothing.
import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { createAuthorityReader } from '../../packages/dacs-client/src/index.mjs';
import * as nodeWallet from '../../packages/dacs-client/src/wallet/node-wallet-session.mjs';

/** Binds the approved TP-1 profile over `owner`'s connection for the wallet that `claim()` names at each read. */
export const bindFor = ({ owner, claim, sources }) => bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(),
  readAuthority: createAuthorityReader({ authority: nodeWallet.createNodeAuthorityCapability({ owner, claim }), identityRecord: TP1_APPROVED_IDENTITY_RECORD, claim, ...sources }) });

async function hostSession({ owner, journal, buyer, feeCeilingOs, tied = true }, bind) {
  const binding = await bind(), admission = Object.freeze({ binding, currentLocal: owner.currentLocal });
  const authority = await nodeWallet.admitTp1Authority(admission);
  const tie = tied ? nodeWallet.tieBuyerJournal({ owner, authority, binding, journal, buyer }) : null;
  const { sourceCapability } = await nodeWallet.createKeylessPurchaseSource({ admission, owner, journal, stopped: () => false, feeCeilingOs });
  return { binding, authority, source: sourceCapability, close: async () => { tie?.release(); await sourceCapability.close?.(); } };
}

/** A host whose binding is made for its buyer at once, as one that keeps a session for each of its buyers. */
export const webSession = (parts) => hostSession(parts, () => bindFor({ ...parts, claim: () => parts.buyer }));

/** A host whose binding is made before a wallet is known and that names its wallet before it admits the binding. */
export function desktopSession(parts) {
  let attached = null;
  return hostSession(parts, async () => {
    const binding = await bindFor({ ...parts, claim: () => attached });
    attached = parts.buyer;
    return binding;
  });
}

export const HOSTS = Object.freeze({ web: webSession, desktop: desktopSession });
