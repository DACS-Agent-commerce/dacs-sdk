// A two-sided order is admitted from the seller's own list. The simulated node keeps the real node's rule (enrollmentAnswer in
// own-network-world.mjs), so it could not admit any of these buyers. Each order runs in a process and a module graph of its own.
import test from 'node:test';
import { completion, runCase } from './whole-purchase-case.mjs';

const refused = ['12 restart'];
const delivered = ['17 session', '22 buyer decides', '23 agreement', '29 approval', ...completion, '12 restart'];

for (const [name, scenario, expected] of [
  ['a listed buyer pays once and is delivered once, and the node is never asked', 'list-listed', delivered],
  ['a buyer who is not listed', 'list-none', refused],
  ['a buyer listed twice', 'list-twice', refused],
  ['a buyer listed with another revision', 'list-other-revision', refused],
  ['an unreadable list holds the order', 'list-unreadable', refused],
  ['a buyer removed after the opening and before the payment', 'list-removed', ['17 session', '22 buyer decides', ...refused]],
  ['a buyer removed after the seller recorded the payment still gets the delivery', 'list-removed-paid', delivered],
  ['a buyer removed before the payment was reported is delivered after being added again', 'list-removed-unreported', delivered],
  ['a removed buyer opens the next order after being added again', 'list-added-again', delivered],
]) {
  test(name, t => runCase(t, 'counterparty', scenario, ...expected));
}
