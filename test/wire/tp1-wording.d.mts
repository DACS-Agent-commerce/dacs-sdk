// Types of tp1-wording.mjs, the selection of the TP-1 Node-path wording and its writer.
export type NodePath = "sellerNode" | "clientNode";
export interface MapEntry { file: string; title: string }
export type CheckMap = Record<string, MapEntry[]>;
export interface Inputs { map: CheckMap; chainIdentity: string }
export interface Place { name: string; file: string; paths: NodePath[]; text: string }
export type Results = Record<string, unknown>;

export const BLOCKED: string;
export const SELLER_CHECKED: string;
export const CLIENT_CHECKED: string;
export const PLUGIN_SHORT: string;
export const PLUGIN: string;
export const PATH_KEYS: Readonly<Record<NodePath, readonly string[]>>;
export const PLACE_FILES: readonly string[];
export function profileComposition(seller: string, client: string): string;
export function registerComposition(seller: string, client: string): Record<string, { state: string; checks?: string[] }>;
export function readInputs(root?: string): Inputs;
export function readResults(): Results;
export function validateEvidence(path: NodePath, evidence: unknown, inputs?: Inputs): void;
export function stateOf(results: unknown, inputs?: Inputs): Record<NodePath, "checked" | "blocked">;
export function nodeWording(results: unknown, inputs?: Inputs): { seller: string; client: string };
export function selectWording(results: unknown, inputs?: Inputs): Place[];
export function writeWording(options: { root: string; results: unknown; check?: boolean; inputs?: Inputs }): string[];
