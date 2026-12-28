// Child process for purchase-admission-switch.test.mjs: the kit's composed context host, with the kit guard as the checkout
// ships it (no guard loader), answers a request signed under the transport's old domain. Prints one line of JSON: the guard
// the child read, and the host's answer and counters before and after. The parent starts it with --experimental-vm-modules.
const cleanups = [];
// Stands in for a node:test context in the kit fixtures: `after` and `mock.method` collect their cleanups here.
const context = { after: (cleanup) => cleanups.push(cleanup),
  mock: { method: (object, name, implementation) => { const original = object[name]; object[name] = implementation; cleanups.push(() => { object[name] = original; }); } } };
const { KIT_OPERATION_GUARD, kitOperationAdmitted } = await import('../../../dacs-seller/src/kit-operation-guard.mjs');
const { contextWireWorld } = await import('../../../dacs-seller/test/helpers/context-wire-world.mjs');
const { oldDomainHeader } = await import('../../../dacs-seller/test/helpers/old-domain-request.mjs');
try {
  const c = await contextWireWorld(context), request = await c.startContext({ signOptions: { delegated: false } });
  const counters = () => ({ rows: c.rows(), files: c.journalFiles(), reserved: c.reserved.calls, holds: c.counts.holds.length, validations: c.counts.validations });
  const before = counters();
  const answer = await c.post({ url: request.url, header: await oldDomainHeader(request.payload, c.buyer.signBytes), text: request.text });
  process.stdout.write(`${JSON.stringify({ guard: KIT_OPERATION_GUARD, admitted: kitOperationAdmitted(),
    answer: { status: answer.status, error: answer.body.error, signed: answer.signature !== undefined }, unchanged: JSON.stringify(counters()) === JSON.stringify(before) })}\n`);
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}
