// Unshipped test helper: the real host approval channel with a test answer source. It adds no parser or lifecycle of its own;
// it only records each request the channel asks, in order across every child attached to it.
import { openHostApprovalChannel } from '../../src/host/approval-channel.mjs';

/** Resolves {channel, asked}: the channel opened with `stopped` and `answer`, and `asked()`, a frozen copy of the requests asked so far. */
export async function openScriptedApprovalChannel({ stopped = () => false, answer }) {
  const seen = [];
  const channel = await openHostApprovalChannel({ stopped, answer: request => { seen.push(request); return answer(request); } });
  return { channel, asked: () => Object.freeze([...seen]) };
}
