import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { runApprovals } from './approvals.mjs';
import { SellerConfigError } from './config.mjs';
import { runInit } from './init.mjs';
import { filesystemCause } from './report-limits.mjs';
import { runStatus } from './status.mjs';
import { usageError } from './usage-error.mjs';

const EXIT_OK = 0, EXIT_REFUSED = 1, EXIT_USAGE = 2;
const MAX_REPORTED_FIELD_LENGTH = 128;
// Refusals whose filesystem cause is reported beside their code.
const FILESYSTEM_REFUSAL_CODES = ['seller_data_directory_unavailable', 'init_durability_failed', 'listing_durability_failed'];

// `listing publish` with the package's own rail and deployment evidence loader. Its modules, which build the seller wallet, load
// only when it runs.
async function runPackagedListingPublish(input) {
  const [{ runListingPublish }, { readPackagedListingEvidence }] = await Promise.all([import('./listing-publish.mjs'), import('./seller-composition.mjs')]);
  return runListingPublish({ ...input, readPackagedListingEvidence });
}

// `start`, whose modules, which build the seller host, load only when it runs.
async function runStartCommand(input) {
  const { runStart } = await import('./start.mjs');
  return runStart(input);
}

// `backup`, whose modules, which read the start's store inventory, load only when it runs.
async function runBackupCommand(input) {
  const { runBackup } = await import('./backup.mjs');
  return runBackup(input);
}

// The closed command table, { name: { run({ dataDirectory, stdout, identity, operands, output }), effect, operands?, options? } };
// a name is one or two words, and only a command with `operands: true` takes the words after its name, as `operands`. A command
// whose `options` lists `--output` requires it; any other command refuses it.
const COMMANDS = Object.freeze({ init: Object.freeze({ run: runInit, effect: false }),
  'listing publish': Object.freeze({ run: runPackagedListingPublish, effect: true }),
  start: Object.freeze({ run: runStartCommand, effect: true }),
  status: Object.freeze({ run: runStatus, effect: false }),
  approvals: Object.freeze({ run: runApprovals, effect: false, operands: true }),
  backup: Object.freeze({ run: runBackupCommand, effect: false, options: Object.freeze(['--output']) }) });
const MAX_COMMAND_WORDS = 2;
// The error fields a refusal report forwards to the diagnostic, which keeps only their allowlisted values.
const FORWARDED_FIELDS = ['step', 'cause', 'reason'];
const USAGE = 'Usage: dacs-seller <command> --data-dir <absolute canonical path>\n'
  + '       dacs-seller --help\nCommands:\n'
  + '  init             create the private data directory, the seller key and seller.json\n'
  + '  listing publish  publish the Listing seller.json describes, or resume or confirm it, and report it\n'
  + '  start            run the seller from seller.json until SIGTERM or SIGINT\n'
  + '  status           print the seller\'s state, read-only\n'
  + '  approvals        list | approve <approvalHash|approvalId> | decline <approvalHash|approvalId> | abort <jobId>\n'
  + '  backup           copy the allowlisted stores to a new private directory (--output <absolute new dir>)\n';

async function canonicalDirectory(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || normalize(value) !== value || value.includes('\0')) {
    throw usageError('--data-dir must be an absolute canonical path');
  }
  let canonical;
  try {
    try {
      canonical = await realpath(value);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try { await lstat(value); canonical = null; } // A dangling symlink is not an absent final directory.
      catch (missing) {
        if (missing.code !== 'ENOENT') throw missing;
        canonical = join(await realpath(dirname(value)), basename(value));
      }
    }
  } catch (cause) {
    throw Object.assign(new Error('data directory metadata unavailable', { cause }), { code: 'seller_data_directory_unavailable' });
  }
  if (value !== canonical) throw usageError('--data-dir must equal its real path');
  return canonical;
}

function parseSyntax(argv) {
  if (argv.length === 1 && argv[0] === '--help') return { help: true };
  const words = [], values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--data-dir' || argument === '--output') {
      if (Object.hasOwn(values, argument) || !argv[index + 1] || argv[index + 1].startsWith('--')) throw usageError(`${argument} requires one path`);
      values[argument] = argv[++index];
    } else if (argument.startsWith('-')) {
      throw usageError('unknown option');
    } else {
      words.push(argument);
    }
  }
  if (words.length === 0 || values['--data-dir'] === undefined) throw usageError('a command and --data-dir are required');
  return { words, dataDirectory: values['--data-dir'], ...(Object.hasOwn(values, '--output') ? { output: values['--output'] } : {}) };
}

// Refuses `--output` for a command whose options do not list it, and its absence for one that does.
function assertCommandOptions(entry, parsed) {
  const takesOutput = entry.options?.includes('--output') === true;
  if (!takesOutput && Object.hasOwn(parsed, 'output')) throw usageError('unknown option');
  if (takesOutput && !Object.hasOwn(parsed, 'output')) throw usageError('--output requires one path');
}

// The command `words` name in `commands`: its registered two-word name first, else its first word. The words after the name are
// its operands, refused for a command that takes none.
function resolveCommand(commands, words) {
  const pair = words.slice(0, MAX_COMMAND_WORDS).join(' ');
  const length = words.length >= MAX_COMMAND_WORDS && Object.hasOwn(commands, pair) ? MAX_COMMAND_WORDS : 1;
  const command = words.slice(0, length).join(' '), operands = words.slice(length);
  if (!Object.hasOwn(commands, command)) throw usageError('unknown command');
  if (operands.length > 0 && commands[command].operands !== true) throw usageError('unexpected argument');
  return { command, operands };
}

/**
 * Returns `{ command, dataDirectory }`, with `operands` beside them when the command is given any and `output` when `--output` is
 * given (or `{ help: true }` for a lone --help), from explicit arguments; the command is one of the closed table's, and the
 * directory must be absolute and equal its real path. Throws a `cli_usage` error for bad arguments, including `--output` given
 * twice, without a value, or to a command that takes none, and `seller_data_directory_unavailable` (with the filesystem cause)
 * when the directory cannot be inspected.
 */
export async function parseCliArguments(argv) {
  const parsed = parseSyntax(argv);
  if (parsed.help) return parsed;
  const { command, operands } = resolveCommand(COMMANDS, parsed.words);
  assertCommandOptions(COMMANDS[command], parsed);
  return { command, ...(operands.length > 0 ? { operands } : {}), dataDirectory: await canonicalDirectory(parsed.dataDirectory),
    ...(Object.hasOwn(parsed, 'output') ? { output: parsed.output } : {}) };
}

// The error's own string data property `name`, else undefined; an Error's `cause` object is never forwarded.
const ownString = (error, name) => {
  const value = Object.getOwnPropertyDescriptor(error, name)?.value;
  return typeof value === 'string' ? value : undefined;
};

function refusalReport(error) {
  if (error instanceof SellerConfigError) return { code: error.code, field: error.field.slice(0, MAX_REPORTED_FIELD_LENGTH) };
  if (FILESYSTEM_REFUSAL_CODES.includes(error.code)) {
    return { code: error.code, reason: filesystemCause(error.cause) };
  }
  const forwarded = Object.fromEntries(FORWARDED_FIELDS.map((name) => [name, ownString(error, name)]));
  return sellerDiagnostic(error.code, { detail: error.detail ?? error.details, capability: error.capability, approvalIds: error.approvalIds, ...forwarded });
}

/**
 * Runs the closed command table (`commands` is for tests) and returns the exit
 * code: 0 success, 1 refusal or failed check (reported on stderr as bounded
 * JSON), 2 usage error. Unknown commands and options, an option the command does not take, and words after a command that takes
 * no operands, are refused before any file is opened, as is `listing publish` (kit_operation_guard_off) while the operation guard is off.
 * `identity` is the wallet identity seam (`generateWalletMnemonic`, `validateMnemonic`,
 * `deriveWalletIdentity`) that `init`, `listing publish` and `start` need; without it they refuse `seller_identity_unavailable`.
 */
export async function main(argv, { stdout = process.stdout, stderr = process.stderr, commands = COMMANDS, identity } = {}) {
  try {
    const parsed = parseSyntax(argv);
    if (parsed.help) { stdout.write(USAGE); return EXIT_OK; }
    const { command, operands } = resolveCommand(commands, parsed.words);
    assertCommandOptions(commands[command], parsed);
    // While the operation guard is off, `listing publish` is refused before its data directory, node or stages are read.
    if (command === 'listing publish') assertKitOperationAdmitted('runListingPublish');
    await commands[command].run({ dataDirectory: await canonicalDirectory(parsed.dataDirectory), stdout, identity, operands, output: parsed.output });
    return EXIT_OK;
  } catch (error) {
    if (error?.code === 'cli_usage') { stderr.write(error.message + '\n' + USAGE); return EXIT_USAGE; }
    stderr.write(JSON.stringify(refusalReport(error ?? {})) + '\n');
    return EXIT_REFUSED;
  }
}
