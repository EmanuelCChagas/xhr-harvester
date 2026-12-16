import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { buildHarDocument, parseCookieHeader } from "./harParser.js";
import type { CapturedExchange } from "./types.js";

export interface PlaywrightCaptureOptions {
  url: string;
  waitMs?: number;
  headless?: boolean;
  scroll?: boolean;
  clickSelectors?: string[];
  exportHarPath?: string;
  sanitizeHar?: boolean;
  timeoutMs?: number;
}

export interface PlaywrightCaptureResult {
  exchanges: CapturedExchange[];
  exportedHarPath?: string;
}

interface PlaywrightCookie {
  name: string;
  value: string;
}

interface PlaywrightRequest {
  url(): string;
  method(): string;
  resourceType(): string;
  allHeaders(): Promise<Record<string, string>>;
  postData(): string | null;
}

interface PlaywrightResponse {
  status(): number;
  headers(): Record<string, string>;
  request(): PlaywrightRequest;
  text(): Promise<string>;
}

interface PlaywrightPage {
  on(event: "response", handler: (response: PlaywrightResponse) => void | Promise<void>): void;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  waitForTimeout(timeout: number): Promise<void>;
  evaluate<T>(fn: () => T): Promise<T>;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
}

interface PlaywrightContext {
  newPage(): Promise<PlaywrightPage>;
  cookies(urls?: string | string[]): Promise<PlaywrightCookie[]>;
  close(): Promise<void>;
}

interface PlaywrightBrowser {
  newContext(): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

interface PlaywrightModule {
  chromium: {
    launch(options?: { headless?: boolean }): Promise<PlaywrightBrowser>;
  };
}

function parseJsonSafe(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Dynamically imports the optional `playwright` peer dependency and captures live
 * XHR/Fetch JSON traffic while navigating the target URL.
 */
export async function captureWithPlaywright(
  options: PlaywrightCaptureOptions
): Promise<PlaywrightCaptureResult> {
  const pkgName = "playwright";
  let playwright: PlaywrightModule;
  try {
    playwright = (await import(pkgName)) as PlaywrightModule;
  } catch {
    throw new Error(
      "Playwright is required for live browser capture but is not installed. " +
        "Install it as an optional peer dependency with: npm install playwright && npx playwright install chromium"
    );
  }

  if (!playwright?.chromium?.launch) {
    throw new Error(
      "Loaded 'playwright' module does not expose chromium.launch(). Verify your Playwright installation."
    );
  }

  const waitMs = options.waitMs ?? 3000;
  const timeoutMs = options.timeoutMs ?? 30000;
  const headless = options.headless ?? true;

  const browser = await playwright.chromium.launch({ headless });
  const exchanges: CapturedExchange[] = [];
  const pendingHandlers: Array<Promise<void>> = [];

  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    page.on("response", (response) => {
      const task = (async () => {
        try {
          const request = response.request();
          const resourceType = request.resourceType();
          const responseHeaders = Object.fromEntries(
            Object.entries(response.headers()).map(([k, v]) => [k.toLowerCase(), v])
          );
          const responseContentType = responseHeaders["content-type"] ?? "";

          const isApiResource = resourceType === "xhr" || resourceType === "fetch";
          const isJsonResponse = responseContentType.toLowerCase().includes("json");
          if (!isApiResource && !isJsonResponse) {
            return;
          }

          const bodyText = await response.text().catch(() => "");
          const parsedBody = parseJsonSafe(bodyText);
          if (parsedBody === undefined) {
            return;
          }

          const rawHeaders = await request.allHeaders().catch(() => ({}));
          const headers: Record<string, string> = {};
          let cookieHeader = "";
          for (const [key, value] of Object.entries(rawHeaders)) {
            const lower = key.toLowerCase();
            if (lower.startsWith(":")) continue;
            if (lower === "cookie") {
              cookieHeader = value;
              continue;
            }
            headers[lower] = value;
          }

          const cookies = parseCookieHeader(cookieHeader);
          const contextCookies = await context.cookies(request.url()).catch(() => []);
          for (const cookie of contextCookies) {
            if (cookie.name && !(cookie.name in cookies)) {
              cookies[cookie.name] = cookie.value;
            }
          }

          const queryParams: Record<string, string> = {};
          try {
            const parsedUrl = new URL(request.url());
            for (const [k, v] of parsedUrl.searchParams.entries()) {
              queryParams[k] = v;
            }
          } catch {
            // Ignore malformed URLs.
          }

          const rawPost = request.postData();
          const parsedPost = parseJsonSafe(rawPost);

          exchanges.push({
            id: `pw-${randomUUID().slice(0, 8)}`,
            timestamp: new Date().toISOString(),
            method: request.method().toUpperCase(),
            url: request.url(),
            headers,
            cookies,
            queryParams,
            requestBody: parsedPost ?? (rawPost ?? undefined),
            requestContentType: headers["content-type"],
            status: response.status(),
            responseHeaders,
            responseBody: parsedBody,
            responseContentType,
            resourceType,
          });
        } catch {
          // Ignore transient closed-target response read errors during page teardown.
        }
      })();
      pendingHandlers.push(task);
    });

    await page.goto(options.url, { waitUntil: "networkidle", timeout: timeoutMs }).catch(async () => {
      // Fall back cleanly if the SPA maintains open SSE/WebSocket connections.
      await page.waitForTimeout(Math.min(waitMs, 1500));
    });

    if (options.scroll) {
      await page.evaluate(() => {
        const doc = (globalThis as { document?: { body?: { scrollHeight?: number } } }).document;
        const win = globalThis as { scrollTo?: (x: number, y: number) => void };
        if (win.scrollTo && doc?.body?.scrollHeight) {
          win.scrollTo(0, doc.body.scrollHeight);
        }
      });
    }

    for (const selector of options.clickSelectors ?? []) {
      await page.click(selector, { timeout: 5000 }).catch(() => undefined);
    }

    if (waitMs > 0) {
      await page.waitForTimeout(waitMs);
    }

    await Promise.allSettled(pendingHandlers);
    await context.close();
  } finally {
    await browser.close();
  }

  let exportedHarPath: string | undefined;
  if (options.exportHarPath) {
    const harDoc = buildHarDocument(exchanges, {
      redactSecrets: options.sanitizeHar ?? true,
    });
    await writeFile(options.exportHarPath, JSON.stringify(harDoc, null, 2), "utf8");
    exportedHarPath = options.exportHarPath;
  }

  return {
    exchanges,
    exportedHarPath,
  };
}
