// The seller owns the session key. Only the delegation and identity need the buyer wallet after begin.
await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } = await import('@kynesyslabs/dacs/wire');
const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { TEST_CONNECTION, authorityReader } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { claimForAddress } = await import('../../src/signatures.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { registerWalletBinding } = await import('../../src/wallet/journal-identity.mjs');
const { AGREEMENT_CONTEXT_SOURCE, createAgreementContextResolver } = await import('@kynesyslabs/dacs-client');

export const AUTHORITY = 'operator:test-seller-route';
export const resolver = () => createAgreementContextResolver({ authority: AUTHORITY });

/** A purchase ready for the delegated seller's context command, including across a buyer restart. `connected(world)` runs before the purchase starts. */
export async function resolverWorld(t, { configure, connected = () => {} } = {}) {
  const world = await delegatedBuyerWorld(t, { operatorContext: resolver(), configure });
  await connected(world);
  const purchase = world.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE });
  const begin = await purchase.call('agreementBeginRequest', { address: world.address });
  await purchase.call('agreementBeginAccept', { buyerProofSignature: world.walletSign(begin.message) });
  const identity = await purchase.call('agreementIdentity', { address: world.address });
  const presentation = await purchase.call('agreementDelegation', { delegationSignature: world.walletSign(identity.delegation.message) });
  const signature = world.walletSign(presentation.message);
  await purchase.call('agreementIdentityAccept', { presentationSignature: signature });
  const get = () => world.stored(purchase.id);
  const accept = () => purchase.call('agreementContextAccept');
  const plan = () => world.protocol.planRequest(get(), signature);
  return { world, purchase, get, accept, plan };
}

/**
 * `resolverWorld` whose wallet has a durable journal on disk and, as a Node wallet does, a new connection id each time it connects.
 * `reconnect()` changes the connection under the running program and `rebuild()` builds the program over it, both with the journal
 * still held; `restart()` closes that journal, opens it again, connects and builds the program.
 */
export async function reopenedWalletWorld(t) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-reopened-wallet-')), path = join(directory, 'wallet.sqlite');
  let journal = openDurableWalletJournal({ path, mode: 'create' }), config = null, connections = 0;
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const connect = async (world) => {
    const local = { ...TEST_CONNECTION, connectionId: `TEST-connection-${++connections}` };
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: authorityReader() });
    registerWalletBinding(binding, journal, claimForAddress(world.address));
    world.setLocal(local);
    world.admission.binding = binding;
    world.control.change = (_method, _id, answer) => (answer.binding ? { ...answer, binding } : answer);
  };
  const made = await resolverWorld(t, { connected: async (world) => { await connect(world); world.restart(); },
    configure: (composed) => { config = { ...composed, walletAgreement: { ...composed.walletAgreement, journal } }; return config; } });
  const restart = async () => {
    journal.close();
    journal = openDurableWalletJournal({ path, mode: 'open' });
    config.walletAgreement = { ...config.walletAgreement, journal };
    await connect(made.world);
    made.world.restart();
  };
  return { ...made, reconnect: () => connect(made.world), rebuild: () => made.world.restart(), restart };
}
