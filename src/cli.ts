#!/usr/bin/env node
import http from "node:http";
import { resolve } from "node:path";
import { parseHarFile } from "./harParser.js";
import { harvestExchanges, writeGeneratedBundle } from "./index.js";
import { captureWithPlaywright } from "./playwrightCapture.js";
import type { CapturedExchange, TargetLanguage } from "./types.js";

const VERSION = "0.1.0";

function printHelp(): void {
  console.log(`xhr-harvester v${VERSION} — Automated XHR/Fetch/GraphQL reverse-engineering engine

Usage:
  xhr-harvester capture <url> [options]     Capture live browser XHR/Fetch traffic with Playwright
  xhr-harvester from-har <file.har> [options] Generate clients from a DevTools .har v1.2 file
  xhr-harvester demo                        Run a self-contained local REST + GraphQL minimization demo

Options:
  --out <dir>           Output directory for generated clients (default: ./generated-client)
  --target <ts|py|both> Target language(s) to generate (default: both)
  --minimize            Replay endpoints via HTTP to delta-minimize required headers & cookies
  --wait-ms <ms>        Extra settle wait time after navigation for capture (default: 3000)
  --scroll              Scroll to bottom during live Playwright capture
  --export-har <file>   Save captured browser traffic as a sanitized .har file
  -h, --help            Show this help message
  -v, --version         Show version number
`);
}

interface ParsedArgs {
  command: string | undefined;
  positional: string[];
  outDir: string;
  target: TargetLanguage;
  minimize: boolean;
  waitMs: number;
  scroll: boolean;
  exportHar?: string;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  let command: string | undefined;
  const positional: string[] = [];
  let outDir = "./generated-client";
  let target: TargetLanguage = "both";
  let minimize = false;
  let waitMs = 3000;
  let scroll = false;
  let exportHar: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "-h" || token === "--help") {
      printHelp();
      process.exit(0);
    }
    if (token === "-v" || token === "--version") {
      console.log(VERSION);
      process.exit(0);
    }
    if (token === "--minimize") {
      minimize = true;
      continue;
    }
    if (token === "--scroll") {
      scroll = true;
      continue;
    }
    if (token === "--out") {
      const val = args[++i];
      if (!val) throw new Error("--out requires a directory path.");
      outDir = val;
      continue;
    }
    if (token === "--target") {
      const val = args[++i];
      if (val !== "ts" && val !== "py" && val !== "both") {
        throw new Error(`Invalid --target "${val ?? ""}". Expected ts, py, or both.`);
      }
      target = val;
      continue;
    }
    if (token === "--wait-ms") {
      const val = Number(args[++i]);
      if (!Number.isFinite(val) || val < 0) {
        throw new Error("--wait-ms requires a non-negative number.");
      }
      waitMs = val;
      continue;
    }
    if (token === "--export-har") {
      const val = args[++i];
      if (!val) throw new Error("--export-har requires a file path.");
      exportHar = val;
      continue;
    }

    if (!command) {
      command = token;
    } else {
      positional.push(token);
    }
  }

  return {
    command,
    positional,
    outDir,
    target,
    minimize,
    waitMs,
    scroll,
    exportHar,
  };
}

function printPipelineSummary(
  totalCaptured: number,
  bundle: Awaited<ReturnType<typeof harvestExchanges>>,
  writtenFiles?: string[]
): void {
  console.log(
    `\nFiltered ${totalCaptured} raw exchanges -> ${bundle.endpoints.length} API endpoint group(s):`
  );

  for (const ep of bundle.endpoints) {
    const label = ep.isGraphQL
      ? `POST ${ep.pathTemplate} (GraphQL: ${ep.graphql?.operationName})`
      : `${ep.method} ${ep.pathTemplate}`;
    console.log(
      `  • ${label} -> ${ep.suggestedMethodName}() [richness=${ep.richnessScore}]`
    );

    if (ep.minimization) {
      const m = ep.minimization;
      const statusLabel = m.baselineVerified ? "verified" : "static";
      console.log(
        `    Minimization (${statusLabel}): ${m.initialHeaderCount} headers -> ${m.essentialHeaders.length} essential, ` +
          `${m.initialCookieCount} cookies -> ${m.essentialCookies.length} essential`
      );
      if (m.essentialHeaders.length > 0) {
        console.log(`    Essential headers: ${m.essentialHeaders.join(", ")}`);
      }
      if (m.essentialCookies.length > 0) {
        console.log(`    Essential cookies: ${m.essentialCookies.join(", ")}`);
      }
      if (m.redactedSecrets.length > 0) {
        console.log(
          `    Redacted secrets -> env vars: ${m.redactedSecrets.map((s) => s.envVar).join(", ")}`
        );
      }
    }
  }

  if (writtenFiles && writtenFiles.length > 0) {
    console.log("\nGenerated files:");
    for (const filePath of writtenFiles) {
      console.log(`  - ${filePath}`);
    }
  }
}

function parseCookiesFromHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return cookies;
}

async function runDemo(): Promise<void> {
  const requiredToken = "demo-token-9f8e7d6c5b4a";
  const requiredSid = "sid-live-session-4242";

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const token = req.headers["x-session-token"];
      const cookies = parseCookiesFromHeader(req.headers.cookie);

      if (token !== requiredToken || cookies.sid !== requiredSid) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized: missing session token or sid cookie" }));
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/api/v1/products") {
        const accept = req.headers.accept ?? "";
        if (!accept.includes("application/json")) {
          res.writeHead(406, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Not Acceptable: expected application/json" }));
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            page: Number(url.searchParams.get("page") ?? "1"),
            total: 2,
            items: [
              {
                id: 101,
                sku: "KB-MECH-01",
                name: "Mechanical Keyboard",
                priceUsd: 129.99,
                inStock: true,
                discountPercent: null,
                updatedAt: "2026-03-01T10:15:00Z",
              },
              {
                id: 102,
                sku: "MS-ERG-02",
                name: "Ergonomic Wireless Mouse",
                priceUsd: 79.5,
                inStock: true,
                discountPercent: 10,
                badge: "popular",
                updatedAt: "2026-03-01T11:20:00Z",
              },
            ],
          })
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/graphql") {
        const contentType = req.headers["content-type"] ?? "";
        if (!contentType.includes("application/json")) {
          res.writeHead(415, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Unsupported Media Type" }));
          return;
        }

        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(rawBody) as {
          operationName?: string;
          variables?: { currency?: string };
        };

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              operation: parsed.operationName ?? "GetPricingTiers",
              currency: parsed.variables?.currency ?? "USD",
              tiers: [
                { tierCode: "STARTER", monthlyPrice: 0, seatsIncluded: 2 },
                { tierCode: "PRO", monthlyPrice: 49, seatsIncluded: 15 },
              ],
            },
          })
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to bind ephemeral demo HTTP server.");
  }

  const origin = `http://127.0.0.1:${address.port}`;
  console.log(`Started ephemeral demo API server at ${origin}`);

  try {
    const noisyHeadersBase: Record<string, string> = {
      host: `127.0.0.1:${address.port}`,
      connection: "keep-alive",
      "accept-encoding": "gzip, deflate, br",
      "sec-ch-ua": '"Chromium";v="132", "Not_A Brand";v="24"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Linux"',
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
      "user-agent": "Mozilla/5.0 DemoBrowser/132.0",
      "accept-language": "en-US,en;q=0.9",
      referer: `${origin}/catalog`,
    };

    const demoCookies = {
      sid: requiredSid,
      _ga: "GA1.1.123456789.1700000000",
      _fbp: "fb.1.1700000000.987654321",
    };

    const capturedTrace: CapturedExchange[] = [
      {
        id: "demo-noise-ga",
        timestamp: "2026-03-01T12:00:00Z",
        method: "POST",
        url: "https://www.google-analytics.com/g/collect?v=2",
        headers: { ...noisyHeadersBase, "content-type": "application/json" },
        cookies: { _ga: demoCookies._ga },
        queryParams: { v: "2" },
        status: 200,
        responseHeaders: { "content-type": "application/json" },
        responseBody: { ok: true },
        responseContentType: "application/json",
        resourceType: "fetch",
      },
      {
        id: "demo-noise-static",
        timestamp: "2026-03-01T12:00:00Z",
        method: "GET",
        url: `${origin}/assets/bundle.js`,
        headers: noisyHeadersBase,
        cookies: {},
        queryParams: {},
        status: 200,
        responseHeaders: { "content-type": "application/javascript" },
        responseBody: undefined,
        responseContentType: "application/javascript",
        resourceType: "script",
      },
      {
        id: "demo-products-1",
        timestamp: "2026-03-01T12:00:01Z",
        method: "GET",
        url: `${origin}/api/v1/products?page=1`,
        headers: {
          ...noisyHeadersBase,
          accept: "application/json",
          // 13 noisy/chaff + accept + x-session-token = 14 headers? Let's make exact 14 headers!
          "x-session-token": requiredToken,
        },
        cookies: { ...demoCookies },
        queryParams: { page: "1" },
        status: 200,
        responseHeaders: { "content-type": "application/json" },
        responseContentType: "application/json",
        resourceType: "fetch",
        responseBody: {
          page: 1,
          total: 2,
          items: [
            {
              id: 101,
              sku: "KB-MECH-01",
              name: "Mechanical Keyboard",
              priceUsd: 129.99,
              inStock: true,
              discountPercent: null,
              updatedAt: "2026-03-01T10:15:00Z",
            },
            {
              id: 102,
              sku: "MS-ERG-02",
              name: "Ergonomic Wireless Mouse",
              priceUsd: 79.5,
              inStock: true,
              discountPercent: 10,
              badge: "popular",
              updatedAt: "2026-03-01T11:20:00Z",
            },
          ],
        },
      },
      {
        id: "demo-graphql-tiers",
        timestamp: "2026-03-01T12:00:02Z",
        method: "POST",
        url: `${origin}/graphql`,
        headers: {
          ...noisyHeadersBase,
          "content-type": "application/json",
          "x-session-token": requiredToken,
        },
        cookies: { ...demoCookies },
        queryParams: {},
        requestContentType: "application/json",
        requestBody: {
          operationName: "GetPricingTiers",
          query:
            "query GetPricingTiers($currency: String!) { tiers(currency: $currency) { tierCode monthlyPrice seatsIncluded } }",
          variables: { currency: "USD" },
        },
        status: 200,
        responseHeaders: { "content-type": "application/json" },
        responseContentType: "application/json",
        resourceType: "fetch",
        responseBody: {
          data: {
            operation: "GetPricingTiers",
            currency: "USD",
            tiers: [
              { tierCode: "STARTER", monthlyPrice: 0, seatsIncluded: 2 },
              { tierCode: "PRO", monthlyPrice: 49, seatsIncluded: 15 },
            ],
          },
        },
      },
    ];

    const bundle = await harvestExchanges(capturedTrace, {
      target: "both",
      minimize: true,
      className: "CatalogClient",
    });

    printPipelineSummary(capturedTrace.length, bundle);

    const tsFile = bundle.files.find((f) => f.language === "typescript");
    const pyFile = bundle.files.find((f) => f.language === "python");

    if (tsFile) {
      console.log("\n--- Sample Generated TypeScript (client.ts preview) ---");
      console.log(tsFile.content.split("\n").slice(0, 48).join("\n"));
    }

    if (pyFile) {
      console.log("\n--- Sample Generated Python (client.py preview) ---");
      console.log(pyFile.content.split("\n").slice(0, 48).join("\n"));
    }
  } finally {
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
    console.log("\nDemo server shut down cleanly.");
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv);

  if (!parsed.command) {
    printHelp();
    process.exit(1);
  }

  if (parsed.command === "demo") {
    await runDemo();
    return;
  }

  if (parsed.command === "from-har") {
    const harPath = parsed.positional[0];
    if (!harPath) {
      throw new Error("from-har requires a path to a .har file.");
    }
    const exchanges = await parseHarFile(resolve(harPath));
    const bundle = await harvestExchanges(exchanges, {
      target: parsed.target,
      minimize: parsed.minimize,
    });
    const written = await writeGeneratedBundle(bundle, resolve(parsed.outDir));
    printPipelineSummary(exchanges.length, bundle, written);
    return;
  }

  if (parsed.command === "capture") {
    const url = parsed.positional[0];
    if (!url) {
      throw new Error("capture requires a target URL.");
    }
    const result = await captureWithPlaywright({
      url,
      waitMs: parsed.waitMs,
      scroll: parsed.scroll,
      exportHarPath: parsed.exportHar ? resolve(parsed.exportHar) : undefined,
    });
    if (result.exportedHarPath) {
      console.log(`Exported sanitized HAR to ${result.exportedHarPath}`);
    }
    const bundle = await harvestExchanges(result.exchanges, {
      target: parsed.target,
      minimize: parsed.minimize,
    });
    const written = await writeGeneratedBundle(bundle, resolve(parsed.outDir));
    printPipelineSummary(result.exchanges.length, bundle, written);
    return;
  }

  throw new Error(`Unknown command "${parsed.command}". Run with --help for usage.`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${message}`);
  process.exit(1);
});
