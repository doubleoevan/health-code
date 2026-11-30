#!/usr/bin/env bash
set -euo pipefail

# Build and check without any publishing credential.
test -z "${NPM_TOKEN:-}"
test -z "${NODE_AUTH_TOKEN:-}"

# Reject a pack or a public check without the executables' digests, before building anything.
if [[ -z "${EXECUTABLE_FILES:-}" && ( "${1:-}" == "--pack" || "${1:-}" == "--verify-public" ) ]]; then
  echo "Set EXECUTABLE_FILES to the folder of executable .files.json digests." >&2
  exit 1
fi
if [[ -n "${EXECUTABLE_FILES:-}" ]] && ! compgen -G "$EXECUTABLE_FILES/*.files.json" >/dev/null; then
  echo "$EXECUTABLE_FILES holds no executable digests." >&2
  exit 1
fi

# Match the command workspace to the library release that ships it.
version=$(node -p 'require("./packages/health-code/package.json").version')
test "$version" = "$(node -p 'require("./apps/cli/package.json").version')"
test "$version" = "$(node -p 'require("./apps/cli/package.json").dependencies["health-code"]')"
artifacts=$(mktemp -d)
trap 'rm -rf "$artifacts"' EXIT

# Build and audit exactly the bytes intended for publication.
bun run --cwd packages/health-code prepack
npm pack ./packages/health-code --ignore-scripts --json --pack-destination "$artifacts" > "$artifacts/health-code.json"

# Require a README and only publishable artifacts in the tarball.
for name in health-code; do
  jq -e '.[0].files | any(.path=="README.md") and all(.path | test("(^|/)([.]env([.][^/]*)?|node_modules|fixtures|src|test)(/|$)")|not)' "$artifacts/$name.json" >/dev/null
done

# Require the package files each standalone executable reports in the tarball, byte for byte.
if [[ -n "${EXECUTABLE_FILES:-}" ]]; then
  mkdir -p "$artifacts/unpacked"
  tar -xzf "$artifacts/$(jq -r '.[0].filename' "$artifacts/health-code.json")" -C "$artifacts/unpacked"

  # check each executable's digests against the unpacked tarball
  for digests in "$EXECUTABLE_FILES"/*.files.json; do
    jq -er '.files | to_entries[] | "\(.value)  package/\(.key)"' "$digests" > "$artifacts/expected.sha256"
    (cd "$artifacts/unpacked" && if sha256sum --version 2>&1 | grep -q GNU; then sha256sum --quiet --check; else shasum -a 256 --quiet --check; fi) < "$artifacts/expected.sha256"
  done
  echo "The tarball includes the package files every executable reports."
fi

# Exercise npm staging locally without making a registry change.
if [[ "${1:-}" == "--dry-run" ]]; then
  archive=$(jq -r '.[0].filename' "$artifacts/health-code.json")
  npm_config_offline=true npm stage publish --dry-run --provenance --ignore-scripts --access public "$artifacts/$archive"
  echo "The npm staging dry run passed."
  exit 0
fi

# Pack only for matching tags in the designated workflow.
test "${GITHUB_WORKFLOW_REF:-}" = "doubleoevan/health-code/.github/workflows/release.yml@refs/tags/v$version"
test "${GITHUB_REF:-}" = "refs/tags/v$version"
test "${GITHUB_ACTIONS:-}" = true

# Pack on a tag push in a job that cannot request an OIDC token, and verify in a read-only run.
if [[ "${1:-}" == "--pack" ]]; then
  test "${GITHUB_EVENT_NAME:-}" = push
  test -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}"
  test -n "${PACKAGE_FOLDER:-}"
else
  test "${1:-}" = "--verify-public"
fi
registry=https://registry.npmjs.org

pending=()

# Verify an already public release before staging the tarball.
for name in health-code; do
  manifest="$artifacts/$name.json"
  package=$(jq -r '.[0].name' "$manifest")
  archive=$(jq -r '.[0].filename' "$manifest")

  # Compare against the exact tarball audited above.
  digest=$(jq -r '.[0].integrity' "$manifest")
  endpoint="$registry/$(jq -nr --arg package "$package" '$package|@uri')/$version"
  status=$(curl --silent --show-error --output "$artifacts/registry.json" --write-out '%{http_code}' "$endpoint")

  # Resume only after checking any prior publication against this build.
  if [[ "$status" == 404 ]]; then
    if [[ "$1" == "--verify-public" ]]; then
      echo "$package@$version is awaiting maintainer approval on npmjs.com." >&2
      exit 1
    fi
    pending+=("$archive")
    continue
  fi

  # Reject registry failures and compare confirmed public bytes.
  test "$status" = 200
  test "$digest" = "$(jq -r .dist.integrity "$artifacts/registry.json")"

  # Verify the signed registry provenance before checking its workflow claims.
  proof=$(jq -er '.dist.attestations.url' "$artifacts/registry.json")
  [[ "$proof" == https://registry.npmjs.org/-/npm/v1/attestations/* ]]
  mkdir -p "$artifacts/verify"
  (cd "$artifacts/verify" && npm install --ignore-scripts --no-audit --registry="$registry" "$package@$version" && npm audit signatures --registry="$registry")
  curl --fail --silent --show-error "$proof" -o "$artifacts/proof.json"

  # Bind the attested workflow, Git ref and resolved commit to the checked-out tag.
  jq -er '.attestations[] | select(.predicateType=="https://slsa.dev/provenance/v1") | .bundle.dsseEnvelope.payload | @base64d | fromjson | .predicate.buildDefinition' "$artifacts/proof.json" > "$artifacts/build.json"
  jq -e --arg ref "$GITHUB_REF" --arg sha "$(git rev-parse HEAD)" '
    .externalParameters.workflow.path == ".github/workflows/release.yml"
    and .externalParameters.workflow.repository == "https://github.com/doubleoevan/health-code"
    and .externalParameters.workflow.ref == $ref
    and any(.resolvedDependencies[]; .digest.gitCommit==$sha)' "$artifacts/build.json" >/dev/null
done

# Hand the stage job the audited tarball, or nothing when the version is already public.
if [[ "$1" == "--pack" ]]; then
  mkdir -p "$PACKAGE_FOLDER"
  for archive in "${pending[@]}"; do
    cp "$artifacts/$archive" "$artifacts/health-code.json" "$PACKAGE_FOLDER/"
  done
  echo "pending=$([[ ${#pending[@]} -gt 0 ]] && echo true || echo false)" >> "${GITHUB_OUTPUT:-/dev/null}"
fi
