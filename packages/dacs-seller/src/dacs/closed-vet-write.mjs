import { AsyncLocalStorage } from 'node:async_hooks';
import { contentHash } from '@kynesyslabs/dacs';

const closedWrite = new AsyncLocalStorage();

export function withClosedVetWrite(scope, publish) {
  return closedWrite.run(scope, publish);
}

// A closed job authorizes just this publication, only while the saved failure is being written.
export function endedVetWrite(record) {
  const scope = closedWrite.getStore();
  return scope?.active === true && scope.hash === contentHash(record) && scope.ended();
}
