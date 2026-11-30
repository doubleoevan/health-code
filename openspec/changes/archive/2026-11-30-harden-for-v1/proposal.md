# Proposal

## Why

A line-by-line review of Health Code at v0.5.0 found fourteen gaps. Three put a secret where repository code or a model-written patch can read it. Two let a public report or a commit status say something false. The rest give wrong answers or make operations fragile. The largest is the limits: they were sized for small fixtures, so a real repository that upgrades cleanly can end in Can't fix or Untested, and its owner pays for that Inspection. The CarlNotes `@tanstack/react-query` upgrade passes on the hosted site and stops on localhost after its Baseline install got 180 seconds. Together these fourteen are v1, and they ship in one release.

## What Changes

Ranked by risk, as the review ranked them. Each item was checked against main before its design. design.md says what held and what moved.

**Secrets**

- **git and gh get an explicit environment.** `openPullRequest.ts` runs each `git` call with `PATH`, `HOME` and the Git settings it needs, and each `gh` call with those plus `GH_TOKEN`. Neither sees `RUNTA_TOKEN`, the model host setting or any other variable. `git am` applies a model-written patch, so this matters most there.
- **No npm token in a job that runs repository code.** The release builds and packs the npm tarball in a job with no secret and no OIDC permission, and stages it from a job that checks out nothing and executes no repository code. That job keeps `NPM_TOKEN` while npm's OIDC bug blocks trusted publishing for this repository.
- **The repository sandbox starts behind an allowlist.** It is created with an egress policy that admits only what provisioning needs: the image's apt mirrors, `registry.npmjs.org` and GitHub. The curl downloads retry, and so does apt.
- **The redactor catches six more credential shapes and stops rewriting ordinary text.** AWS access key IDs, `sk_live_` keys, bare JWTs, PEM private key blocks, raw `Authorization` header values and Slack tokens are masked. `Basic usage`, `rt_sigaction`, `npm_config_cache`, the word after `token:`, `jsonwebtoken` and `packages/token` are left alone, so a rewrite can no longer veto a real Patch.

**What a public report or a status says**

- **Error output passes the license rule.** The tail of a failed Guest command's error output becomes a stop reason or a detection reason only through the same license rule as raw output. An unlicensed repository's public page shows the fixed reason without the output.
- **The status on a dependency pull request stops claiming a fix it doesn't hold.** When the fix lives in Health Code's repair pull request, the dependency pull request's head stops showing green and links to that pull request. A commit status has no neutral state, so design.md decision 4 picks `failure` with the link over a neutral check run. The wait step still ends on it.

**Wrong answers**

- **The pull request workflow's edges.** All five listings page past 100. A weekly cap of zero means zero, and a negative cap is an error. The decision schema accepts a locked version with build metadata. Health Code's repair pull request targets the dependency pull request's base branch. A dependency added from a git address is not a single upgrade.
- **False stops.** The test review reads edits inside `describe` blocks with the same one-literal rule as top-level tests. An attempt's own time limit reports "No verified repair within the attempt limits", in the attempt and in the report, and never "Inspection interrupted".
- **Flaky tests.** The Baseline tests run a second time when the first run has a failure, and only a test that fails both times is excluded. The Final patch check reruns a new failure once, as the Upgrade Check does.
- **Test scripts behind wrappers.** The Guest reaches the runner behind `cross-env`, `env`, `dotenv`, package manager `run` scripts, `turbo` and a pipe into `tee`.

**Operations**

- **A killed CI job leaves no runtime.** The command journals the repository sandbox beside its Model Request Sandboxes and reclaims it the same way.
- **The site shuts down gracefully.** SIGTERM stops new work and aborts in-flight Inspections through the existing stop path, so each one settles at its measured cost. The catch-all handler logs unexpected errors without request bodies or third-party headers. Every response carries a content security policy, HSTS and frame options.

**Limits sized for real repositories**

- **Time.** Every default fits a monorepo with 2,000 workspaces, a 45 minute install and a 60 minute test run. CarlNotes is the smallest case: 5,593 tests and a 61 second Baseline install. Each later check gets five times the same Baseline step's measured time, never below a floor of 15 minutes for install, 10 for typecheck and 20 for tests. The Inspection gets the larger of its default and eight times the Baseline, under its ceiling, so a slow suite keeps time for its repair attempts. The GitHub read timer covers the response headers only. The body has its own byte bound.
- **Spend.** The Inspection default, the weekly CI cap and the site's Inspection, repair, adoption and daily limits rise so one large repository can finish. The site's daily budget is $50, a setting the maintainer raises. The weekly cap counts actual spend, not each Inspection's maximum. An adoption turn fits inside the adoption limit. An Inspection that fails before it has a measured cost counts at what it spent.
- **Size.** The default sandbox runs a large test suite. Repository file, registry record, command output and agent context bounds rise to fit a large monorepo. The agent's input bound and prices become per-role settings, and the evaluations measure the configuration that ships. A package whose registry record is still too large shows on the menu as too large.
- **GitHub.** The site sends its own token and conditional requests, and a rate limit error says when the limit lifts.
- **Control and honesty.** Every limit stays a setting the caller can lower, under a hard ceiling. When one is hit, the report names the limit, its value, how long the step took and the setting that raises it, and never calls it a failure of the upgrade. A patch that no longer applies gets its own message.
- **Docs.** The CI guide and the README list each old and new default.

**Out of scope:** Postgres or a second worker, a second ecosystem, private repositories, more platforms, a smaller binary, digests over the compiled program and hashing the apt layer.

**BREAKING** for callers who relied on today's defaults: larger default limits spend more per Inspection unless the caller lowers them, and a negative weekly cap now fails the workflow instead of falling back to 25 dollars. The release is 1.0.0.

## Capabilities

### New Capabilities

- `inspection-limits`: one owner for every time, spend and size limit across the library, the CI command and the site. It owns the defaults, the hard ceilings, sizing checks from the Baseline, how a failed Inspection's spend counts, and how a report names a limit that was hit.

### Modified Capabilities

- `sandbox-execution`: create the repository sandbox behind a provisioning allowlist, retry provisioning downloads, journal the repository sandbox in CI and size the default sandbox.
- `inspection-contract`: mask the six credential shapes and leave ordinary text alone.
- `public-inspection-reports`: route a failed command's error output through the license rule.
- `dependency-pull-requests`: the status for a Fixed Verdict, paging past 100, the zero and negative cap, the base branch of Health Code's pull request, build metadata in the decision, failed Inspections counted at their real cost and the CI job's time limit.
- `ci-inspections`: the explicit environment for git and gh, a Patch that no longer applies, a git address read as no single upgrade, and the CI command's defaults.
- `package-releases`: build and stage the npm package without a secret, and publish from a job that executes no repository code.
- `upgrade-inspection`: run the Baseline tests twice, size each check from the Baseline and name the limit a check reached.
- `tested-patches`: review edits inside `describe` blocks and rerun a new failure in the Final patch check.
- `agent-attempts`: the attempt-limit stop reason, per-role input bounds and prices, the attempt's time sized from the Baseline, and the raised agent spend defaults.
- `node-ecosystem`: reach the test runner behind common wrappers.
- `upgrade-menus`: time GitHub reads to the headers, raise the file and registry bounds and show a package whose record is too large.
- `hosted-inspections`: graceful shutdown, the GitHub token with conditional requests, the raised site limits and counting a failed Inspection at what it spent.
- `launch-operations`: error logging without request content and security headers on every response.
- `inspection-evaluations`: measure the configuration that ships.

## Impact

- `packages/health-code/`: `redactSecrets.ts`, the sandbox provider and provisioning, `collectEvents.ts` limits, the Baseline and check runners, `reviewTestEdit.ts`, the Final patch check, the agent settings and budget, the Guest's project detection, the upgrade menu's GitHub and registry readers, `readPullRequestTarget`.
- `apps/cli/`: `openPullRequest.ts`, the runtime journal, the CI command's defaults and settings reader, `dependencyPullRequest/` paging, cap, schema, status and base branch.
- `apps/web/`: the server entry, error handler, headers, GitHub client, site limits and the public report page.
- `.github/workflows/release.yml`, `dependency-pull-requests.yml`, `action/wait/` for reading every status page, and their workflow tests.
- Docs: `apps/cli/README.md`, the root README, `packages/health-code/GUIDE.md`, `apps/web/HOSTING.md`, `DEVELOPMENT.md` and the module `AGENTS.md` files.
- Accounts: the site's 2 GB Northflank plan and 60 second grace period, the raised limits in Doppler, and the Runta and model spend of the larger defaults.
