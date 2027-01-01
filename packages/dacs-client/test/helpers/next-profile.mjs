import { registerHooks } from 'node:module';

export const sourceText = (source) => typeof source === 'string' ? source : new TextDecoder().decode(source);

function replaceRequired(text, pattern, replacement, label) {
  const next = text.replace(pattern, replacement);
  if (next === text) throw new Error(`next-profile.mjs did not find ${label}`);
  return next;
}

export function useTP2() {
  registerHooks({ load(url, context, next) {
    if (url.endsWith('/dist/wire/revision.js')) return { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true };
    const loaded = next(url, context);
    if (!url.endsWith('/ingress/v1/profile/policy.js')) return loaded;
    return { ...loaded, source: replaceRequired(sourceText(loaded.source), '"PLACEHOLDER-PHASE1-REVISION"', '"TP-2"', 'PHASE1_PROFILE_REVISION placeholder') };
  } });
}

// Install the next program's policy before loading either side of the wire.
export function useNextProfile(earlier, revision = 'TEST-next', core = '0.4') {
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url.endsWith('/ingress/v1/contract/moduleVersions.js')) {
      return { ...loaded, source: replaceRequired(sourceText(loaded.source), 'CORE: "0.3"', `CORE: "${core}"`, 'CORE module version') };
    }
    if (!url.endsWith('/ingress/v1/profile/policy.js')) return loaded;
    let source = replaceRequired(sourceText(loaded.source), /(const PHASE1_PROFILE_REVISION = )"[^"]+"/, `$1"${revision}"`, 'PHASE1_PROFILE_REVISION declaration');
    if (!source.includes('kept: []')) throw new Error('next-profile.mjs did not find policy kept list');
    if (earlier) source = source.replace('kept: []', `kept: [${JSON.stringify(earlier)}]`);
    return { ...loaded, source };
  } });
}
