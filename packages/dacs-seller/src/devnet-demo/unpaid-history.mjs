// A verified payment at the same price could also fit this Agreement.
async function paidElsewhere(unpaid, used) {
  const payment = unpaid.paymentFor?.(used);
  if (!payment || payment.jobId === unpaid.jobId || payment.txHash !== used.hash
    || payment.amountOs === unpaid.amountOs || payment.answer.state !== 'completed' || payment.answer.outcome.status !== 200) return false;
  await payment.verify();
  return true;
}

// A checkpoint covers a contiguous prefix of confirmed transactions, none of which can pay this order.
// Only the final account, commitment and chain checks can complete the proof.
export async function checkUnpaidHistory({ unpaid, closingBlock, head, first, last, read, normalize, confirm, blockAt, save, finalized, reads }) {
  const { progress, ref, payee } = unpaid;
  let block = { number: closingBlock.number, hash: closingBlock.hash };
  let through = first;
  if (progress !== undefined) {
    if (progress.first !== first || !Number.isSafeInteger(progress.through) || progress.through <= first || progress.through > last
      || !Number.isSafeInteger(progress.block?.number) || progress.block.number < block.number || progress.block.number > head
      || (await blockAt(progress.block.number)).hash !== progress.block.hash) return {};
    through = progress.through;
    block = progress.block;
  }

  let saved = through;
  let checkpoint = true;
  try {
    for (let nonce = through + 1; nonce <= last; nonce++) {
      const used = await read(nonce);
      if (!used) return { historyMissing: true };
      if (used.blockNumber < ref.blockNumber || used.blockNumber > head) return {};
      const { content } = used;
      if (content.type !== 'storageProgram' || content.data?.[0] !== 'storageProgram') {
        const send = content.data?.[1];
        if (content.type !== 'native' || content.data?.[0] !== 'native' || send?.nativeOperation !== 'send'
          || !Array.isArray(send.args) || ![1, 2].includes(send.args.length) || normalize(content.to) !== normalize(send.args[0])
          || (normalize(content.to) === payee && !await paidElsewhere(unpaid, used))) return { historyMissing: false };
      }
      if (!await confirm()) return {};
      if (used.blockNumber > block.number) block = { number: used.blockNumber, hash: used.blockHash };
      through = nonce;
      // Shorten the group as the shared deadline approaches.
      if (through - saved >= 4 || unpaid.remaining?.() < 15_000) {
        saved = through;
        await save(closingBlock, { first, through, block });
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
    if (checkpoint && through > saved) await save(closingBlock, { first, through, block });
  }
}
