import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { buildHarDocument, parseHar, parseHarFile } from "../src/harParser.js";

describe("harParser", () => {
  it("parses HAR v1.2 entries including headers, cookies, query params, and JSON bodies", () => {
    const harJson = JSON.stringify({
      log: {
        version: "1.2",
        entries: [
          {
            startedDateTime: "2026-03-01T10:00:00Z",
            time: 45,
            _resourceType: "fetch",
            request: {
              method: "POST",
              url: "https://api.example.com/api/v1/search?q=keyboard",
              headers: [
                { name: "Content-Type", value: "application/json" },
                { name: "X-Api-Key", value: "secret-key-123" },
                { name: "Cookie", value: "sid=abc123; _ga=GA1.2.3" },
              ],
              cookies: [{ name: "prefs", value: "dark" }],
              queryString: [{ name: "q", value: "keyboard" }],
              postData: {
                mimeType: "application/json",
                text: JSON.stringify({ category: "peripherals" }),
              },
            },
            response: {
              status: 200,
              headers: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
              content: {
                mimeType: "application/json",
                text: JSON.stringify({ results: [{ id: 1, name: "Mechanical Keyboard" }] }),
              },
            },
          },
        ],
      },
    });

    const exchanges = parseHar(harJson);
    assert.equal(exchanges.length, 1);
    const ex = exchanges[0]!;
    assert.equal(ex.method, "POST");
    assert.equal(ex.headers["x-api-key"], "secret-key-123");
    assert.equal(ex.headers.cookie, undefined);
    assert.deepEqual(ex.cookies, {
      sid: "abc123",
      _ga: "GA1.2.3",
      prefs: "dark",
    });
    assert.deepEqual(ex.queryParams, { q: "keyboard" });
    assert.deepEqual(ex.requestBody, { category: "peripherals" });
    assert.deepEqual(ex.responseBody, { results: [{ id: 1, name: "Mechanical Keyboard" }] });
  });

  it("decodes base64-encoded HAR response bodies", () => {
    const payload = JSON.stringify({ items: [{ id: 7, title: "USB-C Hub" }] });
    const base64Text = Buffer.from(payload, "utf8").toString("base64");

    const exchanges = parseHar({
      log: {
        version: "1.2",
        entries: [
          {
            request: {
              method: "GET",
              url: "https://api.example.com/api/v1/items",
              headers: [],
            },
            response: {
              status: 200,
              headers: [{ name: "content-type", value: "application/json" }],
              content: {
                mimeType: "application/json",
                encoding: "base64",
                text: base64Text,
              },
            },
          },
        ],
      },
    });

    assert.equal(exchanges.length, 1);
    assert.deepEqual(exchanges[0]?.responseBody, {
      items: [{ id: 7, title: "USB-C Hub" }],
    });
  });

  it("exports sanitized HAR documents with redacted sensitive headers and cookies", () => {
    const [ex] = parseHar({
      log: {
        version: "1.2",
        entries: [
          {
            request: {
              method: "GET",
              url: "https://api.example.com/api/v1/profile",
              headers: [
                { name: "authorization", value: "Bearer top-secret-jwt" },
                { name: "accept", value: "application/json" },
              ],
              cookies: [{ name: "sid", value: "secret-session-id" }],
            },
            response: {
              status: 200,
              headers: [{ name: "content-type", value: "application/json" }],
              content: { mimeType: "application/json", text: "{\"user\":\"ada\"}" },
            },
          },
        ],
      },
    });

    const sanitized = buildHarDocument([ex!], { redactSecrets: true });
    const serialized = JSON.stringify(sanitized);
    assert.equal(serialized.includes("top-secret-jwt"), false);
    assert.equal(serialized.includes("secret-session-id"), false);
    assert.equal(serialized.includes("<REDACTED>"), true);
    assert.equal(serialized.includes("application/json"), true);
  });

  it("parses the bundled examples/sample-catalog.har file cleanly", async () => {
    const samplePath = resolve(process.cwd(), "examples/sample-catalog.har");
    const exchanges = await parseHarFile(samplePath);
    assert.ok(exchanges.length >= 5);
    assert.throws(() => parseHar("{}"), /Invalid HAR document/);
  });
});
