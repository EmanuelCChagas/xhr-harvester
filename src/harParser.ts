import { readFile } from "node:fs/promises";
import type { CapturedExchange } from "./types.js";

export interface HarNameValue {
  name: string;
  value: string;
}

export interface HarPostData {
  mimeType?: string;
  text?: string;
  params?: Array<{ name: string; value?: string }>;
}

export interface HarContent {
  size?: number;
  mimeType?: string;
  text?: string;
  encoding?: string;
}

export interface HarEntry {
  startedDateTime?: string;
  time?: number;
  _resourceType?: string;
  request: {
    method: string;
    url: string;
    headers?: HarNameValue[];
    cookies?: HarNameValue[];
    queryString?: HarNameValue[];
    postData?: HarPostData;
  };
  response: {
    status: number;
    headers?: HarNameValue[];
    content?: HarContent;
  };
}

export interface HarDocument {
  log: {
    version: string;
    creator?: { name: string; version: string };
    entries: HarEntry[];
  };
}

/**
 * Parses a raw Cookie header string into a key -> value record.
 */
export function parseCookieHeader(cookieHeader: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader.trim()) {
    return cookies;
  }

  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key) {
      cookies[key] = value;
    }
  }
  return cookies;
}

function normalizeHeaders(
  headerList: HarNameValue[] | undefined
): { headers: Record<string, string>; cookieHeader: string | undefined } {
  const headers: Record<string, string> = {};
  let cookieHeader: string | undefined;

  for (const item of headerList ?? []) {
    const lowerName = item.name.trim().toLowerCase();
    if (!lowerName || lowerName.startsWith(":")) {
      continue;
    }
    if (lowerName === "cookie") {
      cookieHeader = cookieHeader ? `${cookieHeader}; ${item.value}` : item.value;
      continue;
    }
    headers[lowerName] = item.value;
  }

  return { headers, cookieHeader };
}

function tryParseJson(raw: string | undefined, mimeType: string | undefined): unknown {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const isJsonMime =
    typeof mimeType === "string" &&
    (mimeType.toLowerCase().includes("json") || mimeType.toLowerCase().includes("+json"));

  const looksLikeJson =
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed === "null" ||
    trimmed === "true" ||
    trimmed === "false";

  if (!isJsonMime && !looksLikeJson) {
    return undefined;
  }

  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function decodeContentText(content: HarContent | undefined): string | undefined {
  if (!content?.text) return undefined;
  if (content.encoding?.toLowerCase() === "base64") {
    return Buffer.from(content.text, "base64").toString("utf8");
  }
  return content.text;
}

function extractQueryParams(
  urlString: string,
  harQueryString: HarNameValue[] | undefined
): Record<string, string> {
  const params: Record<string, string> = {};
  try {
    const parsedUrl = new URL(urlString);
    for (const [key, value] of parsedUrl.searchParams.entries()) {
      params[key] = value;
    }
  } catch {
    // Ignore malformed relative URLs and fall back to HAR queryString.
  }

  for (const item of harQueryString ?? []) {
    if (item.name) {
      params[item.name] = item.value ?? "";
    }
  }
  return params;
}

function extractRequestBody(postData: HarPostData | undefined): unknown {
  if (!postData) return undefined;
  if (postData.text) {
    const parsed = tryParseJson(postData.text, postData.mimeType);
    return parsed !== undefined ? parsed : postData.text;
  }
  if (postData.params && postData.params.length > 0) {
    const formObj: Record<string, string> = {};
    for (const p of postData.params) {
      formObj[p.name] = p.value ?? "";
    }
    return formObj;
  }
  return undefined;
}

/**
 * Parses an HTTP Archive (.har v1.2) JSON string or parsed object into CapturedExchange[].
 */
export function parseHar(input: string | HarDocument): CapturedExchange[] {
  const doc = typeof input === "string" ? (JSON.parse(input) as HarDocument) : input;
  if (!doc || typeof doc !== "object" || !doc.log || !Array.isArray(doc.log.entries)) {
    throw new Error("Invalid HAR document: expected top-level { log: { entries: [...] } }.");
  }

  const exchanges: CapturedExchange[] = [];

  for (let idx = 0; idx < doc.log.entries.length; idx++) {
    const entry = doc.log.entries[idx];
    if (!entry?.request?.url || !entry.response) continue;

    const { headers, cookieHeader } = normalizeHeaders(entry.request.headers);
    const { headers: responseHeaders } = normalizeHeaders(entry.response.headers);

    const cookies: Record<string, string> = cookieHeader ? parseCookieHeader(cookieHeader) : {};
    for (const cookie of entry.request.cookies ?? []) {
      if (cookie.name) {
        cookies[cookie.name] = cookie.value;
      }
    }

    const requestContentType =
      entry.request.postData?.mimeType ?? headers["content-type"];
    const responseContentType =
      entry.response.content?.mimeType ?? responseHeaders["content-type"];

    const decodedResponseText = decodeContentText(entry.response.content);
    const responseBody = tryParseJson(decodedResponseText, responseContentType);
    const requestBody = extractRequestBody(entry.request.postData);

    exchanges.push({
      id: `har-${idx + 1}`,
      timestamp: entry.startedDateTime ?? new Date().toISOString(),
      method: entry.request.method.toUpperCase(),
      url: entry.request.url,
      headers,
      cookies,
      queryParams: extractQueryParams(entry.request.url, entry.request.queryString),
      requestBody,
      requestContentType,
      status: entry.response.status,
      responseHeaders,
      responseBody,
      responseContentType,
      resourceType: entry._resourceType,
      durationMs: entry.time,
    });
  }

  return exchanges;
}

/**
 * Reads and parses a `.har` file from disk.
 */
export async function parseHarFile(filePath: string): Promise<CapturedExchange[]> {
  const raw = await readFile(filePath, "utf8");
  return parseHar(raw);
}

const SENSITIVE_KEY_PATTERN =
  /(auth|token|secret|password|passwd|api[-_]?key|session|sid|csrf|xsrf|jwt|bearer|cookie|credential)/i;

/**
 * Converts CapturedExchange[] back into a standard HAR v1.2 document.
 * Secret headers and cookies are redacted by default so exported HAR files are safe to share.
 */
export function buildHarDocument(
  exchanges: CapturedExchange[],
  options: { redactSecrets?: boolean } = {}
): HarDocument {
  const redact = options.redactSecrets ?? true;

  const entries: HarEntry[] = exchanges.map((ex) => {
    const headers: HarNameValue[] = Object.entries(ex.headers).map(([name, value]) => ({
      name,
      value: redact && SENSITIVE_KEY_PATTERN.test(name) ? "<REDACTED>" : value,
    }));

    const cookies: HarNameValue[] = Object.entries(ex.cookies).map(([name, value]) => ({
      name,
      value: redact && SENSITIVE_KEY_PATTERN.test(name) ? "<REDACTED>" : value,
    }));

    if (cookies.length > 0) {
      headers.push({
        name: "cookie",
        value: cookies.map((c) => `${c.name}=${c.value}`).join("; "),
      });
    }

    const queryString: HarNameValue[] = Object.entries(ex.queryParams).map(([name, value]) => ({
      name,
      value,
    }));

    const responseText =
      ex.responseBody !== undefined ? JSON.stringify(ex.responseBody) : "";

    const postData: HarPostData | undefined =
      ex.requestBody !== undefined
        ? {
            mimeType: ex.requestContentType ?? "application/json",
            text:
              typeof ex.requestBody === "string"
                ? ex.requestBody
                : JSON.stringify(ex.requestBody),
          }
        : undefined;

    return {
      startedDateTime: ex.timestamp,
      time: ex.durationMs ?? 0,
      _resourceType: ex.resourceType ?? "fetch",
      request: {
        method: ex.method,
        url: ex.url,
        headers,
        cookies,
        queryString,
        postData,
      },
      response: {
        status: ex.status,
        headers: Object.entries(ex.responseHeaders).map(([name, value]) => ({
          name,
          value,
        })),
        content: {
          size: Buffer.byteLength(responseText, "utf8"),
          mimeType: ex.responseContentType ?? "application/json",
          text: responseText,
        },
      },
    };
  });

  return {
    log: {
      version: "1.2",
      creator: {
        name: "xhr-harvester",
        version: "0.1.0",
      },
      entries,
    },
  };
}
