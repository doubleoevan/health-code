# sandbox-execution Specification

## Purpose
Give inspection checks a disposable execution environment with bounded resources and evidence of what an installer attempted.

## Requirements

### Requirement: Interchangeable sandbox providers

Providers SHALL support an authenticated availability check, sandbox creation, bounded command execution, file reads and writes, complete network policy replacement, reading attempted connections and filesystem changes for an observed command, and destruction. The production and fixture providers SHALL satisfy the same behavioral contract.

An inspection SHALL use the production provider with `RUNTA_TOKEN` when the caller supplies no provider.

#### Scenario: Cheap credential check

- **WHEN** a consumer probes the provider with a missing, rejected, or expired token
- **THEN** it receives a typed availability error without allocating a sandbox or exposing the token

#### Scenario: Offline contract

- **WHEN** preflight runs without credentials
- **THEN** the shared contract runs against local fixture projects and canned evidence, skips the production provider, and executes no fixture scripts on the host

### Requirement: Isolate setup from repository execution

The provider SHALL create the repository sandbox with no inbound access and an empty egress allowlist, and confirm that policy before any command runs. Provisioning SHALL reach only the image's package mirrors, `registry.npmjs.org` and `github.com`, through a confirmed allowlist. After each policy change the provider SHALL wait inside the runtime until the gateway enforces it. Before executing any repository-controlled configuration, install, test or script, it SHALL replace and confirm the complete network policy with trusted package-registry hostnames only. Repository commands SHALL have no application secrets, real control-plane credentials or usable model binding. Only isolated trusted agent inference may temporarily use the separately verified model-host policy.

#### Scenario: The runtime starts closed

- **WHEN** the provider creates a repository sandbox
- **THEN** the create request carries an empty allowlist and no inbound access, and the provider reads the policy back before the first command

#### Scenario: Provisioning reaches only its hosts

- **WHEN** provisioning installs system packages, downloads the package managers and fetches the inspected commit
- **THEN** the confirmed policy allows only the mirrors named in the image's apt sources, `registry.npmjs.org` and `github.com`

#### Scenario: The gateway enforces a policy late

- **WHEN** the provider reads back a new allowlist before the gateway enforces it
- **THEN** provisioning starts only once `registry.npmjs.org` answers, and the registry lock completes only once `github.com` no longer answers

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

### Requirement: Attributable installation evidence

An Install Check SHALL record attempted destinations beyond the allowlist and files written outside the project by the installation and its descendants. Evidence SHALL identify observed hostnames when available, distinguish policy decisions from inferred attempts, and explicitly mark incomplete coverage. The same evidence rules SHALL apply to both providers.

#### Scenario: Install exits zero after an unexpected action

- **WHEN** a lifecycle script contacts an unlisted host or writes and then deletes a file outside the project
- **THEN** findings identify the observed destination or path, and the successful exit does not clear the finding

#### Scenario: Ambiguous destination or incomplete observation

- **WHEN** only an IP address is visible, a hostname cannot be attributed, or required observation fails
- **THEN** the evidence preserves what was observed and its uncertainty, and the engine cannot report an unobserved install as passed

### Requirement: Resource ownership and teardown

The engine SHALL apply the caller's time and cost limits to sandbox work and reserve time for teardown. Every allocated sandbox SHALL enter a destruction path on success, error, cancellation, or deadline. Acknowledged deletion SHALL precede its deletion event. A cleanup failure SHALL remain visible to the caller.

#### Scenario: A test times out

- **WHEN** a repository command outlives its deadline
- **THEN** the engine stops scheduling work, handles any still-running process through the provider, and attempts sandbox deletion in a finally block

#### Scenario: An allocation or deletion reply is lost

- **WHEN** the provider cannot tell whether its named allocation succeeded or its deletion completed
- **THEN** it reconciles that specific resource with bounded retries and reports unresolved cleanup with an identifier sufficient for the owner to retry

### Requirement: Bind a stored credential for a single Agent Attempt

The Sandbox Provider SHALL offer an optional, provider-neutral capability to attach a named stored credential to a specific model host, path and request header through a value template. The real credential SHALL remain outside the library and sandbox. The provider SHALL verify the full replacement allowlist of package registries plus that model host before reporting agent startup. The fake SHALL record the request and transitions with inert metadata.

#### Scenario: Verified agent startup

- **WHEN** the provider confirms the exact binding and effective egress policy and its live authentication probe succeeds on the scoped route
- **THEN** the isolated agent may start and emit its Sandbox Event. The guest and the event contain only inert credential data.

#### Scenario: Provisioning a header binding through the released control plane

- **WHEN** the Runta provider attaches the stored credential on its dedicated runtime
- **THEN** it resolves the secret ID and sends the complete expected `secret_configuration` to `PATCH /v2/runtimes/{id}?expected_revision={revision}` through one private function. The egress rule names the exact host, path, header and value template with the literal `${secret}` token.

#### Scenario: A stored rule cannot authenticate

- **WHEN** the API accepts the rule but readback disagrees or the live probe fails, times out or cannot distinguish authenticated access
- **THEN** no Agent Attempt starts, no startup event is emitted, and the provider restores and verifies isolation or destroys the sandbox.

#### Scenario: Returning to tests or switching models

- **WHEN** inference ends, a repository check is requested, or the next role uses another host
- **THEN** the old process and binding lose access, the provider verifies the full replacement policy for the next phase, and no repository process runs during inference access.

#### Scenario: A slow gateway after an agent turn

- **WHEN** the gateway takes up to its policy wait to deny the removed binding after an agent turn
- **THEN** the removal still completes within the time the session's opening gets, keeping the cleanup reserve before the inspection's end.

#### Scenario: Capability unavailable or cleanup fails

- **WHEN** a provider lacks verified credential attachment, or readback, removal or policy restoration fails
- **THEN** it cannot start or continue that attempt, the report explains the missing control, and uncertain sandbox state triggers destruction with the existing cleanup guarantees.

### Requirement: Send authenticated requests through a Model Request Sandbox

A Sandbox Provider MAY offer a Model Request Sandbox. The capability SHALL send a bounded request with a verified stored credential and return bounded output and usage. The model request sandbox SHALL contain only trusted inference code and receive bounded evidence as data. It SHALL run separately from the Repository, without its checkout, mounts, commands or tools. Egress SHALL permit only the active model host.

#### Scenario: A request uses the developer’s stored credential

- **WHEN** the model request sandbox sends a model request
- **THEN** the provider has verified the effective egress policy and exact HTTPS destination, path, header and stored-secret reference. Only the gateway supplies the model key. The CI command, both runtimes, diagnostics and Inspection Report never receive it.

#### Scenario: Two roles select different hosts

- **WHEN** the second role selects a different route
- **THEN** the provider serializes the transition, revokes the previous binding and verifies the replacement policy and credential before dispatch. It refuses redirects and unverified control state. Repository commands retain their own network policy.

#### Scenario: Offline provider contract

- **WHEN** the shared contract uses the fake Sandbox Provider
- **THEN** it can inspect allocation, routes, bounded requests, usage and cleanup using inert references, canned replies and injected faults without external credentials or network traffic.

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
- **THEN** cleanup attempts revocation and deletion of every possibly allocated resource within the cleanup reserve. Failure of one cleanup does not suppress the other. A typed failure identifies every unresolved resource.

#### Scenario: Reaping similarly named runtimes

- **WHEN** recovery lists a repository sandbox and its model request sandbox sibling for an interrupted Inspection
- **THEN** the reaper recognizes both from the owning namespace and exact Inspection identity, even when the creation response was lost. It preserves live siblings, lookalike names, other deployments and other active CI runs.

#### Scenario: Model request sandbox call deadline

- **WHEN** a summary or Code Feature Match is dispatched through the model request sandbox
- **THEN** the call has at most 5 minutes and ends sooner when the remaining Inspection work time expires. The teardown reserve remains available.

### Requirement: Install the package manager version the Repository declares

After checkout and before any Repository-controlled file executes, the sandbox SHALL install the package manager version the Repository declares, in place of the bundled one, when that version is trusted. Installs, lockfile changes and checks SHALL then run with it. A Repository with no declared version SHALL use the bundled version.

#### Scenario: Declared Bun

- **WHEN** a Repository declares Bun 1.4.4 and the bundled Bun is 1.4.3
- **THEN** the Baseline install and the Upgrade's lockfile are produced by Bun 1.4.4

#### Scenario: No declared version

- **WHEN** a Repository declares no package manager version
- **THEN** the bundled version runs, as before

#### Scenario: Provider without the operation

- **WHEN** a Sandbox Provider cannot install a package manager version
- **THEN** the bundled version runs and the Inspection Report says so

### Requirement: Trust a declared package manager version only when verified

A declared version SHALL be trusted only when it is an exact stable version inside the supported range for that package manager, the public npm registry lists it under the package manager's official package, it is not deprecated, it was published at least one day ago and the downloaded archive matches the integrity the registry records. The Repository SHALL supply only the version number, never a package name or a URL. A hash in `packageManager` SHALL also match when present.

#### Scenario: Integrity mismatch

- **WHEN** the downloaded archive does not match the registry's integrity
- **THEN** nothing from the archive executes, the bundled version runs and the Inspection Report records the reason

#### Scenario: Version outside the supported range

- **WHEN** a Repository declares a version below the supported range
- **THEN** the sandbox downloads nothing for it and the bundled version runs

#### Scenario: Fresh release

- **WHEN** the declared version was published three hours ago
- **THEN** the bundled version runs and the Inspection Report names the release's age as the reason

#### Scenario: Untrusted declared value

- **WHEN** the declared value contains a URL, a path, a package name other than the package manager's or characters outside a version number
- **THEN** it declares no version, no request is built from it and the bundled version runs

#### Scenario: Download fails

- **WHEN** the registry does not serve the declared version's archive inside the time bound
- **THEN** the bundled version runs and the Inspection continues

### Requirement: Reclaim a repository sandbox that a killed command left

The CI command SHALL record each repository sandbox it creates before the create request and remove the record once deletion is confirmed, the same way it records a Model Request Sandbox. On start it SHALL delete every recorded runtime whose owning process is gone, and every Health Code runtime in the account older than the inspection limit ceiling plus the cleanup reserve.

#### Scenario: A laptop run is killed

- **WHEN** a `health-code check` process is killed after creating its repository sandbox and the command starts again on the same machine
- **THEN** the new process deletes the old runtime and its record before it creates anything

#### Scenario: A hosted runner job is killed

- **WHEN** a GitHub-hosted job is killed and leaves a runtime that is older than the inspection limit ceiling plus the cleanup reserve
- **THEN** the next command that starts in the same account deletes it, and leaves younger runtimes that another job can still own

### Requirement: Size the repository sandbox

The repository sandbox SHALL default to 4 vCPUs and 16 GiB of memory for the CI command and the site. A caller SHALL be able to choose from 2 to 16 vCPUs and from 4 to 64 GiB. The cost estimate SHALL use the chosen size.

#### Scenario: The default size

- **WHEN** a CI caller sets no sandbox size
- **THEN** the repository sandbox has 4 vCPUs and 16 GiB, and the cost estimate prices that size

#### Scenario: A larger size

- **WHEN** a CI caller sets 8 vCPUs and 32 GiB
- **THEN** the runtime has that size and the Inspection's sandbox reservation prices it

#### Scenario: A size past the limit ceiling

- **WHEN** a caller asks for 128 GiB
- **THEN** the command exits before any sandbox exists and names the 64 GiB limit ceiling
