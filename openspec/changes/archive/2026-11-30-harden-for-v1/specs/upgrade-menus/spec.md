# Spec Delta

## ADDED Requirements

### Requirement: Time a GitHub read to its headers

Each GitHub request's timer SHALL cover the wait for the response headers. The body SHALL be bounded by its byte limit and by the time limit of the whole call. A call that runs out of time SHALL say that the read took too long, with the bytes read so far and the setting that raises the limit, and not that GitHub sent an unreadable answer.

#### Scenario: A large lockfile streams slowly

- **WHEN** GitHub sends the headers of a 16 MiB lockfile in one second and streams its body for 15 seconds
- **THEN** the menu reads the whole lockfile

#### Scenario: Headers never arrive

- **WHEN** GitHub sends no headers within 30 seconds
- **THEN** that request fails as a GitHub timeout

### Requirement: Read a large monorepo's files

The upgrade menu SHALL read up to 2,000 workspace manifests, a 4 MiB manifest, a 128 MiB lockfile and 256 MiB of files in all, and the site SHALL read up to 1,000 manifests, a 32 MiB lockfile and 48 MiB in all. Each bound SHALL be a setting under the ceiling the limits table gives, and a repository past one SHALL be an unreadable repository that names the bound.

#### Scenario: A monorepo with 600 workspaces

- **WHEN** a repository declares 600 workspaces and a 40 MiB lockfile
- **THEN** the CI command's upgrade menu reads them

### Requirement: Show a package whose registry record is too large

The upgrade menu SHALL read an abbreviated registry record up to 96 MiB and a full record up to 128 MiB, and the site up to 64 MiB each. A package whose record is past the bound SHALL stay on the menu, marked as too large to read, with the bound it passed.

#### Scenario: The site menu lists large packages

- **WHEN** the site builds a menu for a repository that depends on `next`, `vite`, `playwright` and `@typescript-eslint/eslint-plugin`
- **THEN** each of them is on the menu with its eligible upgrades

#### Scenario: A record past the bound

- **WHEN** a package's registry record is past the bound
- **THEN** the menu shows the package as too large to read and names the bound
