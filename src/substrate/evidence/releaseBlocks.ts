import { deepFreeze } from "../../internal/deepFreeze.js";

/** The block that this release starts from, one for each chain. Never read from a message, a file or a node. */
export const RELEASE_BLOCKS: readonly Readonly<{
  readonly genesisHash: string;
  readonly height: number;
  readonly hash: string;
  readonly refreshBlocks?: readonly Readonly<{ readonly height: number; readonly hash: string }>[];
}>[] = deepFreeze([]);
