# Spec Delta

## MODIFIED Requirements

### Requirement: Report the inspection on the pull request head

The workflow SHALL set a commit status named `health-code` on the dependency pull request's head: `pending` when an Inspection starts, then `success` for Passes as is, `failure` for Fixed, Fixed with test changes and Can't fix, and `error` for Untested or when no Inspection ran. For Fixed and Fixed with test changes the status SHALL link to Health Code's pull request and say the fix is there. A cancelled or failed job SHALL still end the status.

#### Scenario: An Inspection runs

- **WHEN** an Inspection starts and later ends with the Verdict Passes as is
- **THEN** the head shows `pending` and then `success` with the Verdict

#### Scenario: The fix lives in Health Code's pull request

- **WHEN** an Inspection ends with the Verdict Fixed and Health Code opens pull request 42
- **THEN** the dependency pull request's head shows `failure` with "Verdict: Fixed. The fix is in #42", the status links to pull request 42 and the wait step ends as inspected

#### Scenario: A fix with no pull request

- **WHEN** an Inspection ends with the Verdict Fixed and no pull request could be opened
- **THEN** the head shows `failure` with "Verdict: Fixed. No pull request holds the fix" and links to the workflow run

#### Scenario: The job is cancelled

- **WHEN** the inspection job is cancelled or fails after the status is `pending`
- **THEN** the status becomes `error` and says the Inspection did not finish

#### Scenario: A rebase after an Inspection

- **WHEN** a new head arrives on a dependency pull request whose dependency and version are marked
- **THEN** the new head gets the mark's result as its status, with no Inspection and without waiting behind a running one

### Requirement: Cap the week's spend

The workflow SHALL keep the running model and sandbox cost of the week's Inspections in the caller's repository and start none on any of its paths once the total reaches `weekly-cap-usd`. A cap of zero SHALL start none, and a negative cap or one that is not a number SHALL fail the workflow with a message that names the setting. A pull request that would have started one SHALL get the `error` status, and one comment unless `at-cap` is `status`. The form SHALL stay outside the cap.

#### Scenario: Under the cap

- **WHEN** the week's total is below the cap
- **THEN** an Inspection starts and its cost is added when it ends

#### Scenario: At the cap

- **WHEN** the week's total has reached the cap and a major dependency pull request opens
- **THEN** no Inspection starts, no mark is recorded, the status says the cap is reached and the pull request gets one comment

#### Scenario: A cap of zero

- **WHEN** the caller sets `weekly-cap-usd` to 0 and a major dependency pull request opens
- **THEN** no Inspection starts and the status says the cap is reached

#### Scenario: A negative cap

- **WHEN** the caller sets `weekly-cap-usd` to -5
- **THEN** the select job fails with "HEALTH_CODE_WEEKLY_CAP_USD must be zero or more dollars." and starts nothing

#### Scenario: A new week

- **WHEN** a new ISO week starts and the pull request's CI finishes red again or a person adds the label
- **THEN** the total starts from zero and the Inspection can start

#### Scenario: An Inspection without a measured cost

- **WHEN** an Inspection ends without a cost in a report because it failed or the job was killed
- **THEN** the week's total grows by the spend the command recorded: the model usage it settled and the sandbox time it held at the provider's price

### Requirement: Apply the caller's settings

The workflow SHALL accept these settings, each with a default: the Major path (on), the Red path (on) and its checks (all), the label (`health-code`), feature Patches on the automatic paths (off), the weekly cap ($150) and what a pull request gets at the cap (a comment), the time limit (270 minutes), the Inspection cost ($60), the sandbox size (4 vCPUs and 16 GiB) and one Inspection at a time (on).

#### Scenario: Several majors at once

- **WHEN** five major dependency pull requests open in a minute with `one-at-a-time` on
- **THEN** five Inspections run one after another and none is dropped

#### Scenario: The time limit

- **WHEN** an Inspection reaches the time limit
- **THEN** it stops, deletes its sandboxes and the status and comment name the limit, its value and the setting that raises it

#### Scenario: A time limit past the hosted runner's

- **WHEN** the caller sets `timeout-minutes` above 350
- **THEN** the workflow fails before the inspect job and names the 350 minute ceiling

### Requirement: Check the upgrade and open Health Code's pull request

The workflow SHALL run the check for the target's dependency and version at the pull request's base commit and open the tested Patch as a pull request on `health-code/<base>/<dependency>-<version>` against the dependency pull request's base branch when the Verdict is not Passes as is. When an open pull request in the repository already has the head `health-code/<dependency>-<version>` and the same base, it SHALL push the Patch to that branch and update that pull request instead of opening another, and the status and comment SHALL link it. On the Major and Red paths it SHALL test the upgrade only, unless the caller turns feature Patches on. It SHALL change nothing on the dependency pull request's branch.

#### Scenario: The upgrade is repaired

- **WHEN** the Inspection ends with the Verdict Fixed
- **THEN** Health Code's pull request holds the upgrade Patch and the dependency pull request's branch is unchanged

#### Scenario: A dependency pull request against a release branch

- **WHEN** a dependency pull request targets `release/1.x` and the Inspection ends with the Verdict Fixed
- **THEN** Health Code's pull request targets `release/1.x`

#### Scenario: A repair opened before 1.0.0

- **WHEN** an open pull request on `health-code/vite-6.0.0` targets `main` and a new Inspection of the same upgrade into `main` ends with the Verdict Fixed
- **THEN** that pull request is updated with the new Patch, no second pull request opens and the status links it

#### Scenario: The upgrade passes as is

- **WHEN** the Inspection ends with the Verdict Passes as is
- **THEN** no pull request is opened and the comment says the upgrade passed as is

#### Scenario: Feature Patches are on

- **WHEN** the caller sets `feature-patches` to true and the Red path starts an Inspection
- **THEN** the check also runs Code Feature Matches and Feature adoption

#### Scenario: The version is rejected

- **WHEN** the head installs a version the Minimum release age does not allow yet
- **THEN** no sandbox is allocated and the comment says the version was rejected and why

## ADDED Requirements

### Requirement: Read every page of a listing

The workflow and the wait step SHALL read every page of the check runs, the spend records, the comments, a failed run's pull requests and the head's statuses. A listing longer than its bound SHALL fail closed with a message instead of answering from the first page. The comments are the exception: when Health Code's own comment is not among the first 1,000, the workflow SHALL post a new one.

#### Scenario: A pull request with 101 check runs

- **WHEN** a head has 100 passing check runs and the failing `test` check is the 101st
- **THEN** the Red path starts an Inspection

#### Scenario: 101 spend records

- **WHEN** the week holds 101 spend records of $1 each
- **THEN** the week's total is $101

#### Scenario: 101 other comments

- **WHEN** a pull request has 100 comments from other accounts and Health Code reports twice
- **THEN** the pull request holds one Health Code comment

#### Scenario: 101 statuses

- **WHEN** the head has 100 other status contexts and `health-code` is `failure`
- **THEN** the wait step ends as inspected

### Requirement: Wait only for a status the step can read

The wait step SHALL treat a timed-out request, a dropped request or a 5xx answer from the status listing as no status yet and keep polling until its time limit. It SHALL stop on a 4xx answer with an error that names GitHub's status. A 401 or 403 SHALL name the rejected token and the permissions the CI guide lists, and a 429 SHALL say the request limit is used up.

#### Scenario: GitHub has an outage

- **WHEN** the status listing answers 502 twice and then shows `health-code` as `failure`
- **THEN** the wait step ends as inspected

#### Scenario: The status listing is not found

- **WHEN** the status listing answers 404
- **THEN** the wait step stops at once and its error names the 404

### Requirement: Accept a locked version with build metadata

The decision passed from the select job to the inspect job SHALL accept a locked version with prerelease and build metadata, such as `1.2.3-rc.1+build.5`, and reject anything outside npm's version grammar.

#### Scenario: Build metadata

- **WHEN** the base locks `widget` at `1.2.3+build.5` and a person adds the label
- **THEN** the decision validates and the Inspection starts
