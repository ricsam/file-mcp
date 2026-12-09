# Contributing

Read [internal-docs/architecture.md](internal-docs/architecture.md) (model, access rules, storage) and [internal-docs/api.md](internal-docs/api.md) (the HTTP contract) first.

## Workflow

- Bun 1.4.5: `bun install --frozen-lockfile`, `bun test`, `bun run typecheck`, `bun run build`.
- Keep the API contract in `internal-docs/api.md` and the DTOs in `shared/types/` in sync with the implementation, and change consumers (web, CLI, MCP) in the same change.
- All file access goes through `server/access.ts`. Never query nodes for a caller without applying `nodeAccess`, `childrenAccess` or `accessFilter`.
- Tests live next to the code (`*.test.ts`) and use `testApp()` from `server/test-utils.ts`, which gives each test file its own temporary `DATA_DIR`.
- Never log tokens, passwords, cookies or the encryption key. Only hashes of tokens are stored.
- Functional end-to-end verification is done manually (browser, CLI, MCP); CI runs typecheck, unit tests and builds only.

## Documentation

- **`docs/`** is the user manual (a Mintlify site: `docs/docs.json` lists the pages; links between pages use site routes such as `/installation`). It is for people who install, operate, administer and use file-mcp. When a change affects them, update it in the same change, and [`docs/releases.mdx`](docs/releases.mdx) when it ships.
- **`internal-docs/`** is for developers and maintainers: architecture, the API contract, releasing and publishing. See [internal-docs/README.md](internal-docs/README.md) for what goes where.
- The repository is public: never commit credentials, secret values, account IDs, internal hostnames, cluster details or runbooks of particular deployments.
- Check the user manual before committing: `cd docs && npx --yes mint@4.2.910 broken-links`.

## Local run

```sh
cp .env.example .env
bun run dev        # API on http://127.0.0.1:3000
bun run dev:web    # web app on http://127.0.0.1:5173 (proxies /api, /mcp, /oauth)
```

Or build and serve everything from one port: `bun run build && BASE_URL=http://127.0.0.1:3000 bun start`.
