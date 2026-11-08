/**
 * The web app lives under /app; the MCP endpoint (/mcp), the OAuth endpoints, /media, /upload and /.well-known
 * stay at the root, where clients discover them.
 */
export const WEB_BASE = "/app";
/** The web app's home page. */
export const WEB_HOME = `${WEB_BASE}/`;
