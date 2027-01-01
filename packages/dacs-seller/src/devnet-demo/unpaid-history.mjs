// Every excluded transfer needs the other order's verified settlement, whatever the price.
async function paidElsewhere(unpaid, used) {
  const payment = unpaid.paymentFor?.(used);
  if (!payment || payment.jobId === unpaid.jobId || payment.txHash !== used.hash
    || payment.answer.state !== 'completed' || payment.answer.outcome.status !== 200) return false;
  if (payment.settlementId !== 'demos:' + used.hash) return false;
  await payment.verify();
  return true;
}

// The read leaves the number unexplained. For an ordinary order a failed transaction does so too.
const unexplained = (unpaid, used) => !used || (used.failed === true && unpaid.twoSided !== true);

// Whether a transaction of the buyer can't pay this order: one that failed for good, a storage write, a send to someone else or another
// order's payment.
async function paysElsewhere(unpaid, used, normalize) {
  const { content } = used;
  if (used.failed === true) return true;
  if (content.type === 'storageProgram' && content.data?.[0] === 'storageProgram') return true;
  const send = content.data?.[1];
  return content.type === 'native' && content.data?.[0] === 'native' && send?.nativeOperation === 'send'
    && Array.isArray(send.args) && [1, 2].includes(send.args.length) && normalize(content.to) === normalize(send.args[0])
    && (normalize(content.to) !== unpaid.payee || await paidElsewhere(unpaid, used));
}

// A checkpoint covers a contiguous prefix of confirmed transactions, none of which can pay this order.
// Only the final account, commitment and chain checks can complete the proof.
// `inTime({ blockTime })`: whether that block time is at or after the commitment's, so that the seller would accept a payment in the block.
// The Agreement (number `first`) can stand in such a block, and then a payment can have a lower number.
export async function checkUnpaidHistory({ unpaid, closingBlock, head, first, last, read, normalize, confirm, blockAt, save, finalized, reads, inTime }) {
  const { ref } = unpaid, below = inTime(ref);
  // A checkpoint counts for the Agreement's block that it names, and not without the lower numbers once they matter.
  const progress = unpaid.progress?.agreementBlock === ref.blockNumber && (unpaid.progress.below || !below) ? unpaid.progress : undefined;
  let block = { number: closingBlock.number, hash: closingBlock.hash };
  let through = first;
  if (progress !== undefined) {
    if (progress.first !== first || !Number.isSafeInteger(progress.through) || progress.through <= first || progress.through > last
      || !Number.isSafeInteger(progress.block?.number) || progress.block.number < block.number || progress.block.number > head
      || (await blockAt(progress.block.number)).hash !== progress.block.hash) return {};
    through = progress.through;
    block = progress.block;
  } else if (below) {
    // Checked before the first checkpoint is saved, down to the buyer's last transaction before the commitment's time.
    for (let nonce = first - 1; nonce >= 1; nonce--) {
      const used = await read(nonce);
      if (unexplained(unpaid, used)) return { historyMissing: true };
      if (used.blockNumber > ref.blockNumber) return {};
      if (used.blockNumber < ref.blockNumber && !inTime(used)) break;
      if (!await paysElsewhere(unpaid, used, normalize)) return { historyMissing: false };
      if (!await confirm()) return {};
    }
  }

  let saved = through;
  let checkpoint = true;
  try {
    for (let nonce = through + 1; nonce <= last; nonce++) {
      const used = await read(nonce);
      if (unexplained(unpaid, used)) return { historyMissing: true };
      if (used.blockNumber < ref.blockNumber || used.blockNumber > head) return {};
      if (!await paysElsewhere(unpaid, used, normalize)) return { historyMissing: false };
      if (!await confirm()) return {};
      if (used.blockNumber > block.number) block = { number: used.blockNumber, hash: used.blockHash };
      through = nonce;
      // Shorten the group as the shared deadline approaches.
      if (through - saved >= 4 || unpaid.remaining?.() < 15_000) {
        saved = through;
        await save(closingBlock, { first, through, block, below, agreementBlock: ref.blockNumber });
      }
    }
    if (!await finalized()) {
      checkpoint = false;
      return {};
    }
    if (await reads.accountNumber() !== last || await reads.head() < head || !await confirm()) return {};
    checkpoint = false;
    return { proven: true, head, first, last };
  } finally {
    if (checkpoint && through > saved) await save(closingBlock, { first, through, block, below, agreementBlock: ref.blockNumber });
  }
}
