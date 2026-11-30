---
name: domain-model
description: Names Health Code entities when writing or reviewing types, files, events, tools, specs, prompts, and customer copy.
---

# Health Code domain model

An **Inspection** targets a **Repository** at one inspected commit. An **Ecosystem Adapter** supplies the language-specific commands, and a **Sandbox Provider** supplies the environment. The **Baseline** establishes which tests already fail. For each **Upgrade**, the **Install Check** observes installation and the **Upgrade Check** compares the changed dependency against the Baseline. Each check yields a **Check Result**. An **Agent Attempt** can repair a broken Upgrade or adopt a **Code Feature Match** and produce a tested **Patch**. The **Inspection Report** records the per-upgrade **Verdict**, evidence, patches, and timeline of **Inspection Events**, highlighting each **Sandbox Event**.

| Entity | What it is | Notes |
| --- | --- | --- |
| Repository | A public GitHub repository an Inspection targets. | Resolve one commit for each Inspection. |
| Inspection | One end-to-end check of a Repository at an inspected commit. | Produces one Inspection Report. |
| Baseline | The install, typecheck, and tests on the Repository before any change. | Exclude tests that fail here when attributing failures to an Upgrade. |
| Upgrade | Moving one dependency from its current version to a newer one. | Identify the dependency and both versions. |
| Upgrade menu | The targets offered for direct dependencies at a Repository commit, chosen from their eligible dependency versions. | Use upgrade menu in copy and upgradeMenuId when a caller opens, pages or selects from a saved upgrade menu. |
| Upgrade menu request budget | The share of the site token's GitHub requests that one fresh upgrade menu build can send, as `maxGithubRequests`. | A quarter of the requests left above the floor, less what admitted builds can still send, and at most 1,010. A build whose budget is under 25 waits. A build that reaches its budget stops with a message that names it. |
| Locked dependencies | The locked version of each direct dependency per workspace at a Repository commit, with the dependencies skipped for an unsupported or unresolved source. | The Guest reads them from the checkout and the upgrade menu reads them from GitHub, through one implementation. Name the type `LockedDependencies`. |
| Linked dependency | A declared dependency upgraded in the same Patch because the packages must move together. | Check it with its Upgrade and list it under **Dependency changes**. |
| Minimum release age | The repository’s package manager setting for how old a release must be before install. | Offer only releases old enough to install. |
| Named version | One dependency version a caller names to test, which the upgrade menu may not list. | Check it against the rule for an eligible dependency version. Use named version in code and copy. |
| Eligible dependency version | A dependency version the target rule accepts: published, stable, not deprecated, newer than the highest locked version and old enough for the minimum release age. | Patch releases qualify, so the eligible dependency versions include more than the upgrade menu's targets. List them under `eligibleDependencyVersions` when a named version is rejected. Customer copy may say eligible versions beside the dependency's name. |
| Unreadable repository | A Repository whose committed files the upgrade menu cannot read through GitHub: a binary lockfile, a truncated tree, a symbolic link or a file past a limit. | Return the reason under `unreadable` and offer the sandbox listing. |
| Sandbox listing | The eligible upgrades a sandbox lists from a checkout, with `mode: "listUpgrades"`. | Use it for an unreadable repository. It returns an Inspection Report with no Upgrade tested. |
| Declared package manager version | The exact package manager version a Repository's committed files declare, in `packageManager`, `devEngines.packageManager`, `engines` or Bun's `.bun-version`. | A range declares no version. Install a declared version inside the supported range before any Repository file runs. Name the value with its source `DeclaredPackageManager`. |
| Bundled package manager version | The package manager version the sandbox ships and runs when the Repository declares none or its declared version cannot be installed. | Record `packageManager.source` as `declared` or `bundled` in the Inspection Report, with `declared` and `fallbackReason`. |
| Dependency pull request | A pull request from a branch of the Repository that changes only package manifests, lockfiles and the package manager's own files. Renovate and Dependabot open most of them. | Decide it from the head repository and the changed files. The author and the branch name grant no trust. |
| Pull request target | The single Upgrade a Dependency pull request holds, read from the locked dependencies at its base commit and its head. | The base commit is the merge base with the base branch. Name the type `PullRequestTarget`. A pull request with no single Upgrade has a reason from a fixed list. |
| Package family | Direct dependencies one Dependency pull request moves together that share one npm scope or all reach the same version. | One member is the Pull request target and the others are listed as moved with it. |
| Start path | What started an Inspection for a Dependency pull request: Major, Red, Asked or By hand. | Major is a major upgrade or a minor below 1.0 when the pull request opens. Red is a failed check that is green on the base commit. Asked is the label from a person with write access. By hand is the form. |
| Inspection record | The record that a dependency and version was inspected in a Repository, kept in the Repository itself under `refs/health-code/inspections/`. Creating it claims the version for one inspection, and the finished inspection adds its outcome for later heads of the same pull request. | The Major and Red paths start nothing when it exists. Use inspection record in copy, `InspectionRecord` in code and `InspectionOutcome` for its result. |
| Repair pull request | The pull request Health Code opens with a tested Patch, on `health-code/<base>/<dependency>-<version>`, against the dependency pull request's base branch. | An open one on the old `health-code/<dependency>-<version>` head with the same base is updated in place. |
| Weekly cost cap | The model and sandbox cost at which the dependency pull request workflow stops starting Inspections for the week, set by `weekly-cap-usd`. | Count each Inspection's measured spend, or its cost limit when it wrote no spend file. Zero starts nothing and a negative value fails the workflow. The default is $150. |
| Daily cost budget | The site's model and sandbox spend for one UTC day, set by `HEALTH_CODE_DAILY_COST_USD`. | Admit an Inspection only when its reservation fits what is left. The default is $50 and the maintainer raises it. |
| Release feature | A change described in a dependency’s release notes. | Use “What’s new” in the upgrade menu. Cite the release. A Code Feature Match also identifies where the change applies in the Repository. |
| Install Check | Installation of an Upgrade with the network locked to package registries. | Record attempted connections and files written outside the project. |
| Installation Finding | One observed connection attempt or filesystem change attributed to an Install Check. | Record its source and coverage. |
| Upgrade Check | Bumping, installing, typechecking, and testing one Upgrade. | Count a new failure only if it fails again on a rerun. |
| Check Result | The result of a check. | Passed, failed with the failing tests, or untested with the reason. |
| Test file error | A test runner error attributed to a file outside a named test case, such as a module-load or setup error. | Show **Test file errors** and record each file and reason under `testFileErrors`. Failed and skipped cases keep their own counts. |
| Flaky test | A test case, or a test file error, that fails in exactly one of two runs of the same suite on the same tree. | The Baseline runs its whole suite a second time when the first run has a failure and excludes only failures in both runs. Record a flaky test under `unconfirmedTests`, or under `unconfirmedCases` when the Final patch check reruns it. |
| Resolved test command | The runner command the Guest resolves behind a Repository's test script, through environment prefixes, launchers, chains, a pipe into `tee` and named scripts. | Name the type `ResolvedTestCommand`. `resolveTestCommand` returns it. The Guest reads a script it cannot resolve by its exit status only. |
| Workspace test runs | A test runner per workspace: each workspace's own test script, run when the test script is a workspace form such as `turbo run test` or `pnpm -r test`. | Run as many at once as the test capture holds reports at the Workspace report limit, 64 MiB by default, and at most the sandbox's vCPU count, each with its own report. Merge the reports in workspace path order into one test inventory. Turbo and its cache never run. |
| Code Feature Match | A new feature in an Upgrade's release notes matched to code it could replace in the Repository. | Cite the release notes and the code. Use CodeFeatureMatch in the library and “Where this fits in your code” in the report. |
| Agent Attempt | One execution of a coding agent inside the sandbox to fix a broken Upgrade or adopt a Code Feature Match. | Bound the attempt by time and cost. |
| Patch | A git format-patch file of tested commits, tied to the commit it was tested on. | Apply the upgrade patch first. The feature patch applies on top of it. |
| Unpublished Patch | A tested Patch the report names without offering a download: one past the Patch size limit, or one that requires such a Patch. | Show the reason on its upgrade card under **Why no tested patch is available**. Use unpublished in identifiers, as in `toUnpublishedPatchIds`. Write that the report leaves the Patch unpublished. |
| Verdict | The final result for one Upgrade. | Passes as is, Fixed, Fixed with test changes, Can't fix, or Untested. |
| Inspection Report | The result of the Inspection. | Include the Baseline, per-upgrade findings, Verdicts, Patches, and event timeline. |
| Inspection Event | A typed event emitted as an Inspection progresses. | Step started, step finished, detail, inspection finished, or inspection failed. |
| Sandbox Event | An Inspection Event recording an action by the sandbox's controls. | Sandbox created, network locked, connection blocked, agent started with its key kept out of the sandbox, or sandbox deleted. Highlight these events and list them above the live log and timeline. |
| Provisioning allowlist | The hosts a repository sandbox may reach while trusted setup runs: the image's apt mirrors, `registry.npmjs.org` and `github.com`. | The sandbox starts with no network. Setup reads the mirrors from the image's apt sources before any repository file exists, then the network locks to the package registries. Name the code `toProvisioningHosts`. |
| Model Request Sandbox | An isolated provider runtime that sends release-summary and Code Feature Match requests through a verified stored credential. | One per Inspection on first use. It contains no Repository checkout. Its verified startup is a Sandbox Event. |
| Runtime ownership records | The records the CLI writes for each runtime it starts: the repository sandbox and each Model Request Sandbox. | Write a record before the create request and remove it once deletion is confirmed. On start the CLI deletes the runtimes of exited processes. The records live in `~/.health-code/relay-owners/`. `recordOwnedRuntimes` keeps them for the repository sandbox. |
| Sandbox Provider | The interface checks use to create a sandbox, execute commands in it, and destroy it. | Runta is the shipped provider. Unit tests use a fake. |
| Ecosystem Adapter | Language support behind one interface to detect the package manager, install, bump a dependency, typecheck, test, and list upgrades. | The Node adapter covers JavaScript and TypeScript. |
| Guest | The code that runs inside the sandbox beside the Repository checkout. | The Ecosystem Adapter commands, installation observer, agent request and patch tools in `guest/`. The host controls them through the Sandbox Provider. |
| Guest failure reason | One of the fixed reasons a Guest project command throws, which hold no repository text. | List them in `guestFailureReasons`. A failed command's output reaches the report only as a log detail under the license rule. |
| Standalone executable | The `health-code` CI command compiled with Bun's runtime into one file per platform, released beside the npm package. | Use executable in customer copy. It is a second build of the same CLI source with the same package files, never a second implementation. Name a file `health-code-<version>-<platform>`. |

## Inspection Report labels

Use **Inspection Report** in product copy. In API docs, call the model-enabled result the **version 2 Inspection Report** (`InspectionReportV2`). **Repair** and **Feature adoption** are the two Agent Attempt roles. Their API IDs are `repair` and `featureAdoption`. **Turn limit** (`maxTurns`) bounds how many turns an attempt can take. A **check limit** (`limits.timeouts.<stage>`) bounds one install, typecheck or tests check. A check that reaches it is a **check timeout** (`CheckTimeoutError`) and is untested. The **inspection limit** (`maxDurationMs`) bounds the whole Inspection, and only it stops one. A **Reached limit** (`limitReached`) records the limit that ended a check, an Agent Attempt, an upgrade menu or the Inspection: its name, its value, how long the step ran and the setting and option that raise it. A reached turn limit is named `repairTurns` or `adoptionTurns` and keeps its turn count in `valueCount`. Build its copy from those fields, as in "The tests ran 1 second and reached their 1-second limit. Raise HEALTH_CODE_TESTS_MINUTES or limits.timeouts.tests to give them more." A reached check limit or Inspection limit leaves the Upgrade untested, never failed. A reached repair limit ends the Agent Attempt, and the Upgrade is Can't fix once the attempt has tried a repair.

Every limit a caller can set has a **limit ceiling** (`limitSettings.<name>.ceiling`). A value past it fails before any sandbox exists. A **Baseline-sized limit** grows from the Baseline's measured time. Each later install, typecheck or tests check gets five times the same Baseline step, never below its **Baseline-sized floor** (`builtInLimits.baselineSizedFloorMs`) and never past its limit ceiling. The inspection limit becomes the larger of its default and eight times the Baseline, under its limit ceiling. A caller who sets the inspection limit keeps that value. **Built-in limits** (`builtInLimits`) are the bounds with no setting, such as an agent turn's reply tokens and a host model call's time. The **Patch size limit** (`maxPatchBytes`) bounds one Patch. A Patch past it is an Unpublished Patch. The **Workspace report limit** (`maxWorkspaceReportBytes`) bounds the report of one Workspace test run. A report past it stops the tests with a reason that names the limit. The **cleanup reserve** (`toCleanupReserve`) keeps up to one minute of teardown time for each runtime. The **CI abort margin** (`abortMarginMs`) stops a CI Inspection 20 minutes before its job's time limit. The **stale runtime sweep** deletes every Health Code runtime older than the inspection limit ceiling plus the cleanup reserve when the CLI starts. Name its age `staleRuntimeAgeMs`.

Use **Direct replacement** or **Inferred replacement** for a Code Feature Match. Identify the **Source location**, **Affected call sites** and **Adoption outcome**. Reserve **Verdict** for the Upgrade.

The **Final patch check** produces **Patch verification**. Label the artifact **Download patch** and identify **Applies to commit**, **Tested commit** and **Required upgrade patch**. Report **Dependency changes**, **Installed size change** and **Why no tested patch is available** when recorded.

Use `usageAsOf` for the timestamp through which the Inspection Report measures runtime usage. An unconfirmed deletion can accrue additional cost after that time.

Separate **Model cost** from **Reserved upper bound** and label measured reply tokens **Output tokens**.

Use **Prompt versions** (`promptVersions`) in a saved Inspection Report. Each prompt reference identifies the effective template by name, version and SHA-256. Keep dispatched model prompts separate from generated Patch instructions.

In the daily admin view, **share rate** is the fraction of completed Inspection Reports viewed by someone other than their creator. **Viewer to runner** is the fraction of those viewers who start their own Inspection within seven days of their first qualifying view.

## Rejected terms

| Avoid | Use |
| --- | --- |
| “Safe” for an Upgrade | “Passed inspection” plus the evidence, such as which tests passed at the inspected commit. |
| “Run” outside infrastructure code | Inspection for the end-to-end check. Reserve run for infrastructure such as a process or CI job. |
| Runta in a code identifier outside its provider | Sandbox Provider or Sandbox Event, according to what the identifier represents. Customer copy may name Runta. |
| Plugin or plug-in for language support | Ecosystem Adapter. |
| Chosen version | Named version. |
| Refuse or refusal for a version or a request | Reject or rejection. |
| Hostile input | Untrusted input. |
| Pin, pinned or pinning | Declared package manager version for a package manager. Inspected commit, or resolve and keep one commit, for a Repository. Workspace versions for locked versions. List first for Sandbox Events. |
| Dependency inventory | Locked dependencies. Keep inventory for the Baseline test inventory and a Sandbox Provider's runtime inventory. |
| Accepted version | Eligible dependency version. |
| Bundled version | Bundled package manager version. |
| Unreadable project | Unreadable repository. |
| A bare `version` in an identifier that could be a dependency's or a package manager's | Name the owner: `eligibleDependencyVersions`, `bundledPackageManagerVersion`, `declaredPackageManagerVersion`. |
| Weekly cap | Weekly cost cap, beside its setting: weekly cost cap (`weekly-cap-usd`). |
| Daily budget | Daily cost budget, beside its setting: daily cost budget (`HEALTH_CODE_DAILY_COST_USD`). |
| Test command for the runner the Guest resolves | Resolved test command. |
| Withheld Patch, or withhold a Patch | Unpublished Patch. Write that the report leaves a Patch unpublished or doesn't publish it. |
| Runtime journal | Runtime ownership records. |
| A bare ceiling for a limit's highest value | Limit ceiling. |
| Sized limit | Baseline-sized limit, and Baseline-sized floor for its lowest value. |
| Fixed limits | Built-in limits. |
| Cleanup allowance | Cleanup reserve. |
| Abort margin | CI abort margin. |
| Age sweep | Stale runtime sweep. |
| GitHub request budget | Upgrade menu request budget. |
| Health Code's pull request | Repair pull request. |

Keep branding in customer copy. In code, comments, and specs, name what the thing does.
