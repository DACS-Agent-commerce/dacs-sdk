// Unshipped order admission fixture. Scope deployment selection to the start being tested.
// The host still reads and verifies the package and enforces both order deadlines. Only the
// admission build comes from the bounded fixture. Wallet qualification and crash recovery
// continue to use each world's own node, evidence, approval ledger and transport.
import { AsyncLocalStorage } from 'node:async_hooks';

const selected = new AsyncLocalStorage();
export const windowBuild = Object.freeze({ reportedVersion: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false });

export function onWindowDeployment(start, ...args) {
  return selected.run(selected.getStore() ?? 'window', start, ...args);
}

export function onPackagedDeployment(start, ...args) {
  return selected.run('packaged', start, ...args);
}

export async function orderDeployment(read, options) {
  const deployment = await read(options);
  if (selected.getStore() !== 'window') return deployment;
  if (!deployment.build) throw new Error('test order period requires a verified deployment');
  return { limit: deployment.limit, build: windowBuild };
}
