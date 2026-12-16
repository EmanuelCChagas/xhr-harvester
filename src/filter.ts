import type { CapturedExchange, EndpointGroup, GraphQLPayload } from "./types.js";

const STATIC_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".scss",
  ".less",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".avif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".map",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
  ".pdf",
  ".wasm",
  ".zip",
]);

const NON_API_RESOURCE_TYPES = new Set([
  "image",
  "stylesheet",
  "font",
  "script",
  "media",
  "manifest",
  "texttrack",
  "eventsource",
  "websocket",
]);

const TELEMETRY_HOST_PATTERNS: RegExp[] = [
  /(^|\.)google-analytics\.com$/i,
  /(^|\.)analytics\.google\.com$/i,
  /(^|\.)googletagmanager\.com$/i,
  /(^|\.)doubleclick\.net$/i,
  /(^|\.)segment\.(io|com)$/i,
  /(^|\.)sentry\.io$/i,
  /(^|\.)datadoghq\.(com|eu)$/i,
  /(^|\.)hotjar\.(com|io)$/i,
  /(^|\.)clarity\.ms$/i,
  /(^|\.)intercom\.(io|com)$/i,
  /(^|\.)intercomcdn\.com$/i,
  /(^|\.)mixpanel\.com$/i,
  /(^|\.)amplitude\.com$/i,
  /(^|\.)connect\.facebook\.net$/i,
  /(^|\.)newrelic\.com$/i,
  /(^|\.)bugsnag\.com$/i,
  // Also catch hostnames containing these vendor identifiers as subdomains/prefixes
  /(google-analytics|googletagmanager|doubleclick|datadoghq)/i,
];

const TELEMETRY_PATH_PATTERNS: RegExp[] = [
  /\/telemetry(\/|$)/i,
  /\/metrics(\/|$)/i,
  /\/beacon(\/|$)/i,
  /\/analytics(\/|$)/i,
  /\/gtag(\/|$)/i,
  /\/g\/collect(\/|$)/i,
  /\/rum(\/|$)/i,
];

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID_REGEX = /^\d+$/;
const OBJECT_ID_REGEX = /^[0-9a-f]{24}$/i;

export interface FilterOptions {
  /** Include non-2xx responses (default: false). */
  includeNon2xx?: boolean;
  /** Additional host substrings/regexes to exclude as telemetry. */
  extraNoiseHosts?: string[];
}

export function isTelemetryOrNoiseUrl(
  rawUrl: string,
  extraNoiseHosts: string[] = []
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  for (const ext of STATIC_EXTENSIONS) {
    if (pathname.endsWith(ext)) {
      return true;
    }
  }

  for (const pattern of TELEMETRY_HOST_PATTERNS) {
    if (pattern.test(host)) {
      return true;
    }
  }

  for (const extra of extraNoiseHosts) {
    if (host.includes(extra.toLowerCase())) {
      return true;
    }
  }

  for (const pattern of TELEMETRY_PATH_PATTERNS) {
    if (pattern.test(pathname)) {
      return true;
    }
  }

  return false;
}

export function isJsonApiExchange(
  exchange: CapturedExchange,
  options: FilterOptions = {}
): boolean {
  const method = exchange.method.toUpperCase();
  if (method === "OPTIONS" || method === "HEAD") {
    return false;
  }

  if (exchange.resourceType && NON_API_RESOURCE_TYPES.has(exchange.resourceType.toLowerCase())) {
    return false;
  }

  if (isTelemetryOrNoiseUrl(exchange.url, options.extraNoiseHosts)) {
    return false;
  }

  if (!options.includeNon2xx && (exchange.status < 200 || exchange.status >= 300)) {
    return false;
  }

  if (exchange.responseBody === undefined) {
    return false;
  }

  const contentType = (exchange.responseContentType ?? "").toLowerCase();
  if (
    contentType &&
    !contentType.includes("json") &&
    !contentType.includes("+json")
  ) {
    // Reject explicit non-JSON MIME types such as text/html or text/javascript.
    return false;
  }

  return true;
}

export function filterApiExchanges(
  exchanges: CapturedExchange[],
  options: FilterOptions = {}
): CapturedExchange[] {
  return exchanges.filter((ex) => isJsonApiExchange(ex, options));
}

/**
 * Parameterizes dynamic path segments (UUIDs, numeric IDs, 24-char hex IDs) into `{id}` placeholders.
 */
export function parameterizePath(pathname: string): {
  pathTemplate: string;
  pathParams: string[];
} {
  const segments = pathname.split("/");
  const pathParams: string[] = [];
  let dynamicCount = 0;

  const mapped = segments.map((segment) => {
    if (!segment) return segment;

    const isDynamic =
      UUID_REGEX.test(segment) ||
      NUMERIC_ID_REGEX.test(segment) ||
      OBJECT_ID_REGEX.test(segment);

    if (!isDynamic) {
      return segment;
    }

    dynamicCount += 1;
    const paramName = dynamicCount === 1 ? "id" : `id${dynamicCount}`;
    pathParams.push(paramName);
    return `{${paramName}}`;
  });

  return {
    pathTemplate: mapped.join("/") || "/",
    pathParams,
  };
}

const GQL_OPERATION_REGEX =
  /\b(query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/;

/**
 * Extracts GraphQL operation metadata when an exchange is a GraphQL request.
 */
export function detectGraphQLPayload(
  exchange: CapturedExchange
): GraphQLPayload | undefined {
  if (exchange.method.toUpperCase() !== "POST") {
    return undefined;
  }

  const body = exchange.requestBody;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }

  const record = body as Record<string, unknown>;
  if (typeof record.query !== "string" || !record.query.trim()) {
    return undefined;
  }

  const query = record.query.trim();
  const match = GQL_OPERATION_REGEX.exec(query);
  const operationType = (match?.[1] as GraphQLPayload["operationType"]) ?? "query";
  const parsedOpName = match?.[2];

  const explicitName =
    typeof record.operationName === "string" && record.operationName.trim()
      ? record.operationName.trim()
      : undefined;

  const operationName = explicitName ?? parsedOpName ?? "AnonymousGraphQLOperation";
  const sampleVariables =
    record.variables &&
    typeof record.variables === "object" &&
    !Array.isArray(record.variables)
      ? (record.variables as Record<string, unknown>)
      : undefined;

  return {
    operationName,
    query,
    operationType,
    sampleVariables,
  };
}

interface PayloadStats {
  distinctKeys: Set<string>;
  maxDepth: number;
  totalArrayItems: number;
}

function inspectValueStats(value: unknown, depth: number, stats: PayloadStats): void {
  if (depth > stats.maxDepth) {
    stats.maxDepth = depth;
  }

  if (Array.isArray(value)) {
    stats.totalArrayItems += value.length;
    for (const item of value) {
      inspectValueStats(item, depth + 1, stats);
    }
    return;
  }

  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      stats.distinctKeys.add(key);
      inspectValueStats(child, depth + 1, stats);
    }
  }
}

/**
 * Computes a deterministic richness score from array cardinality, nesting depth, and key entropy.
 */
export function scorePayloadRichness(payload: unknown): number {
  if (payload === undefined || payload === null) {
    return 0;
  }
  const stats: PayloadStats = {
    distinctKeys: new Set<string>(),
    maxDepth: 0,
    totalArrayItems: 0,
  };
  inspectValueStats(payload, 1, stats);

  const keyScore = stats.distinctKeys.size * 2.5;
  const depthScore = stats.maxDepth * 4;
  const arrayScore = Math.log2(1 + stats.totalArrayItems) * 6;
  return Number((keyScore + depthScore + arrayScore).toFixed(2));
}

function toCamelCase(input: string): string {
  const cleaned = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (cleaned.length === 0) return "callEndpoint";
  return cleaned
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (index === 0) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join("");
}

function capitalize(word: string): string {
  if (!word) return "";
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function buildRestMethodName(method: string, pathTemplate: string): string {
  const verbMap: Record<string, string> = {
    GET: "get",
    POST: "create",
    PUT: "replace",
    PATCH: "update",
    DELETE: "delete",
  };
  const prefix = verbMap[method.toUpperCase()] ?? method.toLowerCase();

  const segments = pathTemplate
    .split("/")
    .filter(Boolean)
    .filter((seg) => !/^api$/i.test(seg) && !/^v\d+$/i.test(seg));

  const nameParts: string[] = [];
  for (const seg of segments) {
    if (seg.startsWith("{") && seg.endsWith("}")) {
      const param = seg.slice(1, -1);
      nameParts.push(`By${capitalize(toCamelCase(param))}`);
    } else {
      nameParts.push(capitalize(toCamelCase(seg)));
    }
  }

  if (nameParts.length === 0) {
    return `${prefix}Root`;
  }
  return `${prefix}${nameParts.join("")}`;
}

/**
 * Filters captured traffic and groups exchanges into normalized REST & GraphQL EndpointGroups,
 * ordered by payload richness descending.
 */
export function groupApiEndpoints(
  exchanges: CapturedExchange[],
  options: FilterOptions = {}
): EndpointGroup[] {
  const apiExchanges = filterApiExchanges(exchanges, options);
  const groupMap = new Map<string, EndpointGroup>();

  for (const ex of apiExchanges) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(ex.url);
    } catch {
      continue;
    }

    const origin = parsedUrl.origin;
    const { pathTemplate, pathParams } = parameterizePath(parsedUrl.pathname);
    const gql = detectGraphQLPayload(ex);
    const method = ex.method.toUpperCase();

    const key = gql
      ? `GQL::${origin}::${pathTemplate}::${gql.operationName}`
      : `REST::${method}::${origin}::${pathTemplate}`;

    let group = groupMap.get(key);
    if (!group) {
      const suggestedMethodName = gql
        ? toCamelCase(gql.operationName)
        : buildRestMethodName(method, pathTemplate);

      group = {
        id: key,
        method,
        origin,
        pathTemplate,
        pathParams,
        queryParamNames: [],
        isGraphQL: Boolean(gql),
        graphql: gql,
        suggestedMethodName,
        richnessScore: 0,
        exchanges: [],
      };
      groupMap.set(key, group);
    }

    group.exchanges.push(ex);

    const querySet = new Set(group.queryParamNames);
    for (const paramKey of Object.keys(ex.queryParams)) {
      querySet.add(paramKey);
    }
    group.queryParamNames = [...querySet].sort();
  }

  const usedNames = new Set<string>(["request"]);
  const groups: EndpointGroup[] = [];

  for (const group of groupMap.values()) {
    const scores = group.exchanges.map((ex) => scorePayloadRichness(ex.responseBody));
    const maxScore = scores.length > 0 ? Math.max(...scores) : 0;
    const multiSampleBonus = Math.min(group.exchanges.length - 1, 5) * 0.5;
    group.richnessScore = Number((maxScore + multiSampleBonus).toFixed(2));

    const baseName = group.suggestedMethodName;
    let candidate = baseName;
    let suffix = 2;
    while (usedNames.has(candidate)) {
      candidate = `${baseName}${suffix++}`;
    }
    usedNames.add(candidate);
    group.suggestedMethodName = candidate;

    groups.push(group);
  }

  groups.sort((a, b) => b.richnessScore - a.richnessScore);
  return groups;
}
