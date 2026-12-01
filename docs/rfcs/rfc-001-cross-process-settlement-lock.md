# RFC 001: Cross-process settlement lock

Status: Proposed. This document and the spike test do not change production behavior.

## Problem

A settlement effect can leave this process and still be in flight. Two Node processes that both observe "no outcome yet" can both submit it. That is a double payment.

`createInMemorySettlementLog` is the reference `SettlementLog`, and it is a process-local `Map`. `src/rails/idempotency.ts:24` states that production cross-process recovery needs a durable compare-and-set adapter. `src/rails/idempotency.ts:530` constructs that map. `claimIntent` inserts generation 1 when the key is absent (`src/rails/idempotency.ts:556`). A second process has its own map, so it also inserts generation 1.

`createIdempotencyStore` does refuse to resubmit when the local log reports the generation held (`src/rails/idempotency.ts:893`). The refusal only sees the log it was given. The in-flight map beside it is also process-local (`src/rails/idempotency.ts:821`).

The durable writers that exist today do not share one lock contract.

- SQLite effect claim takes `BEGIN IMMEDIATE` (`packages/dacs-node/src/sqlite.ts:2667`) and updates `dacs_effects` only while `generation` still matches the read row (`packages/dacs-node/src/sqlite.ts:5459`). A live lease returns `waiting` (`packages/dacs-node/src/sqlite.ts:5438`). The same reserved lock is what stops two coordinator creates from both observing absence (`packages/dacs-node/src/sqlite.ts:4783`).
- PostgreSQL wallet-spend admission takes `pg_advisory_xact_lock(1145131859, 1330662465)` inside `READ COMMITTED` and drops it at `COMMIT` (`packages/dacs-node/src/walletSpendPostgres.ts:1136`). That lock serializes operation-log admission. A settlement fencing token would be a row column committed in the same transaction. The in-memory continuity store in the same file is a process-local reference, and its comment says so (`packages/dacs-node/src/walletSpendPostgres.ts:786`).
- Filesystem publication uses `link(2)` in some stores and directory rename in others. Wallet-spend publishes the lock file with `link` (`src/rails/walletSpendAuthorityFs.ts:468`). Seller state publishes with `linkSync` (`packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:78`) and takes over an exited holder inside `BEGIN EXCLUSIVE` (`packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:101`). The x402 buyer settlement lock renames a directory into place (`src/rails/x402BuyerSettlementFs.ts:546`) and treats a stale lock as mtime plus pid (`src/rails/x402BuyerSettlementFs.ts:459`). AP2 keeps a generation on the JSON record and bumps it after the lease expires (`src/rails/ap2SettlementFs.ts:691`), while the record write itself is a rename.

Wallet authority and settlement idempotency are separate fences. An unattended coordinator must use both (`docs/wallet-spend-authority.md:12`). Wallet lease expiry leaves the reservation charged (`docs/wallet-spend-authority.md:51`). Settlement lease expiry hands the key to one recovery owner at the next generation (`src/rails/idempotency.ts:579`). That generation is a reconcile lease. The previous attempt still has to be reconciled.

The durable wallet journal is stricter than settlement on purpose. A stalled holder stays busy until proven dead, and the monotonic `fence` column still increments inside `BEGIN IMMEDIATE` (`packages/dacs-client/src/wallet/durable-journal.mjs:8` and `packages/dacs-client/src/wallet/durable-journal.mjs:257`). Settlement has to keep a lease because the rail call may already have left the process. Authoritative absence is what proves the transfer did not land (`src/rails/idempotency.ts:20`).

## Contract

`SettlementLock` is the cross-process exclusion and fence in front of `SettlementLog`. `SettlementLog` keeps outcome, recovery grant, and release (`src/rails/idempotency.ts:121`). The lock owns the claim that those methods already assume is atomic.

```ts
interface SettlementLock {
  claim(input: {
    key: string;
    bindingHash: string;
    owner: string;
    now: number;
    leaseMs: number;
  }): Promise<
    | { status: "acquired"; token: number; stage: "fresh" | "reconcile"; expiresAt: number }
    | { status: "held"; token: number; owner: string; expiresAt: number }
    | { status: "outcome"; token: number }
    | { status: "conflict" }
  >;

  accepts(input: {
    key: string;
    bindingHash: string;
    owner: string;
    token: number;
    now: number;
  }): Promise<boolean>;

  commit(input: {
    key: string;
    bindingHash: string;
    owner: string;
    token: number;
    now: number;
    outcome: string;
  }): Promise<"recorded" | "stale" | "conflict">;
}
```

`commit` in this contract is the fence check that `putOutcome` already performs against the current generation (`src/rails/idempotency.ts:614`). The production method continues to store the rail result. The spike stores a string so the race is visible without a rail.

Rules:

- `claim` is atomic for one key. One caller observes `acquired` for a given token. Every other caller in that lease observes `held` and the holder's token.
- The token starts at 1. Each later acquisition adds 1. `nextGeneration` already rejects a step past `Number.MAX_SAFE_INTEGER` (`src/rails/idempotency.ts:522`). The lock fails closed the same way. Tokens are not reused after release, expiry, or crash.
- The first acquisition is `fresh`. An acquisition that supersedes an expired token is `reconcile`. That matches `claimIntent` (`src/rails/idempotency.ts:583`). `grantRecovery` remains a second bump, from `reconcile` to `replay`, and it stays on `SettlementLog` (`src/rails/idempotency.ts:603`). A replacement effect waits for that grant.
- `held` means the caller must not call the rail. `conflict` means `bindingHash` differs. A conflict does not change the token, whether or not an outcome is stored. `claimIntent` returns conflict before it inspects the outcome (`src/rails/idempotency.ts:570`).
- `accepts` is true only for that exact owner, token, and binding, with `expiresAt > now`, and only while no outcome is stored. This is the check `assertCurrent` already makes (`src/rails/idempotency.ts:913`) and the check SQLite names `exactLease` (`packages/dacs-node/src/sqlite.ts:2849`).
- `commit` records only when `accepts` would be true, and it records inside the same atomic step. The same outcome committed again returns `recorded`. A different outcome returns `conflict`. Any other token, owner, binding, or clock returns `stale` and does not clear the current holder. `releaseIntent` already has that stale result (`src/rails/idempotency.ts:629`).
- `now` and `leaseMs` are safe integers, `leaseMs > 0`, and `now + leaseMs` is a safe integer. The SQLite clock is the database clock (`packages/dacs-node/src/sqlite.ts:2657`). PostgreSQL must use the database clock the same way. The filesystem adapter has only the caller clock. See failure modes.
- A lost compare-and-set returns `held`, `outcome`, or `conflict`. SQLite's conditional `UPDATE` ignores `changes` (`packages/dacs-node/src/sqlite.ts:5459`). Under `BEGIN IMMEDIATE` the row cannot move. A later port that keeps the `WHERE generation = ?` predicate and drops the reserved lock must require `changes = 1` before it appends history or returns `acquired`.

## Backend mapping

| Step | SQLite | PostgreSQL advisory lock | Filesystem `link(2)` |
| --- | --- | --- | --- |
| Atomic claim | `BEGIN IMMEDIATE`, then `UPDATE ... WHERE generation = $read` and require one changed row. The reserved lock is database-wide, which is what `beginImmediate` already is. | `BEGIN`, then `pg_advisory_xact_lock` on a settlement namespace and a key hash, then the same `UPDATE`, then `COMMIT`. The lock ends at commit or session death. | Write a temp file with `O_EXCL`, fsync it, `link` it to the name `<key-dir>/<token>`. `EEXIST` means another caller published that token. Reread and retry. |
| Fencing token | `dacs_effects.generation`, checked later by `exactLease`. | A `token` column on the settlement row. The advisory lock serializes the update. The column is the token. | The filename is the token. The body holds `bindingHash`, `owner`, and `expiresAt`. Later writers add a new file. |
| Lease expiry | `lease_expires_at > database clock`, otherwise allocate `generation + 1` with stage `reconcile`. A live row returns `waiting`. | The same column and the same clock. The row stays held after the advisory lock is released. | `expiresAt > caller now`, otherwise `link` the next filename. `link` of the current name fails with `EEXIST`, which is the property wallet-spend already relies on (`src/rails/walletSpendAuthorityFs.ts:468`). |
| Crash recovery | The claim row remains. The next `BEGIN IMMEDIATE` after expiry takes the next token. A crash before `COMMIT` leaves no token. | The advisory lock disappears when the session dies. The row still blocks `claim` until expiry. A crash before `COMMIT` leaves no token. | The claim file remains. Takeover `link`s `token + 1` only after expiry. A crash before `link` leaves a temp file and no token. |

Seller-state takeover is the pattern for one recoverer: `BEGIN EXCLUSIVE` around the replace (`packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs:101`). The settlement mapping publishes a new token name and leaves the old file in place. `accepts` and `commit` follow the highest token.

Process leases that use `O_EXCL` plus `BEGIN EXCLUSIVE` (`packages/dacs-client/src/dacs/seller-durable-state.mjs:102`) prove that this process is alive. Keep them for directory ownership. The payment fence is the settlement token.

Journal publish already uses `link` and treats `EEXIST` as "already published" (`src/wire/journal.ts:117`). That is create-once for a record name. Settlement needs create-once per token, because the next attempt is a new name.

SQLite `BEGIN IMMEDIATE` excludes every writer on that database file for the transaction. The proposed PostgreSQL lock excludes one settlement key. Two keys may proceed together. The spike locks that difference in. Settlement claims use a new advisory-lock namespace. `(1145131859, 1330662465)` stays the wallet-spend operation-admission pair.

## Migration

1. Keep this RFC and the spike as the contract. No production caller changes in that step.
2. Add `SqliteSettlementLock` on a settlement table, or on `dacs_effects` where the effect id is the settlement key. `claimEffect` is the behavior to preserve (`packages/dacs-node/src/sqlite.ts:5396`), plus `changes = 1`.
3. Add `PgSettlementLock` with a new advisory-lock namespace per settlement key and a token column committed in the same transaction. Do not implement it by calling `operationAdmissionTransaction`.
4. Add `FsSettlementLock` with one directory per key and one immutable file per token. Stop using the x402 and AP2 directory rename as the settlement fence. A directory lock may remain as a short mutex around a record rewrite, and the token still has to move.
5. Implement `SettlementLog` on top of `SettlementLock` for each backend. `assertCurrent` calls `accepts`. `putOutcome` calls `commit` with the rail result encoded as the outcome payload. `createInMemorySettlementLog` stays the test double.
6. Refuse a funded rail constructed on the in-memory log. That check is a later change. This RFC does not add it.
7. Pin one backend per settlement key. A SQLite file and a PostgreSQL row for the same key are two independent locks.

`agreementHash` is still outside this contract. The rail-local binding is a foundation for issue #43 (`src/rails/idempotency.ts:28`). This RFC leaves that field out.

## Failure modes

- Lease shorter than the rail call. The successor takes the next token. The old process sees `accepts` false inside `assertCurrent` and stops before submit. Holding a lock only for the duration of `claim` leaves the later rail call unfenced. The token check beside the effect is the fence.
- Clock skew on the filesystem adapter. Two hosts can overlap by the skew of `now`. SQLite and PostgreSQL use the database clock. Filesystem deployments keep the local-disk admission in `docs/filesystem-store-safety.md:30`. Once the successor's file is the highest token, `accepts` on the old token is false. The overlap is the skew.
- Advisory lock without a committed row. Session death frees the lock, and the next transaction would pay. The token row commits in the same transaction as the lock. A claim exists only when that row commits.
- Conditional update that changes zero rows and still returns `acquired`. Described above at `packages/dacs-node/src/sqlite.ts:5476`. The history append runs even when the `UPDATE` matches nothing, as long as the later read succeeds. The reserved lock hides that today.
- Replacing a single lock file. The token check and the pathname unlink are not one operation (`docs/filesystem-store-safety.md:56`). Per-token `link` does not unlink the current token to publish the next one.
- `link(2)` on a network filesystem. Remote filesystems do not all make `link` an atomic create. Keep the existing rejection of known network filesystems (`docs/filesystem-store-safety.md:12`).
- Same-UID replacement between the staleness check and `rename`, which the x402 mutation gate documents (`src/rails/x402BuyerSettlementFs.ts:489`). A new token name removes that replace.
- Split brain. Two backends for one key do not share a token. Deployment pins the backend.
- Token exhaustion. Fail closed. Do not wrap.
- Binding change. `conflict`, and the stored token stays. A second binding must not pay under a key that already names the first binding.
- Stale `commit` after takeover. Returns `stale`. The successor's lease and a recorded outcome stay in place.
- Crash before publish. No token. The next `claim` is `fresh` at token 1. Crash after publish. The token remains until `expiresAt`. Takeover is `reconcile` at token + 1.
- Proven-dead holder versus lease expiry. The journal's proven-dead rule stays the wallet-lane rule (`packages/dacs-client/src/wallet/durable-journal.mjs:11`). Using it as the settlement wait would let a recoverer submit while an old rail call is still open. The lease is the wait that `accepts` enforces. Proven death can be an extra input later.

## Spike

`test/rfcs/rfc-001-settlement-lock.spike.test.ts` implements the contract three times.

- A database-wide mutex stands in for `BEGIN IMMEDIATE`.
- A per-key mutex stands in for `pg_advisory_xact_lock`. It is released when `claim` returns. The row token remains.
- A real `link(2)` publishes the token file. The test forces the racers to observe an empty directory before any `link`.

The SQLite and PostgreSQL arms are in-process models. They leave `better-sqlite3` and Postgres closed. The filesystem arm fsyncs the temp file before `link`. Host admission stays in `docs/filesystem-store-safety.md` for the production adapter.

The suite asserts token monotonicity, one winner among concurrent claims, rejection of a stale owner on `accepts` and `commit`, and takeover of an expired lease after the owner stops calling. An aborted publish leaves token 1 free.

## Non-goals

- No change to `SettlementLog`, rail stores, SQLite schema, or PostgreSQL schema in this RFC's patch.
- No closure of issue #43 beyond the lock contract named above.
- No replacement of wallet-spend policy, the durable journal's proven-dead rule, or seller directory leases.
