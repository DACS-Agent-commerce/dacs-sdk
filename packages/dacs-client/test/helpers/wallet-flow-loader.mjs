// Isolated wallet tests replace the coordinator, chain reader and payment lane. Their seller
// command double is confined to this module entry; delegated acceptance flows never use it.
const source = name => new URL('../../src/dacs/' + name + '.mjs', import.meta.url).href;
const service = new URL('../../src/purchases.mjs?wallet-flow', import.meta.url).href;
const parent = source('protocol-purchases') + '?wallet-flow';
const state = "globalThis[Symbol.for('TEST-wallet-protocol-flow')]";
const fake = text => ({ url: 'data:text/javascript,' + encodeURIComponent(text), shortCircuit: true });

/** Resolve only the explicit wallet test protocol entry, leaving other imports to their normal loader. */
export function resolveWalletFlow(specifier, context) {
  // The service reads approvals from the same protocol instance that registered them.
  if (context.parentURL === service && specifier === './dacs/protocol-purchases.mjs') return { url: parent, shortCircuit: true };
  if (context.parentURL !== parent) return null;
  for (const [name, replacement] of [
    ['purchase-protocol', `export const exchangeAgreement = input => ${state}.exchange(input);`],
    ['buyer-chain-readback', `import { createBuyerChainReadback as actual } from ${JSON.stringify(source('buyer-chain-readback'))};
      export const createBuyerChainReadback = (options) => {
        if (${state}.chain) return ${state}.chain;
        const real = actual(options);
        return Object.freeze({ ...real, readCommitment: (...args) => (${state}.readCommitment ?? real.readCommitment)(...args) });
      };`],
    ['native-agreement-payment-consumer', `export const nativeAgreementPaymentConfig = () => ${state}.payment;`],
    ['native-payment-evidence-consumer', `export const nativePaymentEvidenceConfig = () => ${state}.evidence;`],
    ['seller-session-command-client', `import { commandClientStandIn } from ${JSON.stringify(new URL('./command-client-stand-in.mjs', import.meta.url).href)};
      export const createSellerSessionCommandClient = () => commandClientStandIn({ answer: ${state}.answer });`],
  ]) if (specifier.endsWith('/' + name + '.mjs')) return fake(`export * from ${JSON.stringify(source(name))}; ${replacement}`);
  return null;
}
