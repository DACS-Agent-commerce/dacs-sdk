const [compiled, caseId, corpusRoot, outputDir, ...extra] = process.argv.slice(2);
if (!compiled || !caseId || !corpusRoot || !outputDir || extra.length) {
  throw new Error("Expected compiled entry, case ID, corpus root and output directory");
}
const { entry } = await import(compiled);
const result = entry({ caseId, corpusRoot, outputDir });
process.stdout.write(JSON.stringify(result) + "\n");
