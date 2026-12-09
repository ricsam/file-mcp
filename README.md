# file-mcp

Self-hosted file storage with role-based access control, built for people and AI agents.

- **Groups and spaces:** every user has private files; every group has its own space with admins, editors and viewers.
- **Sharing:** share files and folders with people or groups as viewers or editors; make them visible to every signed-in user or to the public.
- **Version history:** every upload or edit adds a version; restore, compare and download old versions.
- **Search:** full-text search over names and file contents (text, code, PDF, Office documents), limited to what you can see.
- **MCP server:** AI agents work with files through `/mcp`, authorized with OAuth or personal tokens.
- **CLI:** `file-mcp` signs in through the browser and uploads, downloads, lists, searches and manages files, shares and groups.
- **Administration:** the first account becomes the administrator, who configures OpenID Connect sign-in, users, groups and quotas.
- **Delivered as a Helm chart** with a single container and one persistent volume.

## Quick start

```sh
# Install (the chart generates the encryption key and a setup claim token, and keeps both across upgrades)
helm repo add file-mcp https://file-mcp-charts.r5d.app
helm install file-mcp file-mcp/file-mcp --version 0.1.5 \
  --namespace file-mcp --create-namespace \
  --set baseUrl=https://files.example.com \
  --set ingress.enabled=true --set 'ingress.hosts[0].host=files.example.com' \
  --set persistence.storageClass=<your-storage-class>

# Read the setup claim token, then open https://files.example.com/setup to create the first (admin) account
kubectl -n file-mcp get secret file-mcp -o jsonpath='{.data.SETUP_TOKEN}' | base64 -d
```

Then, as the administrator, configure single sign-on under **Administration → Authentication** ([single sign-on](docs/admin/oidc.mdx)) and create groups ([users and groups](docs/admin/users-and-groups.mdx)).

- **CLI:** download it from your server (`curl -fsSLo ~/.local/bin/file-mcp https://files.example.com/downloads/file-mcp.mjs && chmod +x ~/.local/bin/file-mcp`), then `file-mcp auth config --host https://files.example.com && file-mcp auth login`. See the [CLI guide](docs/guides/cli.mdx).
- **MCP:** point your client at `https://files.example.com/mcp`, e.g. `claude mcp add --transport http file-mcp https://files.example.com/mcp`; it signs in with OAuth in the browser. See the [MCP guide](docs/guides/mcp.mdx).

## Documentation

**[`docs/`](docs/) is the public user manual**, published at **https://file-mcp.mintlify.site**: everything needed to install, operate, administer and use file-mcp. It is a [Mintlify](https://mintlify.com) site (`docs/docs.json`); pushes to `main` publish it, and `cd docs && npx mint dev` previews it locally.

| Install and operate | Administer and use |
| --- | --- |
| [Quickstart](docs/quickstart.mdx) | [Users, groups and roles](docs/admin/users-and-groups.mdx) |
| [Installation](docs/installation.mdx) | [Single sign-on (OIDC)](docs/admin/oidc.mdx) |
| [Configuration](docs/configuration.mdx) (all Helm values) | [Instance settings](docs/admin/settings.mdx) |
| [Operations](docs/operations.mdx) (backups, restore, storage) | [Files and sharing](docs/guides/files-and-sharing.mdx) |
| [Upgrades](docs/upgrades.mdx), [Troubleshooting](docs/troubleshooting.mdx) | [CLI](docs/guides/cli.mdx) |
| [Docker](docs/docker.mdx), [Release notes](docs/releases.mdx) | [Connect an AI agent (MCP)](docs/guides/mcp.mdx) |

**[`internal-docs/`](internal-docs/) is for developers and maintainers** (not part of the published manual): [architecture](internal-docs/architecture.md), the [HTTP API contract](internal-docs/api.md), [releasing](internal-docs/releasing.md) and [Helm publishing](internal-docs/helm-publishing.md). Development setup: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
