// Test-only npm registry on the loopback interface. It accepts a publish request
// (PUT /<package>), records the request headers, and with `requiredToken` answers
// 401 unless the request carries that bearer token.
//
// For installs it also answers GET requests. `archives` are local package archives,
// served as a one-version packument and the archive bytes. `upstream` is a pinned
// list of public registry tarballs ({ name, version, resolved, integrity }, usually
// taken from a lock with `registryClosureOf`): their packuments hold only the pinned
// versions, each read from the public registry, checked against the pinned integrity
// and pointed at this origin; their tarballs are fetched from the pinned URL and
// served only once the bytes match every pinned integrity. Each upstream read has a
// byte limit and a deadline, and each answer is fetched once and reused. A local
// archive replaces an upstream package of the same name. Anything else is 404.
//
// With `npmCache`, npm's cache directory, nothing is read from the public registry:
// a pinned version's document is the manifest the lock keeps for it, and its tarball
// is the archive `npm ci` cached, checked against every pinned integrity as above.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import semver from "semver";
import { cachedArchive } from "../../../scripts/installation-closure.mjs";

const UPSTREAM_REGISTRY = "https://registry.npmjs.org/";
const VERSION_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;
const TARBALL_MAX_BYTES = 64 * 1024 * 1024;
const UPSTREAM_DEADLINE_MS = 15_000;
const TARBALL_PATH = /^\/(.+)\/-\/(.+)\.tgz$/;

// The lock fields that describe an install or a source; npm copied every other field from the package's own document.
const INSTALL_FIELDS = new Set(["resolved", "integrity", "link", "dev", "optional", "devOptional", "peer", "extraneous", "inBundle", "hasShrinkwrap"]);

/** The package manifest a lock `entry` keeps for `name`: its version and every field npm resolves a dependency tree from. */
export function lockedManifest(name, entry) {
  const published = Object.fromEntries(Object.entries(entry).filter(([field]) => !INSTALL_FIELDS.has(field)));
  return { ...published, name, ...(entry.hasShrinkwrap ? { _hasShrinkwrap: true } : {}) };
}

/** The public registry tarballs `lock` pins at any location, as { name, version, resolved, integrity, manifest }. */
export function registryClosureOf(lock) {
  return Object.values(lock.packages)
    .filter((entry) => typeof entry.resolved === "string" && entry.resolved.startsWith(UPSTREAM_REGISTRY))
    .map((entry) => {
      const { resolved, version, integrity } = entry;
      const name = decodeURIComponent(resolved.slice(UPSTREAM_REGISTRY.length).split("/-/")[0]);
      return { name, version, resolved, integrity, manifest: lockedManifest(name, entry) };
    });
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

// A registry document states a sha512 as `integrity` and a sha1 as hex `shasum`; a lock may pin either.
function documentCarries(dist, integrity) {
  if (typeof integrity !== "string") return false;
  const split = integrity.indexOf("-");
  const [algorithm, digest] = [integrity.slice(0, split), integrity.slice(split + 1)];
  if (algorithm === "sha512") return dist?.integrity === integrity;
  if (algorithm === "sha1") return typeof dist?.shasum === "string" && dist.shasum === Buffer.from(digest, "base64").toString("hex");
  return false;
}

function decodeSegment(text) {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

const sha512Pin = (integrities) => [...integrities].find((integrity) => integrity?.startsWith("sha512-"));

// Pinned versions per package name: version -> { resolved, manifest, integrities }.
function pinnedVersions(upstream) {
  const pinned = new Map();
  for (const { name, version, resolved, integrity, manifest } of upstream) {
    if (!pinned.has(name)) pinned.set(name, new Map());
    const versions = pinned.get(name);
    if (!versions.has(version)) versions.set(version, { resolved, manifest, integrities: new Set() });
    versions.get(version).integrities.add(integrity);
  }
  return pinned;
}

/**
 * Starts the registry; resolves to { url, requests, failures, close }. `requests` holds one { method, path, headers }
 * per request; `failures` holds each refused upstream or cache read's message. `archives` is [{ manifest, bytes }].
 * `npmCache` answers the `upstream` packages from the lock and that npm cache directory instead of the public registry.
 * `responseFor(request, response)` sees every request after it is recorded and returns true when it answered it; false
 * leaves the request to the publish and GET answers above. `close` ends every open connection, stalled ones included.
 */
export async function startLoopbackNpmRegistry({ requiredToken, archives = [], upstream = [], npmCache, responseFor = () => false } = {}) {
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

  async function versionDocument(name, version, { integrities, manifest: locked }) {
    if (npmCache !== undefined) return { ...locked, dist: { integrity: sha512Pin(integrities) } };
    const body = await fetchBounded(`${UPSTREAM_REGISTRY}${encodeURIComponent(name).replace(/^%40/, "@")}/${version}`, VERSION_MANIFEST_MAX_BYTES);
    const manifest = JSON.parse(body.toString("utf8"));
    if (manifest.name !== name || manifest.version !== version) throw new Error(`${name}@${version}: registry answered another package`);
    if (![...integrities].every((integrity) => documentCarries(manifest.dist, integrity))) throw new Error(`${name}@${version}: registry integrity differs from the lock`);
    return manifest;
  }

  // Built from each pinned version's own document, which stays small where a whole packument does not.
  async function upstreamPackument(name) {
    const versions = pinned.get(name);
    const served = {};
    await Promise.all([...versions].map(async ([version, pin]) => {
      const manifest = await versionDocument(name, version, pin);
      served[version] = { ...manifest, dist: { ...manifest.dist, tarball: tarballUrl(name, version) } };
    }));
    return Buffer.from(JSON.stringify({ name, "dist-tags": { latest: semver.rsort([...versions.keys()])[0] }, versions: served }));
  }

  function cachedTarball(name, version, integrities) {
    try {
      return cachedArchive(npmCache, sha512Pin(integrities), { archiveBytes: TARBALL_MAX_BYTES });
    } catch (cause) { throw new Error(`${name}@${version}: ${cause.message}`, { cause }); }
  }

  async function upstreamTarball(name, version) {
    const { resolved, integrities } = pinned.get(name).get(version);
    const bytes = npmCache === undefined ? await fetchBounded(resolved, TARBALL_MAX_BYTES) : cachedTarball(name, version, integrities);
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
      const [name, version] = [decodeSegment(tarball[1]), tarball[2]];
      if (name === undefined) return undefined;
      if (local.has(name)) return local.get(name).manifest.version === version ? [local.get(name).bytes, "application/octet-stream"] : undefined;
      if (!pinned.get(name)?.has(version)) return undefined;
      return [await once(`tarball:${name}@${version}`, () => upstreamTarball(name, version)), "application/octet-stream"];
    }
    const name = decodeSegment(path.slice(1));
    if (name === undefined) return undefined;
    if (local.has(name)) return [localPackument(local.get(name)), "application/json"];
    if (!pinned.has(name)) return undefined;
    return [await once(`packument:${name}`, () => upstreamPackument(name)), "application/json"];
  }

  const server = createServer((request, response) => {
    requests.push({ method: request.method, path: request.url, headers: request.headers });
    request.resume();
    if (responseFor(request, response)) return;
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
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
