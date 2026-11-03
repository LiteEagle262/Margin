# margin-mcp-server

MCP server for the [Margin](https://github.com/LiteEagle262/extension-thhing) Chrome extension. It lets MCP clients — Claude Code, Codex, Cursor, and others — drive your real browser through Margin: take page snapshots, click and fill elements, navigate, inspect network traffic, and more.

## How it works

```
MCP client  ──stdio──▶  margin-mcp-server  ◀──ws://127.0.0.1──  Margin extension
```

The server speaks MCP over stdio to your client and accepts one mutually authenticated WebSocket connection from the Margin extension on loopback. Tool definitions are **pushed by the extension** at connect time, so the server never goes stale when Margin adds or changes tools — it exposes exactly what your extension version implements and what you have enabled in Margin's Tool Access settings. No tools are exposed until the extension connects and authenticates.

## Setup

1. Install the Margin extension and open **Settings → MCP Server Connector**.
2. Enable the bridge and copy the generated shared secret (32+ bytes, required).
3. Add the server to your MCP client:

```json
{
  "mcpServers": {
    "margin": {
      "command": "npx",
      "args": ["-y", "margin-mcp-server@latest"],
      "env": {
        "MARGIN_MCP_PORT": "9229",
        "MARGIN_MCP_TOKEN": "paste-token-from-extension-settings"
      }
    }
  }
}
```

For Claude Code: `claude mcp add margin -e MARGIN_MCP_TOKEN=<token> -- npx -y margin-mcp-server@latest`

Keep the Margin side panel open while tools run — the extension executes browser tools in the panel.

## Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `MARGIN_MCP_TOKEN` | yes | — | Shared secret; must match the extension's generated token. It is never sent over the bridge |
| `MARGIN_MCP_PORT` | no | `9229` | Loopback port the extension connects to |
| `MARGIN_MCP_HOST` | no | `127.0.0.1` | Bind address (loopback only) |

## Security

- Binds to loopback only and rejects non-loopback peers, and browser connections must carry a `chrome-extension://` origin.
- The extension and the server authenticate each other with an HMAC-SHA256 challenge-response, and the token is never transmitted. Since 2.4.0 (handshake v2, Margin 1.8) both proofs name the port and both nonces: the extension sends a random nonce and `handshake: 2`, the server answers with its own nonce and `HMAC(token, "margin-v2|server|" + port + "|" + clientNonce + "|" + serverNonce)`, and the extension replies with the same over `"margin-v2|client|..."`. The extension signs and checks with the port it dialled, the server with the port it listens on, so a program on one port cannot pass the extension's proofs to a server on another port and back. Both proofs are compared in constant time, and the distinct sides stop either proof from being replayed at the other.
- A v2 client's nonce ends with `6d617267696e2d7632` ("margin-v2" in hex). A hello that carries the mark without `handshake: 2` had its v2 request stripped on the way, so the server refuses it ("Handshake downgrade refused").
- Older extensions speak v1 (`HMAC(token, "margin-bridge-server:" + clientNonce)` and `HMAC(token, "margin-bridge-client:" + serverNonce)`), and 2.4.0 still accepts it. A v1 proof names no port, so update the extension to get the port binding.
- Tools disabled in Margin's Tool Access settings are neither listed nor callable — including web search — and pushed tool definitions are validated before being served.

## Compatibility

Requires Margin extension v1.6 or newer, which performs the mutual handshake above and pushes tool schemas over the bridge. Older extensions fail authentication and cannot connect. Margin 1.8 and this server 2.4.0 speak handshake v2; each still speaks v1 with an older copy of the other.

## License

MIT
