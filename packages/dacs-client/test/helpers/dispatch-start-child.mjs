// Exit at the first attempted broadcast row write, leaving the durable history and locks to the next process.
import { createHash } from 'node:crypto';
import { createWorld, JOB_IDS } from './native-create-world.mjs';
import { pins } from './evidence-write-chain.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';

const journal = openDurableWalletJournal({ path: process.argv[2], mode: 'create' });
const w = createWorld({ journal, pins, referenceBlock: () => 100 });
const tx = await w.makeCreate(JOB_IDS[0], 1);
tx.content.reference_block = 100;
tx.hash = createHash('sha256').update(JSON.stringify(tx.content)).digest('hex');
tx.signature.data = w.wallet.signHex(tx.hash);
const lease = await w.lease(), confirmation = await w.confirm(tx);
const put = journal.put;
journal.put = (key, value) => {
  if (key === `devnet/native-transfer/${tx.hash}` && value.stage === 'broadcast-started' && w.sent.broadcasts.length === 0) process.exit(73);
  return put(key, value);
};
await w.broadcast(lease, confirmation, tx.hash);
