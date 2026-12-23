import { join } from "node:path";
import type { Client } from "./api.ts";
import { configDir, writePrivateFile } from "./config.ts";

/** One entry of GET /api/v1/frameworks. The engine is the source of truth. */
export type Framework = {
  name: string;
  supported: boolean;
  stackType: "static" | "frontend" | "fullstack" | "backend";
  language: string;
  defaultPort: number;
  buildCommand: string[];
  outputDirectory: string;
  runCommand: string;
  runtime: string;
  defaultVersion: string;
  versions: string[];
};

/** What the engine can do beyond the basics. Older engines send nothing. */
export type Features = { databases?: boolean; inlineArchiveBytes?: number };

export type Catalog = { frameworks: Framework[]; features?: Features; source: "api" | "cache" };

const cacheFile = (apiUrl: string) =>
  join(configDir(), "cache", `frameworks-${new Bun.CryptoHasher("sha1").update(apiUrl).digest("hex").slice(0, 12)}.json`);

/** Fetches the framework catalog, falling back to the last cached copy when offline. */
export async function loadCatalog(client: Client): Promise<Catalog | null> {
  try {
    const data = await client.request<{ frameworks: Framework[]; features?: Features }>("GET", "/frameworks", undefined, {
      auth: false,
      timeoutMs: 8_000,
    });
    await writePrivateFile(cacheFile(client.apiUrl), JSON.stringify(data)).catch(() => undefined);
    return { frameworks: data.frameworks, features: data.features, source: "api" };
  } catch {
    try {
      const cached = await Bun.file(cacheFile(client.apiUrl)).json();
      if (Array.isArray(cached?.frameworks)) return { frameworks: cached.frameworks, source: "cache" };
    } catch {
      // no cache yet
    }
    return null;
  }
}

export function findFramework(catalog: Catalog | null, name: string | undefined) {
  if (!catalog || !name) return undefined;
  return catalog.frameworks.find((f) => f.name.toLowerCase() === name.toLowerCase());
}
