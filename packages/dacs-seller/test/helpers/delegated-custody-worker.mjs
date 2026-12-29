// A seller process that commits one delegated session key and dies before it answers: it takes the data directory's state lock,
// writes the format marker, opens the transport store and the custody as the host does, calls begin and sends itself SIGKILL.
// Its one argument is JSON `{ dataDirectory, keyHex, seller, listingPin, now, scope }`, where `scope` is begin's argument.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertKitDataFormat } from '../../src/dacs/kit-data-format.mjs';
import { openDelegatedCustody } from '../../src/dacs/seller-delegated-keys.mjs';
import { DURABLE_SYNC } from '../../src/devnet-demo/durable-file.mjs';
import { acquireSellerStateLock } from '../../src/devnet-demo/seller-state-lock.mjs';
import { createSellerTransportStore } from './bound-transport-store.mjs';

const { dataDirectory, keyHex, seller, listingPin, now, scope } = JSON.parse(process.argv[2]);
const lock = await acquireSellerStateLock(dataDirectory);
await assertKitDataFormat(dataDirectory, DURABLE_SYNC);
mkdirSync(join(dataDirectory, 'transport'), { mode: 0o700 });
const store = createSellerTransportStore({ path: join(dataDirectory, 'transport', 'transport.sqlite'), now: () => now, delegatedKeys: true });
const custody = openDelegatedCustody({ store, lockHeld: lock.held, stopped: () => false, closing: () => false, now: () => now,
  encryptionKey: Buffer.from(keyHex, 'hex'), seller, listingPin });
custody.sessions.begin(scope);
process.kill(process.pid, 'SIGKILL');
