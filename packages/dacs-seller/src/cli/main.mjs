import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { PROFILE_FILE_HINT, SellerConfigError } from './config-error.mjs';
import { filesystemCause, readBoundedFile } from './report-limits.mjs';
import { usageError } from './usage-error.mjs';
import { TwoSidedStartError } from '../dacs/two-sided-start-error.mjs';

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

async function runBuyersCommand(input) {
  const { runBuyers } = await import('./buyers.mjs');
  return runBuyers(input);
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

// `session-key`, whose module, which reads and publishes the delegated sessions key, loads only when it runs.
async function runSessionKeyCommand(input) {
  const { runSessionKey } = await import('./session-key.mjs');
  return runSessionKey(input);
}

// `backup`, whose modules, which read the start's store inventory, load only when it runs.
async function runBackupCommand(input) {
  const { runBackup } = await import('./backup.mjs');
  return runBackup(input);
}

// The closed command table, { name: { run({ dataDirectory, stdout, identity, operands, output, running? }), operands?, options? } };
// a name is one or two words, and only a command with `operands: true` takes the words after its name, as `operands`. A command
// whose `options` lists `--output` requires it; any other command refuses it. Only doctor is given `running`. A `run` that
// resolves EXIT_REFUSED has reported its failure itself; any other answer is success.
const COMMANDS = Object.freeze({ init: Object.freeze({ run: runInitCommand }),
  doctor: Object.freeze({ run: runDoctorCommand }),
  'listing publish': Object.freeze({ run: runPackagedListingPublish }),
  start: Object.freeze({ run: runStartCommand }),
  'session-key': Object.freeze({ run: runSessionKeyCommand }),
  status: Object.freeze({ run: runStatusCommand }),
  buyers: Object.freeze({ run: runBuyersCommand, operands: true }),
  approvals: Object.freeze({ run: runApprovalsCommand, operands: true }),
  backup: Object.freeze({ run: runBackupCommand, options: Object.freeze(['--output']) }) });
const MAX_COMMAND_WORDS = 2;
// The option only doctor takes.
const RUNNING_OPTION = '--running', RUNNING_COMMAND = 'doctor';
// The error fields a refusal report forwards to the diagnostic, which keeps only their allowlisted values.
const FORWARDED_FIELDS = ['step', 'cause', 'reason', 'hint'];
const BUYERS_USAGE = '  buyers           list | add <account claim> | remove <account claim>\n';
const TALK_USAGE = '  approvals talk   <decisionId> offer <amount> | accept | counter <amount> | decline [reason] | approveAgreement <hash>\n'
  + '  approvals talk   <jobId> stop\n';
const USAGE = 'Usage: dacs-seller <command> --data-dir <absolute canonical path>\n'
  + '       dacs-seller doctor --data-dir <absolute canonical path> [--running]\n'
  + '       dacs-seller --help\nCommands:\n'
  + '  init             create the private data directory, the seller key and seller.json\n'
  + '  doctor           check the setup (the kit signs and writes nothing), print each check, and exit 1 if one fails;\n'
  + '                   --running also checks the certificate and signed discovery the public origin serves\n'
  + '  listing publish  publish the Listing seller.json describes, or resume or confirm it, and report it\n'
  + '  start            run the seller from seller.json until SIGTERM or SIGINT\n'
  + '  session-key      create the key that seals delegated session keys, or keep the one already there\n'
  + '  status           print the seller\'s state, read-only\n'
  + BUYERS_USAGE
  + '  approvals        list | approve <approvalHash|approvalId> | decline <approvalHash|approvalId> | abort <jobId>\n'
  + TALK_USAGE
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

// Enter the verified profile scope before any command opens a store. The command's
// own config parser still validates every field and checks the active digest.
async function withSellerProfile(dataDirectory, run, stderr, passive) {
  const snapshot = await readBoundedFile(join(dataDirectory, 'seller.json'));
  if (snapshot.state !== 'ok') return run();
  let config;
  try { config = (await import('@kynesyslabs/dacs')).admitRawJson(snapshot.bytes, { maxBytes: 65_536 }); }
  catch { return run(); }
  if (!config || !Object.hasOwn(config, 'networkProfile')) return run();
  const selector = config.networkProfile;
  const invalid = () => new SellerConfigError('seller_config_invalid', 'networkProfile');
  if (selector?.kind !== 'rig' || typeof selector.file !== 'string' || Object.keys(selector).length !== 2 ||
      !isAbsolute(selector.file) || normalize(selector.file) !== selector.file) throw invalid();
  const { RigProfileError, withRigProfile, withRigRecovery } = await import('@kynesyslabs/dacs/rig');
  const select = passive ? withRigRecovery : withRigProfile;
  let entered = false;
  try {
    return await select(selector.file, () => {
      entered = true;
      return run();
    }, stderr);
  } catch (error) {
    if (!(error instanceof RigProfileError)) {
      if (entered) throw error;
      throw invalid();
    }
    stderr.write(JSON.stringify({ code: error.code, reason: error.reason, message: error.message }) + '\n');
    return EXIT_REFUSED;
  }
}

// Loaded only when a command needs it, as the commands' own modules are.
const twoSidedBuild = async () => (await import('../dacs/listing.mjs')).LISTING_WITHOUT_NONCE;
// The list of admitted buyers belongs to two-sided orders, so an ordinary seller's usage doesn't name it.
async function usage() {
  const commands = await twoSidedBuild().catch(() => false) ? USAGE : USAGE.replace(BUYERS_USAGE, '');
  const wire = await import('@kynesyslabs/dacs/wire').catch(() => null);
  return wire?.installedRelays?.length === 1 ? commands : commands.replace(TALK_USAGE, '');
}

async function sellerRuns(dataDirectory) {
  const { SELLER_STATE_LOCK_FILE, sellerStateHolderState } = await import('../devnet-demo/seller-state-lock.mjs');
  const lock = await readBoundedFile(join(dataDirectory, SELLER_STATE_LOCK_FILE));
  return lock.state === 'ok' && sellerStateHolderState(dataDirectory, lock.bytes.toString('utf8')).state === 'held';
}

function parseSyntax(argv) {
  if (argv.length === 1 && argv[0] === '--help') return { help: true };
  const words = [], values = {};
  let running = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--data-dir' || argument === '--output') {
      if (Object.hasOwn(values, argument) || !argv[index + 1] || argv[index + 1].startsWith('--')) throw usageError(`${argument} requires one path`);
      values[argument] = argv[++index];
    } else if (argument === RUNNING_OPTION) {
      if (running) throw usageError('--running may be given once');
      running = true;
    } else if (argument.startsWith('-')) {
      throw usageError('unknown option');
    } else {
      words.push(argument);
    }
  }
  if (words.length === 0 || values['--data-dir'] === undefined) throw usageError('a command and --data-dir are required');
  return { words, dataDirectory: values['--data-dir'], ...(Object.hasOwn(values, '--output') ? { output: values['--output'] } : {}),
    ...(running ? { running } : {}) };
}

// Refuses `--output` for a command whose options do not list it, and its absence for one that does.
function assertCommandOptions(entry, parsed) {
  const takesOutput = entry.options?.includes('--output') === true;
  if (!takesOutput && Object.hasOwn(parsed, 'output')) throw usageError('unknown option');
  if (takesOutput && !Object.hasOwn(parsed, 'output')) throw usageError('--output requires one path');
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
 * Returns `{ command, dataDirectory }`, with `operands` beside them when the command is given any, `output` when `--output` is
 * given and `running: true` for `doctor --running` (or `{ help: true }` for a lone --help), from explicit arguments; the command
 * is one of the closed table's, and the directory must be absolute and equal its real path. Throws a `cli_usage` error for bad
 * arguments, including `--output` given twice, without a value, or to a command that takes none, and
 * `seller_data_directory_unavailable` (with the filesystem cause) when the directory cannot be inspected.
 */
export async function parseCliArguments(argv) {
  const parsed = parseSyntax(argv);
  if (parsed.help) return parsed;
  const { command, operands } = resolveCommand(COMMANDS, parsed);
  assertCommandOptions(COMMANDS[command], parsed);
  return { command, ...(operands.length > 0 ? { operands } : {}), dataDirectory: await canonicalDirectory(parsed.dataDirectory),
    ...(Object.hasOwn(parsed, 'output') ? { output: parsed.output } : {}), ...(parsed.running ? { running: true } : {}) };
}

// The error's own string data property `name`, else undefined; an Error's `cause` object is never forwarded.
const ownString = (error, name) => {
  const value = Object.getOwnPropertyDescriptor(error, name)?.value;
  return typeof value === 'string' ? value : undefined;
};

const PROFILE_REFUSAL_META = Object.freeze({
  'PROFILE-LOCAL-MISSING': Object.freeze({ cause: 'missing', next: 'operator' }),
  'PROFILE-LOCAL-UNKNOWN': Object.freeze({ cause: 'unsupported', next: 'operator' }),
  'PROFILE-LOCAL-OLDER': Object.freeze({ cause: 'conflict', next: 'operator' }),
  'PROFILE-LOCAL-NEWER': Object.freeze({ cause: 'unsupported', next: 'operator' }),
  'PROFILE-LOCAL-CONTRADICTORY': Object.freeze({ cause: 'conflict', next: 'operator' }),
  'PROFILE-PARTIES-INVALID': Object.freeze({ cause: 'invalid', next: 'stop' }),
  'PROFILE-PEER-MISSING': Object.freeze({ cause: 'missing', next: 'stop' }),
  'PROFILE-PEER-REVISION-OLD': Object.freeze({ cause: 'unsupported', next: 'stop' }),
  'PROFILE-PEER-OLDER': Object.freeze({ cause: 'conflict', next: 'stop' }),
  'PROFILE-PEER-NEWER': Object.freeze({ cause: 'unsupported', next: 'stop' }),
  'PROFILE-PEER-CONTRADICTORY': Object.freeze({ cause: 'conflict', next: 'stop' }),
  'PROFILE-PEER-UNKNOWN': Object.freeze({ cause: 'unsupported', next: 'stop' }),
  'PROFILE-CHAIN-MISMATCH': Object.freeze({ cause: 'conflict', next: 'stop' }),
  'PROFILE-JOB-MISSING': Object.freeze({ cause: 'missing', next: 'new-unpaid-job' }),
  'PROFILE-JOB-CONTRADICTORY': Object.freeze({ cause: 'conflict', next: 'new-unpaid-job' }),
  'PROFILE-JOB-POLICY-CHANGED': Object.freeze({ cause: 'conflict', next: 'new-unpaid-job' }),
  'PROFILE-JOB-HELD': Object.freeze({ cause: 'unsupported', next: 'operator' }),
  'PROFILE-CANDIDATE-NOT-ENABLED': Object.freeze({ cause: 'denied', next: 'stop' }),
  'PROFILE-NO-NEW-PURCHASE': Object.freeze({ cause: 'denied', next: 'read-only' }),
  'PROFILE-ACT-NOT-ALLOWED': Object.freeze({ cause: 'denied', next: 'read-only' }),
  profile_id_mismatch: Object.freeze({ cause: 'conflict', next: 'stop' }),
  profile_revision_mismatch: Object.freeze({ cause: 'conflict', next: 'stop' }),
  profile_standard_revision_mismatch: Object.freeze({ cause: 'conflict', next: 'stop', packagedNext: 'operator' }),
  profile_versions_mismatch: Object.freeze({ cause: 'conflict', next: 'stop', packagedNext: 'operator' }),
  profile_chain_mismatch: Object.freeze({ cause: 'conflict', next: 'stop' }),
  profile_policy_mismatch: Object.freeze({ cause: 'conflict', next: 'operator' }),
  profile_candidate_not_enabled: Object.freeze({ cause: 'denied', next: 'stop' }),
  profile_file_unavailable: Object.freeze({ cause: 'unavailable', next: 'operator' }),
  profile_file_invalid: Object.freeze({ cause: 'invalid', next: 'operator' }),
});
const ALLOWED_CONFIG_FIELDS = new Set([
  '$', 'PROFILE.json', 'format', 'dataDirectory', 'keyPath', 'rpcUrl', 'rpcChainIdentity', 'publicOrigin', 'directoryOrigin',
  'listener', 'listener.mode', 'listener.host', 'listener.port', 'listener.certificatePath', 'listener.privateKeyPath',
  'listing', 'listing.listingId', 'listing.displayName', 'listing.title', 'listing.description', 'listing.category', 'listing.tags', 'listing.priceDem', 'listing.band', 'listing.band.minPct', 'listing.band.maxPct', 'listing.band.maxTurns', 'listing.band.timeoutSec', 'listing.deadlineSecAfterCommit',
  'service', 'service.kind', 'service.text', 'service.modulePath', 'service.expectedSizeBytes',
  'sellerApproval', 'sellerApproval.mode', 'sellerApproval.maxWriteTotalOs', 'sellerApproval.maxWritesPerHour', 'sellerApproval.maxTotalOsPerHour',
  'enrollmentAttestationKey', 'receiptFeeCeilings', 'receiptFeeCeilings.payFeeCeilingOs', 'receiptFeeCeilings.anchorFeeCeilingOs',
  'delegatedSessions', 'delegatedSessions.encryptionKeyPath', 'maxRecords', 'maxJobs',
  'negotiation', 'negotiation.relay', 'negotiation.maxOpenTalks', 'negotiation.maxOpenPerBuyer',
  'negotiation.settings', 'negotiation.settings.answerMode', 'negotiation.settings.lowestPrice', 'negotiation.settings.aimPrice',
  'ownCredentials', 'credentialAges', 'clockUncertaintyMs', 'maxFutureSkewMs',
  'networkProfile', 'networkProfile.kind', 'networkProfile.file',
  'profile', 'profile.id', 'profile.revision', 'profile.standardRevision', 'profile.documentVersions', 'profile.chainIdentity', 'profile.policyDigest', 'profile.enabled',
]);

function safeConfigField(code, rawField) {
  if (typeof rawField !== 'string' || rawField.length === 0) return '$';
  if (ALLOWED_CONFIG_FIELDS.has(rawField)) return rawField;
  if (code === 'seller_config_incomplete' || code === 'seller_config_listing_mismatch') {
    const parts = rawField.split(',');
    if (parts.every((part) => ALLOWED_CONFIG_FIELDS.has(part))) {
      const kept = [];
      let length = 0;
      for (const part of parts) {
        const added = (kept.length === 0 ? 0 : 1) + part.length;
        if (length + added > MAX_REPORTED_FIELD_LENGTH) break;
        kept.push(part);
        length += added;
      }
      if (kept.length > 0) return kept.join(',');
    }
  }
  return '$';
}

// `twoSided`: whether this is the two-sided build. An ordinary refusal names the field as config.mjs gave it.
function formatSellerConfigRefusal(error, twoSided) {
  const listed = Object.hasOwn(PROFILE_REFUSAL_META, error.code);
  const code = !listed && (error.code.startsWith('profile_') || error.code.startsWith('PROFILE-')) ? 'seller_config_invalid' : error.code;
  const field = safeConfigField(code, error.field);
  if (code === 'own_credentials_unavailable') return { code, field, reason: ownString(error, 'reason') };
  if (code === 'credential_age_not_offered') return { code, field, reason: error.cause.reason };
  if (!listed) {
    const hint = ownString(error, 'hint') ?? SellerConfigError.bandReason(code, field);
    return { code, field: twoSided || code !== error.code || /^negotiation\b/.test(error.field) ? field : error.field.slice(0, MAX_REPORTED_FIELD_LENGTH), ...(hint ? { hint } : {}) };
  }
  const meta = PROFILE_REFUSAL_META[code];
  const next = field === 'PROFILE.json' && meta.packagedNext ? meta.packagedNext : meta.next;
  return { code, field, cause: meta.cause, effect: 'none', next, ...(field === 'PROFILE.json' ? { hint: PROFILE_FILE_HINT } : {}) };
}

function refusalReport(error, twoSided) {
  if (['terminal_required', 'buyer_claim_invalid', 'buyer_not_confirmed', 'buyer_already_listed',
    'seller_store_busy', 'seller_store_unavailable', 'changed', 'store'].includes(error.code)) {
    const sentence = ownString(error, 'sentence');
    return { code: error.code, ...(sentence && { sentence }) };
  }
  if (error instanceof SellerConfigError) return formatSellerConfigRefusal(error, twoSided);
  if (FILESYSTEM_REFUSAL_CODES.includes(error.code)) {
    return { code: error.code, reason: filesystemCause(error.cause) };
  }
  if (error.code === 'listing_too_large') return sellerDiagnostic(error.code, error.details); // Its details are the sizes.
  if (error.code === 'service_report_size_mismatch') return sellerDiagnostic(error.code, { ...error.details, hint: ownString(error, 'hint') });
  const forwarded = Object.fromEntries(FORWARDED_FIELDS.map((name) => [name, ownString(error, name)]));
  return sellerDiagnostic(error.code, { detail: error.detail ?? error.details, capability: error.capability, approvalIds: error.approvalIds, ...forwarded });
}

/**
 * Runs the closed command table (`commands` is for tests) and returns the exit
 * code: 0 success, 1 refusal or failed check (reported on stderr as bounded
 * JSON), 2 usage error. Unknown commands and options, an option the command does not take, and words after a command that takes
 * no operands, are refused before any file is opened, as is `listing publish` (kit_operation_guard_off) while the operation guard is off.
 * `session-key` creates the delegated sessions key file, or keeps the one already there, and prints only its path.
 * `identity` is the wallet identity seam (`generateWalletMnemonic`, `validateMnemonic`,
 * `deriveWalletIdentity`) that `init`, `doctor`, `listing publish` and `start` need; without it they refuse `seller_identity_unavailable`
 * (`doctor` reports it as a failed check).
 */
export async function main(argv, { stdout = process.stdout, stderr = process.stderr, commands = COMMANDS, identity } = {}) {
  try {
    const parsed = parseSyntax(argv);
    if (parsed.help) { stdout.write(await usage()); return EXIT_OK; }
    const { command, operands } = resolveCommand(commands, parsed);
    assertCommandOptions(commands[command], parsed);
    // While the operation guard is off, `listing publish` is refused before its data directory, node or stages are read.
    if (command === 'listing publish') assertKitOperationAdmitted('runListingPublish');
    const dataDirectory = await canonicalDirectory(parsed.dataDirectory);
    const passive = ['status', 'backup', 'doctor'].includes(command) ||
      (command === 'approvals' && operands.length === 1 && operands[0] === 'list');
    // `start` and `listing publish` take the seller's state lock, which makes this check itself.
    const checkedElsewhere = passive || ['approvals', 'start', 'listing publish'].includes(command);
    const run = async () => {
      // `approvals` changes no store, and a running seller has already made this check for `buyers`.
      if (!checkedElsewhere && !(command === 'buyers' && await sellerRuns(dataDirectory))) (await import('../dacs/seller-start.mjs')).checkStoredOrders(dataDirectory);
      return commands[command].run({ dataDirectory, stdout, identity, operands, output: parsed.output, ...(parsed.running ? { running: true } : {}) });
    };
    const status = await withSellerProfile(dataDirectory, run, stderr, passive);
    return status === EXIT_REFUSED ? EXIT_REFUSED : EXIT_OK;
  } catch (error) {
    if (error?.code === 'previous_purchase_open' || error instanceof TwoSidedStartError) {
      stderr.write(error.message + '\n');
      if (error.cause) stderr.write('The check itself failed: ' + (error.cause.code ?? error.cause.name ?? 'unknown') + '\n');
      return EXIT_REFUSED;
    }
    if (error?.code === 'cli_usage') { stderr.write(error.message + '\n' + await usage()); return EXIT_USAGE; }
    stderr.write(JSON.stringify(refusalReport(error ?? {}, error instanceof SellerConfigError && await twoSidedBuild())) + '\n');
    return EXIT_REFUSED;
  }
}
