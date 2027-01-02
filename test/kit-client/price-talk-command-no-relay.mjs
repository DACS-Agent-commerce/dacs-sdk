// The price-talk command with the switch on and the shipped, empty relay table. Forked by price-talk-command.test.mjs.
import './price-talk-release.mjs';
import { createScriptedTerminal } from './testnet-buy-terminal.mjs';

const { runTalk } = await import('../../scripts/testnet-buy/talk.mjs');
const [config, seller] = process.argv.slice(2), { input, output, written } = createScriptedTerminal();
const exit = await runTalk({ argv: ['talk', '--config', config, '--seller-claim', seller, '--listing-version', '1', '--seller-enrollment-file', config + '.sellers'], io: { stdin: input, stdout: output },
  readPassphrase: () => { throw new Error('passphrase'); } });
process.send({ exit, text: written() });
process.disconnect();
