import { appendFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { CliError } from "./api.ts";

/**
 * Project settings, from highest to lowest priority:
 *   1. command-line flags
 *   2. nept.json in the project folder (commit it; great for AI agents)
 *   3. the existing project's settings on Nept
 *   4. framework defaults
 */
export type ProjectSettings = {
  name?: string;
  framework?: string;
  buildCommand?: string[];
  runCommand?: string;
  outputDir?: string;
  rootDir?: string;
  port?: number;
  version?: string;
};

export type Link = { projectId: string; name: string };

const LINK_DIR = ".nept";
const LINK_FILE = "project.json";

export async function readLink(dir: string): Promise<Link | null> {
  const file = Bun.file(join(dir, LINK_DIR, LINK_FILE));
  if (!(await file.exists())) return null;
  try {
    const data = await file.json();
    if (typeof data?.projectId === "string" && typeof data?.name === "string") return data;
  } catch {
    // corrupt link file: behave as unlinked
  }
  return null;
}

/** Saves .nept/project.json and makes sure .nept is git-ignored, like `vercel link`. */
export async function writeLink(dir: string, link: Link) {
  await Bun.write(join(dir, LINK_DIR, LINK_FILE), JSON.stringify(link, null, 2) + "\n");
  await Bun.write(
    join(dir, LINK_DIR, "README.txt"),
    "This folder links the directory to a Nept project. It is created by `nept deploy` / `nept link`.\nDo not commit it.\n",
  );
  const gitignore = Bun.file(join(dir, ".gitignore"));
  if (await gitignore.exists()) {
    const text = await gitignore.text();
    if (!/^\/?\.nept\/?$/m.test(text)) await appendFile(join(dir, ".gitignore"), `${text.endsWith("\n") ? "" : "\n"}.nept\n`);
  }
}

function asCommandList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value;
  throw new CliError(`nept.json: \`${field}\` must be a string or a list of strings.`, "invalid_config", undefined, 2);
}

export async function readNeptJson(dir: string): Promise<ProjectSettings> {
  const file = Bun.file(join(dir, "nept.json"));
  if (!(await file.exists())) return {};
  let data: any;
  try {
    data = await file.json();
  } catch (error: any) {
    throw new CliError(`nept.json is not valid JSON: ${error.message}`, "invalid_config", undefined, 2);
  }
  const optional = (field: string, type: "string" | "number") => {
    const value = data?.[field];
    if (value === undefined) return undefined;
    if (typeof value !== type) {
      throw new CliError(`nept.json: \`${field}\` must be a ${type}.`, "invalid_config", undefined, 2);
    }
    return value;
  };
  return {
    name: optional("name", "string"),
    framework: optional("framework", "string"),
    buildCommand: asCommandList(data?.buildCommand, "buildCommand"),
    runCommand: optional("runCommand", "string"),
    outputDir: optional("outputDir", "string"),
    rootDir: optional("rootDir", "string"),
    port: optional("port", "number"),
    version: optional("version", "string"),
  };
}

/** First defined value wins for each field. */
export function mergeSettings(...layers: ProjectSettings[]): ProjectSettings {
  const merged: ProjectSettings = {};
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer) as [keyof ProjectSettings, any][]) {
      if (value !== undefined && merged[key] === undefined) (merged as any)[key] = value;
    }
  }
  return merged;
}

/** "My Cool_App!" -> "my-cool-app" (lowercase letters, digits, dashes; max 50). */
export function slugifyProjectName(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50)
    .replace(/-$/g, "");
}

export function defaultProjectName(dir: string) {
  return slugifyProjectName(basename(dir));
}

/** Reads KEY=VALUE lines (no interpolation). Comments and blank lines are skipped. */
export async function readEnvFile(path: string): Promise<Record<string, string>> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new CliError(`Env file not found: ${path}`, "not_found", undefined, 2);
  const env: Record<string, string> = {};
  for (const raw of (await file.text()).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2] ?? "";
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    env[key] = value;
  }
  return env;
}

export function parseEnvPairs(pairs: string[] = []): Record<string, string> {
  const env: Record<string, string> = {};
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    if (index <= 0) throw new CliError(`Expected KEY=VALUE, got "${pair}".`, "invalid_argument", undefined, 2);
    env[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return env;
}
