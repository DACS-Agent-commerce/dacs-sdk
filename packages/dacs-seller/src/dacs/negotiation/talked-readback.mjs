// Marks the readback of a talked price's commitment. The seller's last check before a send reads it back while that send holds the
// signer's reservation lock, and the wallet goes on with such a readback only under this mark. A fixed price never runs here.
import { AsyncLocalStorage } from 'node:async_hooks';

const running = new AsyncLocalStorage();
export const withTalkedReadback = work => running.run(true, work);
export const insideTalkedReadback = () => running.getStore() === true;
