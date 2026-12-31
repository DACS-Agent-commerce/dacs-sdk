// The harness ships nowhere and runs only where the client can: static checks of the package file lists and of the CI workflow.
import test from 'node:test';
import assert from 'node:assert/strict';

import { tapDelegatedClient } from './purchase-admission-hook.mjs';
import { runInNewContext } from 'node:vm';

test('the delegated client tap observes the real adapter and preserves its read and payment methods', () => {
  const adapter = { agreementState: () => 'state', confirmBuyerCopy: () => 'copy', submitPayment: () => 'payment' };
  const source = 'if (isDelegated(operation)) return delegatedCommands(holder, handoffs);';
  const script = `(function () { ${tapDelegatedClient(source)} })()`;
  const handoffs = {};
  const context = { isDelegated: () => true, operation: {}, holder: {}, handoffs, delegatedCommands(holder, passed) {
    assert.equal(holder, context.holder);
    assert.equal(passed, handoffs);
    assert.equal(passed, context.handoffs);
    return adapter;
  } };
  assert.equal(runInNewContext(script, context), adapter, 'without a tap the same adapter returns');
  let observed;
  context[Symbol.for('TEST-seller-client-tap')] = (client) => { observed = client; return client; };
  assert.equal(runInNewContext(script, context), adapter);
  assert.equal(observed, adapter);
  assert.deepEqual([observed.agreementState(), observed.confirmBuyerCopy(), observed.submitPayment()], ['state', 'copy', 'payment']);
  for (const changed of ['', source + source]) assert.throws(() => tapDelegatedClient(changed), /cannot find the one delegated client return/);
});

/** Runs node on `args` in a child with this process's environment plus `env`, minus the test runner's own context, so a child `--test` run is a runner of its own. */

/**
 * Runs node on `nodeArgs` in a child that reports through the file named by KIT_CLIENT_PROBE_OUT, and returns what it reported with its exit status.
 * The child gets the caller's NODE_OPTIONS and the loader. Throws, naming the exit status, stdout and stderr, when the child ends without reporting.
 * Node's test runner writes a failing test's error to stdout, so stdout carries the cause for a `--test` child.
 */

/** Runs the teardown probe in a child process and returns what it reported (the host's URL and state directory) with its exit status. */

// The inputs are literal text, so this test holds whichever declaration the checkout ships.

