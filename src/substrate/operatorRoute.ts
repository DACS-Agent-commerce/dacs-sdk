import { sha256Hex } from "../canonical/index.js";
import { DacsError } from "../errors.js";
import { isRecord } from "../internal/isRecord.js";
import { activeRig } from "../internal/rig-context.js";

export interface ProofConnection {
  endpoint: string;
  connectionId: string;
  chainIdentity: string;
}

/** The refusal of a changed connection. It says nothing about the node itself. */
export const PROOF_CONNECTION_CHANGED = "The proof connection changed";

/** Durable scope. The signed endpoint and chain are checked against the live owner separately. */
export function progressRoute(endpoint: string | undefined, chain: string): string {
  const rig = activeRig(), signed = rig?.deployment.payload;
  return sha256Hex(JSON.stringify([rig?.hash, endpoint, chain, signed?.commit, signed?.reportedVersion]));
}

export function qualifiedWindowBuild(info: unknown, local: ProofConnection): string {
  const rig = activeRig();
  if (!rig) return progressRoute(local.endpoint, local.chainIdentity);
  const signed = rig.deployment.payload;
  const node = isRecord(info) && isRecord(info.nodeVersion) ? info.nodeVersion : {};
  if (!isRecord(info) || !local.connectionId || local.endpoint !== signed.endpoint ||
      local.chainIdentity !== signed.chainIdentity || signed.dirty || node.version !== signed.reportedVersion ||
      (info.chainId !== undefined && info.chainId !== rig.chain.chainId) ||
      node.dirty !== signed.dirty || node.commit !== signed.commit ||
      (node.commitShort !== undefined && (typeof node.commitShort !== "string" ||
       node.commitShort.length < 7 || !signed.commit.startsWith(node.commitShort)))) {
    throw new DacsError("The node does not match the signed deployment");
  }
  // Each fork repeats the current height, which moves with every block. Everything else in the list belongs to the build and its schedule.
  const forks = isRecord(info.forks) ? Object.entries(info.forks).map(([name, fork]) =>
    [name, isRecord(fork) ? { ...fork, currentHeight: undefined } : fork]) : info.forks;
  return sha256Hex(JSON.stringify([rig.hash, local.endpoint, local.connectionId, local.chainIdentity,
    node.version, node.commit, node.commitShort, node.dirty, node.builtAt, node.name, info.chainId, info.forkScheduleDigest, forks]));
}

export function bindProofRoute(
  current: () => { endpoint: string; connectionId: string },
  pinnedChain: string | undefined,
  networkInfo: (signal: AbortSignal) => Promise<unknown>,
) {
  const owner = current(), profile = activeRig()?.hash;
  let observed: string | undefined, lost = false;
  async function checkRoute({ chainIdentity, signal = new AbortController().signal }: {
    chainIdentity: string; signal?: AbortSignal;
  }, info?: unknown) {
    const same = () => !lost && owner === current() && profile === activeRig()?.hash;
    try {
      if (!same()) throw new DacsError(PROOF_CONNECTION_CHANGED);
      if (profile) {
        const signed = activeRig()!.deployment.payload;
        if (owner.endpoint !== signed.endpoint || chainIdentity !== signed.chainIdentity ||
            (pinnedChain !== undefined && pinnedChain !== chainIdentity)) throw new DacsError("Wrong signed endpoint or chain");
        const network = info ?? await networkInfo(signal);
        const next = qualifiedWindowBuild(network, { ...owner, chainIdentity });
        if (!same()) throw new DacsError(PROOF_CONNECTION_CHANGED);
        if ((observed ??= next) !== next) throw new DacsError("The signed route changed");
        signal.throwIfAborted();
      }
      return owner.connectionId;
    } catch (error: any) {
      // A read that failed or was stopped says nothing about the node, so it refuses this one check only.
      if (!same() || !(["timeout", "unavailable"].includes(error?.kind) || (signal.aborted && error === signal.reason))) lost = true;
      throw error;
    }
  }
  return { checkRoute };
}
