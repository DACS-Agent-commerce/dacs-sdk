import { activeRig } from '@kynesyslabs/dacs/rig';
import { nativePaymentContent, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { agreementExclusion } from '../../src/devnet-demo/agreement-exclusion.mjs';
import { scriptedChain } from './asked-line-world.mjs';
import { sourceBinding, T0 } from './d5-policy-fixtures.mjs';
import { buyer, seller } from './protocol-fixture.mjs';

export const activationHeight = 104;
export const signed = { hash: 'a'.repeat(64), content: { from: buyer.address, nonce: 1, reference_block: 100 } };

export function replacement(blockNumber, fields, { head = 115, version = '1.0.0-rc.33', room10 = true } = {}) {
  const chain = scriptedChain({ head });
  chain.forks.signatureDomain = { activated: true, activationHeight };
  chain.forks.referenceBlockRoom10 = { activated: room10 };
  const info = { nodeVersion: { version }, forks: chain.forks, chainId: 7 };
  const content = nativePaymentContent({ from: buyer.address, to: seller.address, amount: '1', nonce: 1, timestamp: T0 });
  const tx = signedTransaction(content, text => '0x' + buyer.signBytes(Buffer.from(text)).toString('hex'),
    blockNumber < activationHeight ? '' : 'demos-tx:v1:7:');
  const hash = chain.include(tx, blockNumber);
  chain.answer = (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return { number: 0, hash: chain.identity, status: 'confirmed' };
    if (message === 'getNetworkInfo') return info;
    if (message === 'getTransactionStatus' && data.hash === hash) return { state: 'included', blockNumber, ...fields };
  };
  return {
    proof: null,
    read(projection) {
      const rig = activeRig();
      const pins = rig ? { ...rig.record, endpoint: rig.rpcOrigins[0] } : sourceBinding;
      chain.identity = pins.chainIdentity;
      return agreementExclusion(chain.proof.source, pins, projection);
    },
  };
}

export function windowProof({ head = 116, through = 116, version = '1.0.0-rc.33', room10 = true, usedBlock } = {}) {
  const chain = scriptedChain({ head });
  chain.forks.referenceBlockRoom10 = { activated: room10 };
  const info = { nodeVersion: { version }, forks: chain.forks, chainId: 7 };
  if (usedBlock !== undefined) {
    const content = nativePaymentContent({ from: buyer.address, to: seller.address, amount: '1', nonce: 1, timestamp: T0 });
    const tx = signedTransaction(content, text => '0x' + buyer.signBytes(Buffer.from(text)).toString('hex'));
    chain.include(tx, usedBlock);
  }
  chain.answer = (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return { number: 0, hash: chain.identity, status: 'confirmed' };
    if (message === 'getNetworkInfo') return info;
  };
  return {
    proof: { kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: chain.blockHash(116), checkedThroughBlock: through },
    read(projection) {
      const rig = activeRig();
      const pins = rig ? { ...rig.record, endpoint: rig.rpcOrigins[0] } : sourceBinding;
      chain.identity = pins.chainIdentity;
      const source = { ...chain.proof.source, async fetchImpl(url, options) {
        const { message, data } = JSON.parse(options.body).params[0];
        if (message === 'getTransactionStatus' && data.hash === projection.hash) {
          return Response.json({ result: 404, require_reply: false, extra: { reason: 'not_found' }, response: { state: 'unknown', checkedThroughBlock: through } });
        }
        return chain.proof.source.fetchImpl(url, options);
      } };
      return agreementExclusion(source, pins, projection);
    },
  };
}
