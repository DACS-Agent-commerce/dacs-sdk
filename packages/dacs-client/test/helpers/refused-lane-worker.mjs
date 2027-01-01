import { once } from 'node:events';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';

const [path, lane] = process.argv.slice(2);
const journal = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs: 0 });
try {
  await journal.withWalletLock(lane, async () => {
    process.send('locked');
    const [content] = await once(process, 'message');
    if (content) {
      const hash = 'c'.repeat(64);
      await journal.put('devnet/native-transfer/' + hash, { stage: 'broadcast-started', hash,
        signedTransaction: { content, hash } });
    }
  });
} finally {
  journal.close();
  process.disconnect();
}
