import type {
  CapturedExchange,
  EndpointGroup,
  MinimizationReport,
  RedactedSecret,
} from "./types.js";

const CHAFF_HEADER_EXACT = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "upgrade-insecure-requests",
]);

const CHAFF_HEADER_PREFIXES = ["sec-ch-ua", "sec-fetch-"];

const SECRET_KEY_PATTERN =
  /(auth|token|secret|key|session|sid|csrf|xsrf|jwt|bearer|pass|credential)/i;

const NON_SECRET_LITERAL_HEADERS = new Set([
  "accept",
  "accept-language",
  "content-type",
  "cache-control",
  "pragma",
  "user-agent",
  "origin",
  "referer",
]);

export interface MinimizerOptions {
  /** Per-request replay timeout in milliseconds (default: 5000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation for deterministic testing. */
  fetchImpl?: typeof fetch;
}

/**
 * Returns true if the header is a hop-by-hop or browser-chaff header that should
 * always be stripped before replay minimization.
 */
export function isChaffHeader(headerName: string): boolean {
  const lower = headerName.toLowerCase();
  if (CHAFF_HEADER_EXACT.has(lower)) {
    return true;
  }
  return CHAFF_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function toEnvVarName(location: "header" | "cookie", name: string): string {
  const sanitized = name
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  if (location === "cookie") {
    return sanitized.endsWith("COOKIE") ? sanitized : `${sanitized}_COOKIE`;
  }
  return sanitized || "API_HEADER";
}

function toConfigKey(location: "header" | "cookie", name: string): string {
  const parts = name
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const base = parts
    .map((p, i) =>
      i === 0 ? p.toLowerCase() : p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()
    )
    .join("");
  if (!base) return location === "cookie" ? "sessionCookie" : "apiHeader";
  if (location === "cookie" && !base.toLowerCase().includes("cookie")) {
    return `${base}Cookie`;
  }
  return base;
}

function isLikelySecret(location: "header" | "cookie", name: string, value: string): boolean {
  const lowerName = name.toLowerCase();
  if (location === "cookie") {
    // Essential cookies retained by replay verification are treated as sensitive session/auth material.
    return true;
  }
  if (NON_SECRET_LITERAL_HEADERS.has(lowerName)) {
    return false;
  }
  if (SECRET_KEY_PATTERN.test(lowerName)) {
    return true;
  }
  if (/^(bearer|basic)\s+/i.test(value)) {
    return true;
  }
  // JWT-shaped token
  if (/^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+$/.test(value)) {
    return true;
  }
  return false;
}

/**
 * Extracts a structural signature of a JSON value for replay equivalence checks.
 * Ignores concrete scalar values (such as dynamic timestamps or IDs) while preserving
 * object keys, array nesting, and primitive types.
 */
export function extractJsonShapeSignature(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (value.length === 0) return "array<empty>";
    const elementShapes = [...new Set(value.map((item) => extractJsonShapeSignature(item)))].sort();
    return `array<${elementShapes.join("|")}>`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${extractJsonShapeSignature(v)}`);
    return `{${entries.join(",")}}`;
  }
  if (typeof value === "number") {
    return "number";
  }
  return typeof value;
}

function shapesCompatible(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  // Allow empty array in live response vs populated array in capture (and vice versa).
  if (
    (expected.startsWith("array<") && actual === "array<empty>") ||
    (actual.startsWith("array<") && expected === "array<empty>")
  ) {
    return true;
  }
  return false;
}

async function sendReplayRequest(
  exchange: CapturedExchange,
  headers: Record<string, string>,
  cookies: Record<string, string>,
  options: MinimizerOptions
): Promise<{ ok: boolean; status: number; shape: string | null }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;

  const wireHeaders = new Headers();
  for (const [k, v] of Object.entries(headers)) {
    wireHeaders.set(k, v);
  }

  const cookieEntries = Object.entries(cookies);
  if (cookieEntries.length > 0) {
    wireHeaders.set(
      "cookie",
      cookieEntries.map(([k, v]) => `${k}=${v}`).join("; ")
    );
  }

  let body: string | undefined;
  if (
    exchange.requestBody !== undefined &&
    exchange.method.toUpperCase() !== "GET" &&
    exchange.method.toUpperCase() !== "HEAD"
  ) {
    body =
      typeof exchange.requestBody === "string"
        ? exchange.requestBody
        : JSON.stringify(exchange.requestBody);
  }

  try {
    const response = await fetchFn(exchange.url, {
      method: exchange.method,
      headers: wireHeaders,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status < 200 || response.status >= 300) {
      return { ok: false, status: response.status, shape: null };
    }

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { ok: false, status: response.status, shape: null };
    }

    return {
      ok: true,
      status: response.status,
      shape: extractJsonShapeSignature(parsed),
    };
  } catch {
    return { ok: false, status: 0, shape: null };
  }
}

function buildRedactionArtifacts(
  endpointId: string,
  baselineVerified: boolean,
  baselineStatus: number,
  initialHeaderCount: number,
  initialCookieCount: number,
  strippedChaffHeaders: string[],
  droppedHeaders: string[],
  essentialHeadersMap: Record<string, string>,
  droppedCookies: string[],
  essentialCookiesMap: Record<string, string>,
  warnings: string[]
): MinimizationReport {
  const headerValues: Record<string, string> = {};
  const cookieValues: Record<string, string> = {};
  const redactedSecrets: RedactedSecret[] = [];
  const usedEnvVars = new Set<string>();

  const reserveEnvVar = (candidate: string): string => {
    let envVar = candidate;
    let suffix = 2;
    while (usedEnvVars.has(envVar)) {
      envVar = `${candidate}_${suffix++}`;
    }
    usedEnvVars.add(envVar);
    return envVar;
  };

  for (const [name, value] of Object.entries(essentialHeadersMap)) {
    if (isLikelySecret("header", name, value)) {
      const envVar = reserveEnvVar(toEnvVarName("header", name));
      const configKey = toConfigKey("header", name);
      const placeholder = `process.env.${envVar}`;
      headerValues[name] = placeholder;
      redactedSecrets.push({
        location: "header",
        name,
        envVar,
        configKey,
        placeholder,
      });
    } else {
      headerValues[name] = value;
    }
  }

  for (const [name] of Object.entries(essentialCookiesMap)) {
    const envVar = reserveEnvVar(toEnvVarName("cookie", name));
    const configKey = toConfigKey("cookie", name);
    const placeholder = `process.env.${envVar}`;
    cookieValues[name] = placeholder;
    redactedSecrets.push({
      location: "cookie",
      name,
      envVar,
      configKey,
      placeholder,
    });
  }

  return {
    endpointId,
    baselineVerified,
    baselineStatus,
    initialHeaderCount,
    initialCookieCount,
    strippedChaffHeaders: strippedChaffHeaders.sort(),
    droppedHeaders: droppedHeaders.sort(),
    essentialHeaders: Object.keys(essentialHeadersMap).sort(),
    droppedCookies: droppedCookies.sort(),
    essentialCookies: Object.keys(essentialCookiesMap).sort(),
    headerValues,
    cookieValues,
    redactedSecrets,
    warnings,
  };
}

/**
 * Performs live HTTP delta-minimization of headers and cookies for an EndpointGroup.
 * Keeps only headers and cookies whose removal breaks 2xx status or alters JSON shape,
 * and replaces secret literal values with config/environment placeholders.
 */
export async function minimizeEndpointHeaders(
  group: EndpointGroup,
  options: MinimizerOptions = {}
): Promise<MinimizationReport> {
  const sample = group.exchanges[0];
  if (!sample) {
    throw new Error(`Cannot minimize endpoint group "${group.id}" with zero exchanges.`);
  }

  const initialHeaderNames = Object.keys(sample.headers);
  const initialCookieNames = Object.keys(sample.cookies);
  const strippedChaffHeaders: string[] = [];
  const candidateHeaders: Record<string, string> = {};

  for (const [name, value] of Object.entries(sample.headers)) {
    if (isChaffHeader(name)) {
      strippedChaffHeaders.push(name);
    } else {
      candidateHeaders[name] = value;
    }
  }

  const workingHeaders: Record<string, string> = { ...candidateHeaders };
  const workingCookies: Record<string, string> = { ...sample.cookies };
  const expectedShape = extractJsonShapeSignature(sample.responseBody);

  const baseline = await sendReplayRequest(sample, workingHeaders, workingCookies, options);
  if (!baseline.ok || !baseline.shape || !shapesCompatible(expectedShape, baseline.shape)) {
    const warnings = [
      baseline.status === 0
        ? "Live replay failed (target unreachable); retained non-chaff headers/cookies with secret redaction."
        : `Baseline replay returned status ${baseline.status} or mismatched JSON shape; skipped aggressive minimization.`,
    ];
    const report = buildRedactionArtifacts(
      group.id,
      false,
      baseline.status,
      initialHeaderNames.length,
      initialCookieNames.length,
      strippedChaffHeaders,
      [],
      workingHeaders,
      [],
      workingCookies,
      warnings
    );
    group.minimization = report;
    return report;
  }

  const baselineShape = baseline.shape;
  const droppedHeaders: string[] = [];
  const droppedCookies: string[] = [];

  // Test non-content-type headers first, then remaining headers so POST JSON bodies keep content-type if required.
  const orderedHeaderNames = Object.keys(workingHeaders).sort((a, b) => {
    if (a === "content-type") return 1;
    if (b === "content-type") return -1;
    return a.localeCompare(b);
  });

  for (const headerName of orderedHeaderNames) {
    const savedValue = workingHeaders[headerName];
    if (savedValue === undefined) continue;
    delete workingHeaders[headerName];

    const trial = await sendReplayRequest(sample, workingHeaders, workingCookies, options);
    const stillValid =
      trial.ok &&
      trial.status === baseline.status &&
      trial.shape !== null &&
      shapesCompatible(baselineShape, trial.shape);

    if (stillValid) {
      droppedHeaders.push(headerName);
    } else {
      workingHeaders[headerName] = savedValue;
    }
  }

  const orderedCookieNames = Object.keys(workingCookies).sort();
  for (const cookieName of orderedCookieNames) {
    const savedValue = workingCookies[cookieName];
    if (savedValue === undefined) continue;
    delete workingCookies[cookieName];

    const trial = await sendReplayRequest(sample, workingHeaders, workingCookies, options);
    const stillValid =
      trial.ok &&
      trial.status === baseline.status &&
      trial.shape !== null &&
      shapesCompatible(baselineShape, trial.shape);

    if (stillValid) {
      droppedCookies.push(cookieName);
    } else {
      workingCookies[cookieName] = savedValue;
    }
  }

  const report = buildRedactionArtifacts(
    group.id,
    true,
    baseline.status,
    initialHeaderNames.length,
    initialCookieNames.length,
    strippedChaffHeaders,
    droppedHeaders,
    workingHeaders,
    droppedCookies,
    workingCookies,
    []
  );
  group.minimization = report;
  return report;
}

/**
 * Applies static chaff stripping and secret redaction without performing network replay
 * (used when `--minimize` is disabled).
 */
export function buildStaticRedactionReport(group: EndpointGroup): MinimizationReport {
  const sample = group.exchanges[0];
  if (!sample) {
    throw new Error(`Cannot build redaction report for empty group "${group.id}".`);
  }

  const strippedChaffHeaders: string[] = [];
  const remainingHeaders: Record<string, string> = {};

  for (const [name, value] of Object.entries(sample.headers)) {
    if (isChaffHeader(name)) {
      strippedChaffHeaders.push(name);
    } else {
      remainingHeaders[name] = value;
    }
  }

  const report = buildRedactionArtifacts(
    group.id,
    false,
    sample.status,
    Object.keys(sample.headers).length,
    Object.keys(sample.cookies).length,
    strippedChaffHeaders,
    [],
    remainingHeaders,
    [],
    sample.cookies,
    ["Replay minimization disabled; only chaff stripping and secret redaction applied."]
  );
  group.minimization = report;
  return report;
}
