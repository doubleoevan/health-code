# node-ecosystem Specification

## Purpose
Use a JavaScript or TypeScript repository's own package manager, compiler, and tests to produce comparable evidence for its dependency upgrades.

## Requirements

### Requirement: Detect the project from committed inputs

The Node Ecosystem Adapter SHALL detect Bun, pnpm, Yarn, or npm from the root lockfile and include the root and its declared workspaces. It SHALL report an unsupported or ambiguous project with the reason.

#### Scenario: Package manager and workspace discovery

- **WHEN** a repository contains `bun.lock`, `bun.lockb`, `pnpm-lock.yaml`, `yarn.lock`, or `package-lock.json` and defines workspaces
- **THEN** the adapter identifies the matching manager and enumerates only workspace manifests inside the inspected checkout, including pnpm workspace patterns

#### Scenario: Competing lockfiles

- **WHEN** different managers have root lockfiles and the committed package manager declaration does not select exactly one of them
- **THEN** the Inspection Report records the ambiguity and the engine skips installation

### Requirement: Install and change one direct dependency

The Baseline SHALL use frozen installation and the selected manager's normal lifecycle policy. When that install fails after attempting an off-registry connection, the adapter SHALL retry without install scripts, use the same policy for every later install and record that scripts were skipped. The final Baseline install result SHALL decide whether upgrade checks run. For an Upgrade the adapter SHALL update the target in every declaring workspace, preserve dependency sections, and regenerate the lockfile with that manager. Before npm resolves a change, the adapter SHALL remove lockfile entries whose version differs from an exact declared version.

#### Scenario: Shared dependency

- **WHEN** two workspaces declare the same registry dependency at different versions
- **THEN** the Upgrade records both original resolutions, the common target and declaring workspaces, and leaves unrelated direct declarations intact

#### Scenario: Install script download

- **WHEN** a postinstall script fails because the locked network blocks its download
- **THEN** the Baseline retries without install scripts, the Upgrade uses the same policy and the report discloses the skipped scripts

#### Scenario: Inconsistent Baseline lockfile

- **WHEN** the chosen manager rejects a frozen install
- **THEN** the adapter records its exit evidence and preserves the committed Baseline inputs

### Requirement: Discover stable registry targets

The adapter SHALL query the public npm registry for direct dependencies and return the latest eligible minor and major targets. It SHALL exclude deprecated releases. It SHALL record unsupported dependency sources or missing version evidence in discovery. When the repository's package manager applies a minimum release age, the adapter SHALL return only targets old enough to install, honoring the repository's exempt package names without caller configuration.

#### Scenario: Stable targets

- **WHEN** the highest locked version is 1.2.0 and the registry contains 1.2.1, 1.4.2, 2.1.0, and 3.0.0-beta.1
- **THEN** the adapter returns 1.4.2 and 2.1.0, each once for the dependency

#### Scenario: Minimum release age

- **WHEN** the repository requires releases to be three days old and the latest minor release was published today
- **THEN** the adapter returns the newest eligible release that is at least three days old

#### Scenario: Workspace link

- **WHEN** a dependency resolves only to a local workspace
- **THEN** it is excluded from registry trials with its source recorded

### Requirement: Collect repository-owned typecheck and test evidence

The adapter SHALL invoke the project's own TypeScript compiler when a project config exists, and its declared test script when present. It SHALL capture per-test results from Bun, Vitest, Jest or Node's test runner when supported, file-level load failures, or command exit evidence otherwise.

#### Scenario: Compiler selection

- **WHEN** a project has a tsconfig with project references
- **THEN** its local compiler performs a build with `-b`. A project with a tsconfig and no references uses `--noEmit`. A project without a tsconfig records the typecheck as inapplicable

#### Scenario: Failed suite before test discovery

- **WHEN** a supported runner fails to load a test file without producing named cases
- **THEN** the Check Result identifies the workspace and relative file so the engine can compare the same failure after an Upgrade

#### Scenario: Missing script or opaque test runner

- **WHEN** the project omits its test script
- **THEN** tests are untested with that reason. A declared script with an unsupported reporter still executes and records its exit status at command granularity

#### Scenario: Runner after a build step

- **WHEN** the test script runs other commands with `&&` before a supported runner
- **THEN** the adapter passes the reporter to that runner and records its cases

#### Scenario: Node test runner

- **WHEN** the test script ends with a plain `node --test` or `tsx --test` command
- **THEN** the adapter records each case with its suite path and each file that failed to load

### Requirement: Locate dependency usage and diagnostics

The adapter SHALL derive a usage map in the sandbox identifying importing files, workspaces, exports and call sites. Imports of a dependency subpath and ambient module declarations SHALL count as usage. Diagnostic locators for typecheck errors, failed tests and deprecation warnings SHALL link to validated file and line ranges at the original tested commit. Unresolved symbols and unmappable lines SHALL retain their evidence and uncertainty.

#### Scenario: Renamed import in a workspace

- **WHEN** workspace code calls an export through an import alias
- **THEN** the usage map identifies the dependency export and the inspected call site, even when the local name differs.

#### Scenario: Failure points only into generated upgrade output

- **WHEN** no line in the inspected Repository can be verified for a diagnostic
- **THEN** the report retains the diagnostic and explains the missing locator.

### Requirement: Compare installed dependency sizes

The adapter SHALL measure Baseline and upgraded dependency footprints using the same manager, platform, clean-install conditions and documented method. The report SHALL record both sizes in bytes and the signed difference, or an explicit unavailable reason.

#### Scenario: Workspace paths share installed files

- **WHEN** several workspace paths reach the same physical dependency file
- **THEN** it contributes once per measured tree and symbolic links cannot extend the measurement outside the installation.

### Requirement: Collect a comparable test inventory

version 2 inspections SHALL inventory discovered files and test identities with their execution states, including supported runner patterns, custom roots, conventional test names, skipped cases and file-load failures. Missing discovery or exit-only evidence SHALL identify the limitation.

#### Scenario: Custom test directory and existing load failure

- **WHEN** the configured runner finds a test outside conventional folders and another suite fails to load
- **THEN** the adapter preserves the first case's workspace, file, name and status and the second file's exclusion identity.

#### Scenario: Exit-only test script

- **WHEN** a command succeeds but the adapter cannot establish individual test membership
- **THEN** the command result remains available and the inventory is marked incomplete for patch verification.

### Requirement: Read the locked dependencies through one implementation

The Guest inside the sandbox and the Upgrade menu SHALL derive the package manager, the declared workspaces, the locked version of each direct dependency per workspace and the skipped dependencies from the same implementation, which takes file contents as input. They SHALL share the registry lookup and the version selection the same way.

#### Scenario: Parity on recorded projects

- **WHEN** the recorded npm, pnpm, Bun, Yarn and modern Yarn fixture projects are read once as a checkout and once as GitHub responses
- **THEN** both readings return the same locked versions per workspace and the same skipped dependencies

#### Scenario: Binary Bun lockfile

- **WHEN** the recorded binary Bun fixture is read both ways
- **THEN** the checkout reading returns its locked versions and the GitHub reading returns the binary lockfile reason

#### Scenario: Skip the dated lookup for an unmodified package

- **WHEN** a Minimum release age applies and a package's registry record was last modified before the age window
- **THEN** the lookup returns that package's newest stable versions without requesting publish dates

### Requirement: Read the declared package manager version from committed files

The shared implementation SHALL read the package manager version a Repository declares from the root manifest's `packageManager`, `devEngines.packageManager` and `engines` fields and, for Bun, from `.bun-version`, in that order. Only an exact version SHALL count as a declared version. A version declared for a different package manager than the lockfile selects SHALL be ignored.

#### Scenario: Bun version file

- **WHEN** a Bun project commits `.bun-version` containing 1.4.4 and its manifest declares no version
- **THEN** the declared version is Bun 1.4.4 from `.bun-version`

#### Scenario: A range

- **WHEN** `engines` requires pnpm 9 or later and nothing else declares a version
- **THEN** the project has no declared version

#### Scenario: Two sources

- **WHEN** `packageManager` and `.bun-version` name different versions
- **THEN** the declared version is the `packageManager` version

### Requirement: Reach the test runner behind a wrapper

The adapter SHALL find the Bun, Vitest, Jest or Node runner behind environment prefixes, `cross-env`, `env`, `dotenv -e … --`, `npx`, `pnpm exec`, `bunx`, package manager `run` scripts up to three levels deep, `&&` and `;` chains, a pipe into `tee`, and a workspace runner such as `turbo run test` or `pnpm -r test`. A workspace runner SHALL be read as each workspace's own test script. Anything else SHALL keep exit-status evidence only.

#### Scenario: Wrapped runners

- **WHEN** the test script is `cross-env CI=1 vitest run`, `NODE_ENV=test jest`, `dotenv -e .env.test -- jest` or `npm run test:unit` whose script is `vitest run`
- **THEN** the adapter recognizes the runner and collects its structured report

#### Scenario: A turbo monorepo

- **WHEN** the root test script is `turbo run test` and three workspaces define `vitest run` as their test script
- **THEN** the adapter runs each workspace's test script without turbo's cache, collects each report and merges them into one test inventory

#### Scenario: A script it cannot read

- **WHEN** the test script uses `||`, a redirection, a command substitution or a `NODE_OPTIONS` value that loads code, quoted or not,
- **THEN** the tests run as written and their evidence is the exit status only

### Requirement: Run workspace tests in parallel

The adapter SHALL run the workspaces' test scripts as many at once as the 256 MiB test capture filesystem holds at the workspace report limit, never more than the sandbox's vCPU count, each with its own report, and merge the reports in workspace path order. The workspace report limit SHALL default to 64 MiB, from 1 MiB up to 256 MiB, set by `limits.maxWorkspaceReportBytes` or `HEALTH_CODE_WORKSPACE_REPORT_MIB`. A report past it SHALL fail with a fixed reason that names both.

#### Scenario: Many workspaces

- **WHEN** a repository has 300 workspaces whose test scripts each take 21 seconds and the sandbox has the default 4 vCPUs
- **THEN** the workspaces run four at a time and the tests finish in about 27 minutes, inside the default 60-minute tests limit

#### Scenario: A workspace report past its limit

- **WHEN** one workspace's report passes 64 MiB at the default limit
- **THEN** the tests fail with "A workspace test report exceeds its size limit. Raise HEALTH_CODE_WORKSPACE_REPORT_MIB or limits.maxWorkspaceReportBytes to give it more."

#### Scenario: A raised workspace report limit

- **WHEN** the caller sets `HEALTH_CODE_WORKSPACE_REPORT_MIB=128`
- **THEN** a 100 MiB workspace report is read and two workspaces run at once
