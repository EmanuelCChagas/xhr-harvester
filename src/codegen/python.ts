import type {
  EndpointGroup,
  GeneratedFile,
  RedactedSecret,
  SchemaNode,
} from "../types.js";

const PYTHON_KEYWORDS = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

function isValidPythonIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !PYTHON_KEYWORDS.has(name);
}

function toSnakeCase(input: string): string {
  const step1 = input.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  const cleaned = step1
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  if (!cleaned) return "field";
  const candidate = /^\d/.test(cleaned) ? `f_${cleaned}` : cleaned;
  return PYTHON_KEYWORDS.has(candidate) ? `${candidate}_` : candidate;
}

function collectObjectModels(
  node: SchemaNode | undefined,
  collected: Map<string, Extract<SchemaNode, { kind: "object" }>>
): void {
  if (!node) return;
  if (node.kind === "object") {
    for (const prop of Object.values(node.properties)) {
      collectObjectModels(prop.schema, collected);
    }
    const name = node.name ?? "GeneratedModel";
    if (!collected.has(name)) {
      collected.set(name, node);
    }
    return;
  }
  if (node.kind === "array") {
    collectObjectModels(node.element, collected);
    return;
  }
  if (node.kind === "union") {
    for (const variant of node.variants) {
      collectObjectModels(variant, collected);
    }
  }
}

function renderPythonType(node: SchemaNode): string {
  switch (node.kind) {
    case "unknown":
      return "Any";
    case "primitive": {
      if (node.type === "integer") return "int";
      if (node.type === "number") return "float";
      if (node.type === "boolean") return "bool";
      if (node.type === "null") return "None";
      return "str";
    }
    case "array":
      return `list[${renderPythonType(node.element)}]`;
    case "object":
      return node.name ?? "dict[str, Any]";
    case "union": {
      const parts = [...new Set(node.variants.map(renderPythonType))];
      return parts.join(" | ") || "Any";
    }
  }
}

function renderTypedDictBlock(
  name: string,
  node: Extract<SchemaNode, { kind: "object" }>
): string {
  const entries = Object.entries(node.properties);
  if (entries.length === 0) {
    return `${name} = dict[str, Any]`;
  }

  const allKeysValid = entries.every(([key]) => isValidPythonIdentifier(key));
  if (!allKeysValid) {
    const fieldPairs = entries.map(([key, prop]) => {
      const baseType = renderPythonType(prop.schema);
      const nullableType =
        prop.nullable && baseType !== "None" && !baseType.split(" | ").includes("None")
          ? `${baseType} | None`
          : baseType;
      const finalType = prop.optional ? `NotRequired[${nullableType}]` : nullableType;
      return `        ${JSON.stringify(key)}: ${finalType},`;
    });
    return [
      `${name} = TypedDict(`,
      `    ${JSON.stringify(name)},`,
      "    {",
      ...fieldPairs,
      "    },",
      ")",
    ].join("\n");
  }

  const lines: string[] = [`class ${name}(TypedDict):`];
  for (const [key, prop] of entries) {
    const baseType = renderPythonType(prop.schema);
    const nullableType =
      prop.nullable && baseType !== "None" && !baseType.split(" | ").includes("None")
        ? `${baseType} | None`
        : baseType;
    const finalType = prop.optional ? `NotRequired[${nullableType}]` : nullableType;
    lines.push(`    ${key}: ${finalType}`);
  }
  return lines.join("\n");
}

function collectUniqueSecrets(endpoints: EndpointGroup[]): RedactedSecret[] {
  const seen = new Map<string, RedactedSecret>();
  for (const ep of endpoints) {
    for (const secret of ep.minimization?.redactedSecrets ?? []) {
      const dedupeKey = `${secret.location}:${secret.name.toLowerCase()}`;
      if (!seen.has(dedupeKey)) {
        seen.set(dedupeKey, secret);
      }
    }
  }
  return [...seen.values()];
}

export interface PythonCodegenOptions {
  className?: string;
  fileName?: string;
  baseUrl?: string;
}

/**
 * Generates a PEP-484 typed, zero-dependency Python 3.10+ client using `urllib.request`.
 */
export function generatePythonClient(
  endpoints: EndpointGroup[],
  options: PythonCodegenOptions = {}
): GeneratedFile {
  const className = options.className ?? "HarvestedApiClient";
  const fileName = options.fileName ?? "client.py";
  const baseUrl =
    options.baseUrl ?? endpoints[0]?.origin ?? "https://api.example.com";

  const models = new Map<string, Extract<SchemaNode, { kind: "object" }>>();
  for (const ep of endpoints) {
    collectObjectModels(ep.responseSchema, models);
    collectObjectModels(ep.requestSchema, models);
    collectObjectModels(ep.graphql?.variablesSchema, models);
  }

  const secrets = collectUniqueSecrets(endpoints);
  const secretLookup = new Map<string, RedactedSecret>();
  for (const s of secrets) {
    secretLookup.set(`${s.location}:${s.name.toLowerCase()}`, s);
  }

  const sections: string[] = [];
  sections.push(
    [
      '"""Auto-generated by xhr-harvester.',
      "",
      "Zero-dependency PEP-484 typed Python 3.10+ HTTP client using urllib.request.",
      '"""',
      "from __future__ import annotations",
      "",
      "import json",
      "import os",
      "import urllib.error",
      "import urllib.parse",
      "import urllib.request",
      "from dataclasses import dataclass, field",
      "from typing import Any, TypedDict",
      "",
      "try:",
      "    from typing import NotRequired",
      "except ImportError:  # Python 3.10 fallback",
      "    from typing import Optional as NotRequired  # type: ignore[assignment]",
    ].join("\n")
  );

  for (const [name, objNode] of models.entries()) {
    sections.push(renderTypedDictBlock(name, objNode));
  }

  // ClientConfig dataclass & ApiHttpError
  const configLines: string[] = [
    "@dataclass(slots=True)",
    "class ClientConfig:",
    `    base_url: str = ${JSON.stringify(baseUrl)}`,
    "    timeout_seconds: float = 15.0",
    "    headers: dict[str, str] = field(default_factory=dict)",
  ];
  for (const secret of secrets) {
    const pyKey = toSnakeCase(secret.configKey);
    configLines.push(
      `    ${pyKey}: str | None = None  # Falls back to os.environ.get(${JSON.stringify(secret.envVar)})`
    );
  }

  sections.push(configLines.join("\n"));

  sections.push(
    [
      "class ApiHttpError(RuntimeError):",
      "    def __init__(self, status: int, reason: str, body: str) -> None:",
      "        super().__init__(f\"HTTP {status} {reason}: {body[:200]}\")",
      "        self.status = status",
      "        self.body = body",
    ].join("\n")
  );

  // Client class
  const classLines: string[] = [
    `class ${className}:`,
    "    def __init__(self, config: ClientConfig | None = None) -> None:",
    "        cfg = config or ClientConfig()",
    "        self.base_url = cfg.base_url.rstrip(\"/\")",
    "        self.timeout_seconds = cfg.timeout_seconds",
    "        self.default_headers = dict(cfg.headers)",
    "        self._credentials: dict[str, str | None] = {",
  ];

  for (const secret of secrets) {
    const pyKey = toSnakeCase(secret.configKey);
    classLines.push(
      `            ${JSON.stringify(secret.configKey)}: cfg.${pyKey} or os.environ.get(${JSON.stringify(secret.envVar)}),`
    );
  }
  classLines.push("        }", "");

  classLines.push(
    "    def _request(",
    "        self,",
    "        method: str,",
    "        path: str,",
    "        *,",
    "        query: dict[str, str | int | float | bool | None] | None = None,",
    "        headers: dict[str, str] | None = None,",
    "        cookies: dict[str, str] | None = None,",
    "        body: Any = None,",
    "    ) -> Any:",
    "        url = f\"{self.base_url}{path}\"",
    "        if query:",
    "            encoded = urllib.parse.urlencode(",
    "                {k: str(v) for k, v in query.items() if v is not None}",
    "            )",
    "            if encoded:",
    "                sep = \"&\" if \"?\" in url else \"?\"",
    "                url = f\"{url}{sep}{encoded}\"",
    "",
    "        req_headers: dict[str, str] = dict(self.default_headers)",
    "        if headers:",
    "            req_headers.update(headers)",
    "",
    "        if cookies:",
    "            req_headers[\"Cookie\"] = \"; \".join(f\"{k}={v}\" for k, v in cookies.items())",
    "",
    "        data: bytes | None = None",
    "        if body is not None and method not in (\"GET\", \"HEAD\"):",
    "            data = body.encode(\"utf-8\") if isinstance(body, str) else json.dumps(body).encode(\"utf-8\")",
    "            if not any(k.lower() == \"content-type\" for k in req_headers):",
    "                req_headers[\"Content-Type\"] = \"application/json\"",
    "",
    "        request = urllib.request.Request(url, data=data, headers=req_headers, method=method)",
    "        try:",
    "            with urllib.request.urlopen(request, timeout=self.timeout_seconds) as resp:",
    "                raw = resp.read().decode(\"utf-8\")",
    "                return json.loads(raw)",
    "        except urllib.error.HTTPError as exc:",
    "            err_body = exc.read().decode(\"utf-8\", errors=\"replace\")",
    "            raise ApiHttpError(exc.code, str(exc.reason), err_body) from exc"
  );

  const usedMethodNames = new Set<string>(["_request"]);
  const allocatePyMethodName = (raw: string): string => {
    const base = toSnakeCase(raw);
    let candidate = base;
    let suffix = 2;
    while (usedMethodNames.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    usedMethodNames.add(candidate);
    return candidate;
  };

  for (const ep of endpoints) {
    classLines.push("");
    const pyMethod = allocatePyMethodName(ep.suggestedMethodName);
    const responseType = ep.responseSchema ? renderPythonType(ep.responseSchema) : "Any";
    const min = ep.minimization;

    const headerLines: string[] = [];
    for (const headerName of min?.essentialHeaders ?? []) {
      const secret = secretLookup.get(`header:${headerName.toLowerCase()}`);
      if (secret) {
        headerLines.push(
          `        cred = self._credentials.get(${JSON.stringify(secret.configKey)})`,
          "        if cred:",
          `            req_headers[${JSON.stringify(headerName)}] = cred`
        );
      } else {
        const literal = min?.headerValues[headerName];
        if (literal !== undefined) {
          headerLines.push(
            `        req_headers[${JSON.stringify(headerName)}] = ${JSON.stringify(literal)}`
          );
        }
      }
    }

    const cookieLines: string[] = [];
    for (const cookieName of min?.essentialCookies ?? []) {
      const secret = secretLookup.get(`cookie:${cookieName.toLowerCase()}`);
      if (secret) {
        cookieLines.push(
          `        cookie_cred = self._credentials.get(${JSON.stringify(secret.configKey)})`,
          "        if cookie_cred:",
          `            req_cookies[${JSON.stringify(cookieName)}] = cookie_cred`
        );
      }
    }

    if (ep.isGraphQL && ep.graphql) {
      const varType = ep.graphql.variablesSchema
        ? renderPythonType(ep.graphql.variablesSchema)
        : "dict[str, Any]";
      classLines.push(
        `    def ${pyMethod}(`,
        "        self,",
        "        *,",
        `        variables: ${varType} | None = None,`,
        "        headers: dict[str, str] | None = None,",
        `    ) -> ${responseType}:`,
        `        \"\"\"GraphQL ${ep.graphql.operationType} ${ep.graphql.operationName} (${ep.pathTemplate}).\"\"\"`,
        "        req_headers: dict[str, str] = {}",
        ...headerLines,
        "        if headers:",
        "            req_headers.update(headers)",
        "        req_cookies: dict[str, str] = {}",
        ...cookieLines,
        "        payload = {",
        `            \"operationName\": ${JSON.stringify(ep.graphql.operationName)},`,
        `            \"query\": ${JSON.stringify(ep.graphql.query)},`,
        "            \"variables\": variables or {},",
        "        }",
        "        return self._request(",
        '            "POST",',
        `            ${JSON.stringify(ep.pathTemplate)},`,
        "            headers=req_headers,",
        "            cookies=req_cookies,",
        "            body=payload,",
        "        )"
      );
      continue;
    }

    const hasBody =
      ep.method !== "GET" && ep.method !== "HEAD" && ep.requestSchema !== undefined;
    const usedParams = new Set<string>(
      hasBody ? ["self", "headers", "body"] : ["self", "headers"]
    );
    const allocateParamName = (raw: string): string => {
      const base = toSnakeCase(raw);
      let candidate = base;
      let suffix = 2;
      while (usedParams.has(candidate)) {
        candidate = `${base}_${suffix++}`;
      }
      usedParams.add(candidate);
      return candidate;
    };

    const args: string[] = ["self"];
    const kwArgs: string[] = [];
    const pathParamVarMap = new Map<string, string>();
    for (const p of ep.pathParams) {
      const pyVar = allocateParamName(p);
      pathParamVarMap.set(p, pyVar);
      args.push(`${pyVar}: str | int`);
    }
    const queryParamVarMap = new Map<string, string>();
    for (const q of ep.queryParamNames) {
      const pyVar = allocateParamName(q);
      queryParamVarMap.set(q, pyVar);
      kwArgs.push(`${pyVar}: str | int | float | bool | None = None`);
    }
    if (hasBody) {
      const bodyType = ep.requestSchema ? renderPythonType(ep.requestSchema) : "Any";
      kwArgs.push(`body: ${bodyType} | None = None`);
    }
    kwArgs.push("headers: dict[str, str] | None = None");

    const sigParams =
      kwArgs.length > 0 ? [...args, "*", ...kwArgs] : args;

    let pathExpr: string;
    if (ep.pathParams.length > 0) {
      let tmpl = ep.pathTemplate;
      for (const p of ep.pathParams) {
        const pyVar = pathParamVarMap.get(p) ?? toSnakeCase(p);
        tmpl = tmpl.replace(
          `{${p}}`,
          `{urllib.parse.quote(str(${pyVar}), safe='')}`
        );
      }
      pathExpr = `f"${tmpl}"`;
    } else {
      pathExpr = JSON.stringify(ep.pathTemplate);
    }

    const queryDictEntries = ep.queryParamNames
      .map((q) => `${JSON.stringify(q)}: ${queryParamVarMap.get(q) ?? toSnakeCase(q)}`)
      .join(", ");

    classLines.push(
      `    def ${pyMethod}(`,
      ...sigParams.map((p) => `        ${p},`),
      `    ) -> ${responseType}:`,
      `        \"\"\"${ep.method} ${ep.pathTemplate}.\"\"\"`,
      "        req_headers: dict[str, str] = {}",
      ...headerLines,
      "        if headers:",
      "            req_headers.update(headers)",
      "        req_cookies: dict[str, str] = {}",
      ...cookieLines,
      "        return self._request(",
      `            ${JSON.stringify(ep.method)},`,
      `            ${pathExpr},`,
      ep.queryParamNames.length > 0
        ? `            query={${queryDictEntries}},`
        : "            query=None,",
      "            headers=req_headers,",
      "            cookies=req_cookies,",
      hasBody ? "            body=body," : "            body=None,",
      "        )"
    );
  }

  sections.push(classLines.join("\n"));

  return {
    path: fileName,
    language: "python",
    content: sections.join("\n\n") + "\n",
  };
}
