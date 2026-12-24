// The wallet and the seller factory receive a separate module URL. All relative dependencies still resolve in its own package.
let qualificationUrl, header;

/** Record the one URL to serve and the checkout module that owns its admissions. */
export function initialize({ served, seamUrl }) {
  qualificationUrl = served;
  header = `import { fixtureRouteFor as seamRouteFor, fixtureBuildOf as seamBuildOf, fixtureOrderEnd as seamOrderEnd, assertFixtureAdmissionOpen as seamStillOpen } from '${seamUrl}';`;
}

const orders = '  const problem = deploymentEvidenceProblem(evidence);';
const review = '      const build = reviewedBuildOf(evidence, binding, clock);';
const version = "      if (version !== build.reportedVersion) throw refusal('node_build_drift', 'the node reports another version than the reviewed build');";
const authority = '      const authorityClass = authorityClassOf({ source, binding, currentLocal, observer });';
const substitutions = new Map([
  [orders, '  if (seamRouteFor(readDeploymentEvidence)) return seamOrderEnd(readDeploymentEvidence, evidence, refusal);\n' + orders],
  [review, '      const build = seamRouteFor(readDeploymentEvidence) ? seamBuildOf(readDeploymentEvidence, evidence, binding, refusal) : reviewedBuildOf(evidence, binding, clock);'],
  [version, version.replace('version !==', 'build.fixture !== true && version !==')],
  [authority, authority + '\n      if (build.fixture === true) seamStillOpen(readDeploymentEvidence, refusal);'],
]);

/** Serve only the redirected import. Reject a missing or repeated line instead of silently changing the wrong check. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url !== qualificationUrl) return loaded;
  const lines = Buffer.from(loaded.source).toString('utf8').split('\n');
  for (const [anchor, replacement] of substitutions) {
    const index = lines.indexOf(anchor);
    if (index < 0 || lines.lastIndexOf(anchor) !== index) {
      const code = 'fixture_seam_anchor_missing';
      throw Object.assign(new Error(`${code}: ${anchor.trim()} in ${url}`), { code });
    }
    lines[index] = replacement;
  }
  return { ...loaded, source: [header, ...lines].join('\n') };
}
