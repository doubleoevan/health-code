# Spec Delta

## MODIFIED Requirements

### Requirement: Isolate setup from repository execution

The provider SHALL create the repository sandbox with no inbound access and an empty egress allowlist, and confirm that policy before any command runs. Provisioning SHALL reach only the image's package mirrors, `registry.npmjs.org` and `github.com`, through a confirmed allowlist. Before executing any repository-controlled configuration, install, test or script, it SHALL replace and confirm the complete network policy with trusted package-registry hostnames only. Repository commands SHALL have no application secrets, real control-plane credentials or usable model binding. Only isolated trusted agent inference may temporarily use the separately verified model-host policy.

#### Scenario: The runtime starts closed

- **WHEN** the provider creates a repository sandbox
- **THEN** the create request carries an empty allowlist and no inbound access, and the provider reads the policy back before the first command

#### Scenario: Provisioning reaches only its hosts

- **WHEN** provisioning installs system packages, downloads the package managers and fetches the inspected commit
- **THEN** the confirmed policy allows only the mirrors named in the image's apt sources, `registry.npmjs.org` and `github.com`

#### Scenario: A provisioning download fails once

- **WHEN** one download or one apt request fails with a transient network error
- **THEN** provisioning retries it up to three times before setup fails

#### Scenario: Initial network access ends

- **WHEN** setup finishes
- **THEN** the effective policy allows the selected public registries, excludes GitHub, and the first repository command follows confirmation of that policy.

#### Scenario: Control state cannot be verified

- **WHEN** the provider cannot establish credential isolation or verify the requested network policy
- **THEN** it destroys the sandbox and reports a typed failure before executing repository code.

#### Scenario: Placeholder environment

- **WHEN** repository code or its example environment file names a required variable
- **THEN** the guest receives an inert placeholder for a statically discoverable application variable and reserved runtime controls keep their trusted settings.

#### Scenario: Caller-supplied test values

- **WHEN** a caller supplies non-secret application values
- **THEN** repository commands receive those values in place of placeholders, and a name reserved for runtime controls fails before any sandbox is allocated.

### Requirement: Own and recover one model request sandbox per Inspection

An Inspection SHALL lazily allocate at most one Model Request Sandbox at the first eligible request and reuse it until teardown. The provider SHALL identify it as a sibling of the Inspection’s repository sandbox under the same owner prefix. The engine SHALL attempt cleanup of both resources independently on every exit.

#### Scenario: No request qualifies

- **WHEN** the Inspection finishes without an eligible model request
- **THEN** it allocates no model request sandbox and incurs no model request sandbox charge.

#### Scenario: Two requests arrive together

- **WHEN** the first two eligible requests for the same Inspection arrive concurrently
- **THEN** they share one allocation and each executes under its own verified route.

#### Scenario: A callback or Inspection fails after allocation

- **WHEN** creation is ambiguous, a callback throws, the caller cancels, or the deadline expires
- **THEN** cleanup attempts revocation and deletion of every possibly allocated resource within the cleanup allowance. Failure of one cleanup does not suppress the other. A typed failure identifies every unresolved resource.

#### Scenario: Reaping similarly named runtimes

- **WHEN** recovery lists a repository sandbox and its model request sandbox sibling for an interrupted Inspection
- **THEN** the reaper recognizes both from the owning namespace and exact Inspection identity, even when the creation response was lost. It preserves live siblings, lookalike names, other deployments and other active CI runs.

#### Scenario: Model request sandbox call deadline

- **WHEN** a summary or Code Feature Match is dispatched through the model request sandbox
- **THEN** the call has at most 5 minutes and ends sooner when the remaining Inspection work time expires. The teardown reserve remains available.

## ADDED Requirements

### Requirement: Reclaim a repository sandbox that a killed command left

The CI command SHALL record each repository sandbox it creates before the create request and remove the record once deletion is confirmed, the same way it records a Model Request Sandbox. On start it SHALL delete every recorded runtime whose owning process is gone, and every Health Code runtime in the account older than the Inspection ceiling plus the cleanup allowance.

#### Scenario: A laptop run is killed

- **WHEN** a `health-code check` process is killed after creating its repository sandbox and the command starts again on the same machine
- **THEN** the new process deletes the old runtime and its record before it creates anything

#### Scenario: A hosted runner job is killed

- **WHEN** a GitHub-hosted job is killed and leaves a runtime that is older than the Inspection ceiling plus the cleanup allowance
- **THEN** the next command that starts in the same account deletes it, and leaves younger runtimes that another job can still own

### Requirement: Size the repository sandbox

The repository sandbox SHALL default to 4 vCPUs and 16 GiB of memory for the CI command and the site. A caller SHALL be able to choose from 2 to 16 vCPUs and from 4 to 64 GiB. The cost estimate SHALL use the chosen size.

#### Scenario: The default size

- **WHEN** a CI caller sets no sandbox size
- **THEN** the repository sandbox has 4 vCPUs and 16 GiB, and the cost estimate prices that size

#### Scenario: A larger size

- **WHEN** a CI caller sets 8 vCPUs and 32 GiB
- **THEN** the runtime has that size and the Inspection's sandbox reservation prices it

#### Scenario: A size past the ceiling

- **WHEN** a caller asks for 128 GiB
- **THEN** the command exits before any sandbox exists and names the 64 GiB ceiling
