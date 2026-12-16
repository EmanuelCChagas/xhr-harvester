import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  filterApiExchanges,
  groupApiEndpoints,
  parameterizePath,
  scorePayloadRichness,
} from "../src/filter.js";
import type { CapturedExchange } from "../src/types.js";

function makeExchange(overrides: Partial<CapturedExchange> = {}): CapturedExchange {
  return {
    id: "ex-1",
    timestamp: "2026-03-01T10:00:00Z",
    method: "GET",
    url: "https://api.example.com/api/v1/products",
    headers: { accept: "application/json" },
    cookies: {},
    queryParams: {},
    status: 200,
    responseHeaders: { "content-type": "application/json" },
    responseBody: { items: [{ id: 1, name: "Keyboard" }] },
    responseContentType: "application/json",
    resourceType: "fetch",
    ...overrides,
  };
}

describe("filter and route grouping", () => {
  it("filters out static assets, OPTIONS preflights, non-JSON, and non-2xx exchanges", () => {
    const raw: CapturedExchange[] = [
      makeExchange({ id: "valid-1" }),
      makeExchange({
        id: "preflight",
        method: "OPTIONS",
        status: 204,
        responseBody: undefined,
      }),
      makeExchange({
        id: "static-js",
        url: "https://cdn.example.com/static/main.js",
        resourceType: "script",
        responseContentType: "application/javascript",
        responseBody: undefined,
      }),
      makeExchange({
        id: "static-img",
        url: "https://cdn.example.com/images/logo.png",
        resourceType: "image",
        responseContentType: "image/png",
        responseBody: undefined,
      }),
      makeExchange({
        id: "html-doc",
        url: "https://app.example.com/catalog",
        resourceType: "document",
        responseContentType: "text/html",
        responseBody: undefined,
      }),
      makeExchange({
        id: "server-error",
        status: 500,
        responseBody: { error: "Internal Server Error" },
      }),
    ];

    const filtered = filterApiExchanges(raw);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.id, "valid-1");
  });

  it("filters out analytics/telemetry hosts and paths", () => {
    const noiseUrls = [
      "https://www.google-analytics.com/g/collect",
      "https://www.googletagmanager.com/gtag/js",
      "https://stats.g.doubleclick.net/r/collect",
      "https://api.segment.io/v1/t",
      "https://o12345.ingest.sentry.io/api/1/envelope/",
      "https://browser-intake-datadoghq.com/api/v2/rum",
      "https://in.hotjar.com/api/v2/client/sites/123",
      "https://www.clarity.ms/collect",
      "https://api-iam.intercom.io/messenger/web/ping",
      "https://api.example.com/telemetry/events",
      "https://api.example.com/v1/metrics",
      "https://api.example.com/beacon",
    ];

    const raw = [
      ...noiseUrls.map((url, idx) =>
        makeExchange({ id: `noise-${idx}`, url, method: "POST" })
      ),
      makeExchange({ id: "keep-api", url: "https://api.example.com/api/v1/catalog" }),
    ];

    const filtered = filterApiExchanges(raw);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.id, "keep-api");
  });

  it("parameterizes UUID and numeric path segments into {id} and groups them", () => {
    assert.deepEqual(parameterizePath("/api/v1/products/42"), {
      pathTemplate: "/api/v1/products/{id}",
      pathParams: ["id"],
    });
    assert.deepEqual(
      parameterizePath("/api/v1/orders/550e8400-e29b-41d4-a716-446655440000"),
      {
        pathTemplate: "/api/v1/orders/{id}",
        pathParams: ["id"],
      }
    );

    const groups = groupApiEndpoints([
      makeExchange({
        id: "p-1",
        url: "https://api.example.com/api/v1/products/101",
      }),
      makeExchange({
        id: "p-2",
        url: "https://api.example.com/api/v1/products/550e8400-e29b-41d4-a716-446655440000",
      }),
    ]);

    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.pathTemplate, "/api/v1/products/{id}");
    assert.equal(groups[0]?.exchanges.length, 2);
  });

  it("splits distinct GraphQL operations on /graphql into separate typed EndpointGroups", () => {
    const groups = groupApiEndpoints([
      makeExchange({
        id: "gql-1",
        method: "POST",
        url: "https://api.example.com/graphql",
        requestBody: {
          operationName: "GetPricingTiers",
          query: "query GetPricingTiers { tiers { code price } }",
          variables: { currency: "USD" },
        },
        responseBody: { data: { tiers: [{ code: "PRO", price: 49 }] } },
      }),
      makeExchange({
        id: "gql-2",
        method: "POST",
        url: "https://api.example.com/graphql",
        requestBody: {
          query: "mutation UpdateCartItem($id: ID!) { updateCartItem(id: $id) { ok } }",
          variables: { id: "item-1" },
        },
        responseBody: { data: { updateCartItem: { ok: true } } },
      }),
    ]);

    assert.equal(groups.length, 2);
    const opNames = groups.map((g) => g.graphql?.operationName).sort();
    assert.deepEqual(opNames, ["GetPricingTiers", "UpdateCartItem"]);
    assert.ok(groups.every((g) => g.isGraphQL));
    const methodNames = groups.map((g) => g.suggestedMethodName).sort();
    assert.deepEqual(methodNames, ["getPricingTiers", "updateCartItem"]);
  });

  it("scores and orders endpoints by payload richness", () => {
    const sparse = { ok: true };
    const rich = {
      meta: { pagination: { page: 1, total: 50 } },
      items: Array.from({ length: 20 }, (_, i) => ({
        id: i,
        sku: `SKU-${i}`,
        price: i * 10.5,
        attributes: { color: "black", weightGrams: 400 },
      })),
    };

    assert.ok(scorePayloadRichness(rich) > scorePayloadRichness(sparse));

    const groups = groupApiEndpoints([
      makeExchange({
        id: "sparse-ep",
        url: "https://api.example.com/api/v1/health",
        responseBody: sparse,
      }),
      makeExchange({
        id: "rich-ep",
        url: "https://api.example.com/api/v1/catalog",
        responseBody: rich,
      }),
    ]);

    assert.equal(groups[0]?.pathTemplate, "/api/v1/catalog");
    assert.equal(groups[1]?.pathTemplate, "/api/v1/health");
  });
});
