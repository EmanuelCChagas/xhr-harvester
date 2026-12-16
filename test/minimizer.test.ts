import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { groupApiEndpoints } from "../src/filter.js";
import { minimizeEndpointHeaders } from "../src/minimizer.js";
import type { CapturedExchange } from "../src/types.js";

function parseCookieString(raw: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!raw) return map;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    map[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return map;
}

describe("minimizer", () => {
  it("strips chaff and minimizes headers and cookies against a live ephemeral HTTP server", async () => {
    let requestCounter = 0;
    const server = http.createServer((req, res) => {
      const apiKey = req.headers["x-api-key"];
      const cookies = parseCookieString(req.headers.cookie);

      if (apiKey !== "live-api-key-999" || cookies.sid !== "live-sid-777") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      requestCounter += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          requestSeq: requestCounter,
          generatedAt: new Date().toISOString(),
          products: [
            { id: 1, name: "Monitor Stand", price: 49.99 },
            { id: 2, name: "Desk Mat", price: 24.5 },
          ],
        })
      );
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Unexpected server address");
    }

    try {
      const origin = `http://127.0.0.1:${addr.port}`;
      const exchange: CapturedExchange = {
        id: "live-1",
        timestamp: "2026-03-01T12:00:00Z",
        method: "GET",
        url: `${origin}/api/v1/products`,
        headers: {
          host: `127.0.0.1:${addr.port}`,
          connection: "keep-alive",
          "accept-encoding": "gzip, br",
          "sec-ch-ua": '"Chromium";v="132"',
          "sec-ch-ua-mobile": "?0",
          "sec-fetch-mode": "cors",
          "sec-fetch-site": "same-origin",
          "user-agent": "Mozilla/5.0",
          referer: `${origin}/`,
          "accept-language": "en-US",
          "x-client-version": "2.4.0",
          "x-api-key": "live-api-key-999",
        },
        cookies: {
          sid: "live-sid-777",
          _ga: "GA1.1.123456.789",
          _fbp: "fb.1.987654.321",
          utm_source: "newsletter",
        },
        queryParams: {},
        status: 200,
        responseHeaders: { "content-type": "application/json" },
        responseBody: {
          requestSeq: 0,
          generatedAt: "2026-03-01T11:59:00Z",
          products: [{ id: 1, name: "Monitor Stand", price: 49.99 }],
        },
        responseContentType: "application/json",
        resourceType: "fetch",
      };

      const [group] = groupApiEndpoints([exchange]);
      assert.ok(group);

      const report = await minimizeEndpointHeaders(group);
      assert.equal(report.baselineVerified, true);
      assert.equal(report.baselineStatus, 200);
      assert.equal(report.initialHeaderCount, 12);
      assert.equal(report.initialCookieCount, 4);

      assert.deepEqual(report.essentialHeaders, ["x-api-key"]);
      assert.deepEqual(report.essentialCookies, ["sid"]);
      assert.ok(report.strippedChaffHeaders.includes("sec-ch-ua"));
      assert.ok(report.strippedChaffHeaders.includes("sec-fetch-mode"));
      assert.ok(report.droppedHeaders.includes("user-agent"));
      assert.ok(report.droppedHeaders.includes("x-client-version"));
      assert.ok(report.droppedCookies.includes("_ga"));
      assert.ok(report.droppedCookies.includes("_fbp"));
      assert.ok(report.droppedCookies.includes("utm_source"));

      // Secret literals must be redacted to placeholders
      assert.equal(report.headerValues["x-api-key"], "process.env.X_API_KEY");
      assert.equal(report.cookieValues.sid, "process.env.SID_COOKIE");
      assert.equal(JSON.stringify(report).includes("live-api-key-999"), false);
      assert.equal(JSON.stringify(report).includes("live-sid-777"), false);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("retains content-type and authorization when POST endpoint requires both", async () => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.headers.authorization !== "Bearer token-abc") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (!(req.headers["content-type"] ?? "").includes("application/json")) {
          res.writeHead(415, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported media type" }));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          query?: string;
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: Boolean(parsed.query), data: { total: 3 } }));
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Unexpected server address");
    }

    try {
      const origin = `http://127.0.0.1:${addr.port}`;
      const [group] = groupApiEndpoints([
        {
          id: "gql-post",
          timestamp: "2026-03-01T12:00:00Z",
          method: "POST",
          url: `${origin}/graphql`,
          headers: {
            authorization: "Bearer token-abc",
            "content-type": "application/json",
            "x-unused": "drop-me",
          },
          cookies: { _ga: "drop-me" },
          queryParams: {},
          requestContentType: "application/json",
          requestBody: {
            operationName: "GetTotals",
            query: "query GetTotals { total }",
          },
          status: 200,
          responseHeaders: { "content-type": "application/json" },
          responseBody: { ok: true, data: { total: 3 } },
          responseContentType: "application/json",
        },
      ]);
      assert.ok(group);

      const report = await minimizeEndpointHeaders(group);
      assert.equal(report.baselineVerified, true);
      assert.deepEqual(report.essentialHeaders, ["authorization", "content-type"]);
      assert.deepEqual(report.essentialCookies, []);
      assert.equal(report.headerValues["content-type"], "application/json");
      assert.equal(report.headerValues.authorization, "process.env.AUTHORIZATION");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("handles unreachable servers gracefully without throwing", async () => {
    const [group] = groupApiEndpoints([
      {
        id: "offline-1",
        timestamp: "2026-03-01T12:00:00Z",
        method: "GET",
        url: "http://127.0.0.1:1/api/v1/products",
        headers: {
          "sec-ch-ua": '"Chromium"',
          "x-api-key": "secret-val",
        },
        cookies: { sid: "secret-sid" },
        queryParams: {},
        status: 200,
        responseHeaders: { "content-type": "application/json" },
        responseBody: { items: [] },
        responseContentType: "application/json",
      },
    ]);
    assert.ok(group);

    const report = await minimizeEndpointHeaders(group, { timeoutMs: 300 });
    assert.equal(report.baselineVerified, false);
    assert.ok(report.warnings.length > 0);
    assert.equal(report.headerValues["x-api-key"], "process.env.X_API_KEY");
    assert.equal(report.cookieValues.sid, "process.env.SID_COOKIE");
  });

  it("detects structural schema changes when a header alters response JSON shape", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.headers["x-view-mode"] === "detailed") {
        res.end(JSON.stringify({ id: 1, name: "Product", specs: { weight: 100 } }));
      } else {
        res.end(JSON.stringify({ id: 1, name: "Product" }));
      }
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Unexpected server address");
    }

    try {
      const origin = `http://127.0.0.1:${addr.port}`;
      const [group] = groupApiEndpoints([
        {
          id: "shape-check",
          timestamp: "2026-03-01T12:00:00Z",
          method: "GET",
          url: `${origin}/api/v1/item`,
          headers: {
            "x-view-mode": "detailed",
            "x-extra": "ignored",
          },
          cookies: {},
          queryParams: {},
          status: 200,
          responseHeaders: { "content-type": "application/json" },
          responseBody: { id: 1, name: "Product", specs: { weight: 100 } },
          responseContentType: "application/json",
        },
      ]);
      assert.ok(group);

      const report = await minimizeEndpointHeaders(group);
      assert.equal(report.baselineVerified, true);
      assert.deepEqual(report.essentialHeaders, ["x-view-mode"]);
      assert.deepEqual(report.droppedHeaders, ["x-extra"]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
