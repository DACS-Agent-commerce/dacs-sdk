// Loaded before a consumer that reads the installed packages. The shared examples hold the rules of a two-sided order, so
// the installed SDK is read as its two-sided build. Nothing but that switch is replaced.
import { registerHooks } from "node:module";

const { packageRoot } = JSON.parse(process.env.DACS_INGRESS_RUN_INFO);
const selector = new URL("../dacs/dist/wire/revision.js", packageRoot).href;
registerHooks({ load(url, context, next) {
  return url === selector ? { format: "module", source: "export const phaseOneWire = true;", shortCircuit: true } : next(url, context);
} });
