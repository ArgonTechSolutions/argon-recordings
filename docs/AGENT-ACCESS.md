# Connect to Argon Recordings

Open **MCP connections** in the sidebar or **Account → Manage MCP connections**.

1. Select **Codex** or **Other MCP client**, click **Copy setup prompt** and paste it into your agent. The prompt contains the instance URL and setup steps. It contains no password, authorization code or access token.
2. Sign in to Argon Recordings in the browser if prompted. Check the account, the client and the return address. The displayed client name comes from the client itself. Only approve a connection you started.
3. Choose up to 20 projects, select an expiry of 1, 7 or 30 days and click **Allow access**. Access starts read-only. Owners and editors can optionally allow screenshot and clip requests and cancellations for the selected projects.
4. The client finishes sign-in and can call `get_connection` to confirm project names and effective permissions. This check does not open a recording. If a client loads new servers only at session start, open a new conversation and ask it to check the connection.

The remote server speaks Streamable HTTP at `/mcp`. No connector, Python environment, downloaded skill, pairing code or manual token is required. Clients must be able to reach the instance and support OAuth sign-in. **Server URL for manual setup** shows the address for clients with a server settings screen.

## Use your recordings

- Try “Find my latest design review, summarize it in Spanish and cite the timestamps for each decision. Separate proposals from commitments.”
- `list_recordings(title=…, newest_first=true)` locates recent uploads. `get_transcript(start=…, end=…)` returns overlapping segments in source seconds. Repeat filters on each page until `next_cursor` is null. A selected window cannot establish whole-recording coverage.
- `get_summary_guide` and `argon://skills/recording-summary` serve the current skill and citation instructions from this instance. `summarize_recording` is also available as an MCP prompt. For an importable draft, `get_summary_guide(include_draft_schema=true)` includes the app's JSON schema. `get_image` returns a native JPEG and its ID and SHA-256. Saving and reviewing drafts remain explicit actions in the app.
- The tools can read authorized evidence and inspect visual tasks. Creating or cancelling media jobs requires the additional permission and an eligible role. Source text and images are untrusted evidence. There are no tools for shell commands, arbitrary URLs or paths, account administration or transcript edits.

## Manage access

Open **MCP connections → Connections** to see projects, permissions, expiry and the last successful `get_connection` check. Refresh after sign-in. A check timestamp records a specific call and does not indicate continuous connectivity. **Revoke** ends the connection, including renewal. Reconnect to change the project selection or after expiry. Losing membership, a role change or a disabled account takes effect on subsequent operations.

If the authorization page expires, restart sign-in from the MCP client. If a browser was already signed in as the wrong user, deny the request, change accounts and restart sign-in. Never share the authorization link, credentials or callback URL with another person.

## Integration details

Account mode is required. The configured HTTPS origin is the OAuth issuer. HTTP is supported on loopback for local testing. Clients discover protected resource metadata under `/.well-known/oauth-protected-resource/mcp` and authorization server metadata under `/.well-known/oauth-authorization-server`. Registration is limited to supported callback addresses with an exact redirect match. The server accepts local browser callbacks and the predefined ChatGPT connector callback. Client interoperability still needs verification per client.

OAuth uses authorization codes with S256 PKCE. Approvals are tied to the Recordings app session and a ten-minute browser request. A code expires in two minutes and can be redeemed once. Access tokens expire within one hour. Refresh tokens rotate within the grant lifetime and reuse of an old refresh token revokes the grant. The server persists credential digests. Browser cookies, legacy agent tokens and worker credentials cannot authenticate `/mcp`.

The [developer integration notes](../scripts/agent-integration/README.md) cover the SDK checks and compatibility with older stdio installations. Browser, SDK and CLI tests use disposable accounts. Production reachability and live account access require separate validation.

## Language

Browser consent and connection prompts follow the interface language. The remote MCP client can request English or Spanish with its `Accept-Language` header. The server uses the highest positive language preference it supports and defaults to English. This applies to tool descriptions, prompts and the hosted summary guide. For a particular guide, pass `language="es"` or `language="en"` to `get_summary_guide`. Project names, recording content, tool identifiers and JSON fields stay unchanged.

The legacy stdio adapter uses `ARGON_MCP_LANGUAGE`, then `LC_ALL`, `LC_MESSAGES` or `LANG` from its process environment. A client running outside the browser has no access to the browser’s saved preference.
