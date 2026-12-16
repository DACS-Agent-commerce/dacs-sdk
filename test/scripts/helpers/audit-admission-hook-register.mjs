// Registers the audit admission test hook. Only the dependency audit tests load this file, through `node --import`.
import { register } from "node:module";

register("./audit-admission-hook.mjs", import.meta.url);
