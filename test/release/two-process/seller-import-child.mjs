// Runs inside an installed consumer: imports the installed seller's root and prints the Node version that did it.
await import("@kynesyslabs/dacs-seller");
process.stdout.write("v" + process.versions.node + "\n");
