import type { EndpointGroup, SchemaNode, SchemaProperty, StringFormat } from "./types.js";

const ISO_DATE_TIME_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URI_REGEX = /^https?:\/\/\S+$/i;

function detectStringFormat(value: string): StringFormat | undefined {
  if (ISO_DATE_TIME_REGEX.test(value) || ISO_DATE_ONLY_REGEX.test(value)) {
    return "date-time";
  }
  if (UUID_REGEX.test(value)) {
    return "uuid";
  }
  if (URI_REGEX.test(value)) {
    return "uri";
  }
  return undefined;
}

export function inferValueSchema(value: unknown): SchemaNode {
  if (value === null) {
    return { kind: "primitive", type: "null" };
  }
  if (value === undefined) {
    return { kind: "unknown" };
  }
  if (typeof value === "boolean") {
    return { kind: "primitive", type: "boolean" };
  }
  if (typeof value === "number") {
    return {
      kind: "primitive",
      type: Number.isInteger(value) ? "integer" : "number",
    };
  }
  if (typeof value === "string") {
    const format = detectStringFormat(value);
    return format
      ? { kind: "primitive", type: "string", format }
      : { kind: "primitive", type: "string" };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { kind: "array", element: { kind: "unknown" } };
    }
    let elementSchema = inferValueSchema(value[0]);
    for (let i = 1; i < value.length; i++) {
      elementSchema = mergeSchemas(elementSchema, inferValueSchema(value[i]));
    }
    return { kind: "array", element: elementSchema };
  }
  if (typeof value === "object") {
    const properties: Record<string, SchemaProperty> = {};
    for (const [key, propVal] of Object.entries(value as Record<string, unknown>)) {
      if (propVal === null) {
        properties[key] = {
          schema: { kind: "primitive", type: "null" },
          optional: false,
          nullable: true,
        };
      } else {
        properties[key] = {
          schema: inferValueSchema(propVal),
          optional: false,
          nullable: false,
        };
      }
    }
    return { kind: "object", properties };
  }
  return { kind: "unknown" };
}

function schemaSignature(node: SchemaNode): string {
  switch (node.kind) {
    case "unknown":
      return "unknown";
    case "primitive":
      return `prim:${node.type}:${node.format ?? ""}`;
    case "array":
      return `arr:${schemaSignature(node.element)}`;
    case "object": {
      const keys = Object.keys(node.properties).sort();
      return `obj:${keys.join(",")}`;
    }
    case "union":
      return `union:${node.variants.map(schemaSignature).sort().join("|")}`;
  }
}

function isNullNode(node: SchemaNode): boolean {
  return node.kind === "primitive" && node.type === "null";
}

function mergeProperty(
  existing: SchemaProperty | undefined,
  incoming: SchemaProperty | undefined
): SchemaProperty {
  if (!existing && incoming) {
    return { ...incoming, optional: true };
  }
  if (existing && !incoming) {
    return { ...existing, optional: true };
  }
  // Both defined
  const left = existing!;
  const right = incoming!;

  const optional = left.optional || right.optional;
  const nullable = left.nullable || right.nullable || isNullNode(left.schema) || isNullNode(right.schema);

  if (isNullNode(left.schema) && !isNullNode(right.schema)) {
    return { schema: right.schema, optional, nullable: true };
  }
  if (!isNullNode(left.schema) && isNullNode(right.schema)) {
    return { schema: left.schema, optional, nullable: true };
  }

  return {
    schema: mergeSchemas(left.schema, right.schema),
    optional,
    nullable,
  };
}

function flattenVariants(node: SchemaNode): SchemaNode[] {
  if (node.kind === "union") {
    return node.variants.flatMap(flattenVariants);
  }
  return [node];
}

function mergeUnionVariants(variants: SchemaNode[]): SchemaNode {
  const bucket: SchemaNode[] = [];

  for (const candidate of variants) {
    if (candidate.kind === "unknown") continue;

    let merged = false;
    for (let i = 0; i < bucket.length; i++) {
      const current = bucket[i]!;
      const canCoalesce =
        (current.kind === "primitive" &&
          candidate.kind === "primitive" &&
          ((current.type === "integer" && candidate.type === "number") ||
            (current.type === "number" && candidate.type === "integer") ||
            current.type === candidate.type)) ||
        (current.kind === "array" && candidate.kind === "array") ||
        (current.kind === "object" && candidate.kind === "object");

      if (canCoalesce) {
        bucket[i] = mergeSchemas(current, candidate);
        merged = true;
        break;
      }
    }

    if (!merged) {
      const sig = schemaSignature(candidate);
      if (!bucket.some((item) => schemaSignature(item) === sig)) {
        bucket.push(candidate);
      }
    }
  }

  if (bucket.length === 0) return { kind: "unknown" };
  if (bucket.length === 1) return bucket[0]!;
  return { kind: "union", variants: bucket };
}

/**
 * Merges two SchemaNode ASTs into a unified structural type representation.
 */
export function mergeSchemas(a: SchemaNode, b: SchemaNode): SchemaNode {
  if (a.kind === "unknown") return b;
  if (b.kind === "unknown") return a;

  if (a.kind === "primitive" && b.kind === "primitive") {
    if (
      (a.type === "integer" && b.type === "number") ||
      (a.type === "number" && b.type === "integer")
    ) {
      return { kind: "primitive", type: "number" };
    }
    if (a.type === b.type) {
      if (a.type === "string") {
        const format = a.format && a.format === b.format ? a.format : undefined;
        return format
          ? { kind: "primitive", type: "string", format }
          : { kind: "primitive", type: "string" };
      }
      return { kind: "primitive", type: a.type };
    }
    return mergeUnionVariants([a, b]);
  }

  if (a.kind === "array" && b.kind === "array") {
    return {
      kind: "array",
      element: mergeSchemas(a.element, b.element),
    };
  }

  if (a.kind === "object" && b.kind === "object") {
    const allKeys = new Set([
      ...Object.keys(a.properties),
      ...Object.keys(b.properties),
    ]);
    const properties: Record<string, SchemaProperty> = {};
    for (const key of allKeys) {
      properties[key] = mergeProperty(a.properties[key], b.properties[key]);
    }
    return {
      kind: "object",
      name: a.name ?? b.name,
      properties,
    };
  }

  const variants = [...flattenVariants(a), ...flattenVariants(b)];
  return mergeUnionVariants(variants);
}

function toPascalCase(input: string): string {
  const parts = input
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "Model";
  return parts
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

function singularize(word: string): string {
  if (word.endsWith("ies") && word.length > 3) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith("ses") && word.length > 3) {
    return word.slice(0, -2);
  }
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 2) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Recursively assigns deterministic PascalCase names to object nodes in a SchemaNode AST.
 */
export function assignSchemaNames(
  node: SchemaNode,
  preferredName: string,
  usedNames: Set<string> = new Set()
): SchemaNode {
  const claimUniqueName = (raw: string): string => {
    const base = toPascalCase(raw);
    let candidate = base;
    let index = 2;
    while (usedNames.has(candidate)) {
      candidate = `${base}${index++}`;
    }
    usedNames.add(candidate);
    return candidate;
  };

  if (node.kind === "object") {
    const name = node.name && !usedNames.has(node.name)
      ? (usedNames.add(node.name), node.name)
      : claimUniqueName(preferredName);
    const properties: Record<string, SchemaProperty> = {};
    for (const [key, prop] of Object.entries(node.properties)) {
      const childHint = `${name}${toPascalCase(key)}`;
      properties[key] = {
        ...prop,
        schema: assignSchemaNames(prop.schema, childHint, usedNames),
      };
    }
    return { kind: "object", name, properties };
  }

  if (node.kind === "array") {
    const singular = singularize(preferredName);
    const elementName = singular !== preferredName ? singular : `${preferredName}Item`;
    return {
      kind: "array",
      element: assignSchemaNames(node.element, elementName, usedNames),
    };
  }

  if (node.kind === "union") {
    return {
      kind: "union",
      variants: node.variants.map((variant, idx) =>
        assignSchemaNames(variant, `${preferredName}Variant${idx + 1}`, usedNames)
      ),
    };
  }

  return node;
}

/**
 * Infers a unified SchemaNode from multiple JSON observations.
 */
export function inferSchema(
  samples: unknown[],
  rootName = "RootModel",
  usedNames: Set<string> = new Set()
): SchemaNode {
  if (samples.length === 0) {
    return { kind: "unknown" };
  }

  let merged = inferValueSchema(samples[0]);
  for (let i = 1; i < samples.length; i++) {
    merged = mergeSchemas(merged, inferValueSchema(samples[i]));
  }

  return assignSchemaNames(merged, rootName, usedNames);
}

/**
 * Infers response and request/variables schemas across all exchanges in an EndpointGroup.
 */
export function inferEndpointSchemas(
  group: EndpointGroup,
  usedNames: Set<string> = new Set()
): void {
  const baseName = toPascalCase(group.suggestedMethodName);

  const responseSamples = group.exchanges
    .map((ex) => ex.responseBody)
    .filter((body) => body !== undefined);

  if (responseSamples.length > 0) {
    group.responseSchema = inferSchema(responseSamples, `${baseName}Response`, usedNames);
  }

  if (group.isGraphQL && group.graphql) {
    const variableSamples = group.exchanges
      .map((ex) => {
        const body = ex.requestBody;
        if (body && typeof body === "object" && !Array.isArray(body)) {
          return (body as Record<string, unknown>).variables;
        }
        return undefined;
      })
      .filter((v) => v !== undefined);

    if (variableSamples.length > 0) {
      group.graphql.variablesSchema = inferSchema(
        variableSamples,
        `${baseName}Variables`,
        usedNames
      );
    }
  } else {
    const requestSamples = group.exchanges
      .map((ex) => ex.requestBody)
      .filter((body) => body !== undefined);

    if (requestSamples.length > 0) {
      group.requestSchema = inferSchema(requestSamples, `${baseName}Request`, usedNames);
    }
  }
}
