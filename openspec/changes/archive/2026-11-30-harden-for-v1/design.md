# Design

Ten decisions, each marked **Decision** with the choice first, were approved on 2026-11-29 with two changes: a $50 site daily budget and an Inspection time sized from the Baseline. Task 4.4 answered the one open fact: Runta's allowlist rejects plain-HTTP apt, so provisioning fetches the image's mirrors over HTTPS.

## Context

See proposal.md for the motivation. Every item was checked against main at v0.5.0 (`a3f6cf0`) on 2026-11-29. All fourteen hold. Seven go further than the review said:

| Item | What main shows beyond the review |
| --- | --- |
| 2. NPM_TOKEN | The `stage` job also holds `id-token: write`, so build code in it can request an OIDC token today, token or not. |
| 4. Redactor | `hasSecret` withholds any Patch whose mailbox holds `"jsonwebtoken": "^9.0.2"`, so every bump of `jsonwebtoken` or `@octokit/auth-token` loses its Patch. No test covers the redactor. |
| 5. License gate | The same tail also reaches the upgrade menu's issue line and the troubleshooting prompt. A JSON syntax error in `package.json` quotes the file. |
| 6. Status | A commit status has no neutral state: only `error`, `failure`, `pending` and `success`. |
| 8b. Stop reason | The Final patch check runs before `attemptEnd` is cleared, so it inherits whatever time the attempt has left. |
| 11. Journal | A GitHub-hosted runner is a fresh VM per job, so journaling the repository sandbox alone never reclaims anything there. Runta has no lifetime setting. |
| 14. Sizes | The 4-or-8 GiB rule is Health Code's own check, not Runta's, and the CI command cannot ask for 8 GiB. The abbreviated registry document is already requested. The newest diagnostics already reach the prompt-file ranker, which ignores them. |

Three review claims are wrong in detail:
- The observer has no ten second limit. It gets what is left of its command's deadline.
- In CI, a thrown Inspection counts $15 even when its cost was measured.
- The site's adoption probe is sent and paid before its turn is rejected.

What the platforms allow, read on 2026-11-29:

| Topic | Fact |
| --- | --- |
| npm trusted publishing | npm 11.5.1 and Node 22.14 or later, `id-token: write`, and the top-level workflow's filename. Provenance is automatic. A tarball packed in another job can be published. Tokens keep working beside a trusted publisher. npm/cli#9969, open and Priority 1, rejects the OIDC exchange for repositories created after 2026-07-15, which includes this one. `DEVELOPMENT.md:64` already records it. |
| Runta create | Accepts `egressPolicy` and `ingressSpecs`. Has no lifetime, TTL or expiry. `vcpus` and `memoryMib` are free numbers; trial accounts share 32 vCPUs and 64 GiB. $0.0504 per vCPU-hour, $0.0162 per GiB-hour, disk extra. Exec output is buffered, not streamed. |
| GitHub | 60 requests an hour without a token, 5,000 with one, 1,000 per repository for `GITHUB_TOKEN`. A 304 answer to an authenticated conditional request is free. `git/matching-refs` returns every reference in one answer and cannot be paged. A run's `pull_requests` array is empty for forks. |
| Northflank | SIGTERM, then SIGKILL after the grace period: 30 seconds by default, 15 to 1,800 allowed. The `/data` volume limits the service to one instance. The site runs on 0.2 vCPU and 512 MB. |
| `claude-opus-5-5` | 1,000,000 token context, 128,000 output, $4 and $20 per million tokens. The repository's fallback prices are $10 and $50. |

## Goals / Non-Goals

**Goals:**

- No secret reaches a process that runs repository code or a model-written patch.
- Every limit is sized so a large real project finishes, stays a setting, and names itself when reached.
- Every fix has a test that fails on v0.5.0.

**Non-Goals:**

- Trusted publishing while npm/cli#9969 is open.
- A Runta lifetime setting. It is a request to Runta, listed under Open Questions.
- Splitting a turbo pipeline's non-test tasks. Only the test task is read through.
- Rerunning only the failed test cases. Each rerun is the whole suite.

## Decisions

### 1. npm: a split job that keeps the token out of every build

**Decision.** Pack in one job with no secret and no OIDC permission. Stage from a second job that checks out nothing and keeps `NPM_TOKEN`. Revisit trusted publishing when npm/cli#9969 closes.

Trusted publishing would not remove the split. The OIDC grant is itself a publishing credential, so the job that holds `id-token: write` must still run no repository code. With the bug open, OIDC staging fails for this repository, so the token stays.

| Job | Needs | Permissions | Secret | Runs |
| --- | --- | --- | --- | --- |
| `verify` | – | `contents: read` | none | preflight, as today |
| `build-executable` | verify | `contents: read` | none | as today |
| `publish-executables` | build-executable | as today | `GH_TOKEN` | as today |
| `pack` (new) | publish-executables | `contents: read` | none | checkout, setup-bun, `release-packages.sh --pack`, upload `npm-package` (the `.tgz` and `health-code.json`) |
| `stage` | pack | `contents: read`, `id-token: write` | `NPM_TOKEN` in one step | download `npm-package`, setup-node, `npm i -g --ignore-scripts npm@11.20.0`, `npm stage publish <tgz> --ignore-scripts`. No checkout, no Bun, no repository script |
| `verify-public` | as today | as today | as today | as today |

The checks that need no token move to `pack`: the version against the tag, the digests and whether the version is already published. `pack` ends with a check that no process in the job holds the token: `! grep -qsaz '^NPM_TOKEN=' /proc/[0-9]*/environ`. `releaseWorkflow.test.ts` gains three rules: the setup-bun job holds no token and no `id-token`, the job that holds `NPM_TOKEN` runs no `bun`, `bash scripts` or checkout, and every install in it passes `--ignore-scripts`.

### 2. The provisioning allowlist, read from the image

**Decision.** Create the runtime closed, read the mirrors from the image's apt sources with the first command, then open only those mirrors, `registry.npmjs.org` and `github.com` until the lock.

The sequence:

1. Create with `ingressSpecs: []` and `egressPolicy: { mode: allowlist, allowedHosts: [] }`, then read the policy back.
2. Run `cat /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources 2>/dev/null`. No repository file exists yet, so this is image data. Take the host of each `deb` or `deb-src` URI and each `URIs:` value. Require at least one, check each against a hostname grammar and allow at most eight.
3. Set and read back `[...mirrors, "registry.npmjs.org", "github.com"]` through an internal call. `validateRegistryHosts` keeps guarding the public `setNetworkPolicy`.
4. Provision, check out and lock to the registries exactly as today.

Both apt calls get `-o Acquire::Retries=3`. The three curl lines get `--retry 3 --retry-connrefused`.

A fixed list in the code would break the day Runta changes its image. Reading the sources costs one command and keeps the list exact.

**Plain HTTP, answered by task 4.4.** The allowlist does not admit plain-HTTP apt. On 2026-11-29 a CarlNotes Inspection under the new policy failed its checkout step: the gateway answered every `http://archive.ubuntu.com` index with `403 Forbidden`. The image's sources name `http://archive.ubuntu.com` for noble, noble-updates and noble-security, plus `https://download.docker.com` and `https://dl.google.com`. The image already holds `ca-certificates` and curl. Provisioning therefore rewrites `http://` to `https://` in the image's source files before `apt-get update`. A live sandbox with that rewrite updated and installed `bubblewrap` under the allowlist. The same run showed the lock holding: hosts outside the allowlist failed the TLS handshake. The next CarlNotes Inspection provisioned under the allowlist in 124 seconds, against 56 seconds on the open network. With the 28 second create and the 3 second lock, setup used 155 of its 300 seconds.

### 3. Redactor rules: one shape each, never inside an identifier

**Decision.** Replace the five broad rules with one rule per credential shape plus labelled values. Drop the prefix-only rules that caused the false positives. Keep `Basic` only for a value of 16 or more characters that holds a digit, and match `Bearer` in any case.

| Shape | Rule |
| --- | --- |
| URL user info | today's rule |
| Authorization header | `\b((?:Proxy-)?Authorization["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Token)\s+)?[A-Za-z0-9._~+/-]{8,}=*`, case-insensitive |
| Bearer value | `\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*`, case-insensitive |
| Basic value | `\bBasic\s+(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{16,}={0,2}` |
| GitHub | `\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b` |
| Model keys | `\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}` |
| Stripe | `\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b` |
| npm | `\bnpm_[A-Za-z0-9]{36}\b` |
| Runta | `\brt_(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{24,}`. Task 5.1 measured a real token without printing it: 44 characters, uppercase letters, digits and underscores |
| AWS access key ID | `\b(?:AKIA|ASIA)[A-Z0-9]{16}\b` |
| JWT | `\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}` |
| PEM private key | `-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)` |
| Slack | `\bxox[abposr]-[A-Za-z0-9-]{10,}` |

Labelled values use the label prefix `(?<![\w/@.-])(?:[A-Za-z0-9]+[_-])*`, which never matches inside a longer identifier, a path or a scoped name:
- `password`, `passwd`, `secret` and `api[_-]?key` mask any quoted value, or an unquoted value of four or more characters that is not a type word such as `string`, `number`, `boolean` or `null`. Numbers count.
- `token` masks a quoted value that is not a version range, and an unquoted single word of letters, digits, `_` or `-`, however short. It keeps a version range, a type word, a code expression with no digit such as `options.token` or `$NPM_TOKEN`, and a lowercase word that starts a sentence after a colon, as in `token: is not defined`.
- The replacement keeps the quotes, so JSON stays valid.

The key rule in `redactSecretsIn` blanks a value when the key is identifier-shaped (no `/` or `@`) and its last word is in the list. Only a token key keeps a value that looks like a version. A password, secret or API key value is blanked whatever it holds, numbers included. One list of label words builds both the text patterns and the key rule.

How this avoids a false positive without missing a real key: every credential shape has a fixed prefix and a minimum length and charset, so ordinary words cannot match. Labelled values need both the label and a value-like shape. The trade-off runs the other way for tokens: `token: hunter` is masked, so a Patch whose code holds `token: someVariable` is withheld as holding a credential.

`hasSecret` keeps its meaning, "redaction would change this text", so it now fires only on a credential shape. The table test lists every probe string the transcript names and the new shapes. The transcript says sixteen and names fifteen, so the table adds `/tmp/npm_payload_for_later` and `password?: string` from the probe.

### 4. The status when the fix lives elsewhere: `failure` with the link

**Decision.** Keep the commit status. Map Fixed and Fixed with test changes to `failure` with "Verdict: Fixed. The fix is in #N" and `target_url` set to Health Code's pull request. The wait step does not change.

A commit status cannot be neutral. The alternative is a check run with conclusion `neutral`. It needs `checks: write` in the inspect job, a second poll in the wait step and a new way to copy the mark's result to a rebased head. It also passes branch protection, so a repository that requires `health-code` could merge the dependency pull request's broken branch without the fix.

`failure` says the truth about that branch: Fixed means the upgrade alone failed a check. The wait step already treats `success` and `failure` as inspected, so it ends on either. `#N` sits in the description, so the mark's copy to a new head keeps it.

| Verdict | Today | After |
| --- | --- | --- |
| Passes as is | `success` | unchanged |
| Fixed, Fixed with test changes | `success`, links to the run | `failure`, "Verdict: Fixed. The fix is in #N", links to #N |
| Same, with no pull request opened | `success` | `failure`, "Verdict: Fixed. No pull request holds the fix", links to the run |
| Can't fix | `failure` | unchanged |
| Untested, unfinished, rejected, cap | `error` | unchanged |

**Breaking for one kind of caller:** a repository that requires `health-code` to pass can no longer merge a dependency pull request whose Verdict is Fixed. That is the point of the item. The CI guide says so.

### 5. Every default, measured against CarlNotes

**Decision.** The values below. CarlNotes figures come from the local site's saved Inspections on 2026-11-23, 2026-11-24 and 2026-11-28. Every row stays a setting under its ceiling, and a value past the ceiling fails before any sandbox exists.

**How a check is sized.** The Baseline's steps use the defaults in the table. Each later install, typecheck or test step gets the larger of its floor and five times the same Baseline step's measured time, up to that step's ceiling. A check inside an Agent Attempt or the Final patch check gets the same limit and is not clipped to the attempt's remaining time. The attempt ends after the check if its own time is gone. The Final patch check gets its own limit outside the attempt: twice one run, where a run is the sized install, its 5 minute observer, the sized typecheck and one sized test run. That holds the first run and a full rerun, 100 minutes at the floors. A rerun after a new failure moves the end so at least one whole run is left from its start, inside the Inspection's own limit.

**How the Inspection is sized.** When the Baseline ends, the inspection limit becomes the larger of its default and eight times the Baseline's measured total: install, typecheck and every test run. It never passes the Inspection ceiling, what the remaining spend can pay for, or in CI the job's time less the 20 minute abort margin. The limit only grows, so a fast Baseline keeps the default. A caller who sets the Inspection time gets that value unscaled. A lower setting is a choice to spend less. The cleanup allowance and the age sweep use the ceiling, so neither moves. CarlNotes' Baseline takes 185 to 210 seconds, so it keeps 4 hours. A 45 minute Baseline gets the 6 hour ceiling, or 250 minutes inside the CI job's default 270.

**Time**

| Limit | Today | CarlNotes | New | Ceiling | Setting |
| --- | --- | --- | --- | --- | --- |
| Setup limit (probe, create, provision, checkout, lock) | 5 min | 72 s (create 19 s, checkout 51 s, lock 2 s) | 20 min | 60 min | `limits.timeouts.setup` |
| Each provisioning download | 75 s, no retry | – | 5 min, 3 retries | setup limit | inside setup |
| Declared package manager metadata, archive | 45 s, 120 s | – | 2 min, 5 min, 3 retries | setup limit | inside setup |
| Detection, shared | 60 s | 7 s (detect, target, usage) | 10 min | 30 min | `limits.timeouts.detect` |
| Guest version and config reads | 10 s each | under 2 s | 60 s each | detection limit | inside detection |
| Registry stage | 180 s | – | 10 min | 30 min | `limits.timeouts.registry` |
| Baseline install | 10 min | 61–74 s | 45 min | 3 h | `limits.timeouts.install`, `HEALTH_CODE_INSTALL_MINUTES` |
| Baseline typecheck | 2 min | 27–30 s | 30 min | 3 h | `limits.timeouts.typecheck`, `HEALTH_CODE_TYPECHECK_MINUTES` |
| Baseline tests, each run | 10 min | 97–106 s | 60 min | 3 h | `limits.timeouts.tests`, `HEALTH_CODE_TESTS_MINUTES` |
| Later install | 10 min | – | max(15 min, 5 × Baseline) | install ceiling | sized |
| Later typecheck | 2 min | – | max(10 min, 5 × Baseline) | typecheck ceiling | sized |
| Later tests, each run | 10 min | – | max(20 min, 5 × Baseline) | tests ceiling | sized |
| Observer, after its command | the command's leftover | – | its own 5 min | 15 min | inside the Inspection |
| Final patch check | min(5 min, attempt left) | about 4 min of checks | 2 × (sized install + 5 min observer + sized typecheck + sized test run) | sum of ceilings | sized |
| Repair attempt | 20 min | – | 90 min | 4 h | `limits.agent.repair.maxDurationMs`, `HEALTH_CODE_REPAIR_MINUTES` |
| Adoption attempt | 10 min | – | 45 min | 2 h | `limits.agent.featureAdoption.maxDurationMs`, `HEALTH_CODE_ADOPTION_MINUTES` |
| Inspection with models | 60 min | 21.6–25.9 min for one or two upgrades; Baseline about 5 min | the larger of 4 h and 8 × the Baseline | 6 h | `limits.maxDurationMs`, `HEALTH_CODE_MAX_MINUTES` |
| Inspection without models | 30 min | – | the larger of 2 h and 8 × the Baseline | 6 h | same |
| Site Inspection | 30 min | same | the larger of 2 h and 8 × the Baseline | 4 h | `HEALTH_CODE_MAX_DURATION_MS` |
| CI inspect job | 75 min | – | 270 min | 350 min (hosted runners stop at 360) | `timeout-minutes` |
| Abort inside the job | job − 10 min | – | job − 20 min | – | derived |
| Wait step | 75 min in the action, 60 in the command | – | 270 min in both | 350 min | `timeout-minutes`, `HEALTH_CODE_WAIT_MINUTES` |
| Host model call (summary, match) | 120 s | – | 5 min | 15 min | constant under the Inspection |
| Agent turn transport (connect, call, process) | 8 s, 110 s, 115 s | – | 30 s, 10 min, 10.5 min | 20 min | constant under the attempt |
| Credential session open | 120 s | – | 5 min | attempt | constant |
| GitHub request | 10 s, body included | a 16 MiB lockfile needs 1.7 MB/s | 30 s to the headers | 2 min | constant |
| GitHub reads in one call | 30 s | – | 5 min | 15 min | `limits.timeouts.github` |
| Upgrade menu call | 120 s, site 45 s | – | 10 min, site 3 min | 30 min | `limits.maxDurationMs`, `HEALTH_CODE_MENU_SECONDS` |
| Release notes lookup | 15 s for the registry and 8 pages | – | 60 s | 5 min | constant |
| git and gh, each command | 120 s | – | 10 min | 30 min | constant |
| Event delivery | 10 s | – | unchanged | – | constant |

**Spend**

| Limit | Today | CarlNotes | New | Ceiling | Setting |
| --- | --- | --- | --- | --- | --- |
| Inspection with models | $15 | $0.83 for the react-query Fixed run: $0.73 model, about $0.10 sandbox | $60 | $500 | `limits.maxCostUsd`, `HEALTH_CODE_MAX_COST_USD`, workflow `max-cost-usd` |
| Inspection without models | $0.25 | – | $5 | $50 | same |
| Repair attempt | $4 | – | $25 | $150 | `limits.agent.repair.maxCostUsd`, `HEALTH_CODE_REPAIR_COST_USD` |
| Adoption attempt | $2 | – | $10 | $50 | `limits.agent.featureAdoption.maxCostUsd`, `HEALTH_CODE_ADOPTION_COST_USD` |
| Weekly CI cap | $25, 0 or less falls back to 25 | – | $150, 0 means 0, negative fails | $5,000 | `weekly-cap-usd` |
| Unmeasured CI Inspection | $15 | – | the spend file's total; the cost limit only when no file exists | – | – |
| Site Inspection | $5 | – | $25 | $100 | `HEALTH_CODE_MAX_COST_USD` |
| Site repair | $2 | – | $10 | $50 | `HEALTH_CODE_REPAIR_COST_USD` |
| Site adoption | $1, and a turn reserves $1.06 | – | $5 | $25 | `HEALTH_CODE_ADOPTION_COST_USD` |
| Site daily budget | $10 | – | $50, two full Inspections; the maintainer raises it in Doppler | $1,000 | `HEALTH_CODE_DAILY_COST_USD` |
| Prices | $10 and $50 for every role | – | per role: `claude-opus-5-5` $4 and $20, otherwise $10 and $50 | must be above 0 | `HEALTH_CODE_INPUT_USD_PER_MILLION`, `HEALTH_CODE_OUTPUT_USD_PER_MILLION`, and a `<ROLE>_` form of each |
| Reservation per turn | 65,536 input × price + 8,192 output × price | $1.06 at the fallback prices | measured prompt bound × price + 32,000 output × price | the role's input bound | derived |

The reservation changes shape. The prompt's UTF-8 byte count plus the tool definitions and a 2,000 token framing allowance is an upper bound on its tokens. Every token is at least one byte. Reserving on that bound, not on the role's input bound, lets the bound rise to the model's context window without raising every turn's reservation. At $4 and $20 a 600,000 byte prompt with a 32,000 token reply reserves $3.05, inside the site's $5 adoption limit.

**Size**

| Limit | Today | CarlNotes or measured | New | Ceiling | Setting |
| --- | --- | --- | --- | --- | --- |
| Repository sandbox | 2 vCPUs; 4 GiB in CI, 8 GiB on the site | – | 4 vCPUs, 16 GiB | 16 vCPUs, 64 GiB | `HEALTH_CODE_SANDBOX_VCPUS`, `HEALTH_CODE_SANDBOX_MEMORY_GIB`, workflow inputs |
| Tree response | 8 MiB | – | unchanged: GitHub truncates at 7 MB | 8 MiB | constant |
| Files in the tree | 50,000 | – | 100,000, GitHub's own bound | 100,000 | constant |
| Workspaces | 200, site 100 | – | 2,000, site 1,000 | 10,000 | `limits.maxWorkspaces` |
| Manifest | 1 MiB | – | 4 MiB | 16 MiB | `limits.maxManifestBytes` |
| Lockfile | 16 MiB, site 8 | – | 128 MiB, site 32 | 512 MiB | `limits.maxLockfileBytes` |
| All files | 32 MiB, site 12 | – | 256 MiB, site 48 | 1 GiB | `limits.maxTotalBytes` |
| Site repository size | 100 MiB | – | 1 GiB | 4 GiB | `HEALTH_CODE_MAX_REPO_MIB` |
| Abbreviated registry record | 32 MiB, site 16 | `next` 24.6 MiB | 96 MiB, site 64 | 256 MiB | `maxRegistryResponseBytes`, `HEALTH_CODE_MAX_MENU_RESPONSE_MIB` |
| Full registry record | 48 MiB, site 16 | `vite` 37.2, `next` 30.1 MiB | 128 MiB, site 64 | 256 MiB | same |
| Site menu process memory | 320 MiB | 413 MiB at 48 MiB records | 1,280 MiB | 4,096 MiB | `HEALTH_CODE_MAX_MENU_MEMORY_MIB` |
| Observer reply | 64 KiB | an install with 250 writes overflows it | 8 MiB, findings capped at 2,000 with a count | 64 MiB | constant |
| Patch helper reply | 1 MiB | – | 64 MiB | 256 MiB | constant |
| Guest git buffer, patch file | 4 MiB | – | 64 MiB | 256 MiB | constant |
| Test report and its tmpfs | 16 MiB | 5,593 tests | 256 MiB | 1 GiB | constant |
| Workspace test report | – | – | 64 MiB, from 1 MiB | 256 MiB, the tmpfs | `limits.maxWorkspaceReportBytes`, `HEALTH_CODE_WORKSPACE_REPORT_MIB` |
| Test runner output buffer | 32 MiB | – | 256 MiB | 1 GiB | constant |
| Input token bound | 65,536 for all roles; evaluations 96,000 | the agent sees 62,449 bytes | per role: 1,000,000 for `claude-opus-5-5`, 200,000 otherwise | the model's context window | `HEALTH_CODE_MAX_INPUT_TOKENS` and a `<ROLE>_` form |
| Evidence in one prompt | 80,000 bytes | – | 600,000 bytes, never past the role's bound | the bound | derived |
| Requested test file | 12,000 bytes | – | 64 KiB | 1 MiB | constant |
| Edit contents | 65,536 characters | – | 1 MiB | 4 MiB | constant |
| Agent reply | 8,192 tokens | – | 32,000 | the model's output limit | constant |
| Summary and match reply | 4,096 tokens | – | 8,192 | the model's output limit | constant |
| Model reply body | 64 KiB | – | 1 MiB | 4 MiB | constant |
| Guest model call buffer | 2 MiB | – | 8 MiB | 32 MiB | constant |
| Release pages | 8 pages of 4 MiB | – | 16 pages of 4 MiB | 32 pages | constant |
| Stored check output | 65,536 characters | – | unchanged: the report keeps a tail, the log keeps the rest | – | constant |

The new settings live in one reader in `packages/health-code/src/` that the command, the site and the evaluations all call. It holds each default and ceiling once. A setting written as `<ROLE>_` overrides the shared one for that role: `SUMMARY`, `MATCH`, `REPAIR` or `ADOPTION`.

### 6. The default sandbox, and what the site's container needs

**Decision.** 4 vCPUs and 16 GiB for the CI command and the site, at $0.488 an hour with Runta's 256 GiB disk. An Inspection at the 6 hour ceiling holds at most $2.93 of sandbox time. The site's container moves from 512 MB to 2 GB: Northflank's `nf-compute-100-2`, 1 vCPU and 2 GB at $24 a month.

Two vCPUs and 4 GiB starve Jest workers and a monorepo's `tsc`. Sixteen GiB covers a large TypeScript project's typecheck and a parallel test run with room to spare. Two concurrent site Inspections then hold 8 vCPUs and 32 GiB, inside a trial account's shared 32 and 64.

The container needs 2 GB for a 64 MiB registry record. The archived upgrade menu design measured 413 MiB of menu process memory at 48 MiB records, so 64 MiB records with a 32 MiB lockfile fit under the 1,280 MiB process limit, beside the server. The setting names stay.

### 7. Why CarlNotes stops on localhost

**Decision.** The local site ran a stale library build. `apps/web` imports the library through its `exports`, which point at `packages/health-code/dist/`. The `dev` and `replay` scripts never build it, unlike `bun run inspect` and `bun run test:provider`. Both scripts now build the library before they start the site.

**Cause, confirmed in task 1.1 from the saved run and the files on disk:**

| Source | What it held |
| --- | --- |
| Doppler `health-code/dev` | No limit setting. Only the model routes, the prices and tokens. |
| Stored site settings | No admission row for the run. Its saved choice holds the commit and the upgrade only. |
| The build | `packages/health-code/dist/` dated 2026-11-26 22:09, the v0.3.0 build: `install: 180000`, `tests: 180000`. The worktree moved from v0.3.0 to v0.5.0 at 2026-11-27 20:40:09 PST. The run started 56 seconds later on the old `dist`. v0.3.0 reported every step timeout as "The inspection reached its time limit." Named check limits arrived in 0.4.0. |
| The hosted site | Its Dockerfile builds `dist/` from the deployed commit, so it runs the 600 second install. |

This matches every number in the saved run: the install step ended at 180,002 ms with the old copy, 85 seconds into a 30 minute Inspection. No limit in v0.5.0 is involved.

The evidence:

| Inspection | Date and version | Baseline install | Checkout | Result |
| --- | --- | --- | --- | --- |
| Local, react-query 5.108.2 | 2026-11-23, before 0.3.0 | passed, about 68 s | 24 s | Fixed in 21.6 min, $0.73 model |
| Local, two upgrades | 2026-11-24 | passed, 69 s | 25 s | Passes as is in 25.9 min |
| Local, react-query 5.108.4 | 2026-11-28, v0.5.0 source on the v0.3.0 build | cut at exactly 180,002 ms | 51 s | Untested, "The inspection reached its time limit. Last step: install." |
| Hosted | the site's current deploy | – | – | reported passing |

**The probe, task 1.2.** On 2026-11-29 the local site ran a fresh build of this change on CarlNotes at `b38f120` with `@tanstack/react-query` 5.108.4, and stopped after the Baseline:

| Step | Time | Result |
| --- | --- | --- |
| Create sandbox | 28 s | passed |
| Prepare inspected checkout, under the provisioning allowlist | 124 s | passed |
| Baseline install, Bun 1.4.4, 2,391 packages | 273 s, of which Bun reported 169 s | passed |
| Baseline typecheck | 121 s | untested: it reached the 2 minute limit |
| Baseline tests | 439 s | untested: 3,808 passed, 358 failed and 275 errors, and the Bun test inventory check rejected the totals |

The same install took 68 seconds on 2026-11-24. Today every step ran three to four times slower than the hosted measurements in decision 5. The sandbox's speed varies, and the new limits absorb it: a 4.5 minute install fits the 45 minute floor, the 2 minute typecheck limit that cut this Baseline becomes 30 minutes, and 7.3 minutes of tests fits 60. The limits in decision 5 stand as written. The 2026-11-28 stop was the stale build's 180 second limit meeting a slow sandbox.

A first probe at 17:42 UTC died when a library build ran during its install. `bun --watch` restarted the site while `dist/` was empty, and the startup recovery deleted the orphaned sandbox. A library build must not run while the local site serves an Inspection.

The Bun test inventory mismatch was a second defect: Bun counted 85 failed cases, and the reporter saw 358 failures across 274 suites with errors. It left the Baseline tests untested on any repository whose suites fail to load. Task 17.5 fixes it: a file that throws while loading adds one failure and an error to Bun's totals, and a rejection at module scope or a `describe` body error adds only an error.

### 8. A flake on the Baseline

**Decision.** A flaky test is a case identity, or a file-load error, that fails in exactly one of two runs of the same suite on the same tree. The Baseline runs its tests a second time only when the first run had a failure, with no reinstall. Only a failure in both runs is excluded. A Baseline that passes on its second run passes.

The second run is the whole suite. All four runners can filter by name, but the filter would be a pattern built from untrusted test titles, a partial test inventory cannot be compared, and each runner matches nested names differently.

Time cost: one extra test run, only when the first run failed. CarlNotes has five failing tests, so it pays 97 to 106 seconds on every Inspection. A suite that passes pays nothing. The evaluations record the tests step's duration from now on.

The Final patch check gets the same rule from the other side: a new failure reruns the tree once, and only a clean second run exports the Patch.

### 9. Which wrappers are recognized

**Decision.** One resolver in the Guest, used by the test reporter, the project's test command and the test-support protection, so they cannot disagree.

| Recognized | How |
| --- | --- |
| `NAME=value` prefixes, `cross-env`, `env` without flags | stripped, values kept for the runner |
| `dotenv [-e path]… --` | stripped, files kept |
| `npx`, `pnpm exec`, `bunx`, `yarn <binary>` with no script of that name | stripped |
| `npm run`, `npm test`, `pnpm [run]`, `yarn [run]`, `bun run` | the named script, followed up to three levels, with a cycle check and one extra `--` for each npm hop |
| `&&` and `;` chains | the last runner command; the earlier commands still run |
| a pipe into `tee <file>` | the pipe is dropped, so the runner's own exit status counts |
| `turbo run test`, `turbo test`, `pnpm -r test`, `pnpm -r run test`, `npm test --workspaces`, `yarn workspaces foreach run test` | each workspace's own test script, resolved the same way, run as many at once as the test capture filesystem holds at the workspace report limit and never more than the sandbox's vCPU count, each with its own report path, then merged in workspace path order into one test inventory. Turbo does not run, so its cache never answers |

Exit status only, as today: any other pipe, `||`, `&`, a redirection, `$`, backticks, a newline, `nx run-many`, `--filter`, a script that sets its own reporter, and a `NODE_OPTIONS` value with `--require`, `--import`, `--loader` or `-r`, which loads code before the runner and passes the test-file protection. A `NODE_OPTIONS` prefix in front of `node --test` stays unread, because it replaces the reporter the Guest adds.

Two existing assertions in `nodeTests.test.ts` change: `build; jest` and `NODE_ENV=test node --test` move from unread to read.

### 10. The release version

**Decision.** 1.0.0. The larger defaults spend more unless a caller lowers them. A negative cap now fails. A Fixed Verdict now turns the dependency pull request's status red. Each is a change a caller can see, and v1 is the release the review named.

### Designs that need no decision

- **git and gh.** `runCommand` passes `env: toCommandEnvironment(file)`: `PATH`, `HOME`, `XDG_CONFIG_HOME`, `SSH_AUTH_SOCK` and the proxy variables, plus `GH_TOKEN`, `GITHUB_TOKEN` and `GH_CONFIG_DIR` for gh. Push authenticates with the checkout's persisted credential, so git needs no token. The CI guide's sentence that the push uses `GH_TOKEN` is corrected.
- **The license gate.** `readMetadata` records the bounded, redacted stderr as a log detail. The thrown reason is the stderr only when it equals one of the Guest's fixed reasons, held in one shared set. Otherwise it is "A project command failed. Its output is in the log." One change covers the stop reason, the detection reason, the menu issue and the troubleshooting prompt.
- **Paging.** The workflow's GitHub client reports `hasNext` from the `Link` header and gains one `getAll` that requests `&page=N` on the same path, stops at ten pages and fails closed past them. The token never follows a URL from a header. `matching-refs` returns everything at once, so it keeps one request and fails closed when the answer passes 1,000 references.
- **The cap.** An empty value is $150. Zero and positive numbers are used as given. Anything else throws `HEALTH_CODE_WEEKLY_CAP_USD must be zero or more dollars.`
- **The decision schema.** `\\+` becomes `\+`.
- **The base branch.** The inspect step reads the dependency pull request's `base.ref`, checks it against a branch name rule and passes it to `gh pr create --base` and the update call. It stays out of the decision and the target output. The repair branch is `health-code/<base>/<dependency>-<version>`. Before opening one, the inspect step looks for an open pull request on the old `health-code/<dependency>-<version>` head with the same base. When it finds one, it pushes the Patch to that branch and updates that pull request. The state file records the branch it used, so the report step links the status and comment to it. Existing users get no duplicate.
- **The wait step's errors.** A timeout, a dropped request or a 5xx answer means no status yet, so the step keeps polling. A 4xx answer won't change by waiting, so the step stops and names GitHub's status.
- **A git address.** The reader compares every dependency the registry serves at neither commit, per workspace and section: its declared address and its lockfile resolution. An addition, a removal, a new address or a new resolution answers `not-an-upgrade`. An address the lockfile never records, such as a Yarn 1 `link:`, digests alone, so it counts only when its address changes.
- **The test review.** A `describe("literal", fn)` with an unchanged title and outer shape is recursed into. The leaf title is returned, and a leaf repeated in two blocks fails closed, since `hasCase` needs exactly one match.
- **The attempt stop reason.** One constant in `attemptUpgrade.ts`. A `deadline` error while the attempt's end has passed and the Inspection's has not becomes that constant in the turn handler and in `evaluatePatch`. `attemptEnd` is cleared before the Final patch check.
- **Prompt files.** `rankFiles` reads `lastEvidence` first.
- **The runtime journal and the sweep.** `recordOwnership` wraps `createSandbox` and `destroySandbox` with `<pid>.health-code-<uuid>` records. A delete-by-name call treats 404 as deleted. At start the command also deletes every Health Code runtime and Model Request Sandbox in the account older than the Inspection ceiling plus the cleanup allowance, six hours and one minute. A younger runtime can belong to a live job and is left.
- **Failed spend in CI.** The command writes `inspection-spend.json` beside the report on every exit and after every settled model call: settled model usage, the sandbox time held and the provider's price. The report step counts that file. It counts the cost limit only when the file is missing.
- **Failed spend on the site.** Interrupted rows settle at the last runtime usage and model settlements their events recorded, plus the runtime's elapsed time at the provider's price. The full reservation applies only when no event recorded either.
- **Shutdown.** `server.ts` handles SIGTERM and SIGINT: stop admission, abort every controller through the stop path, wait for the running Inspections up to 25 seconds, then `stop()` and exit. Abort comes before `stop()`, because `stop()` ends the retry loop that writes the settlement. The Dockerfile runs `bun src/server/server.ts` directly, so the handler is PID 1. HOSTING.md asks for a 60 second grace period on Northflank.
- **Error logging and headers.** `onError` writes one JSON line, as `logInspection.ts` does: method, route pattern, error name and typed code. Hono's `secureHeaders` adds the policy in hosted mode: `default-src 'self'`, `script-src 'self' https://challenges.cloudflare.com`, `frame-src https://challenges.cloudflare.com`, `connect-src 'self'`, `img-src 'self'`, `font-src 'self'`, `style-src 'self'`, `frame-ancestors 'none'`, HSTS for a year and `X-Frame-Options: DENY`. The one inline style in `Timeline.tsx` becomes a class.
- **GitHub on the site.** Every site request already carries the token. Head and repository-record reads gain an ETag cache in SQLite. Trees and blobs are addressed by SHA and are cached outright. `verifyRepository.ts` and the workflow client show `x-ratelimit-reset` as a UTC time, as the menu path does.
- **A Patch that no longer applies.** `runCommand` keeps each failing command's name. A `git am` failure throws "The tested Patch no longer applies to <branch>. It was tested on <commit>. Run the check again." The sign-in advice stays for a missing binary and a gh authentication failure.
- **A limit that was reached.** The report gains `limitReached: { limit, valueMs, valueUsd or valueCount, ranMs, step, setting, option }` on the check, the attempt and the Inspection. Customer copy is built from those fields: "The tests ran 20 minutes and reached their 20-minute limit. Raise HEALTH_CODE_TESTS_MINUTES to give them more."
- **Evaluations.** `toEvaluationModels` calls the shared settings reader and overrides only the model ID and the credential. The 96,000 token and medium effort overrides go.
- **Vocabulary.** The domain-model skill gains **Flaky test**, **Provisioning allowlist** and **Reached limit**.

## Risks / Trade-offs

- [The larger defaults spend more by default.] → Each is a setting, the CI guide lists old and new values side by side, and the weekly cap still holds. A team that wants yesterday's spend sets four values.
- [Reserving on the prompt's measured size could under-reserve for a tokenizer that emits more tokens than bytes.] → Byte-level tokenizers cannot. The framing allowance covers message overhead, and a reply past its bound is already reported as "Model usage exceeded the caller's bound".
- [Eight times a slow Baseline holds a sandbox for hours.] → The ceiling, the remaining spend and the CI job's time each bound it. A caller who sets the Inspection time is never scaled.
- [Five times the Baseline is wrong for an upgrade that legitimately runs slower, such as a new bundler.] → The floor covers the common case, the ceiling and the setting cover the rest, and a reached limit now names the setting.
- [The age sweep could delete a live runtime from another job.] → It deletes only runtimes older than the Inspection ceiling plus the cleanup allowance, which no live Inspection can reach.
- [Reading apt sources from the image trusts the image.] → The image is Runta's, not the repository's. No repository file exists when the command runs, and each host must pass the hostname grammar.
- [The turbo read-through runs workspace scripts without turbo's dependency order.] → Only the test task is read through. A repository whose tests need a prior build keeps its earlier `&&` steps, which still run.
- [A second Baseline test run adds minutes to every Inspection whose suite has known failures.] → One run, bounded by the tests limit. CarlNotes pays 97 to 106 seconds.
- [Northflank's grace period can be shorter than an Inspection's settlement.] → Settlement is a database write after the abort, well under the 30 second default. HOSTING.md asks for 60.
- [The site moves to a larger container.] → $18 more a month. The alternative is a menu that drops `next` and `vite`.

## Migration Plan

1. Ship 1.0.0 from one tag. The release workflow's new `pack` job runs before `stage`. Nothing changes for the maintainer's approval of the staged version.
2. Callers of the reusable workflow pick up the new defaults when they move their commit reference. The CI guide's table shows each old value so a caller can keep it.
3. The site deploy needs four changes in its settings: the 2 GB plan, the 60 second grace period, and the raised limits in the limits-only Doppler config: `HEALTH_CODE_MAX_COST_USD`, `HEALTH_CODE_REPAIR_COST_USD`, `HEALTH_CODE_ADOPTION_COST_USD`, `HEALTH_CODE_DAILY_COST_USD`, `HEALTH_CODE_MAX_MENU_RESPONSE_MIB`, `HEALTH_CODE_MAX_MENU_MEMORY_MIB` and `HEALTH_CODE_MAX_REPO_MIB`. The code defaults change too, so an app environment without them starts with the new values. A refreshed limits config must hold every limit setting, or the site keeps the limits it last accepted.
4. Rollback: retag 0.5.0 for CI callers. On the site, redeploy 0.5.0 and restore the old limits in Doppler. Saved reports stay readable, because the new report fields are optional. A Patch larger than 1 MiB that 1.0.0 saved lives only in the `patches` folder. 0.5.0 does not read that folder, and the download returns once the site rolls forward. Keep the folder through a rollback.

## Open Questions

- A lifetime at create for Runta runtimes, so a killed hosted job's runtime ends without the age sweep. It goes on the list of asks for Runta's engineers, with streaming output.
- Trusted publishing once npm/cli#9969 closes. The split already makes the move one step: drop the token from `stage`.
