// Test-only transport substitutions; module.register works at both engine floors.
const moduleAt=name=>new URL('../../src/'+name,import.meta.url).href;
const fake=source=>({url:'data:text/javascript,'+encodeURIComponent(source),shortCircuit:true});
export async function resolve(specifier,context,next){
 // Exercise retained-state reducers behind the unconditional production action
 // hold. The separate sweep-contracts tests pin that real hold and zero effects.
 if(specifier.endsWith('/action-admission.mjs'))return fake('export const assertPurchaseActionsAdmitted=()=>{};');
  if(specifier.endsWith('/demos-sr2-adapter.mjs') && !context.parentURL?.endsWith('readback-review-decisions.test.mjs'))return fake(`export * from ${JSON.stringify(moduleAt('dacs/demos-sr2-adapter.mjs')+'?actual')}; export const createDemosSr2Adapter=()=>globalThis[Symbol.for('d15.review.readers')].adapter;`);
  // The delegated adapter's command client is the stand-in, answered by the test's seller method for each route.
  if(specifier.endsWith('/seller-session-command-client.mjs') && context.parentURL===moduleAt('dacs/protocol-purchases.mjs'))return fake(`export * from ${JSON.stringify(moduleAt('dacs/seller-session-command-client.mjs')+'?actual')};
    import { commandClientStandIn } from ${JSON.stringify(new URL('./command-client-stand-in.mjs',import.meta.url).href)};
    const METHOD={"/dacs/v1/commitments":"commit","/dacs/v1/payments":"submitPayment"};
    export const createSellerSessionCommandClient=()=>{const seller=globalThis[Symbol.for('d15.review.readers')].seller;
      return commandClientStandIn({answer:(route,payload)=>{const method=METHOD[route];if(typeof seller?.[method]!=="function")throw new TypeError("TEST no seller answer for "+route);return seller[method](payload);}});};`);
  // The stub chain confirms the commitment a test seeded; every other read is the actual reader's.
  if(specifier.endsWith('/buyer-chain-readback.mjs') && context.parentURL===moduleAt('dacs/protocol-purchases.mjs'))return fake(`export * from ${JSON.stringify(moduleAt('dacs/buyer-chain-readback.mjs')+'?actual')};
    import { createBuyerChainReadback as actual } from ${JSON.stringify(moduleAt('dacs/buyer-chain-readback.mjs')+'?actual')};
    export const createBuyerChainReadback=(options)=>{const reader=actual(options),state=globalThis[Symbol.for('d15.review.readers')];
      return {...reader,readCommitment:(request)=>state.commitmentReadback?state.commitmentReadback(request):reader.readCommitment(request)};};`);
  if(specifier.endsWith('/seller-wire-authentication.mjs') && context.parentURL===moduleAt('dacs/protocol-purchases.mjs'))return fake(`export * from ${JSON.stringify(moduleAt('dacs/seller-wire-authentication.mjs')+'?actual')}; export const createSellerWireAuthentication=()=>({});`);
  if(specifier.endsWith('/purchase-protocol.mjs') && context.parentURL===moduleAt('dacs/protocol-purchases.mjs'))return fake(`export * from ${JSON.stringify(moduleAt('dacs/purchase-protocol.mjs')+'?actual')}; export const exchangeAgreement=async input=>{const readers=globalThis[Symbol.for('d15.review.readers')];return readers.exchange?readers.exchange(input):readers.anchored;};`);
  if(specifier.endsWith('/dacs/chain.mjs') && context.parentURL===moduleAt('wallet/devnet-native-transport.mjs'))return fake(`export * from ${JSON.stringify(moduleAt('dacs/chain.mjs')+'?actual')}; export const createDemosChainReader=()=>({observeTransfer:async hash=>globalThis[Symbol.for('d15.review.readers')].observeTransfer(hash)});`);
  return next(specifier,context);
}
