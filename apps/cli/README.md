# Health Code in CI

[npm](https://www.npmjs.com/package/health-code) · [GitHub](https://github.com/doubleoevan/health-code) · [Demo](https://runhealthcode.dev)

Try a dependency upgrade on a public GitHub repository from a CI job. On the CI machine, the command reads GitHub and the npm registry to decide what to test. The upgraded code then runs in one Runta sandbox on your own Runta account. Your pipeline receives an Inspection Report and a pull request with the tested patch. Start with [dependency pull requests](#dependency-pull-requests) to answer Renovate and Dependabot on their own, the [weekly schedule](#weekly-schedule) to try one upgrade every Monday or [the form](#by-hand) to test one by hand.

## Install

Pipelines run the standalone executable. It is one file for Linux x64, Linux arm64 or macOS arm64, built from the release's locked dependencies. The job that holds your Runta token installs no npm packages and needs no Node. The executable needs nothing else on the machine except `git` and `gh` for `--pull-request`.

### GitHub Actions

```yaml
- uses: doubleoevan/health-code@<commit of v0.4.0> # v0.4.0
- run: health-code check https://github.com/${{ github.repository }}
```

The action downloads the executable for the runner, checks it against the release checksum and verifies its build provenance. Only then does it put `health-code` on `PATH`. It installs the release of the commit you use and requires that the release workflow built the executable from that commit, so refer to the action by the commit of a release tag with the version in a comment. Dependabot and Renovate keep that line current. Find the commit with `git ls-remote https://github.com/doubleoevan/health-code refs/tags/v0.4.0`. Set the `version` input to install another release. The action fails on any other runner and names the npx command.

The action reads releases and attestations with `github.token`. A workflow that sets `permissions` grants `attestations: read` for the check.

### Verify a download

Other CI systems download one exact version. Each release includes the executables, `health-code-<version>.sha256` and the build provenance:

```sh
version=0.4.0
platform=linux-x64
base=https://github.com/doubleoevan/health-code/releases/download/v$version
curl --fail --location --remote-name "$base/health-code-$version-$platform" &&
  curl --fail --location --remote-name "$base/health-code-$version.sha256" &&
  sha256sum --check --ignore-missing "health-code-$version.sha256" &&
  gh attestation verify "health-code-$version-$platform" \
    --repo doubleoevan/health-code \
    --signer-workflow doubleoevan/health-code/.github/workflows/release.yml \
    --source-ref "refs/tags/v$version" \
    --deny-self-hosted-runners &&
  chmod +x "health-code-$version-$platform" &&
  mv "health-code-$version-$platform" /usr/local/bin/health-code
```

Each command runs only after the one before it succeeds, so a failed check installs nothing. The checksum proves the file is the one the release published. The attestation proves this repository's release workflow built it from that tag on a GitHub-hosted runner. Add `--source-digest` with the commit you reviewed to also require that commit. On macOS, check the checksum with `shasum -a 256 --check --ignore-missing "health-code-$version.sha256"`. Without the GitHub CLI, check the file against `health-code-<version>.sigstore.json` from the same release with `cosign verify-blob-attestation`.

Apple has not signed the executable. A file downloaded with `curl` or `gh` runs as is. macOS blocks one downloaded in a browser until you run `xattr -d com.apple.quarantine health-code-0.4.0-darwin-arm64`.

### npx

On another platform, or without the executable, run `npx health-code` with Node 22.18 or later on the 22.x line. Node 24.11 or later also works. npx installs the package's dependencies in the job when it runs.

## Setup

| Required | Value |
| --- | --- |
| `RUNTA_TOKEN` | Token from your [Runta account](https://dashboard.runta.com). It needs access to runtimes and secrets and the model-provider list. |
| `MODEL_API_KEY` | Model provider key. Only setup needs it. Setup stores it in Runta. |
| `HEALTH_CODE_MODEL_HOST` | Model provider address such as `https://api.anthropic.com`. Include the full API path when it isn't `/v1`, such as `https://api.z.ai/api/paas/v4` or `https://proxy.example.com/anthropic/v1`. Leave out `/chat/completions` or `/messages`. |
| `HEALTH_CODE_MODEL` | Model ID such as `claude-opus-5-5`. |


1. Set these variables on your own machine and run `health-code setup` or `npx health-code setup` once. Setup stores the model key in Runta and verifies it.
2. Remove `MODEL_API_KEY`. Add `RUNTA_TOKEN` to your CI secrets and set the model host and model ID in the job.

| Optional | Use |
| --- | --- |
| `HEALTH_CODE_SUMMARY_MODEL` | Model that summarizes release notes. Defaults to `HEALTH_CODE_MODEL`. |
| `HEALTH_CODE_MATCH_MODEL` | Model that matches new features to your code. Defaults to `HEALTH_CODE_MODEL`. |
| `HEALTH_CODE_REPAIR_MODEL` | Model that repairs checks an upgrade breaks. Defaults to `HEALTH_CODE_MODEL`. |
| `HEALTH_CODE_ADOPTION_MODEL` | Model that applies a new feature to your code. Defaults to `HEALTH_CODE_MODEL`. |
| `HEALTH_CODE_MODEL_PROTOCOL` | `anthropic` or `openai-compatible`. Defaults to `anthropic` for `https://api.anthropic.com` and `openai-compatible` for other hosts. Set `anthropic` for a proxy that uses the Anthropic API. |
| `HEALTH_CODE_INPUT_USD_PER_MILLION` | Highest price per million input tokens. Defaults to `4` for `claude-opus-5-5` and `10` for other models. |
| `HEALTH_CODE_OUTPUT_USD_PER_MILLION` | Highest price per million output tokens. Defaults to `20` for `claude-opus-5-5` and `50` for other models. |
| `HEALTH_CODE_MAX_INPUT_TOKENS` | The most input tokens one model call sends. Defaults to `1000000` for `claude-opus-5-5` and `200000` for other models, and stays inside the model's window. |
| `GITHUB_TOKEN` | Reads the repository's manifests and release notes from GitHub at a higher rate limit. The command uses `GH_TOKEN` when this is unset. Without either, GitHub allows 60 requests an hour per address. Deciding what to test in a 15-workspace repository costs about 20 requests. |

These three settings apply to every model you set. Add a role's name to set one role, such as `HEALTH_CODE_REPAIR_INPUT_USD_PER_MILLION`: `SUMMARY`, `MATCH`, `REPAIR` or `ADOPTION`. The prices drive the spend limits. Set them when your model costs more than the defaults or to use more of each limit with a cheaper model. Run setup again after changing the host or protocol.


## Dependency pull requests

Add one workflow and the health inspector tries the upgrade behind a Renovate or Dependabot pull request on its own. It needs no bot setting: it answers any pull request from a branch of your repository that changes only package manifests, lockfiles and files the package manager generates, whoever opened it. It reads the pull request through GitHub's API and tests the same version in a sandbox. It opens its own pull request with the tested patch and comments on the original. It never checks out or runs the pull request's branch on your runner.

```yaml
name: Health Code
on:
  pull_request_target:
    types: [opened, reopened, synchronize, labeled]
  workflow_run:
    workflows: [CI]
    types: [completed]
permissions: {}
jobs:
  dependency-pull-requests:
    if: >-
      vars.HEALTH_CODE_DEPENDENCY_PULL_REQUESTS != 'off' &&
      (github.event_name != 'workflow_run' ||
      contains(fromJSON('["failure", "timed_out"]'), github.event.workflow_run.conclusion))
    permissions:
      contents: write
      pull-requests: write
      statuses: write
      checks: read
      attestations: read
    uses: doubleoevan/health-code/.github/workflows/dependency-pull-requests.yml@<commit of the release> # v<release>
    with:
      model-host: https://api.anthropic.com
      model: claude-opus-5-5
    secrets:
      RUNTA_TOKEN: ${{ secrets.RUNTA_TOKEN }}
```

Change three things: the names of your CI workflows under `workflow_run`, the model settings and any setting below. Reference the workflow by the commit of a release tag, as with the install action. It answers pull requests in public repositories.

Before the first pull request:

1. Run `health-code setup` once, as [Setup](#setup) describes, and add `RUNTA_TOKEN` to the repository's Actions secrets.
2. If Dependabot opens your pull requests, also add `RUNTA_TOKEN` as a Dependabot secret with the same name, under Settings > Secrets and variables > Dependabot. A run that Dependabot starts reads Dependabot secrets.
3. Turn on **Allow GitHub Actions to create and approve pull requests** under Settings > Actions > General.
4. Create the `health-code` label.

Set the repository variable `HEALTH_CODE_DEPENDENCY_PULL_REQUESTS` to `off` to stop the workflow without an edit. The rest of the `if` line skips CI runs that did not fail, so a green run starts no job.

### What starts an inspection

| Path | Starts when | Tests |
| --- | --- | --- |
| Major | A pull request opens for a major upgrade of one package or one family, or a minor upgrade of a package below 1.0. It starts when the pull request opens, before your CI finishes. | The upgrade only |
| Red | One of the CI workflows you listed fails on any other dependency pull request for one package or one family, on a check that is green on the pull request's base commit. | The upgrade only |
| Asked | A person with write access adds the `health-code` label to a dependency pull request, red or green. | The upgrade and new features |
| By hand | You run [the form](#by-hand). | What you choose |

A pull request that holds several unrelated packages, no npm dependency or other code changes starts nothing. Neither does a pull request from a fork. The workflow run's summary says why. When a person adds the label to one, the pull request gets a comment with the reason. [`health-code target`](#read-a-pull-requests-upgrade) prints the same answer for any pull request.

The Red path compares each failed check with the same check on the base commit, so a failure your base branch already has starts nothing. Run your CI on pushes to the base branch too. Without a result on the base commit, the Red path starts nothing and the run summary says so.

The workflow inspects a dependency and version once per repository. A rebase or a second red CI starts nothing. Add the label to inspect it again. Its pull requests on `health-code/` branches never start it, and neither does their CI.

### What the pull request gets

The health inspector tests the upgrade at the pull request's base commit, the commit its branch started from. That branch is never changed.

- **A status.** `health-code` on the pull request's head: `pending` while the health inspector works, then one of the statuses in the table below.
- **A pull request.** The tested patch on `health-code/<base>/<dependency>-<version>`, beside the original and against its base branch, when the upgrade needed a repair. Each base branch keeps its own repair, and a later run for the same base updates it. An upgrade that passes as is gets none.
- **One comment** on the original pull request, replaced when the upgrade is inspected again:

```text
Health Code tried `react` 19.0.0 at `9c0d2e1` in a Runta sandbox.

- Verdict: Fixed
- Install: passed
- Typecheck: passed
- Tests: passed
- Tested patch: https://github.com/owner/repository/pull/124
- Cost: $1.42 model and $0.08 sandbox
- Inspection Report

The patch also moves `react-dom`, which this pull request does not.
```

The comment holds fixed text and values from the Inspection Report. It holds no release notes, no model text and no command output. The Inspection Report link opens the report the workflow run saved.

| Result | Status | Description | Links to |
| --- | --- | --- | --- |
| Passes as is | `success` | Verdict: Passes as is | the workflow run |
| Fixed, Fixed with test changes | `failure` | Verdict: Fixed. The fix is in #N | The repair pull request |
| Fixed, with no pull request open | `failure` | Verdict: Fixed. No pull request holds the fix | the workflow run |
| Can't fix | `failure` | Verdict: Can't fix | the workflow run |
| Untested | `error` | Verdict: Untested | the workflow run |
| Untested or no result, at a limit | `error` | The limit, its value and the workflow input that raises it, such as "The tests ran 1 hour and reached their 1-hour limit. Raise the tests-minutes input to give them more." | the workflow run |
| No result | `error` | The inspection did not finish | the workflow run |

A Fixed upgrade gets `failure`. The dependency pull request's branch still fails without the fix, so branch protection that requires `health-code` blocks the dependency pull request. Merge the repair pull request instead. A rebased pull request gets the same status and link on its new head.

CI on the repair pull request waits for a person. GitHub holds the workflows of a pull request that the workflow's token opened until someone with write access selects **Approve workflows to run** on it. Review the patch first, since approval runs it on your runners. GitHub is still rolling this out. Where the pull request shows no approval banner and starts no CI, close and reopen it to start CI. Renovate closes its own pull request once the upgrade is on the base branch.

### Settings

Pass a setting under `with`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `model-host`, `model` | required | The model settings from [Setup](#setup). |
| `major` | `true` | The Major path. |
| `red` | `true` | The Red path. |
| `red-checks` | every check | The check names that count as red, separated by commas. |
| `label` | `health-code` | The label of the Asked path. |
| `feature-patches` | `false` | Also match new features to your code on the Major and Red paths. |
| `weekly-cap-usd` | `150` | The weekly cost cap: the model and sandbox cost at which the week's inspections stop, on every path of this workflow. `0` stops every inspection. An empty value is `150`. A negative or unreadable value stops the job. The week starts on Monday, UTC. |
| `at-cap` | `comment` | What a pull request gets at the cap. `comment` adds one comment and the `error` status. `status` sets the status only. |
| `timeout-minutes` | `270` | The job's time limit, up to 350. A larger value fails the first job, before any inspection starts. The inspection stops itself 20 minutes earlier and deletes its sandboxes. An inspection has its own limit of 4 hours, or eight times its Baseline up to 6 hours, inside the job's time. |
| `max-cost-usd` | `60` | One inspection's model and sandbox spend, up to 500. The inspection also gets no more than what the weekly cost cap has left. |
| `max-minutes` | empty | One inspection's time, up to 360. Empty starts at 4 hours and grows to eight times the Baseline, inside the job's time. A value is used as given. |
| `install-minutes`, `typecheck-minutes`, `tests-minutes` | empty | The Baseline install, typecheck and each test run, up to 180 each. Empty uses 45, 30 and 60. |
| `sandbox-vcpus` | `4` | The repository sandbox's vCPUs, from 2 to 16. |
| `sandbox-memory-gib` | `16` | The repository sandbox's memory in GiB, from 4 to 64. |
| `one-at-a-time` | `true` | Run one inspection at a time. The others wait in order. |
| `model-protocol`, `summary-model`, `match-model`, `repair-model`, `adoption-model`, `input-usd-per-million`, `output-usd-per-million` | unset | The optional model settings from [Setup](#setup). |

The weekly cost cap (`weekly-cap-usd`) counts actual spend, not each inspection's cost limit. The command writes `inspection-spend.json` with no spend as it starts, again once the repository sandbox exists, every 30 seconds after that, after every settled model call and on every exit. An inspection that fails, is stopped or is killed counts the model usage it settled or held for calls in flight and the sandbox time it held, up to its last write. A check that fails before its sandbox exists counts nothing. Only an inspection that left no spend file counts its cost limit, the one it ran with. Each inspection's cost limit is the smaller of `max-cost-usd` and what the cap has left when it starts, so one inspection cannot pass the cap. With `one-at-a-time` off, inspections that run together each see the same amount left and can pass it together. The week's total and the record of inspected versions live in Git references under `refs/health-code/` in your repository. Delete a reference to forget it.

The workflow reads up to 10 pages of 100 check runs, statuses and pull requests, and up to 1,000 spend records a week. Past either bound it stops with a message that names the list, instead of deciding from part of it. Each answer gets 30 seconds for its headers, 5 minutes in all and 4 MiB, and a failed listing stops the step with GitHub's status. Comments are read only until Health Code's own appears. When it is not among the first 1,000, the workflow posts a new one.

### Permissions

The caller grants five permissions. GitHub stops the run at startup and names the permission when one is missing.

| Permission | Used for |
| --- | --- |
| `contents: write` | Push the `health-code/` branch and write the references under `refs/health-code/`. |
| `pull-requests: write` | Open the repair pull request, comment on the original and remove the label. |
| `statuses: write` | Set the `health-code` status. |
| `checks: read` | Read the checks of the pull request and of its base commit. |
| `attestations: read` | Verify the executable's build provenance. |

Two jobs run. The first reads the event and the pull request with a read-only token and no secret, and most events end there. Only the second holds `RUNTA_TOKEN` and the permissions above. Both install the executable of the commit you referenced, after the same checksum and provenance checks as the install action.

### Wait for the inspection before your CI installs

The sandbox tries a major before your runners install it only if your install jobs wait. Put the wait step before the install:

```yaml
- uses: doubleoevan/health-code/action/wait@<commit of the release> # v<release>
- run: npm ci
```

On a pull request that holds one major upgrade the step waits until the `health-code` status leaves `pending`, then the job continues. On any other pull request or event it returns at once. A job for a commit the pull request has already moved past gets no result, since the newer head has a job of its own. A request that times out or drops and a 5xx answer from GitHub count as no result yet, and the step keeps polling until its time limit. A 401, 403, 404 or other 4xx answer to the status listing stops the step with GitHub's status, or with the request limit for a 429, whatever `require-inspection` says. Jobs that install nothing need no wait.

| Input | Default | Meaning |
| --- | --- | --- |
| `timeout-minutes` | `270` | How long to wait for a result, up to 350. |
| `require-inspection` | `false` | Fail the step when the status is `error` or no result arrives in time. By default the job continues with a warning. |

The job needs `contents: read`, `pull-requests: read`, `statuses: read` and `attestations: read`. The caller must also listen for `synchronize`, as above, so a rebased pull request gets its earlier result on the new head. With the Major path or the whole workflow turned off, remove the step or give it the same `if`.

## Weekly schedule

This GitHub Actions job tries the first eligible upgrade every Monday, opens a pull request and keeps the report:

```yaml
name: Try dependency upgrades
on:
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:
permissions:
  contents: write
  pull-requests: write
  attestations: read
jobs:
  health-code:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: doubleoevan/health-code@<commit of v0.4.0> # v0.4.0
      - run: health-code check https://github.com/${{ github.repository }} --pull-request
        env:
          RUNTA_TOKEN: ${{ secrets.RUNTA_TOKEN }}
          HEALTH_CODE_MODEL_HOST: https://api.anthropic.com
          HEALTH_CODE_MODEL: claude-opus-5-5
          GH_TOKEN: ${{ github.token }}
      - uses: actions/upload-artifact@v4
        with:
          name: health-code-report
          path: health-code-report
```

## By hand

This form tests the upgrade behind any Renovate or Dependabot pull request. It stays outside the weekly cost cap. Start it with the package, the version the tool chose and the pull request's base commit. It tests that version at that commit, repairs what breaks and opens a pull request with the upgrade patch only:

```yaml
name: Test a failing upgrade
on:
  workflow_dispatch:
    inputs:
      dependency:
        description: Package name
        required: true
      version:
        description: Version the pull request selects
        required: true
      base:
        description: Base commit of the pull request
        required: true
permissions:
  contents: write
  pull-requests: write
  attestations: read
jobs:
  health-code:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: doubleoevan/health-code@<commit of v0.4.0> # v0.4.0
      - run: health-code check https://github.com/${{ github.repository }} --dependency "$DEPENDENCY" --to "$VERSION" --revision "$BASE" --upgrade-only --pull-request
        env:
          DEPENDENCY: ${{ inputs.dependency }}
          VERSION: ${{ inputs.version }}
          BASE: ${{ inputs.base }}
          RUNTA_TOKEN: ${{ secrets.RUNTA_TOKEN }}
          HEALTH_CODE_MODEL_HOST: https://api.anthropic.com
          HEALTH_CODE_MODEL: claude-opus-5-5
          GH_TOKEN: ${{ github.token }}
```

## The check command

```sh
health-code check https://github.com/owner/repository --dependency zod --to 4.0.0
```

With npx, run `npx health-code check` with the same arguments.

`--dependency` and `--to` accept any version that meets five conditions:

- The npm registry lists it.
- It is not deprecated.
- It is not a prerelease.
- It is above the highest version any workspace has installed.
- It passes the repository's minimum release age.

Patch releases qualify, so the command can test the exact version another tool chose. A version that fails a condition stops the command before any sandbox starts. The message gives the reason and the versions the command accepts:

```text
zod 4.0.3 is deprecated. Eligible versions: 4.0.5, 4.0.4 and 4.0.2. (invalid-upgrade)
```

Omit the target to test the first eligible upgrade. The command then builds the upgrade menu, the newest minor and the newest major version of each direct dependency, and saves it as `upgrade-menu.json`.

The command writes `inspection-report.json`, `inspection-spend.json` and any `.patch` files to `health-code-report/`. Use `--output` to change the folder and `--revision` to inspect one commit.

`health-code --version` prints the release, such as `health-code 1.0.0`. `health-code --version --json` also prints the runtime and the SHA-256 digest of each file the command reads from its own package: `package.json`, the prompt templates and the code it uploads to the sandbox. The executable and the npm package of one version print the same digests. Either form exits 1 and names the file when one is missing or damaged.

| Result | Exit code |
| --- | --- |
| The upgrade was tested. Read its verdict in the report. An upgrade without a patch also exits zero. | 0 |
| Nothing is eligible. The command starts no sandbox and removes the folder's earlier report and patches. | 0 |
| The named version is not eligible, or the menu could not tell whether anything is eligible. | 1 |
| The inspection failed or stopped early. | 1 |

### Read a pull request's upgrade

```sh
health-code target https://github.com/owner/repository/pull/123
```

`target` reads the single upgrade a dependency pull request holds, such as one from Renovate or Dependabot. It needs no Runta account and no model, makes no checkout and executes nothing from the pull request. It compares the manifests and the lockfile at the pull request's base commit and at its head through GitHub's API and prints one JSON object:

```json
{
  "pullRequest": 123,
  "author": "renovate[bot]",
  "headCommit": "5b1f…",
  "baseCommit": "9c0d…",
  "upgrade": { "dependency": "react", "from": "18.3.1", "to": "19.0.0", "kind": "major" },
  "isMajor": true,
  "movedWith": [{ "dependency": "react-dom", "from": "18.3.1", "to": "19.0.0" }]
}
```

The base commit is the commit the pull request's branch started from. `isMajor` is true for a major upgrade and for a minor upgrade of a package below 1.0. Several packages count as one family when they share an npm scope or all move to the same version. One is the target and the rest are `movedWith`. Pass `upgrade.dependency`, `upgrade.to` and `baseCommit` to `health-code check` as `--dependency`, `--to` and `--revision`.

A pull request with no single upgrade prints a reason and still exits 0:

| Reason | The pull request |
| --- | --- |
| `other-changes` | Also changes files other than manifests, lockfiles and files the package manager generates, such as Yarn's `.yarn/cache/`. |
| `fork` | Comes from a fork. A branch name never counts. |
| `own-pull-request` | Comes from a `health-code/` branch. |
| `no-npm-dependency` | Changes no manifest and no lockfile. |
| `no-direct-dependency` | Moves only packages no manifest declares. |
| `grouped` | Moves several unrelated packages. |
| `mixed-versions` | Leaves a package on different versions across workspaces. |
| `not-an-upgrade` | Adds, removes or lowers a dependency. |
| `unreadable` | Has package files GitHub's API cannot serve, such as a binary `bun.lockb`. |

The command exits 1 when GitHub cannot be read, for example when its request limit is used up. Set `GITHUB_TOKEN` or `GH_TOKEN` to raise the limit.

A cancelled job deletes its sandboxes before it exits. If the job is killed first, the next `check` or `setup` in the same Runta account cleans up before it creates anything. On the same machine it deletes each sandbox a killed process recorded under `~/.health-code/relay-owners/`. In the whole account it deletes every `health-code-…` sandbox older than 6 hours and 1 minute, the inspection limit ceiling plus the cleanup reserve, and leaves younger ones, which another job can own.

The command lists or checks a project in the sandbox when it cannot read it from GitHub. The log says why. This covers four cases:

- A binary `bun.lockb`.
- A manifest or lockfile that is a symbolic link.
- A repository too large for GitHub to list in one request.
- A project past an upgrade menu limit: more than 2,000 workspace manifests, a lockfile over 128 MiB or more than 256 MiB of files to read.

The sandbox installs the package manager version your repository declares in `packageManager`, `devEngines.packageManager`, `engines` or `.bun-version`. The version your frozen install uses then writes the patch's lockfile. It falls back to its bundled version when nothing is declared or the declared version cannot be verified. The report's `packageManager` and the pull request say which version wrote the lockfile.

Add `--upgrade-only` to spend only on the repair. The command still summarizes the release notes, because the repair reads the summary. It skips matching new features to your code and applying one, and returns at most the upgrade patch.

Tests receive placeholder environment values. Supply a non-secret value with `--env NAME=value`, repeated as needed. The sandbox and its saved output can expose these values.

Add `--pull-request` to open a pull request with the tested patches. Run it from a full checkout of the repository with `git` and `gh` available and `GH_TOKEN` set. The command applies the patches on a `health-code/<dependency>-<version>` branch at the inspected commit, pushes it and opens the pull request with the verdict and check results. Running the same upgrade again replaces that branch and updates its open pull request. Commits pushed to that branch by hand are lost, so merge or move them first. The checkout's Git hooks stay off for these steps and the checkout returns to its starting commit afterward. `git` and `gh` get only `PATH`, `HOME`, `XDG_CONFIG_HOME`, `SSH_AUTH_SOCK` and the proxy variables, and `gh` also gets `GH_TOKEN`, `GITHUB_TOKEN` and `GH_CONFIG_DIR`. Neither sees `RUNTA_TOKEN`, the model settings or any other variable.

GitHub blocks this by default. Turn on **Allow GitHub Actions to create and approve pull requests** in the repository under Settings > Actions > General. GitHub holds the CI of a pull request that `github.token` opened until someone with write access selects **Approve workflows to run** on it. The push uses the checkout's own credential, the `token` input of `actions/checkout`, and `gh` opens the pull request with `GH_TOKEN`. A personal access token in both places lets your other workflows run on the patched code before anyone reviews it.

When the base branch has changed the files a tested patch touches, the patch no longer applies. The command then names the base branch and the commit the patch was tested on. Run the check again to test the upgrade on the new base.

## Limits

Set a limit in the job's environment, or through the workflow input the table names. A value past its limit ceiling stops the command before any sandbox starts and names the setting. Times are in minutes and spend is in USD.

| Setting | Default | Limit ceiling | What it limits |
| --- | --- | --- | --- |
| `HEALTH_CODE_INSTALL_MINUTES` | 45 | 180 | The Baseline install. A later install gets the larger of 15 minutes and five times the Baseline's. The workflow's `install-minutes`. |
| `HEALTH_CODE_TYPECHECK_MINUTES` | 30 | 180 | The Baseline typecheck. A later typecheck gets the larger of 10 minutes and five times the Baseline's. The workflow's `typecheck-minutes`. |
| `HEALTH_CODE_TESTS_MINUTES` | 60 | 180 | Each Baseline test run. A later run gets the larger of 20 minutes and five times the Baseline's. The workflow's `tests-minutes`. |
| `HEALTH_CODE_REPAIR_MINUTES` | 90 | 240 | One repair attempt. |
| `HEALTH_CODE_ADOPTION_MINUTES` | 45 | 120 | One adoption attempt. |
| `HEALTH_CODE_MAX_MINUTES` | 240 | 360 | The inspection. Left unset, it grows to eight times the Baseline, up to the limit ceiling and 20 minutes before the job ends. Without models it starts at 120. The workflow's `max-minutes`. |
| `HEALTH_CODE_TIMEOUT_MINUTES` | 270 | 350 | The CI job, the workflow's `timeout-minutes`. |
| `HEALTH_CODE_WAIT_MINUTES` | 270 | 350 | The wait step, the `timeout-minutes` of `action/wait`. |
| `HEALTH_CODE_MAX_COST_USD` | 60 | 500 | One inspection's model and sandbox spend. Without models it is 5, with a limit ceiling of 50. The workflow's `max-cost-usd`. |
| `HEALTH_CODE_REPAIR_COST_USD` | 25 | 150 | One repair attempt. |
| `HEALTH_CODE_ADOPTION_COST_USD` | 10 | 50 | One adoption attempt. |
| `HEALTH_CODE_WEEKLY_CAP_USD` | 150 | 5,000 | The weekly cost cap on every path of the dependency pull request workflow, its `weekly-cap-usd`. |
| `HEALTH_CODE_SANDBOX_VCPUS` | 4 | 16 | The repository sandbox's vCPUs, from 2. The workflow's `sandbox-vcpus`. |
| `HEALTH_CODE_SANDBOX_MEMORY_GIB` | 16 | 64 | The repository sandbox's memory in GiB, from 4. The workflow's `sandbox-memory-gib`. |
| `HEALTH_CODE_WORKSPACE_REPORT_MIB` | 64 | 256 | The report one workspace test runner writes, in MiB, from 1. The sandbox runs as many workspaces at once as its 256 MiB test capture holds at that size, and at most one per vCPU. |

The weekly cost cap counts actual spend, not each inspection's cost limit. See [Settings](#settings) for how a failed or stopped inspection counts.

## Upgrading to 1.0.0

Version 1.0.0 raised the default limits so a large repository can finish. Set the old value of a setting to keep it.

| Setting | Before 1.0.0 | 1.0.0 |
| --- | --- | --- |
| `HEALTH_CODE_INSTALL_MINUTES` | 10 | 45 |
| `HEALTH_CODE_TYPECHECK_MINUTES` | 2 | 30 |
| `HEALTH_CODE_TESTS_MINUTES` | 10 | 60 |
| `HEALTH_CODE_REPAIR_MINUTES` | 20 | 90 |
| `HEALTH_CODE_ADOPTION_MINUTES` | 10 | 45 |
| `HEALTH_CODE_MAX_MINUTES` | 60, and 30 without models | 240, and 120 without models |
| `HEALTH_CODE_TIMEOUT_MINUTES` | 75 | 270 |
| `HEALTH_CODE_WAIT_MINUTES` | 60, and 75 in `action/wait` | 270 |
| `HEALTH_CODE_MAX_COST_USD` | 15, and 0.25 without models | 60, and 5 without models |
| `HEALTH_CODE_REPAIR_COST_USD` | 4 | 25 |
| `HEALTH_CODE_ADOPTION_COST_USD` | 2 | 10 |
| `HEALTH_CODE_WEEKLY_CAP_USD` | 25 | 150 |
| `HEALTH_CODE_SANDBOX_VCPUS` | 2 | 4 |
| `HEALTH_CODE_SANDBOX_MEMORY_GIB` | 4 | 16 |

The model prices and input bound in [Setup](#setup) changed too. `claude-opus-5-5` now defaults to its own prices of 4 and 20 and its context window of 1,000,000 tokens. Every model had 10, 50 and 65,536 before.

The workflow's repair branches moved from `health-code/<dependency>-<version>` to `health-code/<base>/<dependency>-<version>`, so a repair on one base branch no longer replaces another's. When an earlier version's repair is still open on the old branch name against the same base branch, the next run pushes its patch to that branch and updates that pull request in place, so no second pull request opens. The status and the comment link it. `--pull-request` without a base branch keeps the old name.

## Unpublished checkout

Build the library with `bun run --cwd packages/health-code build`, then run `bun run --cwd apps/cli build`. Use `node packages/health-code/dist/cli/cli.js` in place of `npx health-code`. `bun run test:executable` also builds the standalone executable for your machine at `apps/cli/build/health-code-<version>-<platform>`.

MIT licensed.
