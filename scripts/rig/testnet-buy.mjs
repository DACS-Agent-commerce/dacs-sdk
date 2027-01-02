#!/usr/bin/env node
// Runs one command of scripts/testnet-buy.mjs on the private network of a signed profile. It selects the profile, checks the
// selection and hands the ordinary arguments to the driver, whose limits, approvals and records stay as they are.
import { pathToFileURL } from 'node:url';
import { RigProfileError, activeRig, matchesRigProfile, withRigProfile } from '@kynesyslabs/dacs/rig';
import { selectedNodeEndpoint } from '@kynesyslabs/dacs/wire';
import { RUN_USAGE_EXIT, main, runTestnetBuy } from '../testnet-buy.mjs';
import { readStartupModes } from '../testnet-buy/seller-process.mjs';

const USAGE = [
  'Usage:',
  '  rig/testnet-buy.mjs --network-profile <absolute file> --profile-sha256 <64 lowercase hex> <buy|readback|talk|limits> <its options>',
  '  rig/testnet-buy.mjs --help',
  '',
  'DACS_RIG_OPERATOR_PUBLIC_KEY must hold the operator public key. --rpc is an RPC origin of the profile followed by "/".',
  'talk and limits take the addresses from their client config file. Each must be listed in the profile.',
  'The options of each command are those of scripts/testnet-buy.mjs --help.',
  '',
].join('\n');

// The driver parses the arguments itself and refuses a missing or repeated option before it opens anything.
function optionValue(args, name) {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

// Runs inside the profile's scope, before the driver. It only reads: the profile file again and the seller's configuration.
function checkSelection({ profilePath, expected, args }) {
  if (activeRig()?.hash !== expected || !matchesRigProfile(profilePath)) throw new RigProfileError('digest_mismatch');
  const rpc = optionValue(args, '--rpc'), sellerDataDir = optionValue(args, '--seller-data-dir');
  if (rpc !== undefined && selectedNodeEndpoint(rpc) === null) {
    throw Object.assign(new Error('--rpc is not an RPC origin of the profile'), { code: 'rpc_not_in_profile' });
  }
  // The driver makes the same check again directly before it starts the seller.
  if (args[0] === 'buy' && sellerDataDir !== undefined) readStartupModes(sellerDataDir);
}

/**
 * runRigTestnetBuy({ argv, io, clock, fetchImpl, spawnImpl }) runs one command of the driver inside `withRigProfile` and
 * resolves the driver's exit code. It resolves 2, with one line on stderr, when the profile, its hash, the RPC origin or the
 * seller's configuration is refused; the driver has not started then, so nothing was created, asked, signed or sent.
 */
export async function runRigTestnetBuy({ argv, io = {}, ...driver }) {
  const stderr = io.stderr ?? process.stderr;
  if (argv.length === 1 && argv[0] === '--help') { (io.stdout ?? process.stdout).write(USAGE); return 0; }
  const [profileFlag, profilePath, hashFlag, expected, ...args] = argv;
  if (profileFlag !== '--network-profile' || hashFlag !== '--profile-sha256' || !/^[0-9a-f]{64}$/.test(expected ?? '')) {
    stderr.write(USAGE);
    return RUN_USAGE_EXIT;
  }
  let started = false;
  try {
    return await withRigProfile(profilePath, () => {
      checkSelection({ profilePath, expected, args });
      started = true;
      return runTestnetBuy({ argv: args, io, ...driver });
    }, stderr);
  } catch (error) {
    if (started) throw error;
    stderr.write(`${error instanceof RigProfileError ? error.message : error?.code ?? 'refused'}\n`);
    return RUN_USAGE_EXIT;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2), runRigTestnetBuy);
