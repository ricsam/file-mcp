# Developer documentation

Documentation for the people who build and release file-mcp itself. It is not part of the user manual and is not published on the documentation site.

| Audience | Where |
| --- | --- |
| People who install, operate, administer or use file-mcp | [`docs/`](../docs/): the user manual, a Mintlify site (`docs/docs.json`) |
| Developers and maintainers | this folder, [`CONTRIBUTING.md`](../CONTRIBUTING.md) and module READMEs next to the code |

## Contents

| Document | What |
| --- | --- |
| [architecture.md](architecture.md) | Components, data model, access model, storage, search and security design |
| [api.md](api.md) | The HTTP API contract between the server modules, the web app, the CLI and the MCP tools |
| [releasing.md](releasing.md) | Versions, container images, the CLI on npm, and the release checklist |
| [helm-publishing.md](helm-publishing.md) | How the Helm repository on Cloudflare R2 is published, the GitHub settings it uses and published versions |
| [../server/files/README.md](../server/files/README.md) | Internals and invariants of the files module |

## What goes where

- **User manual (`docs/`)**: anything an operator or user needs: installing and configuring the Helm chart, upgrades, backups, troubleshooting, administration, the CLI and MCP guides, release notes. Write it for someone outside the project.
- **Developer documentation (`internal-docs/`)**: design and contracts, publishing and release mechanics, test and verification records.

The repository is public. Never commit credentials, secret values, the names of private secret stores, account IDs, internal hostnames, cluster or storage details, or runbooks of particular deployments, in any folder.

When a change affects operators or users, update the user manual in the same change, and the [release notes](../docs/releases.mdx) when it ships.
