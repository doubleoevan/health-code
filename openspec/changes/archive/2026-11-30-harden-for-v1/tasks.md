# Tasks

Every fix lands with a test that fails on v0.5.0 (`a3f6cf0`). Run it against v0.5.0 once before the fix, and against the change after.

## 1. The CarlNotes cause, before any limit changes

- [x] 1.1 Check where localhost could read a 180 second limit before any live run: the Doppler dev config's `HEALTH_CODE_*` limit names and values, a limit stored in the local site's SQLite or settings, and whether the server that ran the 2026-11-28 Inspection was an older build or another worktree. Print only limit names and values, never a secret. Record what each source holds under decision 7.
- [x] 1.2 Run the probe from design decision 7. Start the local site at v0.5.0 on CarlNotes at `b38f120` with `@tanstack/react-query` 5.108.4, add a temporary log line per step with the operation's `timeoutMs`, `context.end` and the cost estimate's inputs, and stop after the Baseline. Compare with the hosted report for the same upgrade. Record the cause under decision 7, replacing **To confirm**. Remove the log line. Verify the decision names the code path that set a 180 second limit.
- [x] 1.3 The cause is outside the limits: the site's `dev` and `replay` scripts ran a stale `dist`. Build the library first in both, as `inspect` and `test:provider` do, and document it in `DEVELOPMENT.md` and `apps/web/AGENTS.md`. Verify `scripts/libraryBuild.test.ts` fails on v0.5.0 and passes after.

## 2. git and gh get an explicit environment

- [x] 2.1 Add `toCommandEnvironment` to `apps/cli/src/openPullRequest.ts` and pass it as `env` to every `git` and `gh` call, per the design. Verify a test with a stub `git` and `gh` that print their environment finds no `RUNTA_TOKEN`, no model setting and no other variable, and finds `GH_TOKEN` only in `gh`.
- [x] 2.2 Correct the push sentence in `apps/cli/README.md` and document the environment in `apps/cli/AGENTS.md`. Verify the README names the checkout's persisted credential for the push.

## 3. No npm token in a job that runs repository code

- [x] 3.1 Add `--pack` to `scripts/release-packages.sh`: build, pack and run the token-free checks (version against tag, digests, already published), and write the `.tgz` and `health-code.json`. Verify `--dry-run` packs with no secret, the script exits when `NPM_TOKEN` or `NODE_AUTH_TOKEN` is set, and `--pack` requires the digests. The tag run in the workflow follow-up confirms `--pack` end to end.
- [x] 3.2 Split `.github/workflows/release.yml` into `pack` and `stage` per the table in design decision 1. `stage` downloads the artifact, installs npm with `--ignore-scripts` and runs `npm stage publish <tgz> --ignore-scripts`, with no checkout and no Bun. `pack` ends with the `/proc` check for `NPM_TOKEN`. Verify the file parses in `releaseWorkflow.test.ts`. `actionlint` is not installed here.
- [x] 3.3 Add the three rules from decision 1 to `scripts/releaseWorkflow.test.ts`. Verify each rule fails on a broken copy of the file and the suite fails on v0.5.0's `release.yml`.
- [x] 3.4 Update the release section of `DEVELOPMENT.md` and `.github/AGENTS.md` with the two jobs and why the token stays. Verify every job name they mention exists in `release.yml`.

## 4. The repository sandbox starts behind an allowlist

- [x] 4.1 Create the repository sandbox with `ingressSpecs: []` and an empty allowlist in `packages/health-code/src/sandbox/createSandboxProvider.ts`, and read the policy back. Verify a fake provider test fails if create sends no policy.
- [x] 4.2 Read the apt mirrors from the image's sources in `packages/health-code/src/sandbox/provision.ts` per decision 2, check each host against the hostname grammar, allow at most eight and set the provisioning allowlist through an internal call. Keep `validateRegistryHosts` on the public `setNetworkPolicy`. Verify tests cover a one-line `sources.list`, a deb822 `.sources` file, no mirror, nine mirrors and a host that fails the grammar.
- [x] 4.3 Add `-o Acquire::Retries=3` to both apt calls and `--retry 3 --retry-connrefused` to the three curl lines. Verify a test on the provisioning script finds each flag.
- [x] 4.4 Run `bun run test:provider` with `RUNTA_TOKEN` set and confirm whether the allowlist admits plain-HTTP apt by hostname. If it does not, rewrite the sources to the mirrors' HTTPS addresses before `apt-get update`. Record the answer under decision 2. Verify provisioning passes live.
- [x] 4.5 Add **Provisioning allowlist** to `.agents/skills/domain-model/SKILL.md` and document it in `packages/health-code/src/sandbox/AGENTS.md` or the nearest module guide. Verify the guide's sequence matches the code's order.

## 5. The redactor

- [x] 5.1 Check the Runta token rule's length against a real token's shape without printing one: measure the length and character classes of `RUNTA_TOKEN` in a script that prints only those. Verify the rule's minimum length is at or below the measured length.
- [x] 5.2 Replace the rules in `packages/health-code/src/redactSecrets.ts` with the table in design decision 3, the labelled-value rules and the identifier-shaped key rule. Verify a table test masks every credential shape in the `inspection-contract` delta, leaves every ordinary string in it unchanged, and fails on v0.5.0.
- [x] 5.3 Keep `hasSecret` as "redaction would change this text". Verify a test finds a Patch whose mailbox holds `"jsonwebtoken": "^9.0.2"` exported, and one that holds an `sk-ant-` key withheld.
- [x] 5.4 Document the rules and the one trade-off in `packages/health-code/GUIDE.md`. Verify the guide's examples appear in the table test.

## 6. Error output passes the license rule

- [x] 6.1 In `packages/health-code/src/checks/checkProject.ts`, record the bounded, redacted stderr from `readMetadata` as a log detail and throw the fixed reason per the design. Hold the Guest's fixed reasons in one shared set that the Guest and the host both import. Verify a test with an unlicensed repository whose `package.json` has a syntax error finds no file text in the stop reason, the detection reason, the menu issue or the troubleshooting prompt.
- [x] 6.2 Verify a test on the public report page in `apps/web/` shows the fixed reason for an unlicensed repository and the log detail only behind the license rule.

## 7. The status on a dependency pull request

- [x] 7.1 Map Fixed and Fixed with test changes to `failure` in `apps/cli/src/dependencyPullRequest/reportPullRequest.ts`, with the descriptions and `target_url` from the table in design decision 4. Verify `reportPullRequest.test.ts` covers each row and fails on v0.5.0 for both Fixed rows.
- [x] 7.2 Verify the mark's copy to a new head keeps "The fix is in #N" and the link, and that `waitForInspection` ends as inspected on `failure`.
- [x] 7.3 Document the statuses and the branch protection effect in `apps/cli/README.md`. Verify the README's status table matches the test's rows.

## 8. The pull request workflow's edges

- [x] 8.1 Add `hasNext` from the `Link` header and `getAll` to `apps/cli/src/dependencyPullRequest/githubClient.ts`, ten pages at most, failing closed past them, with the token sent only to the same path. Keep `matching-refs` to one request that fails closed past 1,000 references. Verify tests cover the four 101-item scenarios and the 101 statuses scenario in the delta, a listing past ten pages and a `Link` header that names another host.
- [x] 8.2 Read the weekly cap per the design: empty is $150, zero and positive used as given, anything else throws the named message. Verify `selectPullRequest.test.ts` covers 0, -5, `abc` and empty, and fails on v0.5.0 for 0 and -5.
- [x] 8.3 Fix the version pattern in the decision schema. Verify a test validates `1.2.3-rc.1+build.5` and rejects `1.2.3 && x`.
- [x] 8.4 Read the dependency pull request's `base.ref` in `inspectPullRequest.ts`, check it against a branch name rule and pass it to `gh pr create --base` and the update call. Verify a test with base `release/1.x` finds `--base release/1.x` in the stub `gh` call.
- [x] 8.5 Answer `not-an-upgrade` in `packages/health-code/src/upgrades/readPullRequestTarget.ts` when the head adds a dependency from a git address that the base did not have, with a `ponytail:` comment naming the ceiling. Verify a fixture test covers it and fails on v0.5.0.
- [x] 8.6 Document the cap, paging bound and base branch in `apps/cli/README.md` and `apps/cli/src/dependencyPullRequest/AGENTS.md`. Verify `scripts/dependencyPullRequestsWorkflow.test.ts` still fails on every harmful edit it catches today.

## 9. False stops

- [x] 9.1 Recurse into `describe("literal", fn)` blocks in `packages/health-code/src/patches/reviewTestEdit.ts` per the design, and fail closed on a leaf title repeated in two blocks. Verify tests cover an edit inside one block, nested blocks, a changed block title and a repeated leaf, and that the first fails on v0.5.0.
- [x] 9.2 Add the attempt-limit stop reason constant to `attemptUpgrade.ts`, map a `deadline` error to it in the turn handler and in `evaluatePatch.ts`, and clear `attemptEnd` before the Final patch check. Verify a test with a short attempt limit reports "No verified repair within the attempt limits" in the attempt and the report, and a second test finds the Final patch check's checks get their own limit. Both fail on v0.5.0.
- [x] 9.3 Read `lastEvidence` first in `rankFiles` in `packages/health-code/src/patches/fitAgentPrompt.ts`. Verify a test ranks a file named only by the latest diagnostics first.

## 10. Flaky tests

- [x] 10.1 Run the Baseline tests a second time when the first run had a failure, with no reinstall, and exclude only failures in both runs. Verify tests cover the two Baseline scenarios in the `upgrade-inspection` delta and a suite that passes first time with one run, and that the flake test fails on v0.5.0.
- [x] 10.2 Rerun a new failure in the Final patch check once and export the Patch only after a clean second run. Verify a test covers a flake and a real failure.
- [x] 10.3 Record the tests step's duration in the evaluation output, add **Flaky test** to the domain-model skill and document the rule in `packages/health-code/GUIDE.md`. Verify the evaluation output schema test finds the field.

## 11. Test scripts behind wrappers

- [x] 11.1 Add one resolver in `packages/health-code/guest/` per the table in design decision 9 and use it in the test reporter, the project's test command and `protectTestSupport.ts`. Verify a table test in `packages/health-code/test/nodeTests.test.ts` covers every recognized and every exit-status-only form, and the changed `build; jest` and `NODE_ENV=test node --test` cases fail on v0.5.0.
- [x] 11.2 Run each workspace's test script with its own report path for the turbo and workspace forms, up to the sandbox's vCPU count at once, and merge the test inventories in workspace path order. Verify a fixture monorepo with two workspaces reports both workspaces' cases and no turbo cache hit, and that 40 workspaces finish in under half the serial time.
- [x] 11.3 Document the recognized wrappers in `packages/health-code/guest/AGENTS.md` and the GUIDE. Verify every form in the guide appears in the table test.

## 12. One owner for every limit

- [x] 12.1 Add the shared settings reader in `packages/health-code/src/` with every default and ceiling from design decision 5 held once, the `<ROLE>_` overrides and rejection past a ceiling before any sandbox. Export it from the public entry. Verify a table test checks every row's default, ceiling, zero and a value past the ceiling.
- [x] 12.2 Move `collectEvents.ts`, `inspectModels.ts`, `apps/cli/src/readEnvironmentSettings.ts`, `apps/web/src/server/createLiveSource.ts` and `scripts/evaluateUpgrade.ts` to the reader, and delete their own defaults. Verify `git grep` finds no limit literal outside the reader and its tests, and the evaluations override only the model ID and the credential.
- [x] 12.3 Size each later check from the Baseline per decision 5, give checks inside an attempt and the Final patch check the same limit, and end the attempt after a check if its own time is gone. Verify tests cover a 40 second and a 12 minute Baseline tests step and a check inside an attempt with one minute left.
- [x] 12.4 Size the Inspection from the Baseline per decision 5: the larger of its default and eight times the Baseline's total, under the ceiling, the remaining spend and the CI job's time, with a caller's own value kept. Verify tests cover the four scenarios of "Size the Inspection from the Baseline" and a repair attempt that runs past the 4 hour default after a 40 minute Baseline.
- [x] 12.5 Add `limitReached` to the check, the attempt and the Inspection in the report, and build the customer copy from its fields. Verify a test finds the limit, value, running time and setting in the detail and the stop reason, and that a reached limit is never a failure of the Upgrade.
- [x] 12.6 Add **Reached limit** to the domain-model skill and create `openspec/specs/inspection-limits/` through the archive. Verify the skill's example matches the test's copy.

## 13. Spend

- [x] 13.1 Reserve each turn from the prompt's measured byte bound in `packages/health-code/src/models/modelBudget.ts` per decision 5, with per-role input bounds and prices. Verify tests cover the site's adoption turn inside the $5 limit, a 600,000 byte prompt at $4 and $20, and a role override. The adoption turn test fails on v0.5.0.
- [x] 13.2 Write `inspection-spend.json` beside the report on every exit and after every settled model call, and count it in the weekly total. Say in `apps/cli/README.md` that the weekly cap counts actual spend, not each Inspection's cost limit. Verify a test with a thrown Inspection counts its measured spend, and the cost limit only when the file is missing. It fails on v0.5.0.
- [x] 13.3 Settle an interrupted site row at its recorded runtime usage and model settlements in `apps/web/src/server/storeInspections.ts`. Verify `storeInspections.test.ts` covers a row with events and a row without, and the first fails on v0.5.0.

## 14. Size

- [x] 14.1 Set the default sandbox to 4 vCPUs and 16 GiB in the CI command and the site, replace the 4-or-8 GiB check with the 2–16 vCPU and 4–64 GiB range, and add the settings and workflow inputs. Verify tests cover the default, a value at each end and one past each end.
- [x] 14.2 Raise the GitHub file, registry record, command output, Guest buffer and agent context bounds per decision 5. Verify a fixture with 2,000 manifests reads, and the observer test with 250 writes keeps all its findings.
- [x] 14.3 Show a package whose registry record passes its bound as too large on the menu. Verify a test with a 130 MiB record lists the package with the reason, and recorded `next`, `vite`, `playwright` and `@typescript-eslint/eslint-plugin` records stay on the menu.
- [x] 14.4 Time GitHub reads to the response headers in `packages/health-code/src/upgrades/requestGithubApi.ts`. Verify a test whose body streams for 15 seconds after the headers still reads, and one whose headers take 31 seconds fails. The first fails on v0.5.0.

## 15. The site's operations

- [x] 15.1 Handle SIGTERM and SIGINT in `apps/web/src/server/server.ts` per the design: stop admission, abort through the stop path, wait up to 25 seconds, then `stop()`. Run the server directly in `apps/web/Dockerfile`. Verify a test sends SIGTERM during a fake Inspection and finds its row settled at its measured spend.
- [x] 15.2 Log unexpected errors as one JSON line in `onError` with the fields in the `launch-operations` delta. Verify a test with a thrown error holding a repository URL finds the route and error name in the line and no URL.
- [x] 15.3 Add `secureHeaders` in hosted mode with the policy in the design and move the inline style in `apps/web/src/client/Timeline.tsx` to a class. Verify a test reads the headers on `/r/<id>`, and the development server sends no policy and keeps hot reload.
- [x] 15.4 Add the ETag cache for head and repository record reads and cache trees and blobs by SHA. Show `x-ratelimit-reset` as a UTC time in `verifyRepository.ts` and the workflow client. Verify a test counts one full request and one conditional request for two reads of the same head.
- [x] 15.5 Document the shutdown, the 2 GB plan, the 60 second grace period, the headers, the $50 daily budget and how to raise it, and the raised Doppler limits in `apps/web/HOSTING.md` and `apps/web/AGENTS.md`. Verify every setting it names is read by the settings reader.

## 16. A Patch that no longer applies

- [x] 16.1 Keep each failing command's name in `runCommand` in `apps/cli/src/openPullRequest.ts` and throw the no-longer-applies message on a `git am` failure. Verify a test with a stub `git am` that fails finds the message with the branch and commit and no sign-in advice.

## 17. Integration

- [x] 17.1 Write the old and new defaults table in `apps/cli/README.md`, with the sentence that the weekly cap counts actual spend, and point the root README to it. Verify a test compares the table with the settings reader's defaults.
- [x] 17.2 Run `bash scripts/preflight.sh`. Verify it passes.
- [x] 17.3 Run the live suites with `RUNTA_TOKEN` set: `bun run test:provider` and the CarlNotes `@tanstack/react-query` upgrade on the default settings through `bun run inspect` and the local site. Verify both finish with a Verdict. `bun run inspect` takes no upgrade argument, so it checked the six upgrades it selects.
- [x] 17.4 Set the version to 1.0.0 in every package manifest and the executable's version string. Verify `health-code --version` prints 1.0.0 from the npm CLI and the standalone executable.
- [x] 17.5 Accept Bun 1.4's test totals in the Baseline test inventory: a file that throws while loading adds one failure and an error, and a rejection at module scope or a `describe` body error adds only an error. Verify a test with Bun 1.4's recorded output fails on v0.5.0 and a total outside those bounds is still rejected.

## 18. Review findings

- [x] 18.1 Record each repository sandbox the CI command creates before the create request and retire the record once deletion is confirmed. On start, delete the runtimes of exited processes and every Health Code runtime older than 6 hours 1 minute through `reconcileSandboxes` with a name prefix. Verify a child process killed with SIGKILL after creating a runtime leaves none after the next start, and the age sweep spares a younger runtime.
- [x] 18.2 Run each workspace's tests up to the sandbox's vCPU count at once, merge them in workspace path order and keep a bounded stderr tail per workspace. Verify 40 workspaces that each sleep a second finish in under half the serial time with every case in order.
- [x] 18.3 Give each fresh upgrade menu on the site a GitHub request budget from the token's remaining requests and stop it at that budget. Verify six over-budget builds of one large repository each stay within their share and a later ordinary menu completes.
- [x] 18.4 Stop reading a Patch export at `limits.maxPatchBytes`, 16 MiB by default. On the site, check a Patch's size before encoding it, withhold one past 64 MiB and stream one past 1 MiB from a file named by its digest. Verify an oversized export gives the size reason and a streamed download matches its digest.
- [x] 18.5 Start a check inside an Agent Attempt only when the attempt has the same Baseline step's time left, and give the time and cost limits the attempt's reason with a `limitReached` record. Verify a check with 5 minutes left after a 10 minute Baseline step does not start, one with 11 minutes does, and a cost limit records `repairCost`.
- [x] 18.6 Grade evaluations against the shipped defaults read from the library. Verify the grader accepts an inspection limit the Baseline extended to its ceiling and rejects each value past a shipped default.
- [x] 18.7 Fix the remaining drift and audit findings: the workflow's cost and time inputs and its 350 minute check in the select job, reached-limit copy in the status and comment, the wait step's paging error, the early spend file, the weekly cap's remaining spend as the Inspection's limit, the comment search bound, the observer's own 5 minutes, GitHub and registry timers to the headers, the policy read back from the provider, mirror hostnames rejected, the redactor's one-word names and bare `Basic` values, compact registry records, one shared Guest failure reason set, quoted loaders kept unread, the observer's dedupe bound, the site's read cache, crash settlement, the orphan sweep for finished Inspections, reservations reported as they are made, withheld failing test names, the release script's rejections and the stage job's tarball check. Verify each has a test that fails without its fix.
- [x] 18.8 Split the long files that ship step 6 measured: `style.css`, `reportPullRequest.test.ts`, `executeInspection.ts`, `storeInspections.ts`, `createSandboxProvider.ts`, `collectEvents.ts`, `checkProject.ts`, `createSite.test.ts` and `replayPatch.ts`. Verify preflight passes.

## Workflow follow-up

- Run `/ship` and complete its review.
- Archive the change with the OpenSpec CLI, then commit the implementation and the archive together on `main` with approval.
- Push to `origin/main` and push the `v1.0.0` tag, each with separate approval.
- Before the hosted check, the maintainer moves the site to the 2 GB plan, sets the 60 second grace period and updates the Doppler limits. Then run the CarlNotes upgrade on the hosted site and confirm it finishes on the defaults.
- Confirm the release workflow's `pack` and `stage` jobs on the tag, and approve the staged version on npmjs.com.
