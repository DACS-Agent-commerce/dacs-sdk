import { test } from 'node:test';
import { assertDeliveredOnce, buyByBlocks } from './block-clock-world.mjs';

// A block carries the time its round started and appears when the round ends, so a record sent during the round has a block stamped
// before it was sent. A computer's clock can also be behind or ahead of the chain's. Neither holds or refuses a paid purchase.
const SECOND = 1000, MINUTE = 60 * SECOND;
const EARLY = 42 * SECOND;

test("a purchase ends with the buyer's delivery when only the Deliverable's block is stamped 15 seconds before it was sent", async (t) => {
  assertDeliveredOnce(await buyByBlocks(t, { early: (kind) => (kind === 'Deliverable' ? 15 * SECOND : 0) }));
});

test("a purchase ends with the buyer's delivery when every block is stamped 42 seconds before it is sent and the Agreement's block is awaited", async (t) => {
  assertDeliveredOnce(await buyByBlocks(t, { early: () => EARLY, wait: (kind) => (kind === 'Agreement' ? EARLY + SECOND : 0) }));
});

test("a purchase ends with the buyer's delivery when both clocks are 10 minutes behind the chain's", async (t) => {
  assertDeliveredOnce(await buyByBlocks(t, { startMs: 10 * MINUTE, clocks: () => ({ buyer: -10 * MINUTE, seller: -10 * MINUTE }) }));
});

test("a purchase ends with the buyer's delivery when both clocks are set back 45 seconds after the payment", async (t) => {
  const back = ({ count }) => (count('native') > 0 ? -45 * SECOND : 0);
  assertDeliveredOnce(await buyByBlocks(t, { startMs: MINUTE, clocks: (state) => ({ buyer: back(state), seller: back(state) }) }));
});
