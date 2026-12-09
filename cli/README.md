# @ricsam/file-mcp

The command line for [file-mcp](https://github.com/ricsam/file-mcp), a self-hosted file storage service with groups, sharing, version history, full-text search and an MCP server. For people and AI agents: every command has `--help`, `--json` output and stable exit codes.

```sh
npm install -g @ricsam/file-mcp          # Node ≥ 22.14
# or the version your server runs:
curl -fsSLo ~/.local/bin/file-mcp https://files.example.com/downloads/file-mcp.mjs && chmod +x ~/.local/bin/file-mcp

file-mcp auth config --host https://files.example.com
file-mcp auth login                       # approve in the browser
file-mcp ls /me
file-mcp put -r ./reports /me/Reports
file-mcp get /groups/design/specs/brief.pdf
file-mcp search "quarterly report" --in /groups/finance
file-mcp share add /me/Reports --user alice@example.com --role viewer
```

Paths: `/me/…`, `/groups/<slug>/…`, `/shared/<label>/…`, `id:<uuid>`.

Commands: `auth config|login|logout|status`, `whoami`, `ls`, `tree`, `stat`, `cat`, `get`, `put`, `write`, `mkdir`, `mv`, `cp`, `rm`, `trash ls|restore|rm|empty`, `versions ls|get|restore|diff`, `search`, `share add|ls|rm`, `shared`, `visibility`, `link`, `groups ls|create|show|add-member|set-role|remove-member|leave|delete`, `users search`, `tokens ls|create|revoke`, `admin users|oidc|settings|audit`, `mcp tools|call`.

Environment: `FILE_MCP_HOST`, `FILE_MCP_TOKEN`, `FILE_MCP_CONFIG_DIR`. Exit codes: 0 ok, 1 error, 2 usage, 4 authentication.

Full guide: https://file-mcp.mintlify.site/guides/cli. License: MIT.
