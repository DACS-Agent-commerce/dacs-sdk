import { fixtureApproval } from '../../packages/dacs-client/test/helpers/approval-reader.mjs';
import { register } from 'node:module';
import { installFactoryStandIns } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';

const client = (name) => new URL(`../../packages/dacs-client/src/dacs/${name}.mjs`, import.meta.url);

/** Installs the paid fixture before client imports. Returns its controls and call logs. Import failures propagate. */
export async function installPaidWorldSeams({ mock }) {
  installFactoryStandIns();
  register('./testnet-buy-https-loader.mjs', import.meta.url, { data: { url: client('seller-https-connector').href } });
  const seams = { endpointProofs: [], calls: [], protocolOptions: [], receiptReaders: [], freshAnswer: null, omitProtocolOption: null };
  // The fixture node keeps the original signed broadcasts. Supply only the pointer here.
  // The buyer still verifies the signature, execution, block and native program through its own reader.
  const readback = client('buyer-chain-readback');
  const chain = await import(readback);
  mock.module(readback, { namedExports: { ...chain, signedCreateFor(address, { retained } = {}) {
    return chain.signedCreateFor(address, { retained }) ?? seams.nodeCreate(address);
  } } });
  const verification = client('verification');
  const real = await import(verification);
  mock.module(verification, { namedExports: { ...real, createListingVerifier(options) {
    const verifier = real.createListingVerifier(options);
    return { ...verifier, async verify(request) {
      seams.calls.push(request);
      const answer = seams.verification;
      if (!answer || seams.directory.status !== 'active'
        || ['listingId', 'version', 'seller'].some((key) => answer[key] !== request[key])) return verifier.verify(request);
      // The paid world's prepared verdict stands in for this verification.
      return request.fresh && seams.freshAnswer ? seams.freshAnswer(answer) : answer;
    } };
  } } });

  const readers = new WeakMap();
  const transport = client('source-demo-seller-transport');
  const seller = await import(transport);
  mock.module(transport, { namedExports: { ...seller, createSourceDemoSellerTransport(options) {
    seams.endpointProofs.length = 0;
    const slot = {};
    const selected = seller.createSourceDemoSellerTransport({ ...options, delegatedCommandsFor(operation) {
      const route = options.delegatedCommandsFor(operation);
      return route && slot.reader ? { ...route, approval: slot.reader } : route;
    }, endpointProofFor(claim) {
      seams.endpointProofs.push(claim);
      return options.endpointProofFor(claim);
    } });
    readers.set(selected, slot);
    return selected;
  } } });

  const protocol = client('protocol-purchases');
  const purchases = await import(protocol);
  const hooked = create => options => {
    if (!options.passiveOnly && seams.omitProtocolOption) {
      options = { ...options, dacsProtocol: { ...options.dacsProtocol } };
      if (seams.omitProtocolOption === 'buyerAccess') delete options.buyerAccess;
      else delete options.dacsProtocol.sellerTransport;
      seams.omitProtocolOption = null;
    }
    const slot = readers.get(options.dacsProtocol?.sellerTransport);
    if (slot && !seams.endpointOnly) slot.reader = fixtureApproval({ db: options.db, binding: options.admission.binding });
    seams.protocolOptions.push(options);
    return create(options);
  };
  // The client's index takes the public factory; both names get the same stand-in around the real one.
  mock.module(protocol, { namedExports: { ...purchases, createProtocolPurchases: hooked(purchases.createProtocolPurchases),
    createPublicProtocolPurchases: hooked(purchases.createPublicProtocolPurchases) } });
  const receiptModule = '@kynesyslabs/dacs-client/dacs/sr2-receipts';
  const receipts = await import(receiptModule);
  mock.module(receiptModule, { namedExports: { ...receipts, createAuthenticatedReceiptReader(options) {
    const reader = receipts.createAuthenticatedReceiptReader(options);
    seams.receiptReaders.push({ options, reader });
    return reader;
  } } });

  const approval = new URL('../../scripts/testnet-buy/approval.mjs', import.meta.url);
  const factory = await import(approval);
  mock.module(approval, { namedExports: { ...factory, createPaidApprovedWalletFactory(options) {
    seams.walletTransport = options.session.transport;
    const { session } = options;
    seams.passLimits = [];
    const paid = factory.createPaidApprovedWalletFactory({ ...options, session: { ...session,
      effectPass(input) { seams.passLimits.push(input.feeCeilingOs); return session.effectPass(input); },
      walletFactory(input) {
        const view = session.walletFactory(input);
        return { ...view, preparePaidWrite(request, limit) {
          if (request.params[0].artifactKind === 'Agreement') seams.beforeCreatePreview?.();
          else seams.beforePaymentPreview?.();
          return view.preparePaidWrite(request, limit);
        } };
      },
    } });
    if (!seams.refused) return paid;
    const refusal = options.approval.approvedWalletFactory(options);
    return (args) => args?.anchorJournal ? paid(args) : refusal(args);
  } } });
  return seams;
}
