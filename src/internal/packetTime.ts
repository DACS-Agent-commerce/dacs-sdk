export type PacketTiming = {
  firstSubmitted: number | null;
  queuedAt?: number;
  awaitingSince?: number;
  timeoutMs: number;
  lastTalkTime: number;
  preStopDeadline?: number;
};

function packetTime(value: number | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid RFQ packet time");
  return value;
}

export function packetWindow(timing: PacketTiming) {
  const { firstSubmitted, timeoutMs, lastTalkTime, preStopDeadline } = timing;
  const start = firstSubmitted === null
    ? Math.max(packetTime(timing.awaitingSince), packetTime(timing.queuedAt))
    : packetTime(firstSubmitted);
  const end = Math.min(checkedDeadline(start, timeoutMs), packetTime(lastTalkTime));
  return { start, end: preStopDeadline === undefined ? end : Math.min(end, packetTime(preStopDeadline)) };
}

export function checkedDeadline(base: number, span: number): number {
  const end = base + span;
  if (!Number.isSafeInteger(base) || base < 0 || !Number.isSafeInteger(span) || span < 0 || !Number.isSafeInteger(end)) {
    throw new RangeError("Invalid RFQ deadline");
  }
  return end;
}
