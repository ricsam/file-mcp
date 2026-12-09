/**
 * Product naming in one place. The product, CLI, chart and image currently share the repository name.
 * Change these (and the chart/image/npm names listed in internal-docs/architecture.md#naming) to rebrand.
 */
export const PRODUCT_NAME = "file-mcp";
/** Executable name of the CLI. */
export const CLI_NAME = "file-mcp";
/** Prefix of the CLI's environment variables, e.g. FILE_MCP_HOST and FILE_MCP_TOKEN. */
export const CLI_ENV_PREFIX = "FILE_MCP";
/** Prefix of personal API tokens. OAuth access tokens use OAUTH_TOKEN_PREFIX. */
export const API_TOKEN_PREFIX = "fmp_";
export const OAUTH_TOKEN_PREFIX = "fmo_";
export const REFRESH_TOKEN_PREFIX = "fmr_";
/** Session cookie name. */
export const SESSION_COOKIE = "fm_session";
