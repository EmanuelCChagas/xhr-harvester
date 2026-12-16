import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { groupApiEndpoints } from "../src/filter.js";
import {
  inferEndpointSchemas,
  inferSchema,
  inferValueSchema,
  mergeSchemas,
} from "../src/schemaInference.js";

describe("schemaInference", () => {
  it("infers primitive types, integer vs number widening, and ISO date-time/uuid/uri formats", () => {
    const intNode = inferValueSchema(42);
    const floatNode = inferValueSchema(42.5);
    assert.deepEqual(intNode, { kind: "primitive", type: "integer" });
    assert.deepEqual(floatNode, { kind: "primitive", type: "number" });
    assert.deepEqual(mergeSchemas(intNode, floatNode), {
      kind: "primitive",
      type: "number",
    });

    assert.deepEqual(inferValueSchema("2026-03-01T10:15:30Z"), {
      kind: "primitive",
      type: "string",
      format: "date-time",
    });
    assert.deepEqual(inferValueSchema("550e8400-e29b-41d4-a716-446655440000"), {
      kind: "primitive",
      type: "string",
      format: "uuid",
    });
    assert.deepEqual(inferValueSchema("https://cdn.example.com/item.png"), {
      kind: "primitive",
      type: "string",
      format: "uri",
    });
  });

  it("merges heterogeneous array items with optional and nullable fields", () => {
    const schema = inferSchema(
      [
        {
          items: [
            {
              id: 1,
              title: "Keyboard",
              discount: null,
              price: 100,
              createdAt: "2026-03-01T08:00:00Z",
            },
            {
              id: 2,
              title: "Mouse",
              discount: 15.5,
              price: 49.99,
              badge: "new",
              createdAt: "2026-03-02T09:00:00Z",
            },
          ],
        },
      ],
      "CatalogResponse"
    );

    assert.equal(schema.kind, "object");
    if (schema.kind !== "object") return;

    const itemsProp = schema.properties.items;
    assert.ok(itemsProp);
    assert.equal(itemsProp.schema.kind, "array");
    if (itemsProp.schema.kind !== "array") return;

    const itemObj = itemsProp.schema.element;
    assert.equal(itemObj.kind, "object");
    if (itemObj.kind !== "object") return;

    assert.equal(itemObj.properties.id?.optional, false);
    assert.equal(itemObj.properties.discount?.nullable, true);
    assert.equal(itemObj.properties.discount?.optional, false);
    assert.deepEqual(itemObj.properties.discount?.schema, {
      kind: "primitive",
      type: "number",
    });
    assert.deepEqual(itemObj.properties.price?.schema, {
      kind: "primitive",
      type: "number",
    });
    assert.equal(itemObj.properties.badge?.optional, true);
    assert.deepEqual(itemObj.properties.createdAt?.schema, {
      kind: "primitive",
      type: "string",
      format: "date-time",
    });
  });

  it("infers heterogeneous unions when field types vary across observations", () => {
    const schema = inferSchema(
      [
        { code: "A-100", active: true },
        { code: 100, active: false },
      ],
      "MixedResponse"
    );

    assert.equal(schema.kind, "object");
    if (schema.kind !== "object") return;
    assert.equal(schema.properties.code?.schema.kind, "union");
    if (schema.properties.code?.schema.kind !== "union") return;
    assert.equal(schema.properties.code.schema.variants.length, 2);
  });

  it("infers GraphQL variablesSchema and responseSchema on EndpointGroup", () => {
    const [group] = groupApiEndpoints([
      {
        id: "gql-1",
        timestamp: "2026-03-01T12:00:00Z",
        method: "POST",
        url: "https://api.example.com/graphql",
        headers: { "content-type": "application/json" },
        cookies: {},
        queryParams: {},
        requestBody: {
          operationName: "GetPricingTiers",
          query: "query GetPricingTiers($currency: String!) { tiers { code } }",
          variables: { currency: "USD" },
        },
        status: 200,
        responseHeaders: { "content-type": "application/json" },
        responseBody: {
          data: { tiers: [{ code: "PRO", price: 49 }] },
        },
        responseContentType: "application/json",
      },
    ]);
    assert.ok(group);
    inferEndpointSchemas(group);

    assert.equal(group.responseSchema?.kind, "object");
    assert.equal(group.graphql?.variablesSchema?.kind, "object");
    if (group.graphql?.variablesSchema?.kind === "object") {
      assert.deepEqual(group.graphql.variablesSchema.properties.currency?.schema, {
        kind: "primitive",
        type: "string",
      });
    }
  });
});
