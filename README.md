# xhr-harvester

Automated XHR, Fetch, and GraphQL reverse-engineering engine that turns live browser sessions or DevTools `.har` recordings into **zero-browser, strictly typed TypeScript and Python HTTP clients**.

## Why Eliminate Headless Browsers in Production?

Most modern web applications are thin SPAs backed by structured JSON REST or GraphQL APIs. Keeping a headless Chromium instance running just to fetch JSON data incurs massive operational overhead:

| Dimension | Headless Browser Scraper | `xhr-harvester` Generated Client |
| :--- | :--- | :--- |
| **Memory per worker** | ~300–600 MB RAM (Chromium + V8) | **~8–25 MB RAM** (`fetch` / `urllib`) |
| **Cold start latency** | 1.5–4.0 s | **< 20 ms** |
| **CPU cost** | 50x higher (DOM layout, JS, GPU) | **Minimal** (JSON serialization only) |
| **Runtime dependencies** | Browser binaries + OS libs | **Zero** (`dependencies: {}`) |
| **Type safety** | Untyped DOM scraping | **Inferred TS interfaces & Python `TypedDict`s** |

## Architecture Pipeline

```mermaid
flowchart LR
    A["Playwright Capture or .har v1.2"] --> B["Telemetry Filter & Route Grouper"]
    B --> C["Live HTTP Delta-Minimizer"]
    C --> D["Recursive Schema Inference"]
    D --> E["TypeScript Client (native fetch)"]
    D --> F["Python 3.10+ Client (urllib.request)"]
```

1. **Capture or Parse (`.har` / Playwright):** Loads standard DevTools HTTP Archive v1.2 files (including base64 response bodies) or captures live `xhr`/`fetch` JSON traffic via an optional `playwright` peer dependency.
2. **Noise Filter & Route Grouping:** Strips static assets, `OPTIONS` preflights, non-JSON payloads, and analytics/telemetry vendors (`google-analytics`, `googletagmanager`, `doubleclick`, `segment`, `sentry`, `datadoghq`, `hotjar`, `clarity`, `intercom`, `/telemetry`, `/metrics`, `/beacon`). Parameterizes dynamic numeric/UUID path segments into `{id}`, splits distinct GraphQL `operationName` calls into separate methods, and ranks endpoints by payload richness.
3. **Live HTTP Delta-Minimizer:** Strips hop-by-hop and browser fetch-metadata chaff (`sec-ch-ua*`, `sec-fetch-*`, `accept-encoding`, `connection`, `host`, etc.), verifies baseline replay parity (`2xx` status + structural JSON shape), and performs greedy backward elimination across every remaining header and individual `Cookie` key-value pair.
4. **Structural Schema Inference:** Merges observations across array elements and repeated calls into a unified `SchemaNode` AST supporting integers, floats, ISO-8601 `date-time` strings, UUIDs, URIs, unions (`string | number`), optional (`prop?: T`) and nullable (`T | null`) properties, and named nested objects.
5. **Zero-Browser Codegen:** Emits clean, dependency-free TypeScript (`fetch` + `AbortSignal.timeout`) and Python 3.10+ (`@dataclass` + `TypedDict` + `urllib.request`) clients.

## Security & Secret Redaction

`xhr-harvester` never hardcodes captured session tokens, API keys, bearer credentials, or essential cookies into generated code:

- Any essential header or cookie retained after delta-minimization that matches credential patterns (e.g. `authorization`, `x-api-key`, `x-session-token`, `x-csrf-token`, `sid`) is redacted.
- Generated `ClientConfig` interfaces expose typed optional credential fields that automatically fall back to environment variables (e.g., `process.env.X_SESSION_TOKEN`, `os.environ.get("SID_COOKIE")`).
- Exported `.har` files from live captures redact sensitive headers and cookies by default.

## Installation

```bash
npm install
npm run build
```

Zero runtime dependencies (`dependencies: {}`). To enable live browser capture via `capture`:

```bash
npm install playwright
npx playwright install chromium
```

## Quickstart

Run the self-contained local REST + GraphQL demo (starts an ephemeral `node:http` server, runs live delta-minimization, infers schemas, prints TS/Python code previews, and exits cleanly):

```bash
npm run demo
```

Generate TypeScript and Python clients from the bundled example `.har` file:

```bash
node dist/cli.js from-har examples/sample-catalog.har --out ./generated-client --target both
```

Capture live traffic from a web app and minimize headers via live replay:

```bash
node dist/cli.js capture https://example.com --minimize --wait-ms 3000 --out ./generated-client
```

## CLI Reference

```text
xhr-harvester capture <url> [--out <dir>] [--target ts|py|both] [--minimize] [--wait-ms 3000] [--scroll] [--export-har <file>]
xhr-harvester from-har <file.har> [--out <dir>] [--target ts|py|both] [--minimize]
xhr-harvester demo
```

## Development & Verification

```bash
npm run lint:types
npm run build
npm test
npm run demo
```

## License

MIT © 2026 Emanuel Chagas
