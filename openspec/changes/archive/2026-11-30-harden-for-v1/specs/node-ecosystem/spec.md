# Spec Delta

## ADDED Requirements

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
