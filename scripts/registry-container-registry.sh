#!/usr/bin/env bash
# Inert until sourced by the manual rehearsal: builds the release set and
# brings up the run's own Verdaccio with exactly those candidates published.
# Each function is one rehearsal stage and sets `stage` for its failure
# summary. They read the rehearsal's paths and run-local names (repo_root,
# acceptance_root, artifact_stage, release_set, registry_config, registry_log,
# registry_network, registry_container) and its run_bounded, pull_bounded and
# docker helpers, plus the bounded ${http_json_curl[@]} settings from
# scripts/bounded-http.sh. The rehearsal runs these stages under `set -eu` (the
# sibling stage file sets `set -euo pipefail`); a failed command piped into tee
# is propagated regardless of the caller's pipefail setting.

# Runs a command with its output appended to $1. pipefail is enabled only for
# this pipeline so a failed producer is never hidden behind tee.
run_logged() {
  local log=$1
  shift
  ( set -o pipefail; "$@" 2>&1 | tee -a "$log" )
}

# Refuses registry requests without the bounded curl settings from bounded-http.sh.
require_bounded_http() {
  if [ ! -v http_json_curl ] || [ "${#http_json_curl[@]}" -eq 0 ]; then
    echo "bounded registry HTTP settings are missing; source scripts/bounded-http.sh" >&2
    return 1
  fi
}

# Writes the secret-free Verdaccio configuration to $registry_config.
write_registry_config() {
  stage=registry-config
  cat > "$registry_config" <<'YAML' || return
storage: /verdaccio/storage
web:
  enable: false
auth:
  htpasswd:
    file: /verdaccio/storage/htpasswd
    max_users: 2
uplinks:
  npmjs:
    url: https://registry.npmjs.org/
packages:
  '@kynesyslabs/dacs':
    access: $all
    publish: dacs-ci
    unpublish: dacs-ci
  '@kynesyslabs/dacs-node':
    access: $all
    publish: dacs-ci
    unpublish: dacs-ci
  'create-dacs-agent':
    access: $all
    publish: dacs-ci
    unpublish: dacs-ci
  '@kynesyslabs/demosdk':
    access: $all
    proxy: npmjs
  '@kynesyslabs/*':
    access: $all
  '**':
    access: $all
    proxy: npmjs
log:
  type: stdout
  format: pretty
  level: warn
listen: 0.0.0.0:4873
YAML
  # The bind-mounted file is intentionally secret-free and must be readable by
  # Verdaccio's non-root container user on Linux runners. Verdaccio uses the
  # first matching rule. The candidate packages, and every other package in their
  # @kynesyslabs scope, have no uplink: they are served only from what this run
  # publishes, even once a version exists on npmjs. The one exception is the
  # released @kynesyslabs/demosdk the consumer depends on.
  chmod 0644 "$registry_config" || return
}

# Packs the clean, version-aligned release set with the pinned npm; sets
# `version`. That npm is the client acceptance-bootstrap.mjs installed from its
# SHA-512-checked archive and put first on PATH. It is never resolved again from
# registry metadata: a different client refuses the stage. Exports that npm's
# prefix, so later host stages that ask for the global npm (`npm root --global`)
# read the bootstrapped client, not the one bundled with the runner's Node.
build_release_set() {
  stage=release-set
  local npm_version npm_bin
  npm_version=$(npm --version) || return
  if [ "$npm_version" != 11.19.0 ]; then
    echo "npm 11.19.0 from scripts/acceptance-bootstrap.mjs must be first on PATH (found $npm_version)" >&2
    return 1
  fi
  npm_bin=$(command -v npm) || return
  export npm_config_prefix
  npm_config_prefix=$(cd "$(dirname "$npm_bin")/.." && pwd -P) || return
  run_logged "$artifact_stage/release-set.log" \
    run_bounded npm --prefix "$repo_root" run conformance:sync || return
  run_logged "$artifact_stage/release-set.log" \
    run_bounded npm --prefix "$repo_root" run release:set:verify -- --output-dir "$release_set" || return

  version=$(node -p 'require(process.argv[1]).version' -- "$repo_root/package.json") || return
  node - "$release_set/release-provenance.json" "$version" <<'NODE' || return
const fs = require("node:fs");
const provenance = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (provenance.version !== process.argv[3] || provenance.source.clean !== true) {
  throw new Error("release-set provenance is not clean or version-aligned");
}
NODE
}

# Pulls the pinned images and starts Verdaccio on the run's network; sets the
# registry URLs, the consumer and build network arguments and the host user.
start_registry() {
  stage=registry-start
  docker buildx version >/dev/null || return
  registry_image=verdaccio/verdaccio@sha256:fcb86134563534e2f634752e6c6c3edcdb78242ec16578c73ce39d1dadbaa801
  consumer_image=node:22.22.2-bookworm-slim@sha256:f3a68cf41a855d227d1b0ab832bed9749469ef38cf4f58182fb8c893bc462383
  # The builder container is created from this image when it first boots; pull it with the bounded retry here so the image
  # build boots from the local copy instead of fetching it under its own single deadline.
  buildkit_image=moby/buildkit:buildx-stable-1
  run_logged "$registry_log" pull_bounded --quiet "$registry_image" || return
  run_logged "$registry_log" pull_bounded --quiet "$consumer_image" || return
  run_logged "$registry_log" pull_bounded --quiet "$buildkit_image" || return
  network_started=1
  docker network create "$registry_network" >/dev/null || return
  registry_builder="$registry_network"
  builder_started=1
  docker buildx create --name "$registry_builder" --driver docker-container \
    --driver-opt "network=$registry_network" \
    --driver-opt "image=$buildkit_image" \
    --buildkitd-flags '--allow-insecure-entitlement network.host' >/dev/null || return
  registry_started=1
  docker run --detach \
    --name "$registry_container" \
    --network "$registry_network" --network-alias host.docker.internal \
    --publish 127.0.0.1::4873 \
    --volume "$registry_config:/verdaccio/conf/config.yaml:ro" \
    "$registry_image" \
    2>&1 >/dev/null | tee -a "$registry_log" >&2
  registry_run_status=${PIPESTATUS[0]}
  [ "$registry_run_status" -eq 0 ] || return "$registry_run_status"
  host_port=$(docker inspect --format \
    '{{(index (index .NetworkSettings.Ports "4873/tcp") 0).HostPort}}' \
    "$registry_container") || return
  case "$host_port" in
    ''|*[!0-9]*) echo "Verdaccio host port is invalid" >&2; exit 1 ;;
  esac
  # Bound the digit count before arithmetic; 10# also accepts leading zeros.
  if [ "${#host_port}" -gt 5 ]; then echo "Verdaccio host port is invalid" >&2; exit 1; fi
  host_port=$((10#$host_port))
  if [ "$host_port" -lt 1 ] || [ "$host_port" -gt 65535 ]; then
    echo "Verdaccio host port is invalid" >&2; exit 1
  fi
  host_registry="http://127.0.0.1:$host_port"
  # Resolve the policy-approved alias to Verdaccio inside this run's bridge,
  # including the dedicated builder, rather than to the machine's gateway.
  consumer_registry="http://host.docker.internal:4873"
  consumer_network_args=(--network "$registry_network")
  # Host mode shares the dedicated builder container's bridge namespace,
  # retaining Docker DNS for the run-local registry during RUN instructions.
  # The builder daemon and each build request both grant network.host.
  build_network_args=(--builder "$registry_builder" --load --network host --allow network.host)
  host_uid=$(id -u) || return
  host_gid=$(id -g) || return
  case "$host_uid:$host_gid" in
    *[!0-9:]*) echo "host uid/gid is invalid" >&2; exit 1 ;;
  esac
}

# Waits up to 30 bounded pings for Verdaccio. Otherwise appends its container
# log, curl's last error line and the retry-exhaustion line to $registry_log and
# exits with curl's final status (1 when the last reply was not a ready one), so
# the failure classifier can tell a refused connection from other causes.
wait_for_registry() {
  stage=registry-ready
  require_bounded_http || return 1
  ready=0
  local ping ping_status=0 ping_error_line ping_error_file
  local max_attempts=30 max_error_bytes=1024
  ping_error_file=$(mktemp "${registry_log}.curl-error.XXXXXX") || return
  registry_ping_errors=$ping_error_file
  for attempt in $(seq 1 "$max_attempts"); do
    ping_status=0
    # Keep the untrusted response body separate from curl's diagnostic. A body
    # can contain text that resembles a curl error and must not affect failure
    # classification.
    : > "$ping_error_file"
    ping=$(curl "${http_json_curl[@]}" "$host_registry/-/ping" 2>"$ping_error_file") || ping_status=$?
    # Verdaccio answers its ping with a JSON object; a 200 carrying anything else
    # (an empty or malformed body from an intermediary) is not readiness. `--`
    # keeps a reply that starts with `-` an argument instead of a node option.
    if [ "$ping_status" -eq 0 ] &&
      node -e 'const value = JSON.parse(process.argv[1]);
        if (!value || typeof value !== "object" || Array.isArray(value)) process.exit(1)' -- "$ping"; then
      ready=1
      break
    fi
    sleep 1
  done
  if [ "$ready" -ne 1 ]; then
    { docker logs "$registry_container" 2>&1 || true; } | tee -a "$registry_log" >&2
    {
      if [ "$ping_status" -ne 0 ]; then
        ping_error_line=$(grep -o 'curl: ([0-9]*) .*' "$ping_error_file" | tail -n 1 | head -c "$max_error_bytes" || true)
        if [ -n "$ping_error_line" ]; then printf '%s\n' "$ping_error_line"; fi
      fi
      echo "registry ping did not succeed within $max_attempts attempts"
    } | tee -a "$registry_log" >&2
    rm -f -- "$ping_error_file"
    registry_ping_errors=""
    exit "$((ping_status == 0 ? 1 : ping_status))"
  fi
  rm -f -- "$ping_error_file"
  registry_ping_errors=""
}

# Creates the run-local publishing user; sets `auth_token` from a bounded reply.
authenticate_registry() {
  stage=registry-auth
  require_bounded_http || return 1
  local auth_password
  auth_password=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))') || return
  # Account creation is sent once: a repeat after a lost reply gets 409 "already registered".
  auth_response=$(curl "${http_json_curl[@]}" \
    --request PUT "$host_registry/-/user/org.couchdb.user:dacs-ci" \
    --header 'content-type: application/json' \
    --data "{\"name\":\"dacs-ci\",\"password\":\"$auth_password\",\"email\":\"ci@example.invalid\",\"type\":\"user\",\"roles\":[]}" \
    2> >(tee -a "$registry_log" >&2)) || return
  auth_token=$(AUTH_RESPONSE="$auth_response" node -e '
const value = JSON.parse(process.env.AUTH_RESPONSE);
const MAX_AUTH_FIELDS = 32, MIN_TOKEN_CHARS = 8, MAX_TOKEN_CHARS = 4096;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/=-]+$/;
if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > MAX_AUTH_FIELDS ||
    Object.values(value).some(entry => entry !== null && typeof entry === "object") ||
    typeof value.token !== "string" || value.token.length < MIN_TOKEN_CHARS || value.token.length > MAX_TOKEN_CHARS ||
    !BEARER_TOKEN.test(value.token)) process.exit(1);
process.stdout.write(value.token);
') || return
}

# Publishes the three candidates of `version` to the run's registry.
publish_release_set() {
  stage=publish
  for package in \
    "$release_set/kynesyslabs-dacs-$version.tgz" \
    "$release_set/kynesyslabs-dacs-node-$version.tgz" \
    "$release_set/create-dacs-agent-$version.tgz"
  do
    test -f "$package" || return
    # The publisher also proves the registry serves only this candidate version.
    DACS_LOCAL_REGISTRY_TOKEN="$auth_token" \
      run_logged "$registry_log" node "$repo_root/scripts/publish-exact-local-registry.mjs" "$package" "$host_registry" ||
      return
  done
}
