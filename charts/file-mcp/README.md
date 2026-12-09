# file-mcp Helm chart

Self-hosted file storage with groups, sharing, public files, version history, search and an MCP server. One pod, one volume.

## Install

```sh
helm repo add file-mcp https://file-mcp-charts.r5d.app
helm install file-mcp file-mcp/file-mcp --version 0.1.5 --namespace file-mcp --create-namespace \
  --set baseUrl=https://files.example.com \
  --set persistence.storageClass=<class> \
  --set ingress.enabled=true --set 'ingress.hosts[0].host=files.example.com'
```

Then read the setup token and open `baseUrl/setup` to create the first administrator:

```sh
kubectl -n file-mcp get secret file-mcp -o jsonpath='{.data.SETUP_TOKEN}' | base64 -d; echo
```

Single sign-on is configured in the web app under Administration → Authentication, with the callback URL `baseUrl/api/auth/oidc/callback`. Behind ingress-nginx, raise the request body limit for uploads (`nginx.ingress.kubernetes.io/proxy-body-size: "100m"`).

The full user manual (installation, configuration, backups and restores, upgrades, troubleshooting, administration) is at https://file-mcp.mintlify.site.

## Values

| Key | Default | Description |
| --- | --- | --- |
| `baseUrl` | `""` (required) | Public origin, no path. |
| `image.repository` | `ghcr.io/ricsam/file-mcp` | |
| `image.tag` | `""` → chart `appVersion` | Pin e.g. `sha-abc1234` or `main` for unreleased builds. |
| `image.pullPolicy` | `IfNotPresent` | |
| `imagePullSecrets` | `[]` | Only for a private mirror: the image `ghcr.io/ricsam/file-mcp` is public. |
| `secrets.existingSecret` | `""` | Use your own Secret instead of the generated one. |
| `secrets.keys.encryptionKey` | `SETTINGS_ENCRYPTION_KEY` | Key in the Secret: base64 of 32 bytes. |
| `secrets.keys.setupToken` | `SETUP_TOKEN` | Key in the Secret (optional). |
| `secrets.keep` | `true` | Generated Secret survives `helm uninstall`. |
| `secrets.generateSetupToken` | `true` | Generated Secret includes a setup claim token. |
| `config.uploadChunkBytes` | `16777216` | Resumable upload chunk size. |
| `config.maxSimpleUploadBytes` | `67108864` | Largest single-request upload. |
| `config.trustProxy` | `true` | Trust `X-Forwarded-For`: `true` = one proxy hop (the ingress), or the number of trusted proxies in front of the pod (e.g. `2` behind a CDN plus the ingress). The client address is read that many entries from the right, so client-supplied entries are ignored. Set `false` if pods are reachable without the ingress. |
| `extraEnv` | `[]` | Extra container env vars. |
| `service.type` / `service.port` | `ClusterIP` / `80` | |
| `ingress.enabled` | `false` | |
| `ingress.className`, `annotations`, `hosts`, `tls` | | Standard Ingress settings; `hosts[].paths` defaults to `/` Prefix. |
| `persistence.existingClaim` | `""` | Use an existing PVC. |
| `persistence.size` | `20Gi` | |
| `persistence.storageClass` | `""` | Empty = cluster default. **Set it explicitly on clusters with several default classes.** |
| `persistence.accessMode` | `ReadWriteOnce` | |
| `persistence.annotations` | `{}` | |
| `persistence.keep` | `true` | Created PVC survives `helm uninstall`. |
| `networkPolicy.enabled` | `false` | Restrict ingress to port 3000 from `networkPolicy.ingressFrom` peers (all when empty). |
| `networkPolicy.egress` | `[]` | When set, also restricts egress to these rules (OIDC/HTTPS must stay reachable). |
| `resources` | 50m/128Mi requests, 1Gi limit | |
| `nodeSelector`, `tolerations`, `affinity`, `podAnnotations`, `podLabels` | | |
| `podSecurityContext`, `securityContext` | restricted, uid 1000, read-only root FS | |
| `probes.liveness`, `probes.readiness` | | Timings for `/healthz` and `/readyz`. |

## Secret handling

Without `secrets.existingSecret` the chart creates a Secret named after the release (`file-mcp` for a release named `file-mcp`, otherwise `<release>-file-mcp`) with a random encryption key and setup token on the first install. Upgrades read the live Secret (`lookup`) and keep its values, and a chart upgrade that changes nothing about the pod does not restart it. `helm template` and `--dry-run` cannot see the cluster and render fresh random values; use `helm install/upgrade` (or `existingSecret`) with GitOps tools that render offline, such as Argo CD.

## Upgrades and backups

Upgrades replace the pod (`Recreate`, a short interruption); database migrations run on start and cannot be undone, so take a backup first. Back up the volume **and** the Secret together: stored single sign-on secrets can only be read with its encryption key. A consistent online backup:

```sh
kubectl -n file-mcp exec deploy/file-mcp -- bun -e "require('bun:sqlite').Database.open('/data/file-mcp.sqlite', { readonly: true }).run(\"VACUUM INTO '/data/backup.sqlite'\")"
kubectl -n file-mcp exec deploy/file-mcp -- tar -C /data -cf - backup.sqlite blobs > file-mcp-backup.tar
kubectl -n file-mcp exec deploy/file-mcp -- rm /data/backup.sqlite
kubectl -n file-mcp get secret file-mcp -o jsonpath='{.data.SETTINGS_ENCRYPTION_KEY}' | base64 -d > file-mcp-encryption-key.txt
```

Never run two pods against one volume.
