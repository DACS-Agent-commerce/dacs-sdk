export function publicPurchase(result) {
  if (result instanceof Promise) return result.then(publicPurchase);
  const row = result?.operation ?? result, protocol = row?.state?.protocol;
  const privateEntries = Object.entries(protocol?.delegatedCommandHandoffs ?? {}).filter(([, entry]) => entry && Object.hasOwn(entry, 'refusedAnswer'));
  if (!privateEntries.length) return result;
  const delegatedCommandHandoffs = { ...protocol.delegatedCommandHandoffs };
  for (const [id, entry] of privateEntries)
    delegatedCommandHandoffs[id] = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'refusedAnswer'));
  const operation = { ...row, state: { ...row.state, protocol: { ...protocol, delegatedCommandHandoffs } } };
  return row === result ? operation : { ...result, operation };
}
export function projectPurchaseResults(methods) {
  for (const [name, method] of Object.entries(methods)) {
    if (typeof method !== 'function') continue;
    methods[name] = function (...args) { return publicPurchase(method.apply(this, args)); };
    // Rest arguments forward optional inputs but give every wrapper an arity of zero.
    Object.defineProperty(methods[name], 'length', { value: method.length });
  }
}
