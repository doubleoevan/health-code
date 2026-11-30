# Spec Delta

## ADDED Requirements

### Requirement: Review edits inside describe blocks

The test review SHALL apply its changed-expectation and added-coverage rules inside `describe("literal", fn)` blocks at any depth, as it does to top-level `test` and `it` calls. A renamed block, an edit outside one named test, a hook change and any `.each`, `.skip`, `.only` or `.todo` case SHALL be rejected with a message that says the edit must stay inside one named test.

#### Scenario: One changed literal inside a describe block

- **WHEN** a repair changes one documented expected value in `describe("widget", () => { it("renders", ...) })`
- **THEN** the review accepts it as a changed expectation and the Verdict can be Fixed with test changes

#### Scenario: A case added inside a describe block

- **WHEN** a repair adds a named `it` with an assertion inside an existing `describe` block and changes nothing else
- **THEN** the review accepts it as added coverage

#### Scenario: A renamed block

- **WHEN** a repair renames the `describe` block that holds the changed expectation
- **THEN** the review rejects the edit

### Requirement: Rerun a new failure in the Final patch check

When the Final patch check finds a new failure, it SHALL restore the tested tree, install, typecheck and test it once more, and accept the Patch only when the second run has no new failure. Its own limit SHALL hold both runs: twice the sized install, its observer, the sized typecheck and one sized test run. The rerun SHALL get at least one whole run's time from its start, inside the Inspection's limit. It SHALL record what failed only once.

#### Scenario: A flake in the Final patch check

- **WHEN** the Final patch check's first test run fails one test and its second run passes
- **THEN** the Patch is exported and the report records the test as unconfirmed

#### Scenario: A first run that used its whole time

- **WHEN** the Final patch check's first run uses its full sized time and fails one new test
- **THEN** the rerun still gets its whole sized test limit, passes and exports the Patch

#### Scenario: Two different flakes

- **WHEN** the first run fails test A and the second fails test B
- **THEN** no Patch is exported

### Requirement: Withhold a Patch only for a credential or its size

The engine SHALL withhold a Patch's mailbox only when it holds a credential shape or passes the Patch size limit. The host SHALL stop reading an export at that limit, which defaults to 16 MiB and a caller can raise to 64 MiB with `limits.maxPatchBytes`. A dependency, workspace or identifier whose name contains a word such as token, secret or password SHALL NOT withhold it.

#### Scenario: Upgrading jsonwebtoken

- **WHEN** a tested Patch changes `"jsonwebtoken": "^9.0.2"` in a manifest and its lockfile entry
- **THEN** the Patch is exported

#### Scenario: A Patch past its size limit

- **WHEN** a tested Patch's export passes 16 MiB on the default settings
- **THEN** the host stops reading it, no Patch is exported and the report says "The tested patch is larger than 16 MiB. Raise limits.maxPatchBytes to export it."
