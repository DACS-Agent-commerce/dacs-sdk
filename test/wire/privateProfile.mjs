import { registerHooks } from "node:module";
// Only for fixtures written by the private six-field build. Select that build
// before importing the SDK, without replacing any profile or startup check.
const selector = new URL("../../dist/wire/revision.js", import.meta.url).href;
registerHooks({ load(url, context, next) {
  return url === selector ? { format: "module", source: "export const phaseOneWire = true;", shortCircuit: true } : next(url, context);
} });
