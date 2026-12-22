/** A qualification refusal with its code, optional diagnostic detail and original cause. */
export class QualificationRunError extends Error {
  constructor(code, message, { detail, cause } = {}) {
    super(message, { cause });
    this.code = code;
    this.detail = detail;
  }
}

const hooks = new Set(["--import", "--loader", "--experimental-loader", "--require", "-r"]);
/** Throws a coded refusal for malformed inputs, startup hooks or inherited Node options. */
export function assertProductionMode(input) {
  const { execArgv, env } = input ?? {};
  if (!Array.isArray(execArgv) || !execArgv.every(arg => typeof arg === "string") || !env || typeof env !== "object" || Array.isArray(env))
    throw new QualificationRunError("production_mode_input_invalid", "expected Node arguments and an environment");
  if (execArgv.some(arg => hooks.has(arg.split("=", 1)[0])))
    throw new QualificationRunError("production_mode_hook", "qualification cannot run with a startup hook");
  if (env.NODE_OPTIONS !== undefined)
    throw new QualificationRunError("production_mode_node_options", "unset NODE_OPTIONS before qualification");
}
/** Returns a copy of the child environment without inherited Node options. */
export const cleanChildEnvironment = env => Object.fromEntries(Object.entries(env).filter(([key]) => key !== "NODE_OPTIONS"));
