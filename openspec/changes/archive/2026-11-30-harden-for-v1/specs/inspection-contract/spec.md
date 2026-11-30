# Spec Delta

## ADDED Requirements

### Requirement: Mask credential shapes without editing ordinary evidence

Before evidence reaches an Inspection Event, a prompt, a stored output or an Inspection Report, the engine SHALL mask URL credentials, Authorization values, Bearer values in any case, GitHub, model provider, Stripe, npm, Runta, AWS access key, JWT, PEM private key and Slack token shapes, and values labelled as a password, secret, API key or token. It SHALL leave identifiers, package names, workspace paths, type annotations and version ranges unchanged.

#### Scenario: Credential shapes

- **WHEN** command output holds an AWS access key ID, an `sk_live_` key, a bare JWT, a PEM private key block, an `Authorization:` header with a raw value or a Slack `xoxb-` token
- **THEN** each value is masked and the text around it is unchanged

#### Scenario: Ordinary text

- **WHEN** evidence holds `Basic usage`, `rt_sigaction`, `npm_config_cache`, `token: is not defined`, a dependency named `jsonwebtoken` or `@octokit/auth-token`, a workspace named `packages/token` or `password?: string`
- **THEN** the text reaches the report unchanged

#### Scenario: A labelled value

- **WHEN** evidence holds `"apiKey": "abc123def456"` or `password=hunter2hunter2`
- **THEN** the value is masked, the label and the JSON quoting stay intact

#### Scenario: A short token and a numeric password

- **WHEN** evidence holds `token: hunter`, or an object with `password: "12345678"`
- **THEN** each value is masked

#### Scenario: Every probe string

- **WHEN** the redaction table test runs the seventeen probe strings from the review and the new shapes
- **THEN** every credential is masked and every ordinary string is unchanged
