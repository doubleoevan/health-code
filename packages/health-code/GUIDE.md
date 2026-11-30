# Library guide

Start with the [README](README.md) for installation and a first inspection. This guide covers every option and report field.

The default sandbox provider reads `RUNTA_TOKEN`. Pass `sandboxProvider: createSandboxProvider({ token })` to set the token or memory. Supply model roles through the public options to enable model-assisted inspections. Use `onEvent` to follow progress and `revision` to inspect one full Git commit SHA. A model-assisted inspection calls `onUsage` with its `RuntimeUsage` after each settled model call, so a caller that is killed keeps what it spent. The caller owns storage and delivery.

Registry lookup has its own ten-minute timeout. Set `limits.timeouts.registry` in milliseconds to override it. If package version information is unavailable, `selection.registryLookupIssue` explains the failure and the Inspection Report keeps upgrades found from successful lookups. If the sandbox command outlasts the host deadline, the inspection returns a partial Inspection Report and deletes the sandbox.

The sandbox timeline counts distinct stored model credentials across roles. After project detection, the Runta provider also reports how many distinct repository environment variables it supplied as placeholders. Both counts omit names and values. Older reports can lack either measurement.

For a CI job, run `npx health-code check`. See the [CI guide](https://github.com/doubleoevan/health-code/blob/main/apps/cli/README.md#setup) for account setup and supported Node releases.

Pass complete versioned Markdown templates in the optional `prompts` map. Each Inspection Report lists the name, version and SHA-256 of the prompts used. Its `promptVersions.model` list identifies distinct dispatched templates. Its `promptVersions.handoff` list identifies distinct templates used to prepare Patch instructions. Pass an OpenTelemetry `Tracer` in `telemetry` to record call timing, status and usage. Tracing is off by default.

If the sandbox becomes unavailable after checkout and network lockdown, the report records `stoppedReason` and preserves completed checks. Selected upgrades can have `coverage` of `partial` or `skipped`. A caller supplying model roles can pass `reuseUpgrade(repository, upgrade)` to look up a previously verified upgrade. Scope the lookup to the exact repository commit and inspection configuration. Return the original upgrade with `reusedFromInspectionId` identifying its report. The new run measures its own baseline and costs.

The engine completes each selected upgrade and its eligible feature adoption before starting the next upgrade from the inspected commit. After transient sandbox loss it can allocate one replacement once deletion is acknowledged and the original time and spend ceilings permit it. It rebuilds the baseline, carries completed results forward and checks untouched targets before retrying the interrupted upgrade. Both lifetimes appear in the same timeline.

## The upgrade menu

Call `listUpgrades({ repositoryUrl, order })` to get the eligible versions of every direct dependency at one commit. The call runs in your process. It reads the commit's file tree, manifests, lockfile and package manager configuration through GitHub's API and queries the public npm registry. It uses no Runta account, no sandbox and no model, never clones the repository and never runs a package manager. Testing a version is the step that needs a Runta account.

Choose a target from `dependencies` and pass it to `getUpgrade({ repositoryUrl, models, revision: upgradeMenu.repository.commit, upgrade: target })`. Read the selected upgrade’s `patches`, verdict and checks from the returned inspection report. Pass `onEvent` to either function to display the rolling log. Each event includes its inspection ID, sequence and type. An upgrade menu emits the `detect` and `registry` steps and no sandbox event.

| Result field | Meaning |
| --- | --- |
| `repository` | The URL and the commit that was read. Pass `revision` to choose the commit. |
| `packageManager` | The package manager and the version the sandbox would run, or `{ reason }` for an unsupported project. |
| `dependencies` | One entry per dependency with its newest eligible minor and major targets. |
| `skipped` | Dependencies that resolve from a source the registry does not serve. |
| `issue` | What a partial registry lookup left out, or why nothing could be listed. |
| `minimumReleaseAge` | The age that was applied, its exempt packages and the file or default it came from. `isAssumed` marks a value the upgrade menu could not read, and `source` then holds the reason. |
| `unreadable` | Why the committed files could not be read without a checkout: `binary-lockfile`, `tree-truncated`, `symbolic-link` or `limit`. The upgrade menu allocates nothing. Call `inspectRepository({ mode: "listUpgrades" })` to list in a sandbox. |

Read release features for the choices you show with `readUpgradeMenuFeatures(choices, { githubToken })`. `listUpgrades` reads none. To save an upgrade menu in the format of a sandbox listing, call `toUpgradeMenuReport(upgradeMenu, events)` with the events `onEvent` delivered.

**GitHub requests.** An upgrade menu costs one request for the commit, one for the tree, one per manifest, one for the lockfile and up to two for configuration files, plus one visibility check when you pass `githubToken`. A repository with 15 workspaces costs about 20. GitHub allows 60 requests an hour per address without a token, 1,000 per repository for the Actions token and 5,000 for a personal token. At the limit the call throws `github-rate-limit` with `retryAt` and does not retry. A token never reads a private repository: the call rejects it first.

**Typed errors.** A failure with no upgrade menu throws `InspectionError` with one of these codes: `invalid-repository`, `invalid-revision`, `repository-unavailable`, `revision-unavailable`, `github-rate-limit`, `github-token-rejected`, `github-unavailable`, `deadline`, `cancelled`, `menu-failed` or `event-delivery`. `event-delivery` means your `onEvent` callback threw. `explainedErrorCodes` holds the codes whose message names the next step, so a caller can show that message as it is.

**Bounds.** Set `limits` to change them, up to each limit ceiling. A value past a limit ceiling fails with `invalid-limits`. A repository past a bound returns `unreadable` with the reason `limit`.

| Limit | Default |
| --- | --- |
| `maxDurationMs` | 600,000. The GitHub reads share 5 minutes of it, set with `timeouts.github`. A read that reaches that limit names `limits.timeouts.github`. |
| `maxWorkspaces` | 2,000 workspace manifests, up to 10,000 |
| `maxManifestBytes` | 4 MiB, up to 16 MiB |
| `maxLockfileBytes` | 128 MiB, up to 512 MiB |
| `maxTotalBytes` | 256 MiB for every file read, up to 1 GiB |
| `registryConcurrency` | 16 lookups, or 4 when a minimum release age applies |
| `maxRegistryResponseBytes` | 96 MiB, or 128 MiB for a lookup with publish dates. A value you set, up to 256 MiB, replaces both. A package whose record is past its bound is listed under `skipped` as too large to read, with the bound. In Bun, parsing a 48 MiB record peaks near 125 MiB, and the menu keeps about 3 MiB of it: each release's deprecation alone. |
| `timeouts.registry` | 600,000 |

**Minimum release age.** The upgrade menu reads the setting from committed files: `.npmrc` for npm, `pnpm-workspace.yaml` (and `.npmrc` before pnpm 11) for pnpm, `.yarnrc.yml` for Yarn and `bunfig.toml` for Bun. A package manager's default applies when the file sets nothing: one day from pnpm 11 and from Yarn 4.15. When two files disagree, a value does not parse or the version is newer than the upgrade menu knows, the upgrade menu assumes one day, or the larger value it read, and sets `isAssumed`. `toReleaseAgeNotice(minimumReleaseAge)` returns the sentence that tells a reader so. The sandbox stays the authority: `getUpgrade` ends a version the package manager would reject as too new as Untested with the reason `minimum-release-age`, before anything installs.

**A named version.** `resolveUpgrade({ repositoryUrl, dependency, to })` validates one version in your process and returns its `upgrade`. A version is eligible when the registry lists it, it is not deprecated, it is not a prerelease, it is above the highest version the repository locks and it passes the minimum release age. Patch releases qualify and have the kind `patch`. A rejected version throws `invalid-upgrade` with `eligibleDependencyVersions`, newest first. `getUpgrade` applies the same rule in the sandbox. Omit `from` to use the checkout's locked versions.

**A pull request's upgrade.** `readPullRequestTarget({ repositoryUrl, pullRequest })` reads the single upgrade a dependency pull request holds, such as one from Renovate or Dependabot, in your process and without a checkout. It compares the locked dependencies at the pull request's merge base and at its head through GitHub's API. It returns `upgrade` with the dependency, `from`, `to` and `kind`, the `baseCommit` and `headCommit`, `isMajor` and the `movedWith` packages of one Package family. `isMajor` is true for a major and for a minor below 1.0. Otherwise it returns a `reason` from `pullRequestTargetReasons` with a fixed `message`: `fork`, `own-pull-request`, `other-changes`, `no-npm-dependency`, `no-direct-dependency`, `grouped`, `mixed-versions`, `not-an-upgrade` or `unreadable`. The head must be a branch of the same repository, and the pull request must change only manifests, lockfiles and the package manager's own files. A git, GitHub or other non-registry dependency that the pull request adds, removes, points at a new address or locks at a new commit or resolution makes it `not-an-upgrade`. One the lockfile never records counts only when its address changes. The author and the branch name are never read for trust. It makes no registry request, so pass the result to `resolveUpgrade` or `health-code check` to test the version against the registry and the minimum release age.

**Deprecated on `listUpgrades`.** `sandboxProvider`, `prompts`, `telemetry`, `includeTestInventory`, `applicationEnvironment`, `callerModelExecution`, `limits.maxUpgrades`, `limits.maxCostUsd` and every `limits.timeouts` stage except `registry` are accepted and ignored. They are removed in 0.4.0.

## The package manager version

The sandbox installs the package manager version the repository declares, in place of its bundled one, so a patch's lockfile is written by the version the repository's frozen install uses. The declared version is the first exact version in `packageManager`, `devEngines.packageManager`, `engines` and, for Bun, `.bun-version`. A range declares no version.

A declared version is installed only when all of these hold. The library maps each package manager to its official npm package and the repository supplies only the version number. The version is inside the supported range. The registry lists it, it is not deprecated and it was published at least one day ago. The downloaded archive matches the integrity the registry records, and the hash in `packageManager` when there is one. Otherwise the bundled version runs.

`report.packageManager` records `version`, the version that ran, with `source` (`declared` or `bundled`), `declared` (the version and its file) and `fallbackReason`. `packageManagerDisplayNames` maps each package manager to the name to show, and `isExactVersion` checks that a version is three plain numbers.

Use `mode: "listUpgrades"` or `mode: "inspectUpgrades"` with the lower-level `inspectRepository` call. The default is `inspectUpgrades`.

Set `limits.maxFeatureMatches` to `0` to test the upgrade only. The engine then sends no Code Feature Match request and runs no Feature adoption. It still summarizes the release notes, which the repair reads. Before 0.3.0 a zero limit still returned ranked matches.

`readUpgradeFeatures(upgrade)` returns all feature entries identified in the collected release notes, with sources and affected workspaces. Consumers can paginate the returned `features` array.

A release feature describes what the dependency added. Each `CodeFeatureMatch` in `upgrade.featureMatches` links a release feature to source in the inspected repository. When a result comes from an earlier inspection, `reusedFromInspectionId` identifies that inspection.

If the upgrade installs and Health Code cannot verify all network connections or filesystem changes, the report identifies the missing activity. With no recorded installation finding, Health Code runs the tests and runs the typecheck when the baseline typecheck passed. The upgrade verdict stays Untested.

Repository commands receive placeholder values for the environment variables they name. Pass `applicationEnvironment: { SCAN_BUDGET_USD: "5" }` to supply non-secret values for checks that need a number or URL. Other names keep their placeholders. Never pass a secret here: repository code can read and print it.

Health Code masks credentials in command output before it reaches an event, a prompt or the Inspection Report. It masks URL user info, `Authorization` and `Bearer` values, a `Basic` value with a digit, and GitHub, model provider, Stripe, npm, Runta, AWS access key, JWT, PEM private key and Slack token shapes. Each shape has a fixed prefix and a minimum length, so `Basic usage`, `rt_sigaction`, `npm_config_cache` and `jsonwebtoken` stay as written. A value labeled as a password, secret or API key is masked with its quotes kept, including after a one-word prefix such as `PGPASSWORD` or `dbpassword`, as in `"apiKey": "[redacted]"`. A numeric value under a password, secret or API key is masked too. A value labeled as a token, `accessToken`, `_authToken` or an all-caps name such as `NPMTOKEN` is masked in text and as an object key, as in `token: [redacted]`, even when it is short and has no digit. Health Code keeps a token label's value when it is a version range, a type word such as `undefined`, a code expression without a digit such as `options.token`, or a lowercase word that starts a sentence, as in `token: is not defined`. Health Code leaves a Patch unpublished when its mailbox holds anything it would mask or when it is larger than `limits.maxPatchBytes`: 16 MiB by default, up to 64 MiB. It stops reading the export at that size.

## Results and limits

Use `createSandboxProvider().checkAvailability()` to check a credential without allocating a sandbox. `SandboxUnavailableError` identifies authentication, permission and availability errors. Other fatal inspection errors carry the event timeline and any unresolved cleanup identifier. Health Code checks each upgrade from the inspected commit. After transient sandbox loss it can start one replacement within the original time and spend limits. It repeats the baseline, preserves completed upgrades and gives untouched targets a turn before retrying the interrupted one. A partial report shows where work stopped. If the original typecheck fails, Health Code can still compare the upgrade’s install and tests.

The Node adapter supports npm, pnpm, Bun and Yarn workspaces. It selects stable minor and major upgrades and confirms new failures against the Baseline. When the Baseline tests fail, the engine runs them a second time without reinstalling. Only a test or test file error that fails in both runs is a Baseline failure. A test that fails in one run is a flaky test, listed under `baseline.tests.unconfirmedTests`, and a Baseline that passes its second run passes. The Final patch check reruns a new failure once in the same way and exports the Patch only after a clean second run, with the flaky test under `verification.unconfirmedCases`. The check after each agent edit reruns a new failure once too, so a flaky test does not reject a working repair. Consumers can highlight Sandbox Events in a live log or replay them from the report timeline.

**Test scripts.** The Node adapter reads per-case results when it can name the runner behind the root `test` script: `bun test`, Vitest, Jest, or Node's `--test` directly or through tsx. It looks through these wrappers:

- `NAME=value` prefixes, `cross-env` and `env` without flags, with the values kept for the runner.
- `dotenv [-e path]… --`.
- `npx`, `bunx`, `pnpm exec`, and `yarn <binary>` when no script has that name.
- `npm run <name>`, `npm test`, `pnpm [run] <name>`, `yarn [run] <name>` and `bun run <name>`, followed up to three scripts deep. A cycle stops at exit status.
- An `&&` or `;` chain. The earlier commands still run and the last one is the runner.
- A final pipe into `tee <file>`. The adapter runs the script without the pipe, so the runner's own exit status counts.
- A workspace runner: `turbo run test`, `turbo test`, `pnpm -r test`, `pnpm -r run test`, `npm test --workspaces` or `yarn workspaces foreach run test`. The adapter runs each workspace's own `test` script in that workspace, up to one per sandbox vCPU at once, and merges the results into one test inventory in workspace path order. On the default 4 vCPUs, 300 workspaces whose tests take 21 seconds each finish in about 27 minutes instead of 105. Each workspace writes its own report and keeps the last 8 MiB of its stderr for Bun's totals. A report gets 64 MiB by default, up to the whole 256 MiB test capture: set `limits.maxWorkspaceReportBytes`, or `HEALTH_CODE_WORKSPACE_REPORT_MIB` through `readInspectionLimits`. The adapter runs no more workspaces at once than the capture holds reports of that size: four at the default. A larger report stops the tests with a reason that names the setting and the option. The log shows the last 16 KiB of each workspace's stderr. The workspace runner never runs, and neither does its cache. When one workspace's script is read by its exit status, the whole suite runs as written and is read by its exit status too.

Any other script is read by its exit status alone: another pipe, `||`, `&`, a redirection, `$`, backticks, a newline, `nx run-many`, `--filter`, a script that sets its own reporter, and a `NODE_OPTIONS` value, quoted or not, that loads code with `--require`, `--import`, `--loader`, `--experimental-loader` or `-r` or that sits in front of `node --test`.

Read each upgrade's `install.status` for the install command's Check Result. Its `observation.findings` list records off-registry connections, connection attempts with an unknown destination hostname and writes outside the project. Check `observation.complete` alongside that list. Even an empty list leaves the Upgrade Check untested when coverage is incomplete.

Each check has its own check limit inside the inspection's. The Baseline gets 45 minutes for install, 30 for typecheck and 60 for each test run. Each later check gets a Baseline-sized limit: five times the same Baseline step, at least its Baseline-sized floor of 15 minutes for install, 10 for typecheck and 20 for each test run, and at most 3 hours. A check inside an Agent Attempt keeps that limit, and the attempt ends after the check when its own time is gone. The Final patch check gets two runs' time: twice the Baseline-sized install with its 5 minute observer, typecheck and test run. A new failure reruns the checks once, and the rerun always gets one whole run's time. Set `limits.timeouts.install`, `limits.timeouts.typecheck` or `limits.timeouts.tests` in milliseconds to give every check that limit. A limit you set is never scaled.

The inspection gets 2 hours without models and 4 hours with them. When the Baseline ends, the window grows to eight times the Baseline's total, up to 6 hours and as far as `limits.maxCostUsd` pays for. A 5 minute Baseline keeps the default and a 40 minute one gets 320 minutes. Set `limits.maxDurationMs` to fix the inspection's time, or `limits.sizedDurationMs.ceilingMs` to lower the 6 hour limit ceiling, as the CI command does to stay inside its job.

A check that reaches its check limit is untested with the reason `command-timeout` and a detail such as "The install ran 10 minutes and reached its 10-minute limit. Raise HEALTH_CODE_INSTALL_MINUTES or limits.timeouts.install to give it more." The report records the same fields under `limitReached`. The next check starts once the sandbox ends the timed-out command. The inspection goes on: a Baseline install timeout skips the upgrades because the Baseline is unusable, and an upgrade's timeout leaves that upgrade Untested. Only the inspection limit sets `stoppedReason` to "The inspection reached its time limit."

If an install script fails after trying to reach a blocked host, Health Code reinstalls without scripts. It uses that policy for every later install and sets `installScriptsSkipped` on the Check Result.

## Inspections with models

Pass configured model handles in `models.releaseSummary` and `models.featureMatch`. Give each a caller-owned pricing bound in USD per million input and output tokens and a maximum input token count. For `models.repair` and `models.featureAdoption`, supply the protocol, HTTPS base URL, model ID, pricing and a stored credential name with its header and value template. The library verifies the scoped binding inside the sandbox. Each returned Patch includes its tested commit, mailbox and application instructions.

An Inspection with models defaults to $60, and $5 without. Repair gets up to 40 turns, 90 minutes and $25. Feature adoption gets up to 25 turns, 45 minutes and $10. Each agent turn allows up to 32,000 output tokens. Before it is sent, a turn reserves its prompt's UTF-8 bytes, the tool definitions and a 2,000 token allowance at the role's input price, plus 32,000 output tokens at its output price. The reservation never passes the role's input bound. Set a lower turn limit with `limits.agent.repair.maxTurns` or `limits.agent.featureAdoption.maxTurns`. An attempt that its turn, time or cost limit ends stops with "No verified repair within the attempt limits", and its `limitReached` names the limit: `repairTurns` or `adoptionTurns` with the turn count in `valueCount`, a time limit in `valueMs` or a cost limit in `valueUsd`. Set total spending and time under `limits`. Existing model-free calls and legacy string dictionaries return version 1.

Use `readModelRoutes(environment)` to build routes from the `HEALTH_CODE_MODEL` settings. `health-code setup` stores the key under the Runta secret these routes name. Pass a route and key to `createHostModel` for the summary and matching handles. Both accept Anthropic and OpenAI-compatible hosts. `HEALTH_CODE_MODEL_HOST` uses `/v1` unless it includes another API path. A caller can use the same configured model for summaries and matching. The guest route carries the stored credential name. The two model handles stay in the calling process.

```ts
import { inspectRepository } from "health-code"

const report = await inspectRepository({ repositoryUrl, models })
```

The public type for a version 2 Inspection Report is `InspectionReportV2`. A **Direct replacement** cites release text connecting the feature to its **Source location**. An **Inferred replacement** records the evidence available. The report also identifies **Affected call sites** and the **Adoption outcome** for each match.

A **Final patch check** produces **Patch verification**. **Download patch** provides the Git mailbox. **Applies to commit**, **Tested commit** and **Required upgrade patch** identify how to apply it. Each entry under **Dependency changes** identifies the reviewed commit. **Why repair stopped** gives the recorded diagnosis. **Installed size change** reports the difference in bytes.

**Model cost** uses recorded token usage and the caller’s pricing. **Reserved upper bound** shows the amount retained for a request whose receipt is missing. **Output tokens** reports measured reply tokens.

The **Test file errors** list (`testFileErrors`) records the file and reason for each load, setup or other runner error outside a named case. Named test failures and skips have their own counts.

Library callers can select `callerModelExecution: "modelRequestSandbox"` and pass stored-credential routes for all four roles. Omitting the option keeps summaries and Code Feature Matches in the caller’s process. A model request sandbox starts on the first eligible request. Each model request sandbox call has up to 120 seconds within the Inspection’s remaining work time. The Inspection Report records runtime cost bounds separately from model charges. `runtimeUsage.usageAsOf` gives the time through which runtime usage was measured.

## Shared helpers

The site and the CI command share these helpers with the library:

- `requestWithHeaderTimeout({ request, url, init, headerTimeoutMs, answerTimeoutMs, signal, readAnswer })` gives a request one wait for its headers and an optional one for its whole answer. It runs `readAnswer` inside the answer's wait. When a wait runs out before the caller's own signal, it throws `RequestTimeoutError` whose `timer` is `headers` or `answer`. Every other failure passes through unchanged.
- `toGithubHeaders({ token, accept })` builds the headers of a request to GitHub's API: the media type, the API version `2022-11-28`, the client name and the token.
- `readGithubRateLimit(response)` returns nothing when GitHub did not limit the response. Otherwise it returns `retryAt` in epoch milliseconds from the wait GitHub asks for or the reset it reports, when GitHub names either.
- `readBoundedBytes(stream, maxBytes)` reads a stream's bytes and cancels it once it passes the bound. It returns nothing for a stream past the bound.
- `toUtcTime(time)` formats the hour and minute of a time in UTC, such as `14:32 UTC`.
- `toUsageCosts(usage)` sums a runtime usage into `modelUsd`, the model cost with the cost held for calls in flight, `sandboxUsd`, the sum of each runtime's upper bound, and `totalUsd`.
- `limitSettings` holds each limit a caller can set with its default, its floor, its limit ceiling and the option or setting that sets it. `builtInLimits` holds the bounds no caller sets, such as the Baseline-sized floors of later checks, the CI abort margin and an agent turn's reply tokens.

## Package files

`libraryVersion` gives the installed release. `readPackageFileDigests()` reads every file the library loads from its own package: `package.json`, the prompt templates and the Guest bundles it uploads to the sandbox. It validates the templates and returns each file's path and SHA-256 digest. A missing or invalid file throws `InspectionError` with the code `package-files` and a message that names the file. Compare two installs or builds of one version by their digests.
