// Only the host's read of the order deployment, including private host module copies.
// All other importers, including the wallet and the factory, get the original exports.
import { readFileSync } from 'node:fs';

const fixture = new URL('./order-deployment.mjs', import.meta.url).href;
export async function resolve(specifier, context, nextResolve) {
  // A copied smoke runner has no checkout-relative imports.
  if (specifier === 'test:order-deployment') return { url: fixture, shortCircuit: true };
  const parent = context.parentURL ?? '';
  const result = await nextResolve(specifier, context);
  if (!result.url.endsWith('/src/devnet-demo/deployment-qualification.mjs')) return result;
  // A test's own copy of the host, such as the one with the start spies, carries a query after its path.
  if (!parent.split('?')[0].endsWith('/src/host.mjs') && !(parent.startsWith('data:text/javascript;base64,')
    && Buffer.from(parent.slice(parent.indexOf(',') + 1), 'base64').toString().endsWith('/src/host.mjs?TEST-private'))) return result;
  // A program of an older tree can run under this loader. Its host reads no order deployment, so there is nothing to replace.
  if (!readFileSync(new URL(result.url), 'utf8').includes('readOrderDeployment')) return result;
  const source = `import { readOrderDeployment as read } from '${result.url}';
    import { orderDeployment } from '${fixture}';
    export * from '${result.url}';
    export const readOrderDeployment = options => orderDeployment(read, options);`;
  return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
}
