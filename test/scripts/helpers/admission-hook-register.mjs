// Registers the release admission test hook. Only the publish workflow tests load this file, through `node --import`.
import { register } from "node:module";

register("./admission-hook.mjs", import.meta.url);
