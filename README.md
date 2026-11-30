<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/assets/favicon.svg">
  <img src=".github/icon-light.svg" alt="Health Code" width="96" height="96">
</picture>

# Health Code

### Try dependency upgrades before you merge them

The health inspector runs your checks in a Runta sandbox and tries to repair what breaks.

[![npm](https://img.shields.io/npm/v/health-code?style=flat-square&color=16853c)](https://www.npmjs.com/package/health-code)
[![GitHub stars](https://img.shields.io/github/stars/doubleoevan/health-code?style=flat-square&color=16853c)](https://github.com/doubleoevan/health-code/stargazers)
[![GitHub issues](https://img.shields.io/github/issues/doubleoevan/health-code?style=flat-square)](https://github.com/doubleoevan/health-code/issues)
[![Last commit](https://img.shields.io/github/last-commit/doubleoevan/health-code?style=flat-square)](https://github.com/doubleoevan/health-code/commits)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Powered by Runta](https://img.shields.io/badge/powered_by-Runta-16853c?style=flat-square)](https://runta.com/)

[Try the demo](https://runhealthcode.dev) · [Quick start](#quick-start) · [Packages](#packages) · [Architecture](#architecture)

<a href="https://runhealthcode.dev"><img src=".github/health-code-demo.gif" width="960" alt="Health Code demo: choose an upgrade, watch it run in a Runta sandbox and get a tested patch"></a>

</div>

## What it does

Pick an upgrade. The health inspector tries it on your code. It attempts to repair what breaks and retests the patch. In CI it opens a pull request with the tested patch.

The upgraded code runs in a Runta sandbox with the network locked to package registries. Your model key and your CI secrets stay outside it.

## Quick start

**On the web:** paste a public JavaScript or TypeScript repository at [runhealthcode.dev](https://runhealthcode.dev).

<a id="ci-setup"></a>

**In CI:** needs a [Runta](https://dashboard.runta.com) account and a model key. Store the model key in Runta once from your own machine with [Node.js](https://nodejs.org/) 22.18+ or 24.11+:

```sh
export RUNTA_TOKEN=...
export MODEL_API_KEY=...   # setup only
export HEALTH_CODE_MODEL_HOST=https://api.anthropic.com
export HEALTH_CODE_MODEL=claude-opus-5-5

npx health-code setup
```

Add `RUNTA_TOKEN` to the repository's Actions secrets. Turn on **Allow GitHub Actions to create and approve pull requests** under Settings > Actions > General. Then add a job that tries an upgrade and opens a pull request with the tested patch. The action installs the standalone executable, so the job installs no npm packages and needs no Node:

```yaml
name: Try dependency upgrades
on:
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:
permissions:
  contents: write
  pull-requests: write
  attestations: read
jobs:
  health-code:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: doubleoevan/health-code@<commit of v0.4.0> # v0.4.0
      - run: health-code check https://github.com/${{ github.repository }} --pull-request
        env:
          RUNTA_TOKEN: ${{ secrets.RUNTA_TOKEN }}
          HEALTH_CODE_MODEL_HOST: https://api.anthropic.com
          HEALTH_CODE_MODEL: claude-opus-5-5
          GH_TOKEN: ${{ github.token }}
      - uses: actions/upload-artifact@v4
        with:
          name: health-code-report
          path: health-code-report
```

To answer Renovate and Dependabot pull requests on their own, add the [dependency pull request workflow](apps/cli/README.md#dependency-pull-requests). The health inspector then tries the upgrade behind each major, and behind any single upgrade whose CI goes red. Health Code runs it on its own Dependabot pull requests through [`.github/workflows/health-code.yml`](.github/workflows/health-code.yml).

See the [CI guide](apps/cli/README.md) for dependency pull requests, the weekly schedule, the form, settings, the commit to use for each release and how to verify a download on other CI systems. Version 1.0.0 raised the default time, spend and sandbox limits. [Upgrading to 1.0.0](apps/cli/README.md#upgrading-to-100) lists each old and new default.

## Packages

| Package | Use |
| --- | --- |
| [`health-code`](https://www.npmjs.com/package/health-code) | Inspection library and CI command. The command also ships as a standalone executable on each [release](https://github.com/doubleoevan/health-code/releases). |
| [`apps/web`](apps/web) | Demo site |

Guides: [library](packages/health-code/GUIDE.md) · [CI](apps/cli/README.md) · [development](DEVELOPMENT.md)

## Architecture

```mermaid
flowchart LR
  Browser --> Web["Web · Hono · React · SQLite"]
  CI["CI job"] --> Command["health-code check"]
  Web --> Library["health-code"]
  Command --> Library
  Library -- "list upgrades · no account" --> Public["GitHub API · npm registry"]
  Library -- "test an upgrade · Runta account" --> Runta["Runta sandbox"]
```

Listing upgrades reads GitHub and the npm registry in your process and needs no Runta account. Testing an upgrade runs in a Runta sandbox.

[MIT License](LICENSE)
