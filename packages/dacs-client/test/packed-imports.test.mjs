import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

test('packed client includes the import tree of every export and command', t => {
  const dir = mkdtempSync(join(tmpdir(), 'client-imports-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const filename = execFileSync('npm', ['pack', '--silent', '--offline', '--ignore-scripts', '--pack-destination', dir],
    { cwd, encoding: 'utf8' }).trim();
  execFileSync('tar', ['-xzf', join(dir, filename), '-C', dir]);
  const root = join(dir, 'package');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
  const entries = value => typeof value === 'string' ? [value] : Object.values(value ?? {}).flatMap(entries);
  const commands = entries(pkg.bin), roots = [...entries(pkg.exports), ...commands];
  const seen = new Set(), missing = [];
  function visit(path, parent) {
    if (!existsSync(path)) return missing.push(relative(root, parent) + ' -> ' + relative(root, path));
    if (seen.has(path) || path.endsWith('.json')) return;
    seen.add(path);
    const tree = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    function check(node) {
      let specifier = node.moduleSpecifier;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        specifier = node.arguments[0];
        assert.ok(specifier && ts.isStringLiteralLike(specifier), relative(root, path) + ' has a computed import');
      }
      if (specifier?.text.startsWith('.')) visit(resolve(path, '..', specifier.text), path);
      ts.forEachChild(node, check);
    }
    check(tree);
  }
  for (const entry of roots) visit(resolve(root, entry), join(root, 'package.json'));
  visit(join(root, 'src/host/two-sided-composition.mjs'), join(root, 'package.json'));
  t.diagnostic(`${roots.length - commands.length} exports, ${commands.length} commands, ${seen.size} modules`);
  assert.deepEqual(missing, []);
});
