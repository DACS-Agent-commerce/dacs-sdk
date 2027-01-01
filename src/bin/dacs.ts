#!/usr/bin/env node

import { readFileSync, realpathSync } from "node:fs";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";
import {
  formatDoctorText,
  rpcSensitiveNeedles,
  runDoctor,
  sanitizeText,
  type DoctorOptions,
} from "../cli/index.js";
import { doctorProfileRequested, evaluateDoctorProfile, type DoctorProfileInput } from "../cli/doctor.js";

export interface CliIO {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

export interface CliTestHooks {
  readonly profile?: DoctorProfileInput;
  readonly peerProfile?: Uint8Array;
  readonly localPolicyDigests?: readonly unknown[];
  readonly enable?: boolean;
  readonly profileKind?: string;
  readonly readFile?: (path: string | number, encoding: "utf8") => string;
}

class CliUsageError extends Error {
  readonly fixedMessage: string;
  constructor(fixedMessage: string) {
    super(fixedMessage);
    this.fixedMessage = fixedMessage;
  }
}

interface DoctorCliOptions extends DoctorOptions {
  rpcEnv?: string;
  rpcFile?: string;
  walletSecretEnv?: string;
  walletSecretFile?: string;
}

export const USAGE = `Usage:
  dacs doctor [--json] [--offline] [--rpc <url>] [--rpc-file <path>] [--rpc-env <name>] [--wallet-secret-file <path>] [--wallet-secret-env <name>] [--rail <id>]
`;

export function isHelpArg(arg: string): boolean {
  return arg === "--help" || arg === "-h";
}

type FixedFlag = "--rpc" | "--rpc-env" | "--rpc-file" | "--wallet-secret-env" | "--wallet-secret-file" | "--rail";

function readValue(args: string[], index: number, flag: FixedFlag): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new CliUsageError(`${flag} requires a value`);
  }
  return value;
}

function readSecretInput(
  path: string,
  flag: "--rpc-file" | "--wallet-secret-file",
  profiled: boolean,
  readFile: (path: string | number, encoding: "utf8") => string,
): string {
  if (path === "-" && isatty(0)) {
    throw new CliUsageError(`${flag} - requires piped stdin when path is -`);
  }
  try {
    return readFile(path === "-" ? 0 : path, "utf8").trimEnd();
  } catch (error) {
    if (!profiled) throw error;
    throw new CliUsageError(`${flag} could not be read`);
  }
}

function assertDirectRpcIsOriginOnly(rpc: string): void {
  let url: URL;
  try {
    url = new URL(rpc);
  } catch {
    throw new CliUsageError("--rpc requires a valid URL");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new CliUsageError(
      "--rpc accepts origin-only URLs; use --rpc-file or --rpc-env for URLs with credentials, path, query, or fragment",
    );
  }
}

export function parseDoctorArgs(args: string[]): DoctorCliOptions {
  return parseArgs(args, doctorProfileRequested({}));
}

function parseArgs(args: string[], profiled: boolean): DoctorCliOptions {
  const opts: DoctorCliOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--offline") {
      opts.offline = true;
    } else if (arg === "--rpc") {
      opts.rpc = readValue(args, i, arg);
      i += 1;
    } else if (arg === "--rpc-env") {
      opts.rpcEnv = readValue(args, i, arg);
      i += 1;
    } else if (arg === "--rpc-file") {
      opts.rpcFile = readValue(args, i, arg);
      i += 1;
    } else if (arg === "--wallet-secret-env") {
      opts.walletSecretEnv = readValue(args, i, arg);
      i += 1;
    } else if (arg === "--wallet-secret-file") {
      opts.walletSecretFile = readValue(args, i, arg);
      i += 1;
    } else if (arg === "--rail") {
      opts.rail = readValue(args, i, arg);
      i += 1;
    } else {
      throw new CliUsageError(profiled ? "unknown option" : "unknown option: " + arg);
    }
  }
  return opts;
}

function validateDoctorOptionCombinations(opts: DoctorCliOptions, profiled: boolean): void {
  const rpcSources = [opts.rpc, opts.rpcEnv, opts.rpcFile].filter(Boolean);
  if (rpcSources.length > 1) {
    throw new CliUsageError("use only one of --rpc, --rpc-env, or --rpc-file");
  }
  if (opts.rpc) {
    assertDirectRpcIsOriginOnly(opts.rpc);
  }
  if (opts.rpcFile === "-" && opts.walletSecretFile === "-") {
    throw new CliUsageError("only one secret source can read from stdin");
  }
  if (profiled) validateWalletSources(opts);
}

function validateWalletSources(opts: DoctorCliOptions): void {
  if (opts.walletSecretEnv && opts.walletSecretFile) {
    throw new CliUsageError("use only one of --wallet-secret-env or --wallet-secret-file");
  }
}

function resolveDoctorSecretOptions(
  opts: DoctorCliOptions,
  profiled: boolean,
  readFile: (path: string | number, encoding: "utf8") => string,
): DoctorOptions {
  const { rpcEnv, rpcFile, walletSecretEnv, walletSecretFile, ...doctorOptions } = opts;
  if (rpcFile) {
    doctorOptions.rpc = readSecretInput(rpcFile, "--rpc-file", profiled, readFile);
  } else if (rpcEnv) {
    const value = process.env[rpcEnv];
    if (!value) throw new CliUsageError(profiled ? "--rpc-env variable is not set" : rpcEnv + " is not set");
    doctorOptions.rpc = value;
  }

  if (!profiled) validateWalletSources(opts);
  if (walletSecretFile) {
    doctorOptions.walletSecret = readSecretInput(walletSecretFile, "--wallet-secret-file", profiled, readFile);
  } else if (walletSecretEnv) {
    const value = process.env[walletSecretEnv];
    if (!value) throw new CliUsageError(profiled ? "--wallet-secret-env variable is not set" : walletSecretEnv + " is not set");
    doctorOptions.walletSecret = value;
  }
  return doctorOptions;
}

export function isMainModule(importMetaUrl: string, argv1 = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

export async function runCli(args: string[], io: CliIO, hooks?: CliTestHooks): Promise<number> {
  const [command, ...rest] = args;
  if (command == null || isHelpArg(command)) {
    io.stdout(USAGE);
    return 0;
  }
  if (command !== "doctor") {
    io.stderr(USAGE);
    return 2;
  }
  if (rest.some(isHelpArg)) {
    io.stdout(USAGE);
    return 0;
  }

  const profileOptions: Pick<
    DoctorOptions,
    "profile" | "peerProfile" | "localPolicyDigests" | "enable" | "profileKind"
  > = {
    ...(hooks?.profile !== undefined ? { profile: hooks.profile } : {}),
    ...(hooks?.peerProfile !== undefined ? { peerProfile: hooks.peerProfile } : {}),
    ...(hooks?.localPolicyDigests !== undefined ? { localPolicyDigests: hooks.localPolicyDigests } : {}),
    ...(hooks?.enable !== undefined ? { enable: hooks.enable } : {}),
    ...(hooks?.profileKind !== undefined ? { profileKind: hooks.profileKind } : {}),
  };

  const profiled = doctorProfileRequested(profileOptions);
  const usageMessage = (err: unknown): string => {
    if (!profiled) return err instanceof Error ? err.message : String(err);
    return err instanceof CliUsageError ? err.fixedMessage : "invalid command arguments";
  };
  let opts: DoctorCliOptions;
  try {
    opts = parseArgs(rest, profiled);
    validateDoctorOptionCombinations(opts, profiled);
  } catch (err) {
    io.stderr(`${usageMessage(err)}\n${USAGE}`);
    return 2;
  }

  if (profiled && !evaluateDoctorProfile(profileOptions).passed) {
    try {
      const report = await runDoctor({
        json: opts.json,
        offline: opts.offline,
        rail: opts.rail,
        ...profileOptions,
      });
      io.stdout(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorText(report));
      return report.exitCode;
    } catch (err) {
      io.stderr(
        `dacs doctor internal error: ${sanitizeText(
          err instanceof Error ? err.message : String(err),
          [],
        )}\n`,
      );
      return 4;
    }
  }

  let doctorOptions: DoctorOptions;
  try {
    doctorOptions = resolveDoctorSecretOptions(opts, profiled, hooks?.readFile ?? readFileSync);
  } catch (err) {
    io.stderr(`${usageMessage(err)}\n${USAGE}`);
    return 2;
  }

  try {
    const report = await runDoctor({ ...doctorOptions, ...profileOptions });
    io.stdout(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorText(report));
    return report.exitCode;
  } catch (err) {
    io.stderr(
      `dacs doctor internal error: ${sanitizeText(
        err instanceof Error ? err.message : String(err),
        [doctorOptions.walletSecret, doctorOptions.rpc, ...rpcSensitiveNeedles(doctorOptions.rpc)],
      )}\n`,
    );
    return 4;
  }
}

if (isMainModule(import.meta.url)) {
  const code = await runCli(process.argv.slice(2), {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  });
  process.exitCode = code;
}
