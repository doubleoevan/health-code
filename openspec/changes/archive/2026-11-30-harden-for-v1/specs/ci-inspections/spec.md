# Spec Delta

## ADDED Requirements

### Requirement: Give git and gh only the variables they need

When the command opens or updates a pull request, each `git` call SHALL receive only `PATH`, `HOME`, `XDG_CONFIG_HOME`, `SSH_AUTH_SOCK` and the proxy variables that are set. Each `gh` call SHALL receive those plus `GH_TOKEN`, `GITHUB_TOKEN` and `GH_CONFIG_DIR`. Neither SHALL receive `RUNTA_TOKEN`, a model setting or any other variable from the command's environment.

#### Scenario: Applying a model-written patch

- **WHEN** the command runs `git am` on a tested Patch with `RUNTA_TOKEN`, `GH_TOKEN` and `HEALTH_CODE_MODEL_HOST` in its environment
- **THEN** `git am` sees none of the three

#### Scenario: Opening the pull request

- **WHEN** the command runs `gh pr create`
- **THEN** gh sees `GH_TOKEN` and does not see `RUNTA_TOKEN` or any `HEALTH_CODE_` variable

### Requirement: Explain a Patch that no longer applies

When the tested Patch no longer applies to the branch the pull request targets, the command SHALL say so with the branch and the tested commit, and tell the caller to run the check again. It SHALL keep the sign-in advice for a missing git or gh, or a failed sign-in.

#### Scenario: The base branch moved

- **WHEN** `git am` fails because the base branch changed the files the Patch touches
- **THEN** the command says the tested Patch no longer applies to that branch, names the tested commit and says to run the check again

#### Scenario: gh is not signed in

- **WHEN** `gh pr create` fails because gh has no credential
- **THEN** the command gives the sign-in advice as before

### Requirement: Read a dependency from another source as no single upgrade

The target reader SHALL answer that a pull request holds no single upgrade when its head adds, removes or changes a dependency that the registry does not serve, such as one from a git address, a URL or a local path. A change includes a new address and a new lockfile resolution of the same address.

#### Scenario: A dependency from a git address

- **WHEN** a pull request moves `widget` from 1.2.0 to 2.0.0 and adds `foo` from `github:user/foo#abc1234`
- **THEN** the reader answers that there is no single upgrade

#### Scenario: A git dependency moves to a new reference

- **WHEN** a pull request moves `widget` from 1.2.0 to 2.0.0 and changes `gadget` from `github:example/gadget#v1` to `#v2`, or only its lockfile resolution moves to a new commit
- **THEN** the reader answers that there is no single upgrade

### Requirement: Set the CI command's limits

The `check` command SHALL read the Inspection's cost and time, each check limit and the sandbox size from settings, each with the default and the ceiling the limits table gives. The GitHub Action and the dependency pull request workflow SHALL pass the same settings through.

#### Scenario: Defaults

- **WHEN** a CI caller sets no limit
- **THEN** the Inspection allows $60 and at least 4 hours in a 4 vCPU, 16 GiB sandbox

#### Scenario: A caller lowers the cost

- **WHEN** the caller sets `HEALTH_CODE_MAX_COST_USD` to 10
- **THEN** the Inspection stops paid work before it would spend more than $10
