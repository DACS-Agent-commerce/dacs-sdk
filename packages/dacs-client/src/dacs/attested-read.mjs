import { OperationError } from '../client-errors.mjs';

const READ_NOT_PROVABLE_MESSAGE =
  "The network can't provide a verifiable proof for a web read yet. Nothing was sent.";

/**
 * Fail-closed attested web read for `consensus-backed-proxy`.
 * Refuses before calling `wallet`, `evidence`, or `save` while the network
 * cannot supply independently verifiable web-read proofs.
 */
export function createAttestedRead({ wallet, evidence, save } = {}) {
  void wallet;
  void evidence;
  void save;
  return Object.freeze({
    async read({ jobId, url, method } = {}) {
      void jobId;
      void url;
      void method;
      throw new OperationError('read_not_provable', READ_NOT_PROVABLE_MESSAGE, {
        reason: 'read-not-provable',
      });
    },
  });
}
