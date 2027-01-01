import { readFile } from 'node:fs/promises';
// Inspect private pure decisions without adding a runtime API or enabling a
// staged factory. Imports still resolve to the real shipped collaborators.
// `transform` gets the source as a RewrittenSource, so each replace() it makes must find its text.
export async function privateModule(url, names, transform = source => source) {
  return import(await privateModuleUrl(url, names, transform));
}
/** A source text whose replace() throws when it finds nothing; what it returns checks its next replace() the same way. */
export class RewrittenSource extends String {
  replace(from, to) {
    if (from instanceof RegExp ? this.search(from) < 0 : !this.includes(from)) throw new Error(`TEST the source to rewrite no longer contains ${from}`);
    return new RewrittenSource(super.replace(from, to));
  }
}
export async function privateModuleUrl(url, names, transform = source => source) {
  const source = String(transform(new RewrittenSource(await readFile(url, 'utf8')))).replace(/from (['"])([^'"]+)\1/g, (match, quote, specifier) =>
    `from ${JSON.stringify(specifier.startsWith('.') ? new URL(specifier, url).href : import.meta.resolve(specifier))}`);
  return `data:text/javascript;base64,${Buffer.from(source + '\nexport { ' + names.join(', ') + ' };\n//# sourceURL=' + url.href + '?TEST-private').toString('base64')}`;
}
