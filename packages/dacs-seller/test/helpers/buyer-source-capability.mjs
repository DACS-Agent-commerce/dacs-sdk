// The buyer's own pinned source transport for a buyer chain readback in a seller test. The readback reads through a world's injected
// reader and never calls this transport; every member it would use throws or refuses to write.
import { createDevnetAgreementTransport } from '../../../dacs-client/src/wallet/devnet-native-transport.mjs';
import { readOnlyBoundary } from '../../../dacs-client/test/helpers/read-only-boundary.mjs';

/** A read-only buyer source capability pinned to a test network; it never reaches a node. */
export const buyerSourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary,
  expected: { network: 'testnet', chainIdentity: 'f'.repeat(64), pinVersion: 'TEST-1', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner' },
  transportOwner: { getContext() { throw new Error('unused'); }, acquireConnectionFence() { throw new Error('unused'); } },
  journal: { get: async () => null, put: async () => { throw new Error('read only'); }, entries: async () => [], withWalletLock: (_key, work) => work() } });
