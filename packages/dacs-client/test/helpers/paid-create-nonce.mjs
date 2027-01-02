import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { withOpenCreate } from '../../src/wallet/key-calls.mjs';
import { createPaidApproval } from '../../src/wallet/paid-approval.mjs';
import { createWalletLaneView, openDurableWalletJournal, walletLane } from '../../src/wallet/durable-journal.mjs';

export const pins = { network: 'demos-testnet', chainIdentity: 'a'.repeat(64) };
export const buyer = '0x' + '1'.repeat(64);
const feeCeilingOs = '50000000000';
const info = { nodeVersion: { version: '0.9.8' }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } };

class WalletError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// The provider takes its wallet lock after request entry. Its gate saves the row and
// rechecks the content before calling the key. The counting key returns no signed bytes.
export async function approvedWrite(journal, { transportJournal = journal, name = 'second', from = buyer, nonce = 1, scoped = false, native = false,
  beforeLock, afterSave, onKey, afterKey, beforeSend, save, send, onRead, now = 0 } = {}) {
  const store = scoped ? createWalletLaneView({ journal }) : journal;
  const to = native ? '0x' + '3'.repeat(64) : 'stor-' + createHash('sha256').update(`${from}:${name}:${nonce}:`).digest('hex').slice(0, 40);
  const content = { ...pins, from, to, nonce, data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName: name, metadata: { logicalAddress: name } }], type: native ? 'native' : 'storageProgram', amount: '1', reference_block: 1,
    transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0', rpc_address: null }, gcr_edits: [] };
  const request = { method: 'sendTransaction', params: [native ? { content } : { kind: 'CREATE', transaction: { content } }] };
  const callback = { method: request.method, address: from, purpose: name, content };
  const answers = { getLastBlockNumber: 1, getAddressNonce: nonce - 1, getNetworkParameters: { networkFee: 1, rpcFee: 0 }, getNetworkInfo: info };
  const approval = createPaidApproval({
    EmbeddedWalletError: WalletError, clock: { now: () => now }, feeCeilingOs, journal: store,
    session: { getPublicAccount: () => ({ address: from }) },
    transport: { pins, journal: transportJournal, inspectWalletNonceLane: async () => null, observeBinding: async () => ({}),
      readRpc: async (_path, body) => { onRead?.(body.params[0]); return { result: 200, response: answers[body.params[0].message] }; } },
    projectPaidWrite: async () => ({ callback, signedContent: content }),
  });
  const signing = approval.paidSigning;
  let calls = 0;
  const view = approval.viewFor(store, async () => {
    await beforeLock?.();
    return store.withWalletLock(walletLane({ ...pins, address: from }), async () => {
      approval.approvalCheck(callback, info);
      signing.checkContent(content, {}, 1);
      const start = () => {
        signing.checkContent(content, {}, 1);
        signing.keyCallStarts();
        approval.keyCallStarts(content);
        calls++;
        onKey?.();
      };
      if (native) start();
      else {
        try {
          await signing.saveKeyCall(content);
          await afterSave?.();
          await signing.withKeyCall(content, start);
          await afterKey?.();
          const tx = { content, hash: createHash('sha256').update(JSON.stringify(content)).digest('hex') };
          if (save) await withOpenCreate(transportJournal, pins, tx, save);
          await beforeSend?.();
          if (send) await withOpenCreate(transportJournal, pins, tx, send);
        } catch (error) {
          await signing.abandon(content);
          return { success: false, data: null, error: { code: error.code, message: error.message } };
        }
      }
      return { success: false, data: null, error: { code: 'sdk_error' } };
    });
  });
  const preview = await view.preparePaidWrite(request, { feeCeilingOs });
  const paidApproval = await view.authorizePaidWrite(preview.prepared, preview.content);
  const answer = await view.request(request, { paidApproval });
  return { calls, answer, content };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const journal = openDurableWalletJournal({ path: process.argv[2], mode: 'open' });
  const stop = process.argv[3] === 'stop';
  const { calls } = await approvedWrite(journal, { name: 'first', scoped: !stop, onKey() { if (stop) process.exit(23); } });
  journal.close();
  process.exitCode = calls === 1 ? 0 : 1;
}
