/** Returns the CLI's usage refusal: a TypeError with `message` and `code: 'cli_usage'`, which `main` reports with exit 2. */
export const usageError = (message) => Object.assign(new TypeError(message), { code: 'cli_usage' });
