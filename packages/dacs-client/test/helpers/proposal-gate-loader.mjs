// Capture the coordinator gate while keeping the real delegated transport and exchange.
const protocol = new URL('../../src/dacs/purchase-protocol.mjs', import.meta.url).href;
export async function resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/src/dacs/protocol-purchases.mjs') && specifier === './purchase-protocol.mjs') {
    const source = `export * from ${JSON.stringify(protocol)};
      import { exchangeAgreement as actual } from ${JSON.stringify(protocol)};
      export const exchangeAgreement = input => {
        const capture = globalThis[Symbol.for('TEST-proposal-gate')];
        return capture ? capture(input) : actual(input);
      };`;
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  return next(specifier, context);
}
