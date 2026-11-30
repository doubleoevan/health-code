# Spec Delta

## MODIFIED Requirements

### Requirement: Establish a comparable Baseline

The engine SHALL capture install, applicable typecheck, and test results at the inspected commit before attributing failures to upgrades. When the Baseline tests fail, the engine SHALL run them a second time and treat as a Baseline failure only a test or file-load error that fails in both runs. A failed Baseline install SHALL prevent upgrade checks. If the install succeeds and the required Baseline build fails, Health Code SHALL retain independent upgrade install and test evidence and mark the overall comparison partial. A failed Baseline typecheck whose errors are all identified by file and message SHALL remain comparable.

#### Scenario: Broken Baseline install

- **WHEN** frozen install fails and any retry without install scripts also fails
- **THEN** the report lists each selected upgrade as skipped and explains why

#### Scenario: Broken Baseline build

- **WHEN** frozen install succeeds and the required Baseline build fails without identified errors
- **THEN** the report shows the independent install and test results, the skipped typecheck and an Untested Verdict

#### Scenario: Sandbox loss during checks

- **WHEN** the sandbox becomes unavailable after checkout and network lockdown and deletion succeeds
- **THEN** the engine may start one replacement under the original time and spend limits, use the same commit, lock the network, measure its baseline again and finish outstanding upgrades serially. Untouched upgrades precede the interrupted target. A partial report retains completed evidence and lists selected upgrades that never started

#### Scenario: Known Baseline failures

- **WHEN** the Baseline has named failing tests or file-load failures in both of its test runs
- **THEN** the Inspection Report retains their identities and excludes those failures when comparing the upgraded project

#### Scenario: A test that flaked in the Baseline

- **WHEN** the first Baseline run fails tests `existing` and `flaky`, the second fails only `existing`, and the upgrade fails `flaky` in both of its runs
- **THEN** only `existing` is excluded, `flaky` is recorded as unconfirmed in the Baseline and the Upgrade Check attributes `flaky` to the upgrade

#### Scenario: A Baseline that passes on its second run

- **WHEN** the first Baseline test run fails and the second passes
- **THEN** the Baseline tests pass and the first run's failures are recorded as unconfirmed

#### Scenario: Known Baseline type errors

- **WHEN** the Baseline typecheck reports only identified errors and the upgraded project reports the same errors
- **THEN** the Upgrade Check excludes them and runs its tests. A new error is confirmed and can be repaired

### Requirement: Bound each check step by its own limit

Each install, typecheck and tests step SHALL run within its own limit inside the inspection limit. The Baseline's steps SHALL use their default limits and every later step SHALL use the limit sized from the same Baseline step. When a check step reaches its own limit first, the engine SHALL record that check as untested with the `command-timeout` reason and a detail that names the step, its limit, how long it ran and the setting that raises it, then continue. It SHALL NOT report that the inspection reached its time limit.

#### Scenario: Default limits

- **WHEN** the caller sets no `limits.timeouts` or `limits.maxDurationMs`
- **THEN** the Baseline install gets 45 minutes, the Baseline typecheck 30 minutes, each Baseline test run 60 minutes and the inspection at least 2 hours, or at least 4 hours with models, sized from the Baseline

#### Scenario: Baseline install reaches its limit

- **WHEN** the Baseline install runs past the install limit while the inspection has time left
- **THEN** the Baseline install is untested with the `command-timeout` reason and a detail such as "The install ran 45 minutes and reached its 45-minute limit. Raise HEALTH_CODE_INSTALL_MINUTES or limits.timeouts.install to give it more.", the selected upgrades are skipped because the Baseline is unusable and the report has no stop reason

#### Scenario: Upgrade check reaches its limit

- **WHEN** an upgrade's install or tests run past their sized limit
- **THEN** that check is untested with the `command-timeout` reason and the inspection goes on to the next upgrade

#### Scenario: Next check waits for the sandbox

- **WHEN** a Baseline typecheck runs past its limit and the sandbox ends the command a moment later
- **THEN** the typecheck is untested, the tests start only after the sandbox ends the command and the inspection does not stop with a busy sandbox

#### Scenario: Inspection limit ends a step

- **WHEN** the inspection limit ends a step before the step's own limit
- **THEN** the inspection stops with a reason that names the inspection limit, its value, the step that was running and the setting that raises it, and keeps its partial report as before
