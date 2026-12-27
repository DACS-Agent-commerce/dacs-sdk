// Runs the qualification client driver's own `composeBuyer` over the store its config names, up to its seller transport, and asks the
// delegated resolver it passes there about one saved purchase. Only what would read a network or open a keystore is replaced: the
// enrollment, the transport owner, the wallet session and the protocol inputs. Prints one JSON line with what the resolver gave.
// usage: node qualification-driver-child.mjs <config path> <driver input JSON>, with the passphrase file on descriptor 3
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { TEST_CONNECTION, authorityReader } from '../../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { createPurchaseOperations, createSqlitePurchaseStore } from '../../src/index.mjs';

const DRIVER = new URL('../../../../scripts/qualification-client-driver.mjs', import.meta.url).href;
const CLIENT = new URL('../../src/index.mjs', import.meta.url).href, CLIENT_NAME = '@kynesyslabs/dacs-client', DOUBLE = '?driver-double';
const HOUR_MS = 3_600_000;
const [configPath, raw] = process.argv.slice(2), input = JSON.parse(raw), config = JSON.parse(readFileSync(configPath, 'utf8'));
const composed = new Error('TEST the composition reached its seller transport');
const close = () => {};
const session = { binding: await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: { ...TEST_CONNECTION }, readAuthority: authorityReader() }), wallet: {}, walletFactory: () => ({}), effectBoundary: {}, close };
let answer;

const doubles = globalThis.driverDoubles = {
  [CLIENT_NAME]: { openBuyerEnrollment: async () => ({ entriesFor: async () => [], close }), createSourceDemoSellerTransport: ({ delegatedCommandsFor }) => { answer = ask(delegatedCommandsFor); throw composed; } },
  [`${CLIENT_NAME}/node-wallet`]: { createNodeTransportOwner: () => ({ currentLocal: () => ({ ...TEST_CONNECTION }), close }), openKeystoreWalletSession: async () => session },
  [`${CLIENT_NAME}/host/buyer-protocol-inputs`]: { createBuyerProtocolInputs: async () => ({ authority: 'TEST-driver', sourceCapability: { chainReader: () => ({}), pins: {} }, nativePaymentEvidence: {}, demDeliveryContext: {},
    directory: {}, receiptFeeCeilings: {}, buyerMandateCapOs: config.buyerMandateCapOs, close, nativeSellerCommitment: {}, buyerAccess: {} }) },
};
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL !== DRIVER || !specifier.startsWith('@kynesyslabs/')) return next(specifier, context);
    // The driver runs beside an installed client; here the client package resolves its own name and its dependencies.
    const found = next(specifier, { ...context, parentURL: CLIENT });
    return doubles[specifier] ? { url: `${found.url}${DOUBLE}&${encodeURIComponent(specifier)}`, shortCircuit: true } : found;
  },
  load(url, context, next) {
    const [real, name] = url.split(`${DOUBLE}&`);
    if (name === undefined) return next(url, context);
    const specifier = decodeURIComponent(name), members = Object.keys(doubles[specifier]).join(', ');
    return { format: 'module', shortCircuit: true, source: `export * from ${JSON.stringify(real)};\nexport const { ${members} } = globalThis.driverDoubles[${JSON.stringify(specifier)}];\n` };
  },
});

// A second connection saves the purchase and then its withdrawal time, as another process would.
function ask(delegatedCommandsFor) {
  const db = new DatabaseSync(join(config.durableStoreDir, 'purchases.sqlite'));
  try {
    const ops = createPurchaseOperations({ db, store: createSqlitePurchaseStore(), handoffSecret: readFileSync(join(config.durableStoreDir, 'handoff-secret'), 'utf8'), handoffTtlMs: HOUR_MS });
    const { id: accountId } = db.prepare('SELECT id FROM accounts').get(), { listing } = input, approvalExpiresAt = new Date(Date.now() + HOUR_MS).toISOString();
    const terms = { approvalExpiresAt, buyer: { wallet: config.buyerAddress }, seller: { claim: listing.seller }, price: { amountOs: '1000000000' }, protocol: { sellerAgent: input.sellerOrigin } };
    const protocol = { listing: { seller: { publicEndpoint: listing.endpoint } }, sessionBegin: { approvalSnapshot: {} }, sessionDelegation: { payload: { sessionPublicKey: 'a'.repeat(64) }, signature: 'TEST-delegation' } };
    const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'TEST-driver', request: {}, status: 'agreement_pending', terms, termsHash: 'TEST-terms', state: { protocol }, expiresAt: approvalExpiresAt });
    const commands = delegatedCommandsFor(operation), { approval } = commands;
    const read = () => { const { binding, ...rest } = approval?.read(operation.id) ?? {}; return { ...rest, ...(binding === undefined ? {} : { sessionBinding: binding === session.binding }) }; };
    const open = { begin: approval?.readBeginState(operation.id), read: read() };
    db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(approvalExpiresAt, operation.id);
    return { purchaseId: operation.id, members: Object.keys(commands), endpoint: commands.endpoint, open, withdrawn: { begin: approval?.readBeginState(operation.id), read: read() } };
  } finally { db.close(); }
}

const { composeBuyer } = await import(DRIVER);
try { await composeBuyer({ configPath, input, approval: async () => false, stopped: () => false }); } catch (error) { if (error !== composed) throw error; }
console.log(JSON.stringify(answer));
