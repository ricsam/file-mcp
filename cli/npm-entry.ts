#!/usr/bin/env node
// Entry of the Node bundle (cli/dist/file-mcp.mjs): always runs, unlike the importable cli/index.ts.
import { run } from "./index";

await run();
