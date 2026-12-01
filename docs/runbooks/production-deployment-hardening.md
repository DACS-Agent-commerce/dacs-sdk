# Production deployment and hardening

Operational baseline for a live DACS deployment built from this repository. It describes the runtime, storage topology, seller limits, container boundary, and the checks to pass before traffic. It does not change those contracts and it does not authorize a package publish.

Pin the git revision you build. The workspace packages are `0.1.0-alpha.0`. `scripts/release-policy.json:2` plans `0.1.0-alpha.1`, and `scripts/release-policy.json:34-45` marks `@kynesyslabs/dacs-client` and `@kynesyslabs/dacs-seller` as private packages that are not releasable (`packages/dacs-client/package.json:68`, `packages/dacs-seller/package.json:36`). Ship those two from the pinned tree or from a generated project. Do not assume a registry release of either kit.

The offline generator image is a local simulation. Its compose file is a single process with no published port, and its readme withholds the live deployment claim until recovery, doctor gates, and funded operation exist (`packages/create-dacs-agent/src/templates.ts:228-243`, `packages/create-dacs-agent/src/templates.ts:284-287`). Use the live generated project for anything that settles.

## Runtime and Node engine baseline

| Process | Engine contract | Source |
| --- | --- | --- |
| `@kynesyslabs/dacs` | `^20.19.0 \|\| >=22.12.0` | `package.json:15-17` |
| `@kynesyslabs/dacs-node` | same | `packages/dacs-node/package.json:16-18` |
| `@kynesyslabs/dacs-seller` | same | `packages/dacs-seller/package.json:16-18` |
| `create-dacs-agent` | same | `packages/create-dacs-agent/package.json:16-18` |
| `@kynesyslabs/dacs-client` | `^22.13.0 \|\| >=23.4.0` | `packages/dacs-client/package.json:47-49` |

The client floor is higher because the durable wallet journal opens `node:sqlite` (`packages/dacs-client/src/wallet/durable-journal.mjs:1`, `packages/dacs-client/src/wallet/durable-journal.mjs:18`). A process that loads `@kynesyslabs/dacs-client` must satisfy that range even when it also loads the SDK.

Generated images pin `node:20.19.1-bookworm-slim` (`packages/create-dacs-agent/src/templates.ts:192`, `packages/create-dacs-agent/src/liveTemplates.ts:4495-4506`). That tag satisfies the SDK, host, seller, and generator ranges. It does not satisfy the client range. Do not run the client journal in the generated Node 20 image. If a role process must run on Node 22.13 or newer, rebuild that image from a matching base and rebuild `better-sqlite3` in the same stage the live Dockerfile already uses (`packages/create-dacs-agent/src/liveTemplates.ts:4498-4499`). The native module is built for the image that compiled it.

Actor SQLite on this tree is schema 8 (`package.json:150`, `packages/dacs-node/src/sqliteConstants.ts:6`). The declared migration set is versions 1 through 8 (`package.json:151`). `openDacsNodeSqliteDatabase` migrates an admitted database at versions 1 through 7 and re-verifies version 8 (`packages/dacs-node/src/sqlite.ts:7378-7466`). The read-only inspector does not migrate. A database below schema 8 returns `database-migration-required` (`packages/dacs-node/src/sqlite.ts:7224-7227`, `packages/dacs-node/src/sqlite.ts:7257-7262`). Treat migration as an explicit maintenance step, with a validated backup beside the file (`packages/dacs-node/src/sqlite.ts:6955-6983`), and run it only while that actor process is stopped.

## Settlement topology and volume durability

Two stores, two scaling rules.

### One process per SQLite actor directory

The seller host takes `seller-state.lock` before it opens journals or the agent, and it holds that lock until cleanup (`packages/dacs-seller/src/host.mjs:250-253`). A second live process on the same directory is refused with `seller_state_locked` / `held`. A lock whose holder cannot be proved gone on this host and boot is `doubt` and is not taken over (`packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:1-7`, `packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:36-46`, `packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:112-116`). Do not run seller replicas against one data directory. Do not delete `seller-state.lock` while any host might still be using it.

Seller durable state stays on the main thread (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:117-118`). The host's data directory must already exist, be mode `0700`, be owned by the process uid, and be addressed by its real absolute path (`packages/dacs-seller/src/host.mjs:233-234`, `packages/dacs-seller/src/private-directory.mjs:4-12`).

`openDacsNodeSqliteDatabase` admits one local filesystem path and then forces `journal_mode=WAL` and `synchronous=FULL`. WAL unavailable is `database-wal-unavailable` (`packages/dacs-node/src/sqlite.ts:7468-7474`). Diagnostics record that pair as the durability contract (`packages/dacs-node/src/sqlite.ts:315-316`). The default busy timeout is 5 seconds and any supplied value must be from 1 through 60 seconds (`packages/dacs-node/src/sqlite.ts:99`, `packages/dacs-node/src/sqlite.ts:2628-2637`, `packages/dacs-node/src/sqlite.ts:6871`). A full checkpoint fails while another connection still holds the WAL (`packages/dacs-node/src/sqlite.ts:5928-5941`). That is a single-writer durability rule, not a license to add processes.

Place the directory on a local filesystem the process can `fsync`. Admission blocks:

- `:memory:`, `file:` URIs, and UNC paths (`packages/dacs-node/src/sqlite.ts:2528-2534`)
- symlinks and directories whose owner or mode is unsafe (`packages/dacs-node/src/sqlite.ts:2546-2567`, `packages/dacs-node/src/sqlite.ts:2506-2512`)
- consumer sync folders (Dropbox, iCloud, Google Drive, OneDrive, and the other markers in `SYNC_DIRECTORY_MARKERS`) (`packages/dacs-node/src/sqlite.ts:120-128`, `packages/dacs-node/src/sqlite.ts:2538-2543`)
- network filesystems, including nfs, nfs4, cifs, smb, ceph, 9p, gpfs, lustre, and the FUSE/sshfs names in `NETWORK_FILESYSTEMS` (`packages/dacs-node/src/sqlite.ts:129-145`, `packages/dacs-node/src/sqlite.ts:2580-2587`)

The database file is mode `0600` (`packages/dacs-node/src/sqlite.ts:7375-7376`, `packages/dacs-node/src/sqlite.ts:7467`). WAL also writes `-wal` and `-shm` siblings beside it (`packages/dacs-node/src/sqlite.ts:6949-6951`). Persist the whole directory: the database, both siblings, `seller/`, `transport/transport.sqlite`, and `wire-journal/`. A snapshot of the main file alone, taken while WAL is active, is not a consistent copy. `synchronous=FULL` syncs the database file and does not sync the directory entry that names it. The host fsyncs `transport/` and the data directory before it listens (`packages/dacs-seller/src/host.mjs:282-290`). The volume driver must honor that fsync. Do not split the database and its WAL siblings across mounts.

The buyer durable journal is a separate SQLite file, also WAL and `synchronous=FULL` (`packages/dacs-client/src/wallet/durable-journal.mjs:99-103`). Its lock rows are visible to every process that opens the file, and a stalled holder is never timed out. Takeover happens only when that holder is proved dead (`packages/dacs-client/src/wallet/durable-journal.mjs:8-15`). Do not point two clients at one journal and expect a lock timeout to fail over. The journal stores public signed intents and receipts. It does not store keys (`packages/dacs-client/src/wallet/durable-journal.mjs:2-3`). An absent journal is not recreated on open (`packages/dacs-client/src/wallet/durable-journal.mjs:75-77`, `packages/dacs-client/src/wallet/durable-journal.mjs:91`).

The file-backed wallet-spend authority is another process-private view. Role processes that share a policy directory serialize through that store. The integrity key is loaded from a separate file and wiped after the store copies it (`packages/dacs-node/src/walletSpendRuntime.ts:188-212`). That directory is not the PostgreSQL settlement lock.

### Many processes, one PostgreSQL settlement lock

Wallet-spend lineage state that must be shared across processes lives in PostgreSQL. Each changed state is committed as an immutable candidate, then a separate `SERIALIZABLE` transaction advances the exact prior head under `FOR UPDATE` (`packages/dacs-node/src/walletSpendPostgres.ts:1788-1791`, `packages/dacs-node/src/walletSpendPostgres.ts:1935-1941`). The transaction retries serialization failure `40001` and deadlock `40P01`, up to eight attempts (`packages/dacs-node/src/walletSpendPostgres.ts:1113-1133`). Operation-log admission takes a transaction-scoped advisory lock in a `READ COMMITTED` transaction so the count sees a fresh snapshot (`packages/dacs-node/src/walletSpendPostgres.ts:1136-1149`).

That is the multi-process topology: many role processes, one Postgres, row locks plus the advisory lock. It is not a license to share the SQLite directory.

Schema changes take `ACCESS EXCLUSIVE` on the wallet-spend tables and are written as a quiesced migration (`packages/dacs-node/src/walletSpendPostgres.ts:411-419`, `packages/dacs-node/src/walletSpendPostgres.ts:505-514`). Stop writers before applying them. The adoption sequence is fixed: the continuity adoption schema, then the authenticated adoption operation, then the main schema (`packages/dacs-node/src/walletSpendPostgres.ts:505-508`). Provisioning a lineage is an operator action. The agent HTTP API does not call it (`packages/dacs-node/src/walletSpendPostgres.ts:1164`).

`createInMemoryDacsWalletSpendContinuityWitnessV1` is an in-process test double. It is not production durability and it is not topology evidence (`packages/dacs-node/src/walletSpendPostgres.ts:692-694`). Production continuity has to be a witness that survives process restart and is shared by every writer of that lineage.

Give Postgres its own durable volume, managed by the database, separate from every actor SQLite directory. Actor containers connect to it. They do not embed it.

## Seller capacity, drain, and probes

### Capacity

`maxJobs` defaults to 10000 and must be a safe integer of at least 1 (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:104`, `packages/dacs-seller/src/dacs/seller-durable-state.mjs:115-116`). The host passes that value into both the agent and the transport store (`packages/dacs-seller/src/host.mjs:229`, `packages/dacs-seller/src/host.mjs:275`). A new session past the durable cap becomes `seller_state_capacity`, which the agent surfaces as `peer_job_capacity` with HTTP 503 and admits nothing (`packages/dacs-seller/src/dacs/seller-durable-state.mjs:384`, `packages/dacs-seller/src/dacs/seller-agent.mjs:594`). The transport store also returns `peer_job_capacity` at 503 when it cannot reclaim enough job rows (`packages/dacs-seller/src/dacs/seller-transport-auth.mjs:497-500`). Related refusals on that store are `peer_store_capacity` (503) and `peer_buyer_nonce_limit` (429) (`packages/dacs-seller/src/dacs/seller-transport-auth.mjs:493-496`).

Set `maxJobs` from the disk and memory you will actually give the process. The generated live compose file caps the container at 128 processes and 512 MiB (`packages/create-dacs-agent/src/liveTemplates.ts:4569-4570`). Those ceilings are independent of `maxJobs`. Measure a full store before raising the job cap, and raise the container memory from that measurement rather than assuming 512 MiB holds 10000 jobs.

The seller host listens only on literal loopback, `127.0.0.1` or `::1`, with an exclusive bind (`packages/dacs-seller/src/host.mjs:69`, `packages/dacs-seller/src/host.mjs:231`, `packages/dacs-seller/src/host.mjs:335`). Request deadlines are 10 seconds for headers, 15 seconds for the request, and 5 seconds of keep-alive, with a 16 KiB header cap (`packages/dacs-seller/src/host.mjs:71-72`). The generated role service also defaults its listen address to loopback (`packages/dacs-node/src/service.ts:1321-1324`). Public TLS terminates at a separate local reverse proxy. The generated compose file uses host networking for that reason and does not publish a container port (`packages/create-dacs-agent/src/liveTemplates.ts:4561-4563`).

### Drain

Call the host's `close` for the kit. It stops accepting, answers new requests with 503 and `connection: close`, waits for accepted handlers, aborts in-flight artifact readbacks, waits for that native work, then closes sockets and releases the state lock (`packages/dacs-seller/src/host.mjs:304-305`, `packages/dacs-seller/src/host.mjs:337-363`). Once close has begun, `issueSessionChallenge` throws `seller_host_closing` even while draining requests still run (`packages/dacs-seller/src/host.mjs:372-378`).

The live role service stop is the other drain. `SIGINT` and `SIGTERM` each invoke `stop` once (`packages/dacs-node/src/supervision.ts:165-223`). `stop` moves the lifecycle to `stopping`, aborts the worker, waits for the current cycle, and closes the HTTP server (`packages/dacs-node/src/service.ts:1350-1366`). The generated local supervisor sends `SIGTERM` and waits 15 seconds (`packages/create-dacs-agent/src/liveTemplates.ts:2515-2526`). The live compose file sets `init: true` so the container init process forwards those signals (`packages/create-dacs-agent/src/liveTemplates.ts:4566`). Give the orchestrator a stop grace longer than the 15 second request deadline and longer than that supervisor wait. A `SIGKILL` drops the kernel lease. The next start on the same host and boot can take the lock over. A start on another host, or after a boot the lock record cannot prove, stays at `doubt` until an operator confirms the directory is idle and removes the lock by hand (`packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:20-22`).

`restart: unless-stopped` (`packages/create-dacs-agent/src/liveTemplates.ts:4565`) is safe only after `close` has released the lock. A restart that overlaps the old process hits `held`.

### Probes

The role service exposes three unauthenticated GET routes (`packages/dacs-node/src/service.ts:1267-1285`):

| Route | HTTP | Use |
| --- | --- | --- |
| `/health` | 200 when `health()` resolves | Process is answering. The body can still say `unhealthy` or `degraded` (`packages/dacs-node/src/service.ts:1153-1170`). A thrown health read is 503 (`packages/dacs-node/src/service.ts:1301-1303`). |
| `/ready` | 200 only when `ready` is true, otherwise 503 | Admission gate (`packages/dacs-node/src/service.ts:1141-1150`, `packages/dacs-node/src/service.ts:1278-1281`). |
| `/status` | 200 | Operator projection. Not a load-balancer signal. |

The generated compose healthcheck calls `/health` and treats any 2xx as success (`packages/create-dacs-agent/src/liveTemplates.ts:4578-4579`). Keep that check as liveness. Do not route buyers to a target whose `/ready` is not 200. Application routes themselves return 503 `service-not-ready` until the freshness-bounded readiness result is true, and a readiness snapshot older than 30 seconds is treated as stale (`packages/dacs-node/src/service.ts:65`, `packages/dacs-node/src/service.ts:1291-1295`, `packages/dacs-node/src/service.ts:745-751`).

Readiness is a post-start doctor gate, not an open port. `establishDacsRoleServiceReadinessV1` requires every required check except the circular readiness check to pass, commits both role latches, reruns the gate, and revokes both latches if the final verification fails (`packages/dacs-node/src/supervision.ts:94-162`). The generated local starter reports `readiness: post-start-doctor-required` after `/health` answers (`packages/create-dacs-agent/src/liveTemplates.ts:2500-2511`, `packages/create-dacs-agent/src/liveTemplates.ts:2570-2577`). Wait for that gate before purchase traffic.

The seller kit host does not serve `/health` or `/ready`. Its readiness signal is a successful `startSellerHost` that still holds the lock, and its drain signal is `close`. Put the public proxy in front of the role service that does expose `/ready`, or synthesize a proxy check that fails while `close` is in progress.

## Container and secret injection

Build from the generated lockfile with `npm ci`. The Dockerfiles copy `package.json` and `package-lock.json`, then install with `--ignore-scripts` (`packages/create-dacs-agent/src/templates.ts:192-197`, `packages/create-dacs-agent/src/liveTemplates.ts:4495-4499`). Do not float versions with `npm install` inside the image.

The image build context is deny-by-default. The dockerignore keeps only the manifest, lockfile, tsconfig, `dacs.config.ts`, `src`, and `test` (`packages/create-dacs-agent/src/templates.ts:218-226`, `packages/create-dacs-agent/src/liveTemplates.ts:4519-4527`). `.env`, key files, and a `secrets/` directory are not on that allowlist. Do not add a `COPY` for them. The generated offline project gitignore excludes `.env`, `.env.*`, `*.pem`, `*.key`, and `secrets/*` (`packages/create-dacs-agent/src/templates.ts:294-307`).

Run as the unprivileged user the image creates. The live image uses uid/gid 10001, a `0700` data directory, and `USER 10001:10001` (`packages/create-dacs-agent/src/liveTemplates.ts:4509-4515`). Compose requires `DACS_RUNTIME_UID` and `DACS_RUNTIME_GID` and runs the container as that pair (`packages/create-dacs-agent/src/liveTemplates.ts:4560`). Those ids must own the mounted data directory and the secret files. A mismatch fails SQLite admission (`database-directory-owner-mismatch`, `packages/dacs-node/src/sqlite.ts:2506-2508`) or secret load (`secret-file-owner-mismatch`, `packages/dacs-node/src/secrets.ts:136-138`).

Harden the generated live service and keep those controls if you rewrite the compose file (`packages/create-dacs-agent/src/liveTemplates.ts:4564-4577`):

- `read_only: true` and a noexec, nosuid `/tmp` tmpfs
- `cap_drop: [ALL]` and `no-new-privileges:true`
- `pids_limit: 128` and `mem_limit: 512m` unless measurement forces a higher ceiling
- json-file logs capped at 10 MiB times 3

Secrets enter through a read-only mount at `/run/secrets/`, not through the image and not through the environment. The buyer service mounts the Demos identity, the EVM wallet, and the wallet-authority token that way. The seller service mounts its own Demos identity and EVM wallet the same way (`packages/create-dacs-agent/src/liveTemplates.ts:4593-4626`). `loadDacsSecretV1` prefers an absolute regular file, then a secret-manager adapter, then a named environment variable (`packages/dacs-node/src/secrets.ts:243-315`). In `live-demos` the file must be mode `0600`, owned by the process uid, not a symlink, and opened with `O_NOFOLLOW` (`packages/dacs-node/src/secrets.ts:114-160`). An environment source is returned with warning `secret-environment-source` and is for controlled CI (`packages/dacs-node/src/secrets.ts:303-311`). Production uses the file.

The seller host never receives a key path. The operator passes a signer with `claim` and `sign` (`packages/dacs-seller/src/host.mjs:4-6`). Keep custody outside the image.

Do not persist write-confirmation variables in `.env` or in compose. The generated config throws if it finds them (`packages/create-dacs-agent/src/liveTemplates.ts:111-131`, `packages/create-dacs-agent/src/liveTemplates.ts:4790`). Public compose settings (RPC URLs, asset names, amounts, authority ids) are configuration. They are not a place to put key material (`packages/create-dacs-agent/src/liveTemplates.ts:4530-4556`).

## Pre-launch verification

Run this against the revision you will boot, on the node binary and the volume that process will use. Stop at the first failure.

1. Confirm `process.version` matches the engine of every package that process loads. A client-journal process must be on `^22.13.0` or `>=23.4.0` (`packages/dacs-client/package.json:47-49`). An SDK, host, or seller process must be on `^20.19.0` or `>=22.12.0` (`package.json:15-17`).
2. Confirm the image tag you built is the tag you meant. `node:20.19.1-bookworm-slim` is valid for the host and seller and invalid for `@kynesyslabs/dacs-client` (`packages/create-dacs-agent/src/liveTemplates.ts:4506`).
3. Confirm the build context did not contain `.env`, `*.key`, `*.pem`, or a populated `secrets/` directory, and that `docker history` shows no layer that copied them (`packages/create-dacs-agent/src/liveTemplates.ts:4519-4527`).
4. Confirm the container user owns `/var/lib/dacs` at mode `0700` and each secret file at mode `0600`, and that the compose mounts for those files are read-only (`packages/create-dacs-agent/src/liveTemplates.ts:4510`, `packages/create-dacs-agent/src/liveTemplates.ts:4604-4608`).
5. Run `inspectDacsNodeSqliteLocation` on each actor database path. The only acceptable status is `supported`. `network-filesystem`, `consumer-sync-directory`, `database-path-symlink`, and any owner or permission block means the volume is wrong (`packages/dacs-node/src/sqlite.ts:2518-2595`).
6. Run `inspectExistingDacsNodeSqliteDatabaseV1` on an existing database. Require `status: pass`, schema 8, `journalMode: wal`, and `synchronous: full` (`packages/dacs-node/src/sqlite.ts:7229-7288`, `packages/dacs-node/src/sqlite.ts:315-316`). Do not call `openDacsNodeSqliteDatabase` from a probe. Open migrates.
7. Before an upgrade, run `inspectDacsNodeSqliteUpgradeSafetyV1` and read `safety`. The inspector does not initialize, migrate, checkpoint, or back up (`packages/dacs-node/src/sqlite.ts:7299-7302`).
8. Start one seller host. A second start on the same directory must fail with code `seller_state_locked` and reason `held` while the first is alive (`packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:25`, `packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:112-116`).
9. Point the load balancer at `GET /ready`, not at the compose `/health` check. Require HTTP 200 and `ready: true`. Then run the post-start doctor and require `establishDacsRoleServiceReadinessV1` to return `status: ready` (`packages/dacs-node/src/service.ts:1278-1281`, `packages/dacs-node/src/supervision.ts:153-162`).
10. Send `SIGTERM` to the role process and to the seller host. Both must finish their drain, release `seller-state.lock`, and exit inside the stop grace. A following start must take the directory without a manual lock deletion (`packages/dacs-node/src/supervision.ts:203-223`, `packages/dacs-seller/src/host.mjs:340-363`).
11. Confirm the PostgreSQL witness is not `createInMemoryDacsWalletSpendContinuityWitnessV1` (`packages/dacs-node/src/walletSpendPostgres.ts:692-694`). Apply wallet-spend schema only with writers stopped (`packages/dacs-node/src/walletSpendPostgres.ts:413-419`).
12. Confirm no write-confirmation variable is stored in `.env` or compose (`packages/create-dacs-agent/src/liveTemplates.ts:130-131`).

After a crash, the next start on the same host and boot may reclaim a proved-dead seller lock and mark pending transport effects uncertain (`packages/dacs-seller/src/host.mjs:269-275`). A start that fails with reason `doubt` is an operator hold, not an automatic failover (`packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:22-25`).
