// Unshipped test helper: a scripted Demos node that enforces the reference-block execution rule and single-execution account-number
// rule at confirmation, at broadcast and when a block is forged.
//
// Rules:
// - `old`: room 1, `confirmTx` takes `reference_block` from chain head at the moment of the call, `broadcastTx` and block forging
//   judge that confirmation value, `getNetworkInfo` returns the recorded answer in `packages/dacs-seller/test/fixtures/testnet-network-info.json`
//   (no `referenceBlockRoom10` fork);
// - `new`: room 10 when `room10` is true (1 when false), `confirmTx`/`broadcastTx`/forging use `content.reference_block` when the
//   content carries one, else the confirmation head.
// In both rules, expired writes may be listed as failed up to `5 * ROOM` blocks past their effective reference block (applying
// nothing) or dropped (`expiredMode`), and at most one transaction executes per account number. Supports both 400 and 404 not-found forms.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { nativePaymentContent, nodeBroadcastAnswer, nodeStorageAnswer, nodeTransactionAnswer, signedTransaction } from './node-transaction-answer.mjs';
import { rc35IncludedStatus, rc35NetworkInfo, rc35UnknownStatus, rc35UnknownTransaction } from './rc35-node-answer.mjs';

const RECORDED_OLD_NETWORK_INFO = JSON.parse(
  readFileSync(new URL('../../packages/dacs-seller/test/fixtures/testnet-network-info.json', import.meta.url), 'utf8'),
).response;

const CHAIN_ID = 1;
const digest = (text) => createHash('sha256').update(text).digest('hex');
const envelope = (result, response, extra = null) => ({ result, response, require_reply: false, extra });
const field = (fill, bytes) => ({ type: 'ed25519', data: `0x${fill.repeat(bytes * 2)}` });
const isBlockNumber = (value) => Number.isSafeInteger(value) && value >= 0;
const logicalAddressOf = (transaction) => transaction?.content?.data?.[1]?.metadata?.logicalAddress;

/**
 * Creates a rule-enforcing test node.
 * Options:
 * - `head`: initial last confirmed block (default 100);
 * - `rule`: `'new'` (signed block when present, else confirmation head; reports `referenceBlockRoom10`) or `'old'` (confirmation head,
 *   room 1, recorded `testnet-network-info.json` answer), default `'new'`;
 * - `reviewed`: for `'new'`, answer as the real 1.0.0-rc.35 (`rc35-node-answer.mjs`) instead of as 1.0.0-rc.33, default false;
 * - `room10`: for `'new'`, whether `forks.referenceBlockRoom10.activated` is true (ROOM=10) or false (ROOM=1), default `rule !== 'old'`;
 * - `notFoundMode`: `'400'` (legacy 200 unknown + 400 `'error'`) or `'404'` (404 not_found with `checkedThroughBlock`), default `'400'`;
 * - `expiredMode`: `'fail'` (list expired writes as failed up to `5 * ROOM` blocks) or `'drop'` (drop expired writes), default `'fail'`;
 * - `failedState`: status state reported for a failed record (`'failed'` or `'included'`), default `'failed'`;
 * - `networkFee`, `rpcFee`: whole-DEM fees answered by `getNetworkParameters` (default 1 each);
 * - `address`: default wallet address for `spend()` and single-account `number` access;
 * - `signHex`: signs a text with the ed25519 key of `address` and returns 0x hex; `spend()` needs it.
 */
export function createReferenceBlockNode({
  head = 100,
  rule = 'new', reviewed = false,
  room10 = rule !== 'old',
  notFoundMode = '400',
  expiredMode = 'fail',
  failedState = 'failed',
  networkFee = 1,
  rpcFee = 1,
  address = `0x${'0'.repeat(64)}`,
  signHex = () => { throw new Error('TEST-spend() needs signHex'); },
} = {}) {
  const records = new Map();
  const sent = new Map();
  const confirmedUnder = new Map();
  const nonces = new Map();
  const blockEpochs = new Map();
  const defaultAccount = address.toLowerCase();
  let epoch = 0;

  const nonceOf = (account) => nonces.get(String(account).toLowerCase()) ?? 0;
  const setNonceOf = (account, value) => { nonces.set(String(account).toLowerCase(), value); };
  const hashOfBlock = (blockNumber) => {
    const branch = blockEpochs.get(blockNumber) ?? 0;
    return digest(branch === 0 ? `TEST-block-${blockNumber}` : `TEST-block-${branch}-${blockNumber}`);
  };
  const effectiveReference = (transaction, confirmedRef) => {
    if (chain.rule === 'old') return confirmedRef;
    const signedRef = transaction?.content?.reference_block;
    return isBlockNumber(signedRef) ? signedRef : confirmedRef;
  };

  const chain = {
    head,
    rule,
    room10,
    notFoundMode,
    expiredMode,
    failedState,
    /** Under the `new` rule, the block the chain-bound signature form begins at; null while the node reports that fork inactive. */
    activationHeight: null,
    connection: 'TEST-connection',
    confirms: [],
    broadcasts: [],
    onConfirm: () => {},
    onBroadcast: () => {},
    reply: () => undefined,
    get number() { return nonceOf(defaultAccount); },
    set number(value) { setNonceOf(defaultAccount, value); },
    room: () => (chain.rule === 'old' ? 1 : chain.room10 ? 10 : 1),
    lastExecutableBlock: (referenceBlock) => referenceBlock + chain.room() + 1,
    inRoom: (referenceBlock) => isBlockNumber(referenceBlock) && chain.head >= referenceBlock && chain.head - referenceBlock <= chain.room(),
    inFailedListingRange: (referenceBlock) => isBlockNumber(referenceBlock) && chain.head - referenceBlock > chain.room() && chain.head - referenceBlock <= 5 * chain.room(),
    blockHash: (blockNumber) => hashOfBlock(blockNumber),
    later(blocks = 1) {
      for (let i = 0; i < blocks; i += 1) {
        chain.head += 1;
        if (epoch > 0) blockEpochs.set(chain.head, epoch);
      }
    },
    /** Rewinds the chain to `toHead` and starts a new branch so subsequent blocks above `toHead` have new hashes. */
    reorg(toHead) {
      epoch += 1;
      chain.head = toHead;
      for (const [hash, entry] of [...records]) {
        if (entry.blockNumber > toHead) records.delete(hash);
      }
      for (const blockNumber of [...blockEpochs.keys()]) {
        if (blockNumber > toHead) blockEpochs.delete(blockNumber);
      }
    },
    /** Replace a suffix with a branch that executes this payment in its last legal block. */
    includeOnNewBranch(transaction) {
      const previous = chain.head;
      chain.reorg(chain.lastExecutableBlock(transaction.content.reference_block) - 1);
      const { executed } = chain.makeBlock([transaction]);
      if (executed[0] !== transaction.hash) throw new Error('test payment missed the replacement block');
      chain.later(previous - chain.head);
    },
    // Inject a node reply, including contradictory records used to test the reader.
    record(transaction, status, blockNumber = chain.head) {
      records.set(transaction.hash, { transaction: structuredClone(transaction), status, blockNumber });
    },
    /** Forges the next block (`head + 1`), enforcing ROOM and at-most-one-execution-per-account-number for every candidate. */
    makeBlock(candidates = [], { expiredMode: modeOverride } = {}) {
      const targetBlock = chain.head + 1;
      const mode = modeOverride ?? chain.expiredMode;
      const executed = [], failed = [], dropped = [], refused = [];
      for (const candidate of candidates) {
        const transaction = typeof candidate === 'string' ? sent.get(candidate) : candidate;
        if (!transaction) continue;
        const hash = transaction.hash;
        if (records.has(hash)) { refused.push(hash); continue; }
        const sender = String(transaction.content?.from ?? defaultAccount).toLowerCase();
        const payment = transaction.content?.type === 'native' && chain.rule === 'new';
        const ref = effectiveReference(transaction, confirmedUnder.get(hash));
        if (payment && !chain.inRoom(transaction.content.reference_block)) {
          dropped.push(hash);
          continue;
        }
        if (transaction.content?.type === 'storageProgram' && !chain.inRoom(ref)) {
          if (mode === 'fail' && chain.inFailedListingRange(ref)) {
            chain.record(transaction, 'failed', targetBlock);
            failed.push(hash);
          } else {
            dropped.push(hash);
          }
          continue;
        }
        const expectedNonce = nonceOf(sender) + 1;
        if (transaction.content?.nonce !== expectedNonce) {
          refused.push(hash);
          continue;
        }
        setNonceOf(sender, expectedNonce);
        chain.record(transaction, 'confirmed', targetBlock);
        executed.push(hash);
      }
      chain.head = targetBlock;
      if (epoch > 0) blockEpochs.set(targetBlock, epoch);
      return { blockNumber: targetBlock, executed, failed, dropped, refused };
    },
    /** Forges one block with `hash`, throwing unless the transaction executed under the node's rules. */
    land(hash) {
      const result = chain.makeBlock([hash]);
      if (!result.executed.includes(hash)) {
        throw new Error(`TEST-write ${hash} was not executed (failed=${result.failed.length}, dropped=${result.dropped.length}, refused=${result.refused.length})`);
      }
      return result;
    },
    /**
     * Fault-injection helper for tests that verify client/seller resilience when a misbehaving node confirms an already-sent write
     * past its reference-block room. Still enforces at-most-one execution per account number.
     */
    injectConfirmed(hash) {
      const transaction = sent.get(hash);
      if (!transaction) throw new Error(`TEST-unknown sent write ${hash}`);
      const sender = String(transaction.content?.from ?? defaultAccount).toLowerCase();
      if (transaction.content.nonce !== nonceOf(sender) + 1) throw new Error('TEST-the account number of the write is used');
      chain.head += 1;
      if (epoch > 0) blockEpochs.set(chain.head, epoch);
      setNonceOf(sender, transaction.content.nonce);
      chain.record(transaction, 'confirmed', chain.head);
    },
    /**
     * Forges one block with another transaction of `address`, truly signed with `signHex` in the form of that block, and returns its
     * hash: a native payment at the next account number, with the members of `content` in place of its own.
     */
    spend(content = {}) {
      const nextNonce = nonceOf(defaultAccount) + 1;
      chain.head += 1;
      if (epoch > 0) blockEpochs.set(chain.head, epoch);
      setNonceOf(defaultAccount, nextNonce);
      const payment = nativePaymentContent({ from: defaultAccount, to: `0x${'5'.repeat(64)}`, amount: '1', nonce: nextNonce, timestamp: chain.head });
      const prefix = chain.activationHeight !== null && chain.head >= chain.activationHeight ? `demos-tx:v1:${CHAIN_ID}:` : '';
      const transaction = signedTransaction({ ...payment, ...content }, signHex, prefix);
      chain.record(transaction, 'confirmed', chain.head);
      return transaction.hash;
    },
    programs: (logicalAddress) => [...records.values()]
      .filter(({ transaction, status }) => status === 'confirmed' && transaction.content.type === 'storageProgram' && logicalAddressOf(transaction) === logicalAddress)
      .map(({ transaction }) => transaction.hash),
    async handle(body) {
      const [call] = body.params;
      return structuredClone(body.method === 'execute' ? execute(call) : await chain.reply(call.message, call.data) ?? nodeCall(call.message, call.data));
    },
    async fetchImpl(url, init = {}) {
      if (init.method === 'POST') return Response.json(await chain.handle(JSON.parse(init.body)));
      const program = [...records.values()].find(({ transaction, status }) => status === 'confirmed' && String(url).endsWith(`/storage-program/${transaction.content.to}`));
      return program ? Response.json(nodeStorageAnswer(program.transaction)) : Response.json({ success: false, error: 'NOT_FOUND' }, { status: 404 });
    },
  };

  const expired = { code: 'TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE', message: 'Reference block expired.' };
  const answerOf = ({ transaction, status, blockNumber }) => nodeTransactionAnswer(transaction, {
    status,
    blockNumber,
    ...(status === 'failed'
      ? {
          attrs: {
            ...expired,
            reference_block: confirmedUnder.get(transaction.hash) ?? transaction.content?.reference_block,
          },
        }
      : {}),
  });

  const nodeCall = (message, data = {}) => {
    const record = records.get(data.hash);
    if (message === 'getTransactionStatus') {
      // The full failure is available once the successor block records the result.
      if (record?.status === 'failed' && chain.failedState === 'failed' && record.blockNumber > 0 && chain.head > record.blockNumber) {
        return envelope(200, { state: 'failed', blockNumber: record.blockNumber, ...expired,
          checkedThroughBlock: chain.head, resultCommittedInBlock: record.blockNumber + 1 });
      }
      if (reviewed && record?.status === 'confirmed' && chain.head > record.blockNumber) {
        return rc35IncludedStatus(record.blockNumber, chain.head);
      }
      if (record) return envelope(200, { state: record.status === 'failed' ? chain.failedState : 'included', blockNumber: record.blockNumber });
      return chain.notFoundMode === '404'
        ? rc35UnknownStatus(chain.head)
        : envelope(200, { state: 'unknown' });
    }
    if (message === 'getTxByHash') {
      if (record) return envelope(200, answerOf(record));
      return chain.notFoundMode === '404'
        ? rc35UnknownTransaction(chain.head)
        : envelope(400, 'error');
    }
    const reads = {
      getNetworkInfo: () => (chain.rule === 'old'
        ? structuredClone(RECORDED_OLD_NETWORK_INFO)
        : reviewed
        ? rc35NetworkInfo({ currentHeight: chain.head, chainId: CHAIN_ID, signatureDomainHeight: chain.activationHeight, room10: chain.room10 })
        : {
            forks: {
              osDenomination: { activated: true },
              signatureDomain: chain.activationHeight === null ? { activated: false } : { activated: true, activationHeight: chain.activationHeight },
              l2psSettlement: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: chain.room10 },
              nonceEnforcement: { activated: true, activationHeight: 0 },
            },
            chainId: CHAIN_ID,
            nodeVersion: { version: '1.0.0-rc.33' },
          }),
      getNetworkParameters: () => ({ networkFee, rpcFee }),
      getLastBlockNumber: () => chain.head,
      getAddressNonce: () => nonceOf(data.address ?? defaultAccount),
      getBlockByNumber: () => (data.blockNumber > chain.head ? null : {
        id: data.blockNumber + 1,
        number: data.blockNumber,
        hash: hashOfBlock(data.blockNumber),
        content: {
          timestamp: Math.floor(1_793_102_400_000 / 1000) + data.blockNumber,
          previousHash: hashOfBlock(Math.max(0, data.blockNumber - 1)),
          ordered_transactions: [...records.values()].filter(({ blockNumber }) => blockNumber === data.blockNumber).map(({ transaction }) => transaction.hash),
        },
        status: 'confirmed',
        proposer: 'TEST-proposer',
        next_proposer: 'TEST-next-proposer',
        validation_data: { blockNumber: data.blockNumber },
        attrs: {},
      }),
      getTransactionHistory: () => [...records.values()]
        .filter(({ transaction }) => !data.address || String(transaction.content?.from ?? '').toLowerCase() === String(data.address).toLowerCase())
        .reverse()
        .map(answerOf)
        .slice(data.start ?? 0, (data.start ?? 0) + (data.limit ?? 20)),
    };
    if (!Object.hasOwn(reads, message)) throw new Error(`TEST-unscripted-read:${message}`);
    return envelope(200, reads[message]());
  };

  function execute({ extra, data }) {
    if (extra === 'confirmTx') {
      chain.confirms.push(structuredClone(data));
      const isStorage = data?.content?.type === 'storageProgram';
      const ref = effectiveReference(data, chain.head);
      const roomOk = !isStorage || chain.inRoom(ref);
      const hook = chain.onConfirm(data);
      const refusedHook = hook === 'busy' || hook === 'insufficient-balance' || hook?.valid === false;
      const valid = roomOk && !refusedHook;
      const message = !roomOk
        ? 'Reference block expired.'
        : hook === 'insufficient-balance'
          ? 'Insufficient balance.'
          : typeof hook?.message === 'string'
            ? hook.message
            : valid
              ? 'TEST-valid'
              : 'TEST-refused';
      return envelope(200, {
        data: { valid, reference_block: ref, message, gas_operation: null, transaction: valid ? data : null },
        signature: field('5', 64),
        rpc_public_key: field('6', 32),
      });
    }
    const { transaction, reference_block: referenceBlock } = data.response.data;
    const isStorage = transaction?.content?.type === 'storageProgram';
    const ref = effectiveReference(transaction, referenceBlock);
    if (isStorage && !chain.inRoom(ref)) {
      return envelope(400, { message: 'Reference block expired.' }, { code: 'TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE' });
    }
    const outcome = chain.onBroadcast(transaction);
    chain.broadcasts.push(structuredClone(transaction));
    sent.set(transaction.hash, structuredClone(transaction));
    confirmedUnder.set(transaction.hash, ref);
    if (outcome === undefined && !records.has(transaction.hash)) {
      chain.makeBlock([transaction.hash]);
    }
    if (outcome === 'fails') {
      chain.head = Math.max(chain.head, ref + chain.room() + 1);
      chain.makeBlock([transaction.hash], { expiredMode: 'fail' });
    }
    return nodeBroadcastAnswer(transaction.hash);
  }

  return chain;
}
