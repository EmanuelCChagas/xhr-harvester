import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  generatePythonClient,
  generateTypeScriptClient,
  harvestExchanges,
} from "../src/index.js";
import { captureWithPlaywright } from "../src/playwrightCapture.js";
import type { CapturedExchange, EndpointGroup } from "../src/types.js";

const execFileAsync = promisify(execFile);

function startTestApiServer(): Promise<{
  server: http.Server;
  origin: string;
}> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const apiKey = req.headers["x-api-key"];
      const cookieHeader = req.headers.cookie ?? "";
      const hasSid = cookieHeader.split(";").some((p) => p.trim() === "sid=live-sid-001");

      if (apiKey !== "live-secret-key" || !hasSid) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/v1/products") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            page: Number(url.searchParams.get("page") ?? "1"),
            items: [
              { id: 101, name: "Keyboard", price: 129.99, discount: null },
              { id: 102, name: "Mouse", price: 79.5, discount: 10, badge: "hot" },
            ],
          })
        );
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/api/v1/products/")) {
        const id = Number(url.pathname.split("/").pop());
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, name: "Keyboard", inStock: true }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/graphql") {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          operationName?: string;
          variables?: { currency?: string };
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              operation: payload.operationName ?? "GetPricingTiers",
              currency: payload.variables?.currency ?? "USD",
              tiers: [{ code: "PRO", price: 49 }],
            },
          })
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Failed to bind test API server");
      }
      resolveListen({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function buildSampleExchanges(origin: string): CapturedExchange[] {
  return [
    {
      id: "ex-products",
      timestamp: "2026-03-01T12:00:00Z",
      method: "GET",
      url: `${origin}/api/v1/products?page=1`,
      headers: {
        "x-api-key": "live-secret-key",
        "sec-ch-ua": '"Chromium"',
        "user-agent": "Mozilla/5.0",
      },
      cookies: { sid: "live-sid-001", _ga: "GA1.2.3" },
      queryParams: { page: "1" },
      status: 200,
      responseHeaders: { "content-type": "application/json" },
      responseBody: {
        page: 1,
        items: [
          { id: 101, name: "Keyboard", price: 129.99, discount: null },
          { id: 102, name: "Mouse", price: 79.5, discount: 10, badge: "hot" },
        ],
      },
      responseContentType: "application/json",
    },
    {
      id: "ex-product-detail",
      timestamp: "2026-03-01T12:00:01Z",
      method: "GET",
      url: `${origin}/api/v1/products/101`,
      headers: {
        "x-api-key": "live-secret-key",
        "user-agent": "Mozilla/5.0",
      },
      cookies: { sid: "live-sid-001", _ga: "GA1.2.3" },
      queryParams: {},
      status: 200,
      responseHeaders: { "content-type": "application/json" },
      responseBody: { id: 101, name: "Keyboard", inStock: true },
      responseContentType: "application/json",
    },
    {
      id: "ex-graphql",
      timestamp: "2026-03-01T12:00:02Z",
      method: "POST",
      url: `${origin}/graphql`,
      headers: {
        "content-type": "application/json",
        "x-api-key": "live-secret-key",
      },
      cookies: { sid: "live-sid-001", _fbp: "fb.1.123" },
      queryParams: {},
      requestContentType: "application/json",
      requestBody: {
        operationName: "GetPricingTiers",
        query: "query GetPricingTiers($currency: String!) { tiers { code price } }",
        variables: { currency: "USD" },
      },
      status: 200,
      responseHeaders: { "content-type": "application/json" },
      responseBody: {
        data: {
          operation: "GetPricingTiers",
          currency: "USD",
          tiers: [{ code: "PRO", price: 49 }],
        },
      },
      responseContentType: "application/json",
    },
  ];
}

describe("TypeScript and Python codegen end-to-end", () => {
  it("redacts secrets from generated TypeScript and Python files", async () => {
    const { server, origin } = await startTestApiServer();
    try {
      const bundle = await harvestExchanges(buildSampleExchanges(origin), {
        target: "both",
        minimize: true,
        className: "CatalogClient",
      });

      const tsFile = bundle.files.find((f) => f.language === "typescript");
      const pyFile = bundle.files.find((f) => f.language === "python");
      assert.ok(tsFile);
      assert.ok(pyFile);

      // No literal secret values should ever be embedded in generated clients
      assert.equal(tsFile.content.includes("live-secret-key"), false);
      assert.equal(tsFile.content.includes("live-sid-001"), false);
      assert.equal(pyFile.content.includes("live-secret-key"), false);
      assert.equal(pyFile.content.includes("live-sid-001"), false);

      assert.ok(tsFile.content.includes("X_API_KEY"));
      assert.ok(tsFile.content.includes("SID_COOKIE"));
      assert.ok(pyFile.content.includes("X_API_KEY"));
      assert.ok(pyFile.content.includes("SID_COOKIE"));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("compiles generated TypeScript under strict mode and executes REST + GraphQL calls against a live HTTP server", async () => {
    const { server, origin } = await startTestApiServer();
    const workDir = await mkdtemp(join(tmpdir(), "xhr-harvester-ts-"));
    try {
      const bundle = await harvestExchanges(buildSampleExchanges(origin), {
        target: "ts",
        minimize: true,
        className: "CatalogClient",
      });
      const tsFile = bundle.files[0]!;
      const clientTsPath = join(workDir, "client.ts");
      await writeFile(clientTsPath, tsFile.content, "utf8");
      await writeFile(
        join(workDir, "package.json"),
        JSON.stringify({ type: "module" }),
        "utf8"
      );

      const tscBin = join(process.cwd(), "node_modules", ".bin", "tsc");
      await execFileAsync(tscBin, [
        clientTsPath,
        "--strict",
        "--target",
        "ES2022",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        "--outDir",
        workDir,
      ]);

      const compiledModule = (await import(
        pathToFileURL(join(workDir, "client.js")).href
      )) as {
        CatalogClient: new (cfg: Record<string, unknown>) => {
          getProducts(opts?: Record<string, unknown>): Promise<{
            page: number;
            items: Array<{ id: number; name: string }>;
          }>;
          getProductsById(opts: {
            path: { id: number };
          }): Promise<{ id: number; name: string; inStock: boolean }>;
          getPricingTiers(opts?: Record<string, unknown>): Promise<{
            data: { currency: string; tiers: Array<{ code: string }> };
          }>;
        };
      };

      const client = new compiledModule.CatalogClient({
        baseUrl: origin,
        xApiKey: "live-secret-key",
        sidCookie: "live-sid-001",
      });

      const listRes = await client.getProducts({ query: { page: 2 } });
      assert.equal(listRes.page, 2);
      assert.equal(listRes.items[0]?.name, "Keyboard");

      const detailRes = await client.getProductsById({ path: { id: 101 } });
      assert.equal(detailRes.id, 101);
      assert.equal(detailRes.inStock, true);

      const gqlRes = await client.getPricingTiers({
        variables: { currency: "EUR" },
      });
      assert.equal(gqlRes.data.currency, "EUR");
      assert.equal(gqlRes.data.tiers[0]?.code, "PRO");
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("compiles generated Python 3.10+ client and executes REST + GraphQL calls against a live HTTP server", async () => {
    const { server, origin } = await startTestApiServer();
    const workDir = await mkdtemp(join(tmpdir(), "xhr-harvester-py-"));
    try {
      const bundle = await harvestExchanges(buildSampleExchanges(origin), {
        target: "py",
        minimize: true,
        className: "CatalogClient",
      });
      const pyFile = bundle.files[0]!;
      const clientPyPath = join(workDir, "client.py");
      await writeFile(clientPyPath, pyFile.content, "utf8");

      await execFileAsync("python3", ["-m", "py_compile", clientPyPath]);

      const runnerScript = [
        "import json",
        "from client import CatalogClient, ClientConfig",
        `client = CatalogClient(ClientConfig(base_url=${JSON.stringify(origin)}, x_api_key="live-secret-key", sid_cookie="live-sid-001"))`,
        "products = client.get_products(page=3)",
        "detail = client.get_products_by_id(101)",
        'tiers = client.get_pricing_tiers(variables={"currency": "GBP"})',
        'print(json.dumps({"products": products, "detail": detail, "tiers": tiers}))',
      ].join("\n");

      const { stdout } = await execFileAsync("python3", ["-c", runnerScript], {
        cwd: workDir,
      });
      const parsed = JSON.parse(stdout) as {
        products: { page: number; items: Array<{ name: string }> };
        detail: { id: number; inStock: boolean };
        tiers: { data: { currency: string } };
      };

      assert.equal(parsed.products.page, 3);
      assert.equal(parsed.products.items[0]?.name, "Keyboard");
      assert.equal(parsed.detail.id, 101);
      assert.equal(parsed.detail.inStock, true);
      assert.equal(parsed.tiers.data.currency, "GBP");
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("deduplicates colliding method names, hyphenated path params, and reserved Python parameter names", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "xhr-harvester-collide-"));
    try {
      const collidingEndpoints: EndpointGroup[] = [
        {
          id: "v1-items",
          method: "GET",
          origin: "https://api.example.com",
          pathTemplate: "/api/v1/items/{item-id}",
          pathParams: ["item-id"],
          queryParamNames: ["headers", "page-size", "page_size"],
          isGraphQL: false,
          suggestedMethodName: "getItems",
          richnessScore: 12,
          exchanges: [],
        },
        {
          id: "v2-items",
          method: "GET",
          origin: "https://api.example.com",
          pathTemplate: "/api/v2/items",
          pathParams: [],
          queryParamNames: [],
          isGraphQL: false,
          suggestedMethodName: "getItems",
          richnessScore: 10,
          exchanges: [],
        },
      ];

      const tsOut = generateTypeScriptClient(collidingEndpoints, {
        className: "CollisionClient",
      });
      const pyOut = generatePythonClient(collidingEndpoints, {
        className: "CollisionClient",
      });

      assert.ok(tsOut.content.includes("async getItems("));
      assert.ok(tsOut.content.includes("async getItems2("));
      assert.ok(tsOut.content.includes('options.path["item-id"]'));

      assert.ok(pyOut.content.includes("def get_items("));
      assert.ok(pyOut.content.includes("def get_items_2("));
      assert.ok(pyOut.content.includes("headers_2:"));
      assert.ok(pyOut.content.includes("page_size_2:"));

      const tsPath = join(workDir, "collision.ts");
      const pyPath = join(workDir, "collision.py");
      await writeFile(tsPath, tsOut.content, "utf8");
      await writeFile(pyPath, pyOut.content, "utf8");
      await writeFile(
        join(workDir, "package.json"),
        JSON.stringify({ type: "module" }),
        "utf8"
      );

      const tscBin = join(process.cwd(), "node_modules", ".bin", "tsc");
      await execFileAsync(tscBin, [
        tsPath,
        "--strict",
        "--noEmit",
        "--target",
        "ES2022",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
      ]);
      await execFileAsync("python3", ["-m", "py_compile", pyPath]);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("throws a clear installation error when optional playwright peer dependency is absent", async () => {
    await assert.rejects(
      () => captureWithPlaywright({ url: "https://example.com" }),
      /Playwright is required for live browser capture/
    );
  });
});
