import { isRecord } from "../internal/isRecord.js";

/**
 * Reconstruct the two original e796241c labels only for verifying a legacy
 * anchor. Neither label grants prefix credit on this connection. `names` are
 * the forks the labels name, in their order; `null` for any other build.
 */
export function legacyLabels(
  rule: string, names: readonly string[], info: Record<string, unknown>, forks: Record<string, unknown>,
  nodeVersion: Record<string, unknown> | undefined,
): { build: string; identity: string } | undefined {
  if (nodeVersion?.version !== "1.0.0-rc.33") return undefined;
  const states = names.map(name => {
    const fork = Object.hasOwn(forks, name) ? forks[name] : null;
    return isRecord(fork) ? { activated: fork.activated, activationHeight: fork.activationHeight } : null;
  });
  const named = [rule, ...states.map(fork => fork ? JSON.stringify(fork) : "none")].join(":");
  return {
    build: [rule, ...states.map(fork => fork ? JSON.stringify([fork.activated, fork.activationHeight]) : "none")].join(":"),
    identity: JSON.stringify({ rule: named, chainId: info.chainId, forkScheduleDigest: info.forkScheduleDigest,
      name: nodeVersion.name, version: nodeVersion.version, commit: nodeVersion.commit,
      commitShort: nodeVersion.commitShort, builtAt: nodeVersion.builtAt, dirty: nodeVersion.dirty }),
  };
}
