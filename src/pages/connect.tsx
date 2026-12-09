import { Bot, KeyRound, Terminal } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { CLI_NAME, PRODUCT_NAME } from "../../shared/brand";
import { Button, Card, CodeBlock, CopyButton, Input, PageHeader, Tabs, TabPanel } from "../components/ui";
import { CreateTokenDialog } from "./settings";

export function ConnectPage() {
  const origin = window.location.origin;
  const mcpUrl = `${origin}/mcp`;
  const [tab, setTab] = useState("claude");
  const [creating, setCreating] = useState(false);
  return (
    <>
      <PageHeader title="Connect CLI & MCP" description={`Use ${PRODUCT_NAME} from AI agents and the terminal.`} />
      <div className="max-w-3xl space-y-6 p-4 sm:p-6">
        <Card title={<span className="flex items-center gap-2"><Bot className="size-4" />MCP server</span>} description="A Streamable HTTP MCP endpoint. Clients sign in with OAuth or a bearer token.">
          <div className="space-y-4">
            <div className="flex gap-2">
              <Input readOnly value={mcpUrl} className="font-mono" aria-label="MCP server URL" onFocus={(e) => e.target.select()} />
              <CopyButton text={mcpUrl} label="Copy URL" />
            </div>
            <Tabs
              value={tab}
              onValueChange={setTab}
              tabs={[
                { value: "claude", label: "Claude Code" },
                { value: "token", label: "Bearer token" },
                { value: "octomerge", label: "Octomerge" },
              ]}
            >
              <TabPanel value="claude" className="space-y-3 pt-4 text-sm">
                <CodeBlock code={`claude mcp add --transport http ${CLI_NAME} ${mcpUrl}`} />
                <p className="text-muted">Then run <code className="font-mono">/mcp</code> in Claude Code and choose the server; your browser opens to sign in and approve access.</p>
              </TabPanel>
              <TabPanel value="token" className="space-y-3 pt-4 text-sm">
                <p className="text-fg2">For clients without OAuth support, create a token and send it as a header:</p>
                <CodeBlock code={`Authorization: Bearer <token>`} />
                <CodeBlock
                  label="Example client configuration (JSON)"
                  code={JSON.stringify({ mcpServers: { [CLI_NAME]: { type: "http", url: mcpUrl, headers: { Authorization: "Bearer <token>" } } } }, null, 2)}
                />
                <Button size="sm" onClick={() => setCreating(true)}>
                  <KeyRound /> Create a token
                </Button>
              </TabPanel>
              <TabPanel value="octomerge" className="space-y-2 pt-4 text-sm text-fg2">
                <ol className="list-decimal space-y-1.5 pl-5">
                  <li>Open <b>Settings → MCP servers</b> in Octomerge and add a server.</li>
                  <li>Choose the <b>Streamable HTTP</b> transport and paste the URL above.</li>
                  <li>
                    Authenticate with <b>OAuth</b>, or use a <b>bearer token</b> (<button className="text-accent underline" onClick={() => setCreating(true)}>create one</button>).
                  </li>
                </ol>
              </TabPanel>
            </Tabs>
          </div>
        </Card>
        <Card title={<span className="flex items-center gap-2"><Terminal className="size-4" />Command-line interface</span>} description="Upload, download, search and share from your terminal. Requires Node.js 22 or later.">
          <div className="space-y-3 text-sm">
            <CodeBlock label="Download the CLI from this server (a single Node.js script)" code={`curl -fsSLo ~/.local/bin/${CLI_NAME} ${origin}/downloads/${CLI_NAME}.mjs && chmod +x ~/.local/bin/${CLI_NAME}`} />
            <CodeBlock label="Sign in (opens your browser to approve)" code={`${CLI_NAME} auth config --host ${origin}\n${CLI_NAME} auth login`} />
            <p className="text-muted">
              Signed-in devices appear under <Link to="/settings/tokens" className="text-accent underline">Access tokens</Link> as CLI tokens.
            </p>
          </div>
        </Card>
      </div>
      {creating && <CreateTokenDialog onClose={() => setCreating(false)} defaultName="MCP client" />}
    </>
  );
}
