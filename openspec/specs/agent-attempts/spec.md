# agent-attempts Specification

## Purpose
Let a caller fund bounded work to repair a confirmed dependency break or adopt a verified feature in its repository.

## Requirements

### Requirement: Dispatch four caller-selected roles

A configured Inspection SHALL use the caller’s models, endpoints and pricing. Release summaries and Code Feature Matches SHALL use the caller’s process by default, or a Model Request Sandbox when selected. Repair and Feature adoption SHALL execute inside the repository sandbox with bounded editing and checking tools.

#### Scenario: Two consumers choose different routes

- **WHEN** one caller supplies local model handles and another selects the model request sandbox with a custom OpenAI-compatible model route
- **THEN** each role uses its caller’s selected model and execution location. Credentials, responses and usage stay isolated between callers.

The public Agent Attempt role IDs SHALL be `repair` and `featureAdoption`. Their display labels SHALL be **Repair** and **Feature adoption**. Each role accepts `maxTurns` as its turn limit.

#### Scenario: Existing callers upgrade the library

- **WHEN** the web app or another library caller supplies existing model handles and omits `callerModelExecution`, or explicitly selects `"local"`
- **THEN** the caller receives the same version 2 model behavior with a provider that has no model request sandbox capability. A model-free caller still receives the version 1 contract.

#### Scenario: A caller selects the model request sandbox

- **WHEN** `callerModelExecution` is `"modelRequestSandbox"` and the two caller-side roles supply valid serializable routes and prices
- **THEN** the library sends each eligible role through the model request sandbox. It builds and validates each bounded, nonce-fenced prompt and result by the same rules as local mode. Repair and Feature adoption continue using their own credential sessions.

#### Scenario: One summary informs one match request

- **WHEN** an Upgrade has release notes and inspected usage
- **THEN** its summary is processed before its separate matching request. Each role has its own pricing, model receipt, output bound and validated citations. An Upgrade with no usage skips matching. Missing release evidence skips both requests.

#### Scenario: Incompatible caller options

- **WHEN** a caller selects model request sandbox execution with local handles, invalid routes or a provider lacking the capability
- **THEN** the library returns a typed configuration error before allocating resources or sending paid requests. Model request sandbox authentication and transport failures never trigger a local model request.

### Requirement: Admit and account for paid work

The engine SHALL enforce caller time, cost and turn limits, including retries, across the Inspection and each Agent Attempt. It SHALL reserve an upper bound before dispatch, computed from the measured size of the prompt and the reply bound at the role's prices, and record per-step token usage, timing, charge basis and unresolved cost. Unavailable usage SHALL never appear as zero spend.

#### Scenario: An Inspection with models uses the defaults

- **WHEN** the caller supplies structured models and omits limits
- **THEN** the Inspection allows $60 total and 4 hours, or more after a slow Baseline, a repair attempt allows 40 turns, 90 minutes and $25, and a feature adoption attempt allows 25 turns, 45 minutes and $10. Each repair or feature adoption reply allows up to 32,000 output tokens. The engine reserves the maximum charge before dispatch and bills actual usage when available.

#### Scenario: Caller lowers one or more caps

- **WHEN** a caller sets `limits.agent.repair.maxTurns` to eight and limits the Inspection to $3
- **THEN** repair stops by its eighth turn or an earlier applicable limit, and every role shares the remaining $3 with VM work and cleanup.

#### Scenario: A call would exceed the remaining budget

- **WHEN** the bounded maximum request cost would consume cleanup funds or exceed an attempt or inspection ceiling
- **THEN** no request starts, the stop reason appears in the timeline and the sandbox can be released.

#### Scenario: A model reply is lost

- **WHEN** a paid request lacks authoritative usage
- **THEN** its reservation remains visible as a bound, further paid work for the attempt stops, and delayed telemetry cannot retroactively authorize work.

#### Scenario: An adoption turn on the site

- **WHEN** the site runs a feature adoption attempt at its default limits
- **THEN** the attempt's first turn fits its reservation and is sent

### Requirement: Repair confirmed upgrade failures

The repair agent SHALL work from the confirmed failing upgrade, its evidence and its cited release changes. The engine SHALL accept a repair only when applicable checks and the final patch check pass. Each new direct dependency SHALL carry its own flagged commit, reason and reviewed install evidence.

#### Scenario: Replacement library is needed

- **WHEN** a repair replaces a removed API with a new direct dependency
- **THEN** the accepted fix identifies the dependency, version, reason and flagged commit on its Verdict.

#### Scenario: Attempts exhaust their ceiling

- **WHEN** a confirmed failure persists at the ceiling
- **THEN** the result gives the failing tests or diagnostics, supported breaking-change diagnosis and attempted fixes, without a partial patch.

### Requirement: Retain demonstrably simpler feature adoption

Feature adoption SHALL begin only from an Upgrade that passed its checks. It SHALL retain a feature Patch only when applicable checks stay green, the final patch check passes and the feature removes production source lines, a direct dependency or a deprecated call relative to that upgrade.

#### Scenario: Fewer production lines with the same tests

- **WHEN** a matched feature replaces a workaround, meets the normalized line metric and passes verification
- **THEN** the feature Patch records the before/after metric and applies on top of the accepted upgrade.

#### Scenario: Feature edit lacks a benefit

- **WHEN** an adoption changes formatting only, fails tests or exhausts its budget
- **THEN** the Code Feature Match keeps its permalink and reason, and the green upgrade and its Patch remain available.

### Requirement: Skip feature work when the caller allows no feature matches

When a caller sets the feature match limit to zero, the engine SHALL send no Code Feature Match request, run no Feature adoption and reserve no Feature adoption cost. It SHALL still request the release summary and run the repair.

#### Scenario: Limit of zero

- **WHEN** an Inspection runs with a feature match limit of zero and an Upgrade's tests fail
- **THEN** the model usage lists the release summary and the repair only, and the Upgrade has no Code Feature Match

#### Scenario: Budget

- **WHEN** an Inspection with a feature match limit of zero is admitted
- **THEN** its reserved upper bound includes no Feature adoption attempt

#### Scenario: Default limit

- **WHEN** a caller sets no feature match limit
- **THEN** matching and Feature adoption run as before

### Requirement: Name the attempt limit as the stop reason

When an Agent Attempt's own time, turn or cost limit ends it, inside a check, a model request or between turns, the attempt and the Inspection Report SHALL record "No verified repair within the attempt limits", or "No verified feature adoption within the attempt limits" for a feature adoption attempt. They SHALL name the limit that ended it, its value, how long the attempt ran and the setting that raises it.

#### Scenario: The time limit expires inside a check

- **WHEN** a repair attempt's time limit expires while its tests run
- **THEN** the Verdict is Can't fix, the attempt and the report say "No verified repair within the attempt limits" and name the attempt time limit

#### Scenario: The cost limit ends an attempt

- **WHEN** a repair attempt's next model turn would pass its cost limit
- **THEN** the attempt and the report say "No verified repair within the attempt limits" and record the repair cost limit, its value and `HEALTH_CODE_REPAIR_COST_USD`. The Verdict is Can't fix when the attempt sent a turn before, and Untested when it sent none

#### Scenario: The Final patch check after a long attempt

- **WHEN** a repair attempt used its whole time and its last turn produced a candidate
- **THEN** the Final patch check gets its own Baseline-sized limits and does not inherit the attempt's remaining time

### Requirement: Stop an attempt before a check it cannot hold

A check the attempt's remaining time cannot hold SHALL NOT start. It SHALL end the attempt with the attempt limit reason. "Inspection interrupted" SHALL be reserved for a caller's stop and the Inspection limit.

#### Scenario: Too little time for the tests

- **WHEN** a repair attempt has 2 minutes left and its tests are sized at 20 minutes
- **THEN** the tests do not start and the attempt says "No verified repair within the attempt limits", never "Inspection interrupted"

### Requirement: Bound each role's input and prices separately

Each of the four model roles SHALL have its own input token bound and its own input and output prices. The input bound SHALL default to the model's context window for a model the engine knows and to 200,000 tokens otherwise. The prompt each role sends SHALL be sized from its own bound.

#### Scenario: A known model

- **WHEN** the repair role uses `claude-opus-5-5` and the caller sets no bound or price
- **THEN** its input bound is 1,000,000 tokens and its prices are $4 and $20 per million tokens

#### Scenario: A role-specific bound

- **WHEN** the caller sets `HEALTH_CODE_REPAIR_MAX_INPUT_TOKENS` to 150000
- **THEN** only the repair role uses that bound

#### Scenario: A prompt larger than the old bound

- **WHEN** a repair prompt's evidence is 200,000 bytes
- **THEN** the agent receives all of it

### Requirement: Rank prompt files by the latest diagnostics

When an Agent Attempt fits files into a turn's prompt, it SHALL rank first the files named by the latest check failure, then the files named by the confirmed diagnostics and the Code Feature Match.

#### Scenario: A new failure after a turn

- **WHEN** a repair turn's edit fixes the first type error and the next check fails in a different file
- **THEN** the next turn's prompt includes that file before the files the first diagnostics named

#### Scenario: Failing tests named in the diagnostics

- **WHEN** a check fails tests whose runner output gives only counts
- **THEN** the diagnostics name each failing test by its path from the repository root and its name, up to 20 tests and 300 characters each, and mark the tests the Baseline also fails
