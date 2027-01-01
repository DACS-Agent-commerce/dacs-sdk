// Each course starts before handoff. The next saved event and the wallet
// evidence are independent. Model the outcomes without reading either store.
const outcomes = {
  clear: ['none', 'none'],
  observed: ['none', 'none'],
  expired: ['none', 'none'],
  sending: ['present', 'none'],
  withheld: ['present', 'none'],
  damaged: ['unknown', 'none'],
  claimed: ['none', 'present'],
  undated: ['none', 'unknown'],
  unavailable: ['unknown', 'unknown'],
};
const changes = {
  unchanged: 'none', coordinates: 'unknown', lane: 'unknown', missing: 'unknown',
  handout: 'present', uncertain: 'present', settled: 'unknown', cancelled: 'unknown',
};

export function* courses() {
  let seed = 0x5eedc105;
  function pick(...choices) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return choices[Math.floor(seed / 2 ** 32 * choices.length)];
  }
  for (let i = 0; i < 20_000; i++) {
    const start = pick('agreement_pending', 'awaiting_approval', 'approved');
    const change = pick('unchanged', 'unchanged', 'unchanged', ...Object.keys(changes));
    const evidence = pick('clear', ...Object.keys(outcomes));
    const session = pick('vet-pending', 'settle-pending', 'settle-asymmetric', undefined);
    const why = pick('check-failed', 'admission-ended');
    const holds = pick(true, true, false, 'unknown');
    const [signed, claim] = outcomes[evidence];
    const handoff = changes[change];
    const ended = change === 'settled' || change === 'cancelled';
    const unpaid = change === 'unchanged' && ['clear', 'observed', 'expired'].includes(evidence);
    const allowed = session === 'vet-pending' || (session === 'settle-pending' && why === 'admission-ended');
    yield {
      i, start, change, evidence, session, why, holds, unpaid,
      standing: ended ? 'ended' : unpaid ? 'unpaid' : 'may-be-paid',
      result: { closed: unpaid && holds === true && allowed, facts: ended ? null : { handoff, signed, claim } },
    };
  }
}
