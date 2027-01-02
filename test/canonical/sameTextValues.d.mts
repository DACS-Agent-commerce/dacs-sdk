export const SEED: number;
export const KIND_NAMES: string[];
export function buildValue(seed: number, index: number): { kind: string; value: unknown; reads: string[] };
export function answers(library: object, make: () => { value: unknown; reads?: string[] }): string[];
