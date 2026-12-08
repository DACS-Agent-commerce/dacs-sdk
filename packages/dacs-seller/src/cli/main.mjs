import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { SellerConfigError } from './config-error.mjs';
import { filesystemCause } from './report-limits.mjs';
import { usageError } from './usage-error.mjs';

const EXIT_OK = 0, EXIT_REFUSED = 1, EXIT_USAGE = 2;
const MAX_REPORTED_FIELD_LENGTH = 128;
// Refusals whose filesystem cause is reported beside their code.
const FILESYSTEM_REFUSAL_CODES = ['seller_data_directory_unavailable', 'init_durability_failed', 'listing_durability_failed'];

// Every command's modules load only when it runs, so `--help`, a usage error and the import of this module load no SQLite.
async function runInitCommand(input) {
  const { runInit } = await import('./init.mjs');
  return runInit(input);
}

// `doctor` prints its own report; its exit code says whether every applicable check passed.
async function runDoctorCommand(input) {
  const { doctorExitCode, runDoctor } = await import('./doctor.mjs');
  return doctorExitCode((await runDoctor(input)).passed);
}

// `status` prints its own report, read-only; its modules load only when it runs.
async function runStatusCommand(input) {
  const { runStatus } = await import('./status.mjs');
  return runStatus(input);
}

// `approvals`, whose modules, which open the ledger, load only when it runs.
async function runApprovalsCommand(input) {
  const { runApprovals } = await import('./approvals.mjs');
  return runApprovals(input);
}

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

// The closed command table, { name: { run({ dataDirectory, stdout, identity, operands, running? }), effect, operands? } }; a name is
// one or two words, only a command with `operands: true` takes the words after its name, as `operands`, and only doctor is given
// `running`. A `run` that resolves EXIT_REFUSED has reported its failure itself; any other answer is success.
const COMMANDS = Object.freeze({ init: Object.freeze({ run: runInitCommand, effect: false }),
  doctor: Object.freeze({ run: runDoctorCommand, effect: false }),
  'listing publish': Object.freeze({ run: runPackagedListingPublish, effect: true }),
  start: Object.freeze({ run: runStartCommand, effect: true }),
  status: Object.freeze({ run: runStatusCommand, effect: false }),
  approvals: Object.freeze({ run: runApprovalsCommand, effect: false, operands: true }) });
const MAX_COMMAND_WORDS = 2;
// The option only doctor takes.
const RUNNING_OPTION = '--running', RUNNING_COMMAND = 'doctor';
const USAGE = 'Usage: dacs-seller <command> --data-dir <absolute canonical path>\n'
  + '       dacs-seller doctor --data-dir <absolute canonical path> [--running]\n'
  + '       dacs-seller --help\nCommands:\n'
  + '  init             create the private data directory, the seller key and seller.json\n'
  + '  doctor           check the setup without signing or writing, print each check, and exit 1 if one fails;\n'
  + '                   --running also checks the certificate and signed discovery the public origin serves\n'
  + '  listing publish  publish the Listing seller.json describes, or resume or confirm it, and report it\n'
  + '  start            run the seller from seller.json until SIGTERM or SIGINT\n'
  + '  status           print the seller\'s state, read-only\n'
  + '  approvals        list | approve <approvalHash|approvalId> | decline <approvalHash|approvalId> | abort <jobId>\n';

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
  const words = [];
  let dataDirectory, running = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--data-dir') {
      if (dataDirectory !== undefined || !argv[index + 1] || argv[index + 1].startsWith('--')) throw usageError('--data-dir requires one path');
      dataDirectory = argv[++index];
    } else if (argument === RUNNING_OPTION) {
      if (running) throw usageError('--running may be given once');
      running = true;
    } else if (argument.startsWith('-')) {
      throw usageError('unknown option');
    } else {
      words.push(argument);
    }
  }
  if (words.length === 0 || dataDirectory === undefined) throw usageError('a command and --data-dir are required');
  return { words, dataDirectory, ...(running ? { running } : {}) };
}

// The command `words` name in `commands`: its registered two-word name first, else its first word. The words after the name are
// its operands, refused for a command that takes none. `--running` belongs to doctor only.
function resolveCommand(commands, { words, running }) {
  const pair = words.slice(0, MAX_COMMAND_WORDS).join(' ');
  const length = words.length >= MAX_COMMAND_WORDS && Object.hasOwn(commands, pair) ? MAX_COMMAND_WORDS : 1;
  const command = words.slice(0, length).join(' '), operands = words.slice(length);
  if (running && command !== RUNNING_COMMAND) throw usageError('--running is an option of doctor only');
  if (!Object.hasOwn(commands, command)) throw usageError('unknown command');
  if (operands.length > 0 && commands[command].operands !== true) throw usageError('unexpected argument');
  return { command, operands };
}

/**
 * Returns `{ command, dataDirectory }`, with `operands` beside them when the command is given any (and `running: true` for
 * `doctor --running`), or `{ help: true }` for a lone --help, from explicit arguments; the command is one of the closed table's,
 * and the directory must be absolute and equal its real path. Throws a `cli_usage` error for bad arguments and
 * `seller_data_directory_unavailable`
 * (with the filesystem cause) when the directory cannot be inspected.
 */
export async function parseCliArguments(argv) {
  const parsed = parseSyntax(argv);
  if (parsed.help) return parsed;
  const { command, operands } = resolveCommand(COMMANDS, parsed);
  return { command, ...(operands.length > 0 ? { operands } : {}), dataDirectory: await canonicalDirectory(parsed.dataDirectory),
    ...(parsed.running ? { running: true } : {}) };
}

function refusalReport(error) {
  if (error instanceof SellerConfigError) return { code: error.code, field: error.field.slice(0, MAX_REPORTED_FIELD_LENGTH) };
  if (FILESYSTEM_REFUSAL_CODES.includes(error.code)) {
    return { code: error.code, reason: filesystemCause(error.cause) };
  }
  return sellerDiagnostic(error.code, { detail: error.detail ?? error.details, capability: error.capability, approvalIds: error.approvalIds });
}

/**
 * Runs the closed command table (`commands` is for tests) and returns the exit
 * code: 0 success, 1 refusal or failed check (reported on stderr as bounded
 * JSON), 2 usage error. Unknown commands and options, and words after a command that takes no operands, are refused before any
 * file is opened.
 * `identity` is the wallet identity seam (`generateWalletMnemonic`, `validateMnemonic`,
 * `deriveWalletIdentity`) that `init`, `doctor`, `listing publish` and `start` need; without it they refuse `seller_identity_unavailable`
 * (`doctor` reports it as a failed check).
 */
export async function main(argv, { stdout = process.stdout, stderr = process.stderr, commands = COMMANDS, identity } = {}) {
  try {
    const parsed = parseSyntax(argv);
    if (parsed.help) { stdout.write(USAGE); return EXIT_OK; }
    const { command, operands } = resolveCommand(commands, parsed);
    const dataDirectory = await canonicalDirectory(parsed.dataDirectory);
    const status = await commands[command].run({ dataDirectory, stdout, identity, operands, ...(parsed.running ? { running: true } : {}) });
    return status === EXIT_REFUSED ? EXIT_REFUSED : EXIT_OK;
  } catch (error) {
    if (error?.code === 'cli_usage') { stderr.write(error.message + '\n' + USAGE); return EXIT_USAGE; }
    stderr.write(JSON.stringify(refusalReport(error ?? {})) + '\n');
    return EXIT_REFUSED;
  }
}
