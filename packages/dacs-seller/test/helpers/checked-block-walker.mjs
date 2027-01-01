import { once } from 'node:events';
import { savedBlock, world } from './seller-checks-world.mjs';

const { wire, work } = world(process.argv[2], { parts: {
  async catchUp({ start, save }) {
    process.send({ checkpoint: start.checkpoint, refreshBlocks: start.refreshBlocks });
    for (;;) {
      const [height] = await once(process, 'message');
      await save(savedBlock(height));
      process.send({ saved: height });
    }
  },
} });
await wire.recover();
await work.drain();
process.send({ stopped: true });
