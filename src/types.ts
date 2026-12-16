/**
 * Core domain models for xhr-harvester.
 */

export type TargetLanguage = "ts" | "py" | "both";

export interface CapturedExchange {
  id: string;
  timestamp: string;
  method: string;
  url: string;
  /** Normalized lowercase HTTP request headers (excluding the Cookie header). */
  headers: Record<string, string>;
  /** Parsed request cookies as key -> value pairs. */
  cookies: Record<string, string>;
  /** Query parameters extracted from the request URL / HAR queryString. */
  queryParams: Record<string, string>;
  requestBody?: unknown;
  requestContentType?: string;
  status: number;
  /** Normalized lowercase HTTP response headers. */
  responseHeaders: Record<string, string>;
  responseBody: unknown;
  responseContentType?: string;
  resourceType?: string;
  durationMs?: number;
}

export interface GraphQLPayload {
  operationName: string;
  query: string;
  operationType: "query" | "mutation" | "subscription";
  variablesSchema?: SchemaNode;
  sampleVariables?: Record<string, unknown>;
}

export interface EndpointGroup {
  id: string;
  method: string;
  origin: string;
  pathTemplate: string;
  pathParams: string[];
  queryParamNames: string[];
  isGraphQL: boolean;
  graphql?: GraphQLPayload;
  suggestedMethodName: string;
  richnessScore: number;
  exchanges: CapturedExchange[];
  requestSchema?: SchemaNode;
  responseSchema?: SchemaNode;
  minimization?: MinimizationReport;
}

export interface RedactedSecret {
  location: "header" | "cookie";
  name: string;
  envVar: string;
  configKey: string;
  placeholder: string;
}

export interface MinimizationReport {
  endpointId: string;
  baselineVerified: boolean;
  baselineStatus: number;
  initialHeaderCount: number;
  initialCookieCount: number;
  strippedChaffHeaders: string[];
  droppedHeaders: string[];
  essentialHeaders: string[];
  droppedCookies: string[];
  essentialCookies: string[];
  /** Non-secret literal values or redacted placeholders for essential headers. */
  headerValues: Record<string, string>;
  /** Non-secret literal values or redacted placeholders for essential cookies. */
  cookieValues: Record<string, string>;
  redactedSecrets: RedactedSecret[];
  warnings: string[];
}

export type PrimitiveTypeName = "string" | "integer" | "number" | "boolean" | "null";

export type StringFormat = "date-time" | "uuid" | "uri";

export interface SchemaProperty {
  schema: SchemaNode;
  optional: boolean;
  nullable: boolean;
}

export type SchemaNode =
  | {
      kind: "primitive";
      type: PrimitiveTypeName;
      format?: StringFormat;
    }
  | {
      kind: "array";
      element: SchemaNode;
    }
  | {
      kind: "object";
      name?: string;
      properties: Record<string, SchemaProperty>;
    }
  | {
      kind: "union";
      variants: SchemaNode[];
    }
  | {
      kind: "unknown";
    };

export interface GeneratedFile {
  path: string;
  content: string;
  language: "typescript" | "python";
}

export interface GeneratedClientBundle {
  target: TargetLanguage;
  baseUrl: string;
  endpoints: EndpointGroup[];
  files: GeneratedFile[];
}
