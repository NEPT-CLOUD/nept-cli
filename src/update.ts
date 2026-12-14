/**
 * Self-update for the release binaries.
 *
 * A release binary checks GitHub for a newer release at most every CHECK_EVERY_MS.
 * The check runs in a detached background process (`nept __auto-update`), so no
 * command waits for it: it downloads the archive for this binary's own platform,
 * verifies it against the release's checksums.txt, runs the new binary's
 * `--version`, and only then swaps it in. The next command runs the new version.
 *
 *   nept update           update now, in the foreground
 *   NEPT_NO_UPDATE=1      never update automatically
 *   NEPT_UPDATE_URL=...   releases base URL (default: the GitHub releases page), for mirrors and tests
 *
 * Running from source (`bun index.ts`) never updates itself: update with git.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { gunzipSync, unzipSync } from "fflate";
import { CliError } from "./api.ts";
import { configDir, VERSION } from "./config.ts";

declare const NEPT_PLATFORM: string | undefined;
/** The release target this binary was built for (e.g. linux_x64-musl). Set by scripts/build.ts. */
export const PLATFORM = typeof NEPT_PLATFORM === "string" ? NEPT_PLATFORM : undefined;

export const DEFAULT_RELEASES_URL = "https://github.com/NEPT-CLOUD/nept-cli/releases";
export const CHECK_EVERY_MS = 10 * 60 * 1000;
/** The hidden command the background updater runs. */
export const AUTO_UPDATE_COMMAND = "__auto-update";
const LOCK_STALE_MS = 10 * 60 * 1000;

export function releasesUrl() {
  return (process.env.NEPT_UPDATE_URL || DEFAULT_RELEASES_URL).replace(/\/+$/, "");
}

export function autoUpdateDisabled() {
  const value = (process.env.NEPT_NO_UPDATE || "").trim().toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
}

/** True for a compiled release binary; false when Bun runs the source. */
export function isReleaseBinary() {
  if (!PLATFORM) return false;
  const exe = basename(process.execPath).toLowerCase();
  return exe !== "bun" && exe !== "bun.exe";
}

// ---------------------------------------------------------------------------
// Versions and assets

type Parsed = { core: number[]; pre: string | null };
function parseVersion(version: string): Parsed | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(version.trim());
  if (!match) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? null };
}

/** Semver order: <0 if a is older than b, 0 if equal, >0 if newer. Unparsable versions count as oldest. */
export function compareVersions(a: string, b: string) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) if (pa.core[i] !== pb.core[i]) return pa.core[i]! - pb.core[i]!;
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1; // 1.0.0 > 1.0.0-rc.1
  if (pb.pre === null) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

export function assetName(version: string, platform: string) {
  return `nept_${version}_${platform}.${platform.startsWith("windows") ? "zip" : "tar.gz"}`;
}

const fetchHeaders = () => ({ "user-agent": `nept-cli/${VERSION} (self-update)` });

/**
 * The newest release's version, from the redirect of `<releases>/latest` to `.../tag/v1.2.3`.
 * This is not the GitHub API, so it has no 60-requests-an-hour limit. null: no release yet.
 */
export async function latestVersion(base = releasesUrl()): Promise<string | null> {
  const res = await fetch(`${base}/latest`, { redirect: "manual", headers: fetchHeaders(), signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) return null;
  const location = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && location) {
    const tag = /\/tag\/([^/?#]+)\/?$/.exec(new URL(location, base).pathname)?.[1];
    if (tag) return decodeURIComponent(tag).replace(/^v/, "");
    // GitHub redirects to the plain releases page while there is no release.
    return null;
  }
  // No release yet: GitHub sends the (empty) releases list instead of a redirect.
  if (res.ok) return null;
  throw new CliError(`Could not check for updates: ${base}/latest answered ${res.status}.`, "update_failed");
}

async function download(url: string) {
  const res = await fetch(url, { headers: fetchHeaders(), signal: AbortSignal.timeout(5 * 60_000) });
  if (!res.ok) throw new CliError(`Could not download ${url}: ${res.status}.`, "update_failed");
  return new Uint8Array(await res.arrayBuffer());
}

/** Throws unless `bytes` match the sha256 that checksums.txt lists for `name`. */
export function verifyChecksum(bytes: Uint8Array, checksums: string, name: string) {
  const line = checksums.split(/\r?\n/).find((l) => l.trim().endsWith(` ${name}`) || l.trim().endsWith(`*${name}`));
  const expected = line?.trim().split(/\s+/)[0]?.toLowerCase();
  if (!expected) throw new CliError(`checksums.txt has no entry for ${name}.`, "update_failed");
  const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new CliError(`Checksum mismatch for ${name}: refusing to install it.`, "update_failed");
}

/** Reads one file out of an uncompressed tar (ustar/pax/GNU, as tar -czf writes). */
export function readTarEntry(tar: Uint8Array, wanted: string): Uint8Array | null {
  const text = (from: number, length: number) => {
    const bytes = tar.subarray(from, from + length);
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end));
  };
  let offset = 0;
  let longName: string | null = null;
  while (offset + 512 <= tar.length) {
    if (tar.subarray(offset, offset + 512).every((b) => b === 0)) break;
    const size = parseInt(text(offset + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(tar[offset + 156] ?? 0);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    let name = text(offset, 100);
    const prefix = text(offset + 257, 6).startsWith("ustar") ? text(offset + 345, 155) : "";
    if (prefix) name = `${prefix}/${name}`;
    if (longName) {
      name = longName;
      longName = null;
    }
    if (type === "L") longName = new TextDecoder().decode(body).replace(/\0+$/, "");
    else if (type === "x") {
      const path = /\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(body))?.[1];
      if (path) longName = path;
    } else if ((type === "0" || type === "\0") && name.replace(/^\.\//, "") === wanted) return body.slice();
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

/** The nept binary inside a release archive. */
export function extractBinary(archive: Uint8Array, version: string, platform: string) {
  const dir = `nept_${version}_${platform}`;
  if (platform.startsWith("windows")) {
    const file = unzipSync(archive, { filter: (f) => f.name === `${dir}/nept.exe` })[`${dir}/nept.exe`];
    if (file) return file;
  } else {
    const file = readTarEntry(gunzipSync(archive), `${dir}/nept`);
    if (file) return file;
  }
  throw new CliError(`The ${platform} archive of ${version} has no nept binary.`, "update_failed");
}

// ---------------------------------------------------------------------------
// Installing

/**
 * Replaces `target` with `binary` after checking the new binary runs and reports `version`.
 * POSIX: an atomic rename over the old file (a running nept keeps its old inode).
 * Windows: a running .exe cannot be overwritten but can be renamed, so the old one moves to .old first.
 */
export async function installBinary(binary: Uint8Array, version: string, target = process.execPath) {
  const windows = process.platform === "win32";
  const temp = join(dirname(target), `.nept-update-${process.pid}${windows ? ".exe" : ""}`);
  try {
    await Bun.write(temp, binary);
    if (!windows) await chmod(temp, 0o755);
    const check = Bun.spawnSync([temp, "--version"], { env: { ...process.env, NEPT_NO_UPDATE: "1" }, stdout: "pipe", stderr: "pipe" });
    const reported = check.stdout.toString().trim();
    if (check.exitCode !== 0 || reported !== version) {
      throw new CliError(`The downloaded nept ${version} did not run (it printed "${reported}"). Kept the current one.`, "update_failed");
    }
    if (windows) {
      // Unique: an older .old may still be running (another nept, or the background updater).
      const old = `${target}.old-${process.pid}-${Date.now()}`;
      await rename(target, old);
      try {
        await rename(temp, target);
      } catch (error) {
        await rename(old, target);
        throw error;
      }
    } else {
      await rename(temp, target);
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    if (error instanceof CliError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new CliError(
        `Cannot replace ${target}: permission denied. Reinstall nept into a folder you can write (the installer uses ~/.local/bin), or run \`sudo nept update\`.`,
        "update_failed",
        { path: target },
      );
    }
    throw new CliError(`Could not install the update: ${(error as Error)?.message ?? error}`, "update_failed", { path: target });
  }
}

export type UpdateResult = {
  current: string;
  latest: string | null;
  updated: boolean;
  path: string;
};

/** Checks for a newer release and installs it. `checkOnly` reports without installing. */
export async function updateNow(options: { checkOnly?: boolean; base?: string; platform?: string; current?: string; target?: string } = {}) {
  const base = options.base ?? releasesUrl();
  const platform = options.platform ?? PLATFORM;
  const current = options.current ?? VERSION;
  const target = options.target ?? process.execPath;
  if (!platform) {
    throw new CliError("This nept runs from source, so it does not update itself. Update it with `git pull && bun install`.", "update_unsupported");
  }
  const latest = await latestVersion(base);
  const result: UpdateResult = { current, latest, updated: false, path: target };
  if (!latest || compareVersions(latest, current) <= 0 || options.checkOnly) return result;

  const name = assetName(latest, platform);
  const [archive, checksums] = await Promise.all([
    download(`${base}/download/v${latest}/${name}`),
    download(`${base}/download/v${latest}/checksums.txt`).then((b) => new TextDecoder().decode(b)),
  ]);
  verifyChecksum(archive, checksums, name);
  await installBinary(extractBinary(archive, latest, platform), latest, target);
  return { ...result, updated: true };
}

// ---------------------------------------------------------------------------
// Background updates

type UpdateState = {
  checkedAt?: number;
  updatedFrom?: string;
  updatedTo?: string;
  announced?: boolean;
  error?: string;
};

const stateFile = () => join(configDir(), "update.json");
const lockFile = () => join(configDir(), "update.lock");

async function readState(): Promise<UpdateState> {
  try {
    return (await Bun.file(stateFile()).json()) as UpdateState;
  } catch {
    return {};
  }
}

async function writeState(state: UpdateState) {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await Bun.write(stateFile(), JSON.stringify(state, null, 2) + "\n");
}

/** Windows leaves the replaced binary as nept.exe.old-*; delete the ones no longer running. */
async function removeOldBinaries() {
  const dir = dirname(process.execPath);
  const prefix = `${basename(process.execPath)}.old`;
  for (const name of await readdir(dir)) {
    if (name.startsWith(prefix)) await rm(join(dir, name), { force: true }).catch(() => {});
  }
}

/**
 * One updater at a time (background or `nept update`). Waits up to `waitMs` for another one to finish.
 * Returns a release function, or null if the lock is still held.
 */
export async function takeLock(waitMs = 0) {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const handle = await open(lockFile(), "wx");
      await handle.close();
      return () => rm(lockFile(), { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      const age = Date.now() - (await stat(lockFile()).then((s) => s.mtimeMs).catch(() => 0));
      if (age >= LOCK_STALE_MS) {
        await rm(lockFile(), { force: true });
        continue;
      }
      if (Date.now() >= deadline) return null;
      await Bun.sleep(250);
    }
  }
}

/**
 * Called before every command. Returns a line to show (once) after an update,
 * and starts a background check if one is due. Never throws, never waits on the network.
 */
export async function beforeCommand(argv: string[]): Promise<string | null> {
  if (!isReleaseBinary()) return null;
  try {
    if (process.platform === "win32") removeOldBinaries().catch(() => {});
    const state = await readState();
    let notice: string | null = null;
    if (state.updatedTo && !state.announced && compareVersions(state.updatedTo, VERSION) === 0) {
      notice = `nept updated itself from ${state.updatedFrom} to ${state.updatedTo}.`;
      state.announced = true;
      await writeState(state);
    }
    const command = argv[2];
    const due = !state.checkedAt || Date.now() - state.checkedAt >= CHECK_EVERY_MS;
    if (due && !autoUpdateDisabled() && command !== "update") {
      await writeState({ ...state, checkedAt: Date.now() });
      const child = spawn(process.execPath, [AUTO_UPDATE_COMMAND], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: process.env,
      });
      child.on("error", () => {});
      child.unref();
    }
    return notice;
  } catch {
    return null;
  }
}

/** The background updater (`nept __auto-update`). Silent: it records what happened in update.json. */
export async function runBackgroundUpdate() {
  if (!isReleaseBinary() || autoUpdateDisabled()) return;
  const release = await takeLock().catch(() => null);
  if (!release) return;
  try {
    const result = await updateNow();
    const state = await readState();
    if (result.updated) await writeState({ ...state, checkedAt: Date.now(), updatedFrom: result.current, updatedTo: result.latest!, announced: false, error: undefined });
    else await writeState({ ...state, checkedAt: Date.now(), error: undefined });
  } catch (error) {
    const state = await readState();
    await writeState({ ...state, checkedAt: Date.now(), error: (error as Error)?.message ?? String(error) }).catch(() => {});
  } finally {
    await release();
  }
}
