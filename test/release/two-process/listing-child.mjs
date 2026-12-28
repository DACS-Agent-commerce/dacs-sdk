// Runs the release tools' own Listing reader in a process of its own, because Node loads extra trusted certificates only at its start.
import { readVerifiedListing } from "../../../scripts/qualification-listing.mjs";

const print = value => process.stdout.write(JSON.stringify(value) + "\n");
const causesOf = error => error?.cause ? [error.cause.message, ...causesOf(error.cause)] : [];
await readVerifiedListing(JSON.parse(process.argv[2])).then(record => print({ record }),
  error => print({ code: error.code ?? "reader_failed", detail: error.detail ?? null, causes: causesOf(error) }));
process.exit(0);
