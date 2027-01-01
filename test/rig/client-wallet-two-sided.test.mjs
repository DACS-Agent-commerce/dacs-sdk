import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createExactOperatorApproval } from '../../packages/dacs-client/src/devnet-demo/operator-approval.mjs';
import { TWO_SIDED_PURCHASE_SCHEMA as PURCHASE_STATE_SCHEMA } from '../../packages/dacs-client/src/purchase-state-schema.mjs';
import { BARE_HASH_DOMAIN, readTransactionSignaturePrefix, signatureDomainFromNetworkInfo } from '../../packages/dacs-client/src/dacs/transaction-signature-domain.mjs';
import { checkSqlitePurchaseDatabase } from '../../packages/dacs-client/src/util/sqlite-purchase-admission.mjs';
import { signsTransactionHash } from '../../packages/dacs-client/src/wallet/node-signing-inputs.mjs';

// A node's getNetworkInfo answer with the fork active for `chainId` from block `activationHeight` on, and the one of a profile's own node.
const activeInfo = (chainId, activationHeight) => ({ chainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } } });

// Answers for `chainId` that do not say whether the signature domain or the denomination fork is active.

test('unselected public network keeps exact start-3 signed and saved bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-public-baseline-'));
  try {
    const jPath = join(dir, 'journal.sqlite');
    const journal = openDurableWalletJournal({ path: jPath, mode: 'create' });
    await journal.put('lane/public', { stage: 'broadcast-started', hash: 'aa'.repeat(32), nonce: 1 });
    journal.close();
    const jdb = new DatabaseSync(jPath, { readOnly: true });
    assert.deepEqual(
      jdb.prepare('SELECT key FROM meta ORDER BY key').all().map(r => r.key),
      ['fence', 'format', 'journal_id', 'next_seq', 'records', 'total_bytes', 'version'],
    );
    const rec = jdb.prepare('SELECT key, value, bytes FROM records WHERE key = ?').get('lane/public');
    assert.equal(rec.value, '{"stage":"broadcast-started","hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","nonce":1}');
    assert.equal(rec.bytes, 113);
    jdb.close();

    const evPath = join(dir, 'approval.jsonl');
    const approve = createExactOperatorApproval({
      maxTotalOs: '5000000000',
      evidencePath: evPath,
      authorize: async () => true,
      now: () => 1750000000000,
    });
    const req = { method: 'sendTransaction', address: '0x' + '11'.repeat(32), content: { debit: { totalOs: '2000000000' } } };
    assert.equal(await approve(req), true);
    assert.equal(
      readFileSync(evPath, 'utf8'),
      '{"format":"dacs-node2-operator-approval-evidence/v1","approvalHash":"2184115e6e78d1c33ca93d5a6565d40036499b9d0fc91a4f8058e88024d4adc2","requestBytes":"{\\"method\\":\\"sendTransaction\\",\\"address\\":\\"0x1111111111111111111111111111111111111111111111111111111111111111\\",\\"content\\":{\\"debit\\":{\\"totalOs\\":\\"2000000000\\"}}}","method":"sendTransaction","address":"0x1111111111111111111111111111111111111111111111111111111111111111","totalOs":"2000000000","decision":"approved","recordedAt":1750000000000}\n',
    );

    const pPath = join(dir, 'purchase.sqlite');
    const pdb = new DatabaseSync(pPath);
    pdb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    pdb.exec(PURCHASE_STATE_SCHEMA);
    checkSqlitePurchaseDatabase(pdb);
    assert.deepEqual(
      pdb.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r => r.name),
      ['accounts', 'approvals', 'challenges', 'checked_blocks', 'credential_ages', 'credential_passes', 'credential_reads',
        'directed_vet_rows', 'identity_challenges', 'identity_refusals', 'operation_events', 'operations', 'own_list',
        'wallet_nonce_consumptions', 'write_coordinates'],
    );
    pdb.close();

    const prefixInactive = await readTransactionSignaturePrefix(async () => ({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: 0 } } }), 10);
    const prefixChain1 = await readTransactionSignaturePrefix(async () => ({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 5 } } }), 10);
    assert.equal(prefixInactive, '');
    assert.equal(prefixChain1, 'demos-tx:v1:1:');

    const txHash = createHash('sha256').update('public-tx-content').digest('hex');
    assert.equal(txHash, '87c55fddb3197c6bbc34823e6fd272049766ab0c5b27d3189509190a7ffb352c');
    const chainBound = signatureDomainFromNetworkInfo(activeInfo(1, 5));
    assert.equal(signsTransactionHash(Buffer.from(txHash), txHash, BARE_HASH_DOMAIN), true);
    assert.equal(signsTransactionHash(Buffer.from('demos-tx:v1:1:' + txHash), txHash, chainBound), true);
    assert.equal(signsTransactionHash(Buffer.from(txHash), txHash, chainBound), false);
    assert.equal(signsTransactionHash(Buffer.from('demos-tx:v1:1:' + txHash), txHash, BARE_HASH_DOMAIN), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A broadcast commits the transfer and its wallet lane together under the lane lock.





