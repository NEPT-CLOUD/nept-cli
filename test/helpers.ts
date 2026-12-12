import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "../src/api.ts";
import type { Catalog, Framework } from "../src/catalog.ts";

export const FIXTURES = join(import.meta.dir, "fixtures");

export async function loadTestCatalog(): Promise<Catalog> {
  const data = (await Bun.file(join(FIXTURES, "catalog.json")).json()) as { frameworks: Framework[] };
  return { frameworks: data.frameworks, source: "api" };
}

/** A client that fails every request: the unit tests never touch the network. */
export const offlineClient: Client = {
  apiUrl: "http://localhost:1",
  token: null,
  async request() {
    throw new Error("network disabled in tests");
  },
  requireToken() {
    throw new Error("no token in tests");
  },
};

const temps: string[] = [];

/** Copies a fixture (or nothing) into a fresh temp folder; `files` adds or overrides files. */
export async function tempProject(fixture: string | null, files: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "nept-test-"));
  temps.push(dir);
  if (fixture) await cp(join(FIXTURES, fixture), dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) await Bun.write(join(dir, path), content);
  return dir;
}

export async function cleanupTemps() {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}
