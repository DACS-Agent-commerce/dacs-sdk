// A scripted terminal for the testnet buy driver's approval prompt: lines queued on a stream as a person would type
// them, and every byte the prompt writes, kept for the test to read.
import { PassThrough } from 'node:stream';

/** createScriptedTerminal() returns { input, output, send(line), end(), written() }: `send` queues one typed line,
 * `end` closes the input as end of file, and `written` returns everything written to `output` so far. */
export function createScriptedTerminal() {
  const input = new PassThrough();
  const chunks = [];
  const output = { write: (chunk) => { chunks.push(String(chunk)); return true; } };
  return {
    input,
    output,
    send: (line) => { input.write(`${line}\n`); },
    end: () => { input.end(); },
    written: () => chunks.join(''),
  };
}
