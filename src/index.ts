import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generatePythonClient } from "./codegen/python.js";
import { generateTypeScriptClient } from "./codegen/typescript.js";
import { groupApiEndpoints, type FilterOptions } from "./filter.js";
import {
  buildStaticRedactionReport,
  minimizeEndpointHeaders,
  type MinimizerOptions,
} from "./minimizer.js";
import { inferEndpointSchemas } from "./schemaInference.js";
import type {
  CapturedExchange,
  EndpointGroup,
  GeneratedClientBundle,
  GeneratedFile,
  TargetLanguage,
} from "./types.js";

export * from "./types.js";
export * from "./harParser.js";
export * from "./playwrightCapture.js";
export * from "./filter.js";
export * from "./minimizer.js";
export * from "./schemaInference.js";
export * from "./codegen/typescript.js";
export * from "./codegen/python.js";

export interface HarvestOptions {
  target?: TargetLanguage;
  minimize?: boolean;
  filterOptions?: FilterOptions;
  minimizerOptions?: MinimizerOptions;
  className?: string;
}

/**
 * Runs the full xhr-harvester pipeline over captured HTTP exchanges:
 * filter & group -> optional live header/cookie minimization -> schema inference -> codegen.
 */
export async function harvestExchanges(
  exchanges: CapturedExchange[],
  options: HarvestOptions = {}
): Promise<GeneratedClientBundle> {
  const target = options.target ?? "both";
  const endpoints: EndpointGroup[] = groupApiEndpoints(
    exchanges,
    options.filterOptions
  );

  const usedSchemaNames = new Set<string>();
  for (const endpoint of endpoints) {
    if (options.minimize) {
      await minimizeEndpointHeaders(endpoint, options.minimizerOptions);
    } else {
      buildStaticRedactionReport(endpoint);
    }
    inferEndpointSchemas(endpoint, usedSchemaNames);
  }

  const baseUrl = endpoints[0]?.origin ?? "https://api.example.com";
  const files: GeneratedFile[] = [];

  if (target === "ts" || target === "both") {
    files.push(
      generateTypeScriptClient(endpoints, {
        className: options.className,
        baseUrl,
      })
    );
  }

  if (target === "py" || target === "both") {
    files.push(
      generatePythonClient(endpoints, {
        className: options.className,
        baseUrl,
      })
    );
  }

  return {
    target,
    baseUrl,
    endpoints,
    files,
  };
}

/**
 * Writes a GeneratedClientBundle's files to the given output directory.
 */
export async function writeGeneratedBundle(
  bundle: GeneratedClientBundle,
  outDir: string
): Promise<string[]> {
  await mkdir(outDir, { recursive: true });
  const writtenPaths: string[] = [];
  for (const file of bundle.files) {
    const dest = join(outDir, file.path);
    await writeFile(dest, file.content, "utf8");
    writtenPaths.push(dest);
  }
  return writtenPaths;
}
