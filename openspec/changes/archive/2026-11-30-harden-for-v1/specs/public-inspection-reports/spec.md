# Spec Delta

## ADDED Requirements

### Requirement: Keep failed command output behind the license rule

A stop reason, a project detection reason, an upgrade menu issue and a troubleshooting prompt SHALL hold only fixed copy. The output of a failed Guest command SHALL reach the Inspection Report only as a log detail, which the public page shows under the same license rule as other raw output. The names of failing tests SHALL follow the same rule: a repository with no verified open source license shows their counts and withholds their names.

#### Scenario: Detection fails on an unlicensed repository

- **WHEN** project detection fails on a repository with no recognized license and its error output quotes the repository's `package.json`
- **THEN** the public page shows the fixed detection reason and the stop reason, and neither the page nor its data holds the quoted text

#### Scenario: Detection fails on a licensed repository

- **WHEN** the same failure happens on a repository whose license allows it
- **THEN** the reasons are the same fixed copy and the log shows the command's bounded, redacted output

#### Scenario: A known reason

- **WHEN** the Guest reports one of its fixed detection reasons, such as an unsupported lockfile
- **THEN** the report shows that reason as before
