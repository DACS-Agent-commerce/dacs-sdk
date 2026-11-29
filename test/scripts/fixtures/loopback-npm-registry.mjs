// Test-only npm registry on the loopback interface. It accepts a publish request
// (PUT /<package>), records the request headers, and with `requiredToken` answers
// 401 unless the request carries that bearer token.
//
// For installs it also answers GET requests. `archives` are local package archives,
// served as a one-version packument and the archive bytes. `upstream` is a pinned
// list of public registry tarballs ({ name, version, resolved, integrity }, usually
// taken from a lock with `registryClosureOf`): their packuments are the public
// registry's abbreviated packument, cut down to the pinned versions, checked against
// the pinned integrity and pointed at this origin; their tarballs are fetched from the pinned URL and
// served only once the bytes match every pinned integrity. Each upstream read has a
// byte limit and a deadline, and each answer is fetched once and reused. A local
// archive replaces an upstream package of the same name. Anything else is 404.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import semver from "semver";

const UPSTREAM_REGISTRY = "https://registry.npmjs.org/";
// The abbreviated packuments of the largest packages in the repo's lock (typescript, rubic-sdk) are about 8.8 MB.
const PACKUMENT_MAX_BYTES = 16 * 1024 * 1024;
const ABBREVIATED_PACKUMENT = "application/vnd.npm.install-v1+json";
const TARBALL_MAX_BYTES = 64 * 1024 * 1024;
const UPSTREAM_DEADLINE_MS = 15_000;
const TARBALL_PATH = /^\/(.+)\/-\/(.+)\.tgz$/;

/** The public registry tarballs `lock` pins at any location, as { name, version, resolved, integrity }. */
export function registryClosureOf(lock) {
  return Object.values(lock.packages)
    .filter((entry) => typeof entry.resolved === "string" && entry.resolved.startsWith(UPSTREAM_REGISTRY))
    .map(({ resolved, version, integrity }) => ({
      name: decodeURIComponent(resolved.slice(UPSTREAM_REGISTRY.length).split("/-/")[0]), version, resolved, integrity,
    }));
}

const integrityOf = (bytes, algorithm = "sha512") => `${algorithm}-${createHash(algorithm).update(bytes).digest("base64")}`;

async function fetchBounded(url, maxBytes, headers = {}) {
  const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(UPSTREAM_DEADLINE_MS) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) throw new Error(`${url} is over ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

// Pinned versions per package name: version -> { resolved, integrities }.
function pinnedVersions(upstream) {
  const pinned = new Map();
  for (const { name, version, resolved, integrity } of upstream) {
    if (!pinned.has(name)) pinned.set(name, new Map());
    const versions = pinned.get(name);
    if (!versions.has(version)) versions.set(version, { resolved, integrities: new Set() });
    versions.get(version).integrities.add(integrity);
  }
  return pinned;
}

/**
 * Starts the registry; resolves to { url, requests, failures, close }. `requests` holds one { method, path, headers }
 * per request; `failures` holds each refused upstream read's message. `archives` is [{ manifest, bytes }].
 */
export async function startLoopbackNpmRegistry({ requiredToken, archives = [], upstream = [] } = {}) {
  const requests = [];
  const failures = [];
  const local = new Map(archives.map(({ manifest, bytes }) => [manifest.name, { manifest, bytes }]));
  const pinned = pinnedVersions(upstream);
  const cache = new Map();
  let origin;
  const tarballUrl = (name, version) => `${origin}${encodeURIComponent(name)}/-/${version}.tgz`;
  const once = (key, produce) => {
    if (!cache.has(key)) cache.set(key, produce());
    return cache.get(key);
  };

  // One abbreviated packument read per package, cut down to the pinned versions.
  async function upstreamPackument(name) {
    const versions = pinned.get(name);
    const body = await fetchBounded(`${UPSTREAM_REGISTRY}${encodeURIComponent(name).replace(/^%40/, "@")}`, PACKUMENT_MAX_BYTES, { accept: ABBREVIATED_PACKUMENT });
    const packument = JSON.parse(body.toString("utf8"));
    if (packument.name !== name) throw new Error(`${name}: registry answered another package`);
    const served = {};
    for (const [version, { integrities }] of versions) {
      const manifest = packument.versions?.[version];
      if (manifest?.name !== name || manifest.version !== version) throw new Error(`${name}@${version}: registry answered another package`);
      if (!integrities.has(manifest.dist?.integrity)) throw new Error(`${name}@${version}: registry integrity differs from the lock`);
      served[version] = { ...manifest, dist: { ...manifest.dist, tarball: tarballUrl(name, version) } };
    }
    return Buffer.from(JSON.stringify({ name, "dist-tags": { latest: semver.rsort([...versions.keys()])[0] }, versions: served }));
  }

  async function upstreamTarball(name, version) {
    const { resolved, integrities } = pinned.get(name).get(version);
    const bytes = await fetchBounded(resolved, TARBALL_MAX_BYTES);
    for (const integrity of integrities) {
      if (integrityOf(bytes, integrity.split("-")[0]) !== integrity) throw new Error(`${name}@${version}: tarball integrity differs from the lock`);
    }
    return bytes;
  }

  function localPackument({ manifest, bytes }) {
    const dist = { integrity: integrityOf(bytes), tarball: tarballUrl(manifest.name, manifest.version) };
    return Buffer.from(JSON.stringify({ name: manifest.name, "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: { ...manifest, dist } } }));
  }

  // Resolves to the body and content type for a GET path, or undefined for 404.
  async function answerGet(path) {
    const tarball = TARBALL_PATH.exec(path);
    if (tarball) {
      const [name, version] = [decodeURIComponent(tarball[1]), tarball[2]];
      if (local.has(name)) return local.get(name).manifest.version === version ? [local.get(name).bytes, "application/octet-stream"] : undefined;
      if (!pinned.get(name)?.has(version)) return undefined;
      return [await once(`tarball:${name}@${version}`, () => upstreamTarball(name, version)), "application/octet-stream"];
    }
    const name = decodeURIComponent(path.slice(1));
    if (local.has(name)) return [localPackument(local.get(name)), "application/json"];
    if (!pinned.has(name)) return undefined;
    return [await once(`packument:${name}`, () => upstreamPackument(name)), "application/json"];
  }

  const server = createServer((request, response) => {
    requests.push({ method: request.method, path: request.url, headers: request.headers });
    request.resume();
    request.on("end", async () => {
      const authorized = requiredToken === undefined || request.headers.authorization === `Bearer ${requiredToken}`;
      if (!authorized || request.method !== "GET") {
        response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
        response.end(JSON.stringify(authorized ? { ok: true } : { error: "authentication required" }));
        return;
      }
      try {
        const answer = await answerGet(new URL(request.url, origin).pathname);
        response.writeHead(answer ? 200 : 404, { "content-type": answer?.[1] ?? "application/json" });
        response.end(answer?.[0] ?? JSON.stringify({ error: "not found" }));
      } catch (error) {
        failures.push(error.message);
        response.writeHead(502, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: error.message }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}/`;
  return {
    url: origin,
    requests,
    failures,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
