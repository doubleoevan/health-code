# Spec Delta

## MODIFIED Requirements

### Requirement: Enforce anonymous quotas and aggregate Inspection spend

The site SHALL enforce the approved challenge, daily visitor allowance, concurrency and aggregate daily model plus sandbox cost before allocating paid work. Admission SHALL reserve bounded exposure atomically and settle it once from available evidence. Partial, interrupted, stopped and cross-midnight Inspections SHALL remain accounted for at the spend they measured. The UTC daily budget SHALL default to $50 including model and sandbox spend, as a setting the operator can raise up to its ceiling.

#### Scenario: Launch admission defaults

- **WHEN** the site uses its launch settings
- **THEN** each visitor can start ten new Inspections per UTC day, at most two Inspections execute concurrently, and each eligible repository is at most 1 GiB with up to two upgrades

#### Scenario: Attempt and Inspection ceilings

- **WHEN** a hosted Inspection starts with the approved settings
- **THEN** its effective repair, feature adoption and total ceilings are $10, $5 and $25, its time limit is at least 2 hours, sized from the Baseline, and cumulative attempt and sandbox exposure fits within the total

#### Scenario: Concurrent final budget claims

- **WHEN** two distinct eligible requests compete for the last available budget
- **THEN** only work that fits receives a reservation and queue entry, and a rejected visitor sees the reset and personally funded CI option

#### Scenario: Visitor allowance is exhausted

- **WHEN** either the authenticated ingress IP digest or visitor cookie digest has reached its UTC allowance for new Inspections
- **THEN** the response explains the allowance and reset time, and refreshing or joining a report consumes no further allowance

#### Scenario: Missing cost on failure

- **WHEN** a worker exits before recording all measured costs
- **THEN** its exposure is settled at the sandbox time and model usage its events recorded, and stays charged at the full reservation only when no measurement was recorded, independently of a restart or UTC date change

## ADDED Requirements

### Requirement: Shut down without losing measured spend

On SIGTERM or SIGINT the site SHALL stop admitting work, stop every running Inspection through the existing stop path, wait for each to settle at its measured cost within the host's grace period, record each as interrupted with the restart message, and then exit. Startup recovery SHALL keep a settlement written during shutdown.

#### Scenario: A deploy during an Inspection

- **WHEN** the host sends SIGTERM while an Inspection has spent $1.20
- **THEN** the Inspection is interrupted, its admission settles at $1.20, its sandboxes are deleted and the next start does not settle it again at its full reservation

### Requirement: Read GitHub with the site's token and conditional requests

Every GitHub request the site sends SHALL carry the site's token, and repeated reads of a repository record or a branch head SHALL use conditional requests. A rate-limit error on any path SHALL tell the visitor when the limit lifts.

#### Scenario: A repeated head lookup

- **WHEN** a visitor submits a repository whose head the site read a minute ago
- **THEN** the site sends a conditional request and a 304 answer reuses the saved head

#### Scenario: The paid path is rate limited

- **WHEN** GitHub rate-limits the repository check before a paid Inspection
- **THEN** the visitor sees the time in UTC when the limit lifts

### Requirement: Give each upgrade menu a GitHub request budget

Before a fresh upgrade menu build, the site SHALL check the token's remaining GitHub requests and give the build a budget: a quarter of the requests left above the floor, less what admitted builds can still send, and at most 1,010. A build whose budget would be under 25 SHALL wait. A build that reaches its budget SHALL stop with a message naming the budget and free its cache entry. One repository SHALL NOT pause menus for everyone.

#### Scenario: An untrusted monorepo

- **WHEN** six visitors build menus for one 1,000-workspace repository at once
- **THEN** each build stays within its share, the token keeps more than 1,000 requests and a later menu for a small repository completes

### Requirement: Keep a large Patch out of the site's memory

The site SHALL check a Patch's size before encoding it. It SHALL withhold a Patch past 64 MiB, and any Patch that requires it, with the reason on its upgrade card. It SHALL write a Patch past 1 MiB once to a file named by its SHA-256 and stream downloads from that file.

#### Scenario: A 5 MiB Patch

- **WHEN** a visitor downloads a 5 MiB tested Patch
- **THEN** the site streams it from its file, and the bytes match the recorded digest
