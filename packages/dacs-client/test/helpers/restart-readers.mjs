// Feed only passive CREATE and commitment reads from the fixture.
import { restartReaderOf } from '../../src/dacs/protocol-purchases.mjs';
export * from '../../src/dacs/protocol-purchases.mjs';
export const readers = new WeakMap();
export const unpaidProofOf = protocol => readers.get(protocol)?.provenUnpaid;
export { fixtureReader as restartReaderOf };
function fixtureReader(protocol) {
  return { ...restartReaderOf(protocol), ...readers.get(protocol) };
}
