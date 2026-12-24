/** Wallet authorities for a DEM buyer in tests: in the buyer's own process, and behind the V1 and V2 service. */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createInMemoryWalletSpendStateStore,
  createWalletSpendAuthorityV1,
  type WalletSpendAuthorityDependenciesV1,
  type WalletSpendAuthorityV1,
  type WalletSpendPolicyV1,
  type WalletSpendStateStore,
} from "@kynesyslabs/dacs";

import {
  createDacsWalletSpendContinuityAuthorityV2,
  createInMemoryDacsWalletSpendContinuityStateStoreV1,
  createInMemoryDacsWalletSpendContinuityWitnessV1,
} from "../../src/walletSpendPostgres.js";
import {
  createDacsRemoteWalletSpendAuthorityV1,
  createDacsRemoteWalletSpendAuthorityV2,
  createDacsWalletSpendAuthorityServiceV1,
  createDacsWalletSpendAuthorityServiceV2,
  createInMemoryDacsWalletSpendRemoteOperationStoreV1,
} from "../../src/walletSpendRemote.js";
import { DEMOS_PAYER } from "./walletSpendDemosNode.js";

/** A wallet service as its clients reach it. */
export type WalletService = (request: Request) => Promise<Response>;

const CEILING = "999999999999999999999999";
const TOKEN = "buyer-wallet-test-token-which-is-long-enough";
const POLICY: WalletSpendPolicyV1 = {
  policyVersion: "1", policyId: "buyer-wallet", wallet: `0x${DEMOS_PAYER}`, chainId: "demos",
  maximumConcurrentEffects: 1, maximumRetainedReservations: 10,
  assets: [{
    asset: "DEM", maximumPerOrderDebit: CEILING, maximumNetworkFeeDebit: CEILING, minimumReserve: "0",
    rollingWindowMs: 86_400_000, maximumRollingEffects: 10, maximumRollingDebit: CEILING,
    maximumCumulativeDebit: CEILING, maximumCounterpartyDebit: CEILING,
  }],
};
const DEPENDENCIES: Omit<WalletSpendAuthorityDependenciesV1, "store"> = {
  readBalance: async () => CEILING, authenticateRecovery: async () => true, owner: "wallet",
  leaseDurationMs: 60_000, now: () => Date.now(),
};

const roots: string[] = [];
/** Removes the folders that a test's wallets used; call it after each test. */
export async function removeBuyerWallets(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
}
export async function privateFolder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dacs-buyer-wallet-"));
  roots.push(root);
  await chmod(root, 0o700);
  return root;
}

export const localWallet = (store: WalletSpendStateStore = createInMemoryWalletSpendStateStore()) =>
  createWalletSpendAuthorityV1(POLICY, { store, ...DEPENDENCIES });

const newService = () => ({
  authenticate: (token: string) => token === TOKEN ? "buyer" : null,
  operations: createInMemoryDacsWalletSpendRemoteOperationStoreV1(),
});
/** What a test changes in a client; the time limit is the client's own unless given. */
interface ClientOptions { timeoutMs?: number }
async function clientOf(service: WalletService, options: ClientOptions) {
  const tokenFilePath = join(await privateFolder(), "token");
  await writeFile(tokenFilePath, `${TOKEN}\n`, { mode: 0o600 });
  return {
    policy: POLICY, endpoint: "http://127.0.0.1:8080/", tokenFilePath, allowInsecureLoopback: true,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => service(new Request(input, init))) as typeof fetch,
    ...options,
  };
}

/** A client of a V1 service; `change` puts something between the two. */
export async function v1Wallet(
  change: (service: WalletService) => WalletService = (service) => service, options: ClientOptions = {},
): Promise<Readonly<WalletSpendAuthorityV1>> {
  const wallet = localWallet();
  return createDacsRemoteWalletSpendAuthorityV1(await clientOf(change(
    createDacsWalletSpendAuthorityServiceV1({ ...newService(), resolveAuthority: () => wallet })), options));
}

/** A client of a V2 service over a continuity store; `change` puts something between the two. */
export async function v2Wallet(
  change: (service: WalletService) => WalletService = (service) => service, options: ClientOptions = {},
): Promise<Readonly<WalletSpendAuthorityV1>> {
  const names = { authorityId: "buyer-wallet-authority", epoch: "epoch-1" };
  const { verificationKey, witness } = createInMemoryDacsWalletSpendContinuityWitnessV1({
    ...names, seed: new Uint8Array(32).fill(7),
  });
  const store = await createInMemoryDacsWalletSpendContinuityStateStoreV1({
    policy: POLICY, continuity: { ...names, verificationKey, witness },
  });
  const wallet = createDacsWalletSpendContinuityAuthorityV2({ policy: POLICY, store, dependencies: DEPENDENCIES });
  return createDacsRemoteWalletSpendAuthorityV2({
    ...await clientOf(change(
      createDacsWalletSpendAuthorityServiceV2({ ...newService(), resolveAuthority: () => wallet })), options),
    ...names, witnessVerificationKey: verificationKey,
  });
}
