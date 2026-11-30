# Spec Delta

## ADDED Requirements

### Requirement: Measure the configuration that ships

The evaluations SHALL build their model routes, input bounds, prices, effort and limits through the same settings reader and defaults as the CI command, and override only the model ID and the credential. The evaluation output SHALL record each role's effective input bound and prices.

#### Scenario: An evaluation run

- **WHEN** the maintainer runs the evaluations with no extra settings
- **THEN** every role uses the input bound, prices and limits a CI caller gets by default, and the output lists them
