# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
- **THEN** the Final patch check gets its own sized limits and does not inherit the attempt's remaining time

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
