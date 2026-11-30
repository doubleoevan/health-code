# inspection-limits Specification

## Purpose
Owns every time, spend and size limit across the library, the CI command and the site: the defaults sized for a large monorepo, the hard limit ceilings, checks sized from the Baseline, how spend is counted when an Inspection fails and how a report names a limit that was reached.

## Requirements

### Requirement: Size every default for a large monorepo

Every time, spend and size default SHALL fit a monorepo with 2,000 workspaces, a 45 minute cold install and a 60 minute test run on a slow sandbox. A repository that upgrades cleanly SHALL NOT end Untested or Can't fix because a default was reached. The defaults SHALL be the values the design's limits table lists, and the CI guide and the README SHALL list each one beside its previous value.

#### Scenario: The CarlNotes floor

- **WHEN** a repository with 5,593 tests, a 61 second Baseline install and a 100 second test run is inspected on the default settings
- **THEN** no check, attempt, Inspection or spend default is reached

#### Scenario: Three times the old limits

- **WHEN** a fake project's install, typecheck and tests each take three times the previous default limit
- **THEN** the Inspection still produces a tested Patch on the default settings

#### Scenario: Inspection defaults

- **WHEN** a caller supplies models and sets no limits
- **THEN** the Inspection allows $60 and at least 4 hours, and without models at least 2 hours

### Requirement: Size the Inspection from the Baseline

When the Baseline ends, an Inspection on the default time SHALL get the larger of that default and eight times the Baseline's measured total of install, typecheck and test runs. It SHALL never pass the inspection limit ceiling, the time the remaining spend can pay for or, in CI, the job's time less the CI abort margin.

#### Scenario: A fast Baseline

- **WHEN** the Baseline takes 5 minutes on the default settings with models
- **THEN** the Inspection keeps 4 hours

#### Scenario: A slow Baseline

- **WHEN** the Baseline takes 40 minutes on the default settings with models
- **THEN** the Inspection gets 320 minutes, and its repair attempts run on that time

#### Scenario: The limit ceiling

- **WHEN** the Baseline takes 60 minutes
- **THEN** the Inspection gets its 6 hour limit ceiling, or in CI the job's time less the CI abort margin

### Requirement: Keep a caller's own Inspection time

An Inspection whose caller set its time SHALL keep that value: a library caller's `limits.maxDurationMs` or the CI command's `HEALTH_CODE_MAX_MINUTES`. The site's `HEALTH_CODE_MAX_DURATION_MS` SHALL set its Inspections' starting inspection limit, which the Baseline can extend up to the site's 4 hour limit ceiling.

#### Scenario: A caller's own time

- **WHEN** the caller sets the Inspection time to 30 minutes and the Baseline takes 10 minutes
- **THEN** the Inspection keeps 30 minutes

### Requirement: Size each check from the Baseline

The Baseline's install, typecheck and test steps SHALL use their default limits. Each later install, typecheck and test step of the same Inspection SHALL get its Baseline-sized limit: the larger of its Baseline-sized floor and five times the measured duration of the same Baseline step, and never more than that step's limit ceiling. A check inside an Agent Attempt or the Final patch check SHALL get the same limit.

#### Scenario: A fast Baseline

- **WHEN** the Baseline tests took 40 seconds
- **THEN** each Upgrade Check's tests get the 20 minute floor

#### Scenario: A slow Baseline

- **WHEN** the Baseline tests took 12 minutes
- **THEN** each Upgrade Check's tests get 60 minutes

### Requirement: Start a check inside an attempt only when it fits

A check inside an Agent Attempt SHALL start only when the attempt has at least as much time left as the same Baseline step took. Otherwise the attempt SHALL end at its time limit.

#### Scenario: A check inside an attempt

- **WHEN** the Baseline tests took 10 minutes and a repair attempt has 11 minutes of its own time left
- **THEN** the tests start with their Baseline-sized limit and the attempt ends after the check if its time is gone

#### Scenario: An attempt with too little time for a check

- **WHEN** the Baseline tests took 10 minutes and a repair attempt has 5 minutes of its own time left
- **THEN** the tests do not start, and the attempt ends with "No verified repair within the attempt limits" and names its time limit

### Requirement: Keep every limit a setting under a hard limit ceiling

Every time, spend and size limit SHALL be a setting the caller can lower to its floor and raise up to its hard limit ceiling. A value below the floor, above the limit ceiling, negative or not a number SHALL be rejected before any sandbox is allocated, with a message that names the setting and its range. A value of zero SHALL mean zero for a limit with no floor. The sandbox's floors are 2 vCPUs and 4 GiB of memory.

#### Scenario: A caller lowers a limit

- **WHEN** a CI caller sets the Inspection cost to $5
- **THEN** the Inspection stops paid work before it would spend more than $5

#### Scenario: A caller exceeds a limit ceiling

- **WHEN** a caller sets the tests limit to 10 hours
- **THEN** the command exits before any sandbox exists and says the tests limit is at most 3 hours

### Requirement: Name the limit that was reached

When a limit ends a check, an Agent Attempt, an upgrade menu or the Inspection, the Inspection Report SHALL record the limit's name, its value, how long the step ran and the setting that raises it, and the customer copy SHALL say the same. A reached limit SHALL never be reported as a failure of the Upgrade.

#### Scenario: A check reaches its limit

- **WHEN** an Upgrade Check's tests reach their 20 minute limit
- **THEN** the Upgrade is Untested and the report says the tests ran 20 minutes, reached their 20 minute limit and that `HEALTH_CODE_TESTS_MINUTES` or `limits.timeouts.tests` raises it

#### Scenario: The Inspection reaches its limit

- **WHEN** the Inspection limit ends the Baseline install
- **THEN** the stop reason names the Inspection limit, its value, the install's running time and the setting that raises it

### Requirement: Count a failed Inspection at what it spent

An Inspection that fails, is stopped or is killed SHALL count toward a weekly cost cap or a daily cost budget at the spend it measured: the sandbox time it held at the provider's price, the model usage it settled and the reservation of any model call whose usage never arrived. It SHALL count at its cost limit only when no measurement of any kind survives.

#### Scenario: A sandbox fails to start

- **WHEN** an Inspection fails during setup after 40 seconds of sandbox time and no model call
- **THEN** the week's total grows by the price of 40 seconds of sandbox time

#### Scenario: A CI job is killed

- **WHEN** the runner kills the inspect job after it settled $3 of model usage
- **THEN** the week's total grows by $3 plus the sandbox time the job held
