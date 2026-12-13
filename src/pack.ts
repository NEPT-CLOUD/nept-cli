import ignore, { type Ignore } from "ignore";
import { zipSync, type Zippable } from "fflate";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "./api.ts";

/**
 * Decides which files of a project get uploaded, and zips them.
 *
 * Never uploaded: version control, dependencies, local build caches, the
 * .nept link folder and .env files (secrets). Everything matched by
 * .gitignore or .neptignore (in any folder) is skipped too; a `!pattern` in
 * .neptignore can bring back something .gitignore excludes.
 */

const EXCLUDED_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", ".nept", ".vercel", ".next", ".nuxt", ".svelte-kit",
  ".turbo", ".parcel-cache", ".angular", "__pycache__", ".venv", "venv", ".idea", ".vscode",
  ".pytest_cache", ".mypy_cache", ".gradle",
]);
const EXCLUDED_FILES = new Set([".DS_Store", "Thumbs.db", "npm-debug.log", "yarn-error.log"]);
const ENV_FILE = /^\.env(\..+)?$/;
const SAFE_ENV_FILES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

export const MAX_FILES = 20_000;

export type PackedFile = { path: string; size: number; mode: number };

export type FileSelection = {
  files: PackedFile[];
  totalBytes: number;
  /** .env files that exist but are never uploaded. */
  envFiles: string[];
  symlinks: string[];
  ignoredCount: number;
};

type Matcher = { base: string; rules: Ignore };

function isIgnored(path: string, matchers: Matcher[]) {
  let ignored = false;
  for (const { base, rules } of matchers) {
    if (base && !path.startsWith(base + "/")) continue;
    const result = rules.test(base ? path.slice(base.length + 1) : path);
    if (result.ignored) ignored = true;
    if (result.unignored) ignored = false;
  }
  return ignored;
}

async function readRules(dir: string) {
  let rules: Ignore | null = null;
  for (const name of [".gitignore", ".neptignore"]) {
    const file = Bun.file(join(dir, name));
    if (await file.exists()) {
      rules ??= ignore();
      rules.add(await file.text());
    }
  }
  return rules;
}

export async function selectFiles(root: string): Promise<FileSelection> {
  const selection: FileSelection = { files: [], totalBytes: 0, envFiles: [], symlinks: [], ignoredCount: 0 };

  async function walk(relDir: string, inherited: Matcher[]) {
    const absDir = relDir ? join(root, relDir) : root;
    const rules = await readRules(absDir);
    const matchers = rules ? [...inherited, { base: relDir, rules }] : inherited;

    const entries = await readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        selection.symlinks.push(rel); // could point outside the project; never followed
        continue;
      }
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || isIgnored(rel + "/", matchers)) {
          selection.ignoredCount++;
          continue;
        }
        await walk(rel, matchers);
        continue;
      }
      if (!entry.isFile()) continue;
      if (ENV_FILE.test(entry.name) && !SAFE_ENV_FILES.has(entry.name)) {
        selection.envFiles.push(rel);
        continue;
      }
      if (EXCLUDED_FILES.has(entry.name) || isIgnored(rel, matchers)) {
        selection.ignoredCount++;
        continue;
      }
      const info = await stat(join(root, rel));
      selection.files.push({ path: rel, size: info.size, mode: await uploadMode(join(root, rel), info.mode) });
      selection.totalBytes += info.size;
      if (selection.files.length > MAX_FILES) {
        throw new CliError(
          `More than ${MAX_FILES} files to upload. Add build output and dependencies to .gitignore or .neptignore.`,
          "too_many_files",
        );
      }
    }
  }

  await walk("", []);
  return selection;
}

/**
 * The permission a file gets on the (Linux) build server. Windows has no Unix
 * permission bits (files report 0o666 or 0o444), so there files become 0o644,
 * and scripts that start with "#!" (gradlew, *.sh) 0o755.
 */
async function uploadMode(path: string, mode: number) {
  if (process.platform !== "win32") return mode & 0o777;
  const head = await Bun.file(path).slice(0, 2).text();
  return head === "#!" ? 0o755 : 0o644;
}

// A fixed timestamp makes the archive depend only on file names, contents and
// permissions, so the same code always produces the same SHA-256.
const FIXED_MTIME = new Date("2020-01-01T00:00:00Z");

export async function createArchive(root: string, files: PackedFile[]) {
  const entries: Zippable = {};
  for (const file of files) {
    const data = new Uint8Array(await Bun.file(join(root, file.path)).arrayBuffer());
    entries[file.path] = [
      data,
      {
        mtime: FIXED_MTIME,
        os: 3, // Unix, so `unzip` on the build server restores permissions (executable scripts keep +x)
        attrs: ((0o100000 | file.mode) << 16) >>> 0,
      },
    ];
  }
  const zip = zipSync(entries, { level: 6 });
  const sha256 = new Bun.CryptoHasher("sha256").update(zip).digest("hex");
  return { zip, sha256, size: zip.byteLength };
}
