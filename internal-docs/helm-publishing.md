# Helm publishing on Cloudflare R2

Public Helm repository: **https://file-mcp-charts.r5d.app** (landing page: `/index.html`). Operators install from it as described in the user manual ([installation](../docs/installation.mdx)); this page is about publishing it. It is served from a Cloudflare R2 bucket through a custom domain attached directly to the bucket; the `r2.dev` development URL is not used. Only chart archives, `index.yaml` and the landing page are published there. The container image `ghcr.io/ricsam/file-mcp` is public on GHCR.

## Consumers

```sh
helm repo add file-mcp https://file-mcp-charts.r5d.app
helm repo update
helm search repo file-mcp --versions
helm install file-mcp file-mcp/file-mcp --version 0.1.5 --namespace file-mcp --create-namespace -f values.yaml
```

## Publishing

`.github/workflows/chart.yml` runs on GitHub-hosted `ubuntu-24.04` on main-branch changes to `charts/**`, these scripts or the workflow (or manual dispatch). One publisher runs at a time and a publication is never cancelled halfway.

1. `scripts/publish-helm.sh` restores every published chart from the GitHub Releases tagged `helm-file-mcp-<version>`, which are the durable archive. When the chart version is new, it packages the chart and creates its release; when the version exists, a changed chart fails the run. **Bump `version` in `charts/file-mcp/Chart.yaml` for any chart change** (and `appVersion` with a new image).
2. `scripts/upload-helm-r2.py` uploads to R2 with AWS CLI v2. It never deletes objects, compares already published archives byte for byte, creates new ones with `If-None-Match: *`, verifies every archive's SHA-256 over public HTTPS, then publishes `index.html` and, last, `index.yaml`. Archives are cached as immutable and the indexes must revalidate. A failed run can be rerun: completed uploads are reconciled, not replaced.

Repository variables: `R2_CHART_BUCKET` (`file-mcp-charts`), `R2_CHART_PUBLIC_URL` (`https://file-mcp-charts.r5d.app`). Repository secrets: `CLOUDFLARE_ACCOUNT_ID` (a secret rather than a variable, so that the public workflow logs mask it), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.

The R2 credentials belong to a Cloudflare Account API token with Object Read & Write on that bucket only, so it cannot touch other buckets, DNS or account settings. Maintainers keep recovery copies outside GitHub. Never put the values in Git, command arguments or logs. To rotate, create a new token scoped the same way, update both GitHub secrets and the recovery copies, run the workflow, then revoke the old token.

## Verification after a publication

Check anonymous access to `index.yaml`, `helm repo update`, `helm pull file-mcp/file-mcp --version <version>`, and the SHA-256 of the pulled archive against `index.yaml` and the release asset. Publishing a chart never redeploys an instance.

## Published versions

| Chart | App | Date | Notes |
| --- | --- | --- | --- |
| 0.1.0 | 0.1.0 | 2026-11-17 | First release (SHA-256 `9786831c…`). |
| 0.1.1 | 0.1.0 | 2026-11-17 | Chart README and values comment point to the R2 repository and the public image. |
| 0.1.2 | 0.1.0 | 2026-11-17 | Chart README links to the public user manual; chart-only upgrades no longer restart the pod. |
| 0.1.3 | 0.1.1 | 2026-11-17 | Application 0.1.1; chart README links to the published manual. |
| 0.1.4 | 0.1.2 | 2026-11-19 | Application 0.1.2: Bun 1.4.4 security update (CVE-2026-111497 brotli decoder, GHSA-26q8-h657-pf84 eMudhra CAs). |
| 0.1.5 | 0.1.3 | 2026-11-23 | Application 0.1.3: Bun 1.4.5 security update (BoringSSL, c-ares, llhttp, LSQUIC GHSA-p268-p2w7-qr8x, SQLite 3.54); base image pinned by digest. |

Keep the public [release notes](../docs/releases.mdx) in step with this table.
