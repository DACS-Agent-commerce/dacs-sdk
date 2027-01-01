export const MODULE_NAMES = Object.freeze(["CORE", "DACS-1", "DACS-2", "DACS-3", "DACS-4", "DACS-5"] as const);
export type ModuleVersions = Readonly<Record<(typeof MODULE_NAMES)[number], string>>;
export const PHASE1_MODULE_VERSIONS: ModuleVersions = Object.freeze({
  CORE: "0.3",
  "DACS-1": "0.7",
  "DACS-2": "0.6",
  "DACS-3": "0.5",
  "DACS-4": "0.8",
  "DACS-5": "0.5",
});
