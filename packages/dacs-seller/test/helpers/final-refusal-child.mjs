// A seller process of its own, killed with SIGKILL while it answers a final refusal: `node final-refusal-child.mjs DIRECTORY FILE`
// starts a real-key host over DIRECTORY, writes the command it is about to receive to FILE and dies once the refusal is saved on its
// row and before the key signs it.
import { writeFileSync } from 'node:fs';
import { BROKEN_PROPOSALS, openPurchase, proposalCommand, realKeyWorld } from './real-key-command-world.mjs';
import { send } from './delegated-command-world.mjs';

const [dataDirectory, file] = process.argv.slice(2);
const w = await realKeyWorld({ after() {} }, { dataDirectory });
const { s, request } = await openPurchase(w);
const command = proposalCommand(s, BROKEN_PROPOSALS['another proposal hash'].broken(request));
writeFileSync(file, JSON.stringify(command));
w.key.stop = () => process.kill(process.pid, 'SIGKILL');
await send(w, command);
process.exit(3);
