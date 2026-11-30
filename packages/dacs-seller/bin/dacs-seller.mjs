#!/usr/bin/env node
import { main } from '../src/cli/main.mjs';
import * as identity from '../src/cli/node-identity.mjs';
const status = await main(process.argv.slice(2), { identity });
// A WebAssembly runtime the chain SDK loads sets process.exitCode to 0 when it finishes starting, which can be after this
// line, so the status is set again as the process exits.
process.exitCode = status;
process.on('exit', () => { process.exitCode = status; });
