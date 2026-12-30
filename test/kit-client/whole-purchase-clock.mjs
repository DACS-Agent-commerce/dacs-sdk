// Count simulated ticks, not CPU time spent constructing blocks in this process.
// The buyer also reads monotonic time. The CLI seller reads the world's offset,
// and the node stamps blocks from Date.now().
export function sharePurchaseClock(t, world) {
  const { clock } = world;
  const start = performance.now();
  Object.defineProperty(world.wall, 'offsetMs', { get: clock.now });
  t.mock.method(Date, 'now', world.options.now);
  t.mock.method(performance, 'now', () => start + clock.now());
  const timer = setInterval(() => clock.advance(10), 10);
  t.after(() => clearInterval(timer));
}
