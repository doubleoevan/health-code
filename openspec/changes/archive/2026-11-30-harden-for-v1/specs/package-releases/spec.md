# Spec Delta

## MODIFIED Requirements

### Requirement: Publish the package with provenance

A version tag SHALL stage health-code through npm trusted publishing from GitHub Actions with provenance and its README. The package SHALL trust its release workflow through stage-only OIDC with no GitHub environment. The maintainer SHALL approve the staged version on npmjs.com before it becomes public. While npm rejects the workflow identity, staging MAY use an npm token that only the staging job receives. Otherwise publication SHALL use no stored npm token. The tarball SHALL be built and packed in a job that holds no secret and no OIDC permission, and the staging job SHALL execute no repository code. The library entry and the `health-code` command SHALL remain compatible.

#### Scenario: Workflow identity

- **WHEN** the tag workflow stages with provenance without `NPM_TOKEN`
- **THEN** npm verifies the configured workflow identity and the version awaits maintainer approval. Approved artifacts have verifiable provenance. A trust mismatch stops publication

#### Scenario: Repository token

- **WHEN** the tag workflow stages with `NPM_TOKEN` set
- **THEN** builds and tests run in a job that never receives the token, no process in that job can read it from its environment, and the version still awaits maintainer approval with provenance

#### Scenario: The staging job

- **WHEN** a reviewer reads the staging job
- **THEN** it checks out nothing, installs no dependency, runs no repository script and stages only the tarball the packing job uploaded, with install scripts off

#### Scenario: Clean install

- **WHEN** a reviewer installs the released library or invokes its command from a clean supported Node environment
- **THEN** the library imports and the command prints its usage, with registry provenance verifiable for the package

#### Scenario: Run against a published tag

- **WHEN** the library is already published for the tag
- **THEN** the workflow verifies the existing version, digest and provenance and stops on a mismatch

### Requirement: Limit release write access

Only the job that uploads release files SHALL hold `contents: write`. The jobs that build and test the executables and the job that packs the npm tarball SHALL hold read access only and receive no npm token and no OIDC permission.

#### Scenario: Review the workflow permissions

- **WHEN** a reviewer reads the release workflow
- **THEN** exactly one job grants `contents: write`, and it runs no repository build or test command

#### Scenario: Review the secrets

- **WHEN** a reviewer reads the release workflow
- **THEN** only the staging job reads the `NPM_TOKEN` secret or holds `id-token: write` besides the executable upload job, and neither runs Bun, a dependency install or a repository script. The `pack` job names `NPM_TOKEN` only to check that its process environment holds no such value
