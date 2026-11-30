# Repository checks

Run these commands from the repository root. The root package manifest names the commands and DEVELOPMENT.md documents their use.

| Entry point | Scope |
| --- | --- |
| `evaluate.ts`, `evaluateUpgrade.ts` | Development runners for the cases in `../evals/`. Record one Baseline or score case inputs with the public library. |
| `inspect.ts` | Developer CLI for `bun run inspect <repo-url> [--fake]`. Uses the library’s public entry, renders progress, and saves JSON to the root logs directory. Fake mode reads `packages/health-code/test/fixtures/recorded/npm/sandbox.json`. |
| `check-comment-groups.sh` | Check tracked TypeScript, JavaScript and shell files with `--tracked`, one path as an argument, or a Claude Code edit event on stdin. The project hook lives in `../.claude/settings.json`. |
| `preflight.sh` | Runs the offline checks in order. CI, /ship, and `bun run check` invoke this file. |
| `check-packed-library.sh` | Packs the release through its prepack hook and checks Node, Bun, and declaration consumers. |
| `check-structure.sh` | Checks tracked and untracked package manifests with Git, and that library source reads package files only through `readPackageFile.ts`. |
| `releaseWorkflow.test.ts` | Parses `../.github/workflows/release.yml` and checks which jobs can write to the repository and see `NPM_TOKEN`. Fails when a job that checks out or builds the repository holds the token or `id-token: write`, when the token job checks out code, runs a repository script or installs without `--ignore-scripts`, and when the stage job skips its tarball check. Runs `release-packages.sh` to check it rejects a publishing credential and a pack without executable digests. |
| `libraryBuild.test.ts` | Checks that every root and site command that runs the library from `packages/health-code/dist/` builds it first. |
| `installExecutable.test.ts` | Runs `../action/install-executable.sh` against `fixtures/stub-gh.sh` and a stub release, from an action's path and from a workflow's own checkout. |
| `dependencyPullRequestsWorkflow.test.ts` | Parses `../.github/workflows/dependency-pull-requests.yml`, `../.github/workflows/health-code.yml` and `../action/wait/action.yml`. Fails on a checkout of anything but the default branch or the workflow's own commit, an expression in a run step, a secret or write permission outside the `inspect` job, an action not referenced by commit SHA and a caller that differs from the CI guide's. Each rule also runs against a broken copy. Checks that each limit input reaches the command under its setting and that the `select` job reads every limit. |
| `checkPackageBoundaries.ts` | Discovers app and package workspaces. Checks literal imports, declarations, and project references. |
| `checkDeclaredVersions.ts` | Compares the package manager with the Bun version file. Verifies each patched dependency exists at the specified version in the lockfile. |
| `checkDependencyAdvisories.ts` | Validates Bun's registry response and the reviewed advisory exceptions. Runs in its own CI job. |

`readImports.ts` uses Oxc to read literal imports, re-exports, type imports, and require calls. `readWorkspace.ts` uses get-tsconfig to read JSONC, follow `extends`, and resolve inherited path mappings. Project references belong to the workspace that declares them.

Keep check tests beside their entry points. Use temporary workspaces or saved inputs for negative cases. `tsconfig.json` enables Bun types for these scripts. The root typecheck and test commands build the public library first so CLI imports resolve on a fresh checkout.

`evaluate.ts` dispatches cases. `evaluateUpgrade.ts` grades the confirmed regression and final patch. `scoreBudget.ts` compares observed usage and reservations with the public defaults. `evaluateBaseline.ts` writes a complete Baseline atomically in record mode and compares reviewed measurements in score mode. `check-packed-library.sh` compiles both public return types and replays both event versions under Node and Bun.

The development log displays Model Request Sandbox startup details. The cost grader uses both independently rounded runtime quotes when an Inspection Report contains runtime usage.

`release-packages.sh --dry-run` builds and inspects the release tarballs. `--pack` runs in the tag workflow's `pack` job with no secret. It verifies registry integrity and signed provenance for an already public version. It hands any missing version's tarball to the `stage` job, which stages it without running this script. The verification job checks both public releases after maintainer approval. `inspectHosted.ts` runs the four hosted browser cases and checks Runta inventory through its read API.
