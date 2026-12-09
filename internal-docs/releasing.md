# Releasing

file-mcp ships three artifacts. Each has its own version.

| Artifact | Version source | Published by | Where |
| --- | --- | --- | --- |
| Container image | `package.json` `version`, git tag `vX.Y.Z` | `.github/workflows/ci.yml` (`publish-image`) | `ghcr.io/ricsam/file-mcp` (public) |
| Helm chart | `charts/file-mcp/Chart.yaml` `version` (and `appVersion`) | `.github/workflows/chart.yml` | https://file-mcp-charts.r5d.app (see [helm-publishing.md](helm-publishing.md)) |
| CLI | `cli/package.json` `version` | `.github/workflows/publish-npm.yml` (manual) | npm `@ricsam/file-mcp` (not published yet) |

The server also serves the CLI bundle built into its image at `/downloads/file-mcp.mjs`, so every instance offers a CLI that matches it.

## User manual

The Mintlify GitHub connection publishes `docs/` from `main` to **https://file-mcp.mintlify.site** (also `file-mcp.mintlify.app`) on every push; there is no workflow of ours involved. Check the page you changed on the site after pushing. `internal-docs/` lives outside `docs/` and is not published on the site. The chart README, the Helm landing page (`scripts/helm-repository.html`) and the CLI package link to the site.

## Container images

Every push to `main` that touches the application builds and pushes `main` and `sha-<short sha>`. Pushing a tag `vX.Y.Z` builds and pushes `X.Y.Z`, `X.Y` and `latest`. Builds carry provenance and an SBOM. The package is public: anything in the image (including the server source) is world-readable, so never bake secrets or data into it.

## Helm chart

- Bump `version` for **any** change under `charts/`; publishing refuses a changed chart under an existing version.
- `appVersion` is the image tag the chart uses by default (`image.tag` empty). Only point it at an image tag that already exists.
- Keep the chart README (`helm show readme`) self-contained: people who install from the Helm repository read it without the source at hand.

## CLI on npm

Not published yet. Before the first release:

1. Publish the first version manually from a maintainer machine (`bun run build:cli:npm`, then `cd cli && npm publish --access public`): trusted publishing cannot create a package that does not exist yet (npm/cli#8544).
2. On npmjs.com, open `@ricsam/file-mcp` → Settings → Trusted publisher: GitHub Actions, repository `ricsam/file-mcp`, workflow `publish-npm.yml`, no environment.
3. Afterwards, run **Publish CLI to npm** (manual dispatch on `main`). It skips versions that already exist.

Trusted publishing from this public repository makes npm add provenance by itself, so the workflow passes no `--provenance`.

## Release checklist

1. Update `package.json` `version` (and `cli/package.json` when the CLI changed), the public [release notes](../docs/releases.mdx), and version numbers in the public manual's examples.
2. `bun install --frozen-lockfile && bun run typecheck && bun test && bun run build && bun run build:cli:npm`.
3. Commit and push to `main`, wait for CI, then tag: `git tag -a vX.Y.Z -m "file-mcp X.Y.Z" && git push origin vX.Y.Z`. Wait until CI has pushed the `X.Y.Z` image.
4. Set `appVersion: "X.Y.Z"` and bump the chart `version` in `charts/file-mcp/Chart.yaml`, update the chart README and the [published versions](helm-publishing.md#published-versions) table, and push. The chart workflow publishes it; verify as described in [helm-publishing.md](helm-publishing.md#verification-after-a-publication).

Database migrations run automatically at startup and are forward-only. A release with a migration must say so in the release notes, together with the rule that a rollback means restoring the backup taken before the upgrade, never just the previous image.
