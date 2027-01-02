// The closed inventory of the source stores `dacs-seller start` and the host it runs create in a seller data directory. Each row is
// `{ path, kind, requirement, creator }`:
// - `path` is relative to the data directory. A path with `<...>` is a pattern its writer validates: `<lane>` an effect lane name,
//   `<8-digit>` an eight-digit sequence, `<key>` 64 lowercase hex, `<listingId>` the configured Listing, `<known-stage>` a Listing
//   stage name, `<op>` and `<n>` a wire-journal operation and its index, `<safe-id>` an SDK store id, and `{a,b}` one of the names.
// - `kind` is `plain` (a file), `sqlite` (a SQLite database with its side files) or `directory`.
// - `requirement` is `always` (present before start), `after-marker` (present once a start has written the kit format marker) or
//   `optional` (present once its writer has written).
// The seller key (`seller-key.json`), the host lock (`seller-state.lock`) and the lock machinery beside the stores (the process
// leases under `holders/` and `seller/holders/`, and the SDK stores' `locks/` directories) are not source stores and are not
// listed. The list grants no backup authority; a backup takes it as the set of stores to look for.
import { SELLER_APPROVAL_LEDGER_FILE, SELLER_CONFIG_FILE } from './config.mjs';
import { PARTY_VET_STORE_FILE } from './testnet-capabilities.mjs';
import { TESTNET_ADMISSION_LOG_FILE } from '../devnet-demo/testnet-listing-admission.mjs';

const row = (path, kind, requirement, creator) => Object.freeze({ path, kind, requirement, creator });

/** The frozen rows `{ path, kind, requirement, creator }` of every source store a start creates, as described above. */
export const START_SOURCE_STORE_INVENTORY = Object.freeze([
  row(SELLER_CONFIG_FILE, 'plain', 'always', 'runInit'),
  row('kit-format.json', 'plain', 'after-marker', 'assertKitDataFormat'),
  row('node2-transport.sqlite', 'sqlite', 'after-marker', 'composeWallet'),
  row('seller-artifacts.sqlite', 'sqlite', 'after-marker', 'composeWallet'),
  row('seller-payment-evidence.sqlite', 'sqlite', 'after-marker', 'composeWallet payment-evidence journal'),
  row(PARTY_VET_STORE_FILE, 'sqlite', 'after-marker', 'buildSessionCapabilities'),
  row('transport/transport.sqlite', 'sqlite', 'after-marker', 'host transport'),
  row('wire-journal/', 'directory', 'after-marker', 'host wire journal'),
  row('resume-proofs/', 'directory', 'after-marker', 'host resume proof ledger'),
  row('resume-proofs/<key>', 'plain', 'optional', 'host resume proof ledger'),
  row('seller/seller-state.sqlite', 'sqlite', 'after-marker', 'seller durable state'),
  row(SELLER_APPROVAL_LEDGER_FILE, 'plain', 'optional', 'approval ledger'),
  row(TESTNET_ADMISSION_LOG_FILE, 'plain', 'optional', 'testnet Listing admission logger'),
  // The approval channel's directories; the asks and decisions in them belong to one host run, and the next start clears them.
  ...['pending', 'decisions', 'aborts'].map((name) => row(`approvals/${name}/`, 'directory', 'after-marker', 'approval channel')),
  row('effects/<lane>/<8-digit>.json', 'plain', 'optional', 'effect history'),
  row('effects/suspensions/<key>/<8-digit>.json', 'plain', 'optional', 'operation suspension writer'),
  row('listing/<listingId>/<known-stage>.json', 'plain', 'optional', 'Listing publication writer'),
  row('wire-journal/{k-<key>,o-<op>-<n>,o-<op>-<n>.end,o-<op>.done}', 'plain', 'optional', 'SDK wire journal'),
  row('seller/sdk-agreements/{sessions,hashes,settlements}/<safe-id>.json', 'plain', 'optional', 'SDK fenced store'),
  row('seller/sdk-fulfilment/{sessions,hashes,settlements}/<safe-id>.json', 'plain', 'optional', 'SDK fenced store'),
  row('seller/sdk-receipts/{seller-receipts.json,seller-receipts.initialized}', 'plain', 'optional', 'SDK receipt store'),
  row('seller/negotiation/<key>/talk.json', 'plain', 'optional', 'seller negotiation'),
  row('seller/negotiation/<key>/lifecycle/records/<key>.json', 'plain', 'optional', 'seller RFQ lifecycle'),
  row('seller/payments-to-check/<key>.json', 'plain', 'optional', 'seller payment intake'),
]);
