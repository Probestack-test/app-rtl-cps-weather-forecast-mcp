# Weather Forecast

Generated with the stable MCP TypeScript SDK 2.4.0 for protocol 2026-07-28.

Run `npm install && npm run build && npm start`. Diagnostics use stderr for stdio safety.

## Testing

Run `npm test` for the generated Vitest suite. For CI reports, run `npm test -- --reporter=junit --outputFile.junit=test-results.xml --coverage --coverage.reporter=lcov --coverage.reporter=text-summary`. The HTTP protocol tests exercise a spawned server process; V8 coverage measures modules imported in the Vitest worker, including the catalog and server modules exercised by unit tests, but does not include the spawned HTTP process.

## Environment variables

Set these before starting the server (see `.env.example` for the blank list).

| Variable | Required for | Where it comes from |
| --- | --- | --- |
| `UPSTREAM_BASE_URL` | Every HTTP-bound tool | The target API's base URL (https://api.open-meteo.com/v1). |

## Inspector page (MCP Reference)

Open the server's address in a browser (`/`, or `/mcp` from a browser) to get its MCP Reference, in the
look of the ForgeCatalog API Reference of a deployed microservice: an overview of the server (endpoint,
transport, protocol version, sign-in, health, counts), every tool with its input parameters, output
schema, behaviour hints and a sample `tools/call` request, the resources and prompts, and the lines to
add this server to Claude Code, Codex, Cursor or VS Code. Press **Connect & test** to connect from the
page; each tool then gets a form built from its input schema, and the result (or the raw JSON-RPC)
shows next to it. The page also checks the live lists against the reference. This server has no authentication, so the page connects without a key.

The reference before anyone connects comes from `/_inspector/manifest.json`, written when this server
was generated (the **Open JSON** button shows it), the way a microservice publishes its OpenAPI
description. It holds what an agent sees in `tools/list`, `resources/list` and `prompts/list`, and the
endpoint's path, transport and sign-in kind; never the upstream API, a credential or an environment
value. Set `INSPECTOR_MANIFEST_ENABLED=false` to keep it private: the page then lists only what a
connected user sees.

Agents are not affected: a POST to `/mcp`, a GET that asks for `text/event-stream`, and the health and
metrics paths answer as before. The page's files are part of this project, it makes no request to
any other site, and it is sent with a strict Content-Security-Policy. It calls the endpoint from the
server's own address, which is accepted as an origin besides `MCP_ALLOWED_ORIGINS`.

Set `INSPECTOR_PAGE_ENABLED=false` to turn the page off.
