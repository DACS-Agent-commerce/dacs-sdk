#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { RigProfileError } from '@kynesyslabs/dacs/rig';
import { writeOwnPageFolder } from '../own-page-network.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { 'network-profile': { type: 'string' }, out: { type: 'string' }, 'node-endpoint': { type: 'string' } } });
    const record = await writeOwnPageFolder({ file: values['network-profile'], outDir: values.out, nodeEndpoint: values['node-endpoint'] });
    process.stderr.write(`WARNING own-network page written chain=${record.chainIdentity} profile=${record.profileHash}\n`);
  } catch (error) {
    process.stderr.write((error instanceof RigProfileError ? error.message : String(error?.message ?? 'own_page_refused')) + '\n');
    process.exitCode = 1;
  }
}
