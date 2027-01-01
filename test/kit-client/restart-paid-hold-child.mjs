import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NOW, completedWorldBuyer, completedWorldFixture, openCompletedBuyerWorld, savedOperation } from './client-purchase.mjs';
import { HOSTS } from './host-session.mjs';
import { askedOf, requestOf } from './restart-steps.mjs';
import { sharedPurchaseNode } from './shared-purchase-node.mjs';

const { paths, host, seller, purchase, chain } = JSON.parse(readFileSync(0, 'utf8'));
Date.now = () => NOW;
const fixture = completedWorldFixture({ seller }, await completedWorldBuyer());
const node = { ...sharedPurchaseNode({ initialState: chain }), sellerEndpointProof: async () => ({ assertCurrent: () => assert.fail('unexpected seller request') }) };
const world = await openCompletedBuyerWorld({ ...paths, hostSession: HOSTS[host], fixture, node, now: Date.now, guardedSeller: true });
const before = savedOperation(world, purchase.operationId).state.protocol.revision;
const { verification } = await world.service.protocolRecheck(requestOf(purchase));
// An ordinary order names no verification for a held payment; its hold is in the saved attempt below.
assert.equal(verification, null);
const { status, state } = savedOperation(world, purchase.operationId);
assert.deepEqual([status, state.protocol.stage], ['settled_verified', 'payment-observed']);
assert.equal(state.protocol.revision, before + 1);
assert.match(state.protocol.attempts.at(-1).reason, /held: .*approval/);
assert.deepEqual(askedOf(world, { node }, purchase), { signatures: 0, routes: [], sends: 0, seller: [] });
process.kill(process.pid, 'SIGKILL');
