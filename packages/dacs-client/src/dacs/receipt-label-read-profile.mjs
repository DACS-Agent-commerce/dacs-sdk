// A test-only read profile for buyer chain readers. A seller test world writes its
// Deliverable through a fixture adapter whose receipts carry fixture labels, while
// the buyer's own chain read gives the live ones. A reader that test code marks
// accepts exactly that pair, with every other receipt field equal. No factory
// option, setting or package export marks a reader, so every production reader
// compares receipts exactly.

/** The labels a seller fixture adapter's receipt carries. */
export const FIXTURE_RECEIPT_LABELS = Object.freeze({ substrate: 'demos-sr2-simulated-fixture', finalityProfile: 'simulated-fixture-inclusion-only', state: 'included' });
/** The labels the buyer's own Demos chain read gives a receipt. */
export const LIVE_RECEIPT_LABELS = Object.freeze({ substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized' });
/** The receipt keys that hold the labels. */
export const RECEIPT_LABEL_KEYS = Object.freeze(['substrate', 'finalityProfile', 'state']);
/** The substrate saved on a delivery that a marked reader verified against a fixture receipt. */
export const FIXTURE_DELIVERY_SUBSTRATE = 'source-native-one-node-fixture-delivery';

const markedReaders = new WeakSet();
/** Marks buyer chain reader `chainReadback` to read fixture receipts. Throws TypeError unless it is an object with a `readDeliverable` function. */
export function useFixtureReceiptReadProfile(chainReadback) {
  if (chainReadback === null || typeof chainReadback !== 'object' || typeof chainReadback.readDeliverable !== 'function') throw new TypeError('the fixture receipt read profile needs a buyer chain reader');
  markedReaders.add(chainReadback);
}
/** Whether test code marked buyer chain reader `chainReadback` to read fixture receipts. */
export const readsFixtureReceipts = (chainReadback) => markedReaders.has(chainReadback);
const hasLabels = (receipt, labels) => receipt !== null && typeof receipt === 'object' && RECEIPT_LABEL_KEYS.every((key) => receipt[key] === labels[key]);
/** True only when receipt `read` has exactly the live labels and receipt `answered` exactly the fixture labels. */
export const fixtureReceiptLabels = (read, answered) => hasLabels(read, LIVE_RECEIPT_LABELS) && hasLabels(answered, FIXTURE_RECEIPT_LABELS);
