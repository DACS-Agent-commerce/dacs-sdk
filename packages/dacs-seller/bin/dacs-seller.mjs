#!/usr/bin/env node
import { main } from '../src/cli/main.mjs';
import * as identity from '../src/cli/node-identity.mjs';
const status = await main(process.argv.slice(2), { identity });
// A WebAssembly runtime the chain SDK loads sets process.exitCode to 0 when it finishes starting, which can be after this
// line, so a zero code is set back to the status as the process exits. A nonzero code is a later failure's and is kept.
process.exitCode = status;
process.on('exit', () => { process.exitCode ||= status; });
