// node:fs is used only where permissions matter (0700 dirs, 0600 credential files).
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

declare const NEPT_VERSION: string | undefined;
/** Set at release time with `bun build --define NEPT_VERSION='"1.2.3"'` (see scripts/build.ts). */
export const VERSION = typeof NEPT_VERSION === "string" ? NEPT_VERSION : "0.0.1";

export const PRODUCTION_API_URL = "https://server.nept.cloud";
/** The local engine (Tilt forwards it to localhost:8000). */
export const DEV_API_URL = "http://localhost:8000";

/** NODE_ENV=development (or dev) means dev mode. Read at runtime, so bundling cannot bake it in. */
export function isDevMode() {
  const env = (process.env["NODE" + "_ENV"] || "").trim().toLowerCase();
  return env === "development" || env === "dev";
}

/** Dev mode uses the local engine, otherwise production. NEPT_API_URL or --api-url override both. */
export function defaultApiUrl() {
  return isDevMode() ? DEV_API_URL : PRODUCTION_API_URL;
}

/** The local dashboard, where you approve a login in dev mode. */
export const DEV_WEB_URL = "http://localhost:3000";

/** In dev mode, points a link the API returned (e.g. https://nept.cloud/device?...) at the local dashboard instead. */
export function localizeWebUrl(url: string) {
  if (!isDevMode()) return url;
  try {
    const parsed = new URL(url);
    const dev = new URL(DEV_WEB_URL);
    parsed.protocol = dev.protocol;
    parsed.host = dev.host;
    return parsed.toString();
  } catch {
    return url;
  }
}

export function configDir() {
  if (process.env.NEPT_CONFIG_DIR) return process.env.NEPT_CONFIG_DIR;
  if (process.platform === "win32" && process.env.APPDATA) return join(process.env.APPDATA, "nept");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "nept");
}

const authFile = () => join(configDir(), "auth.json");

export type SavedLogin = {
  token: string;
  tokenId?: string;
  user: { id: string; email: string | null; name: string | null };
  savedAt: string;
};

/** Logins are stored per API URL, so a local dev login never replaces your production one. */
type AuthFile = { hosts: Record<string, SavedLogin> };

async function readAuthFile(): Promise<AuthFile> {
  try {
    const parsed = await Bun.file(authFile()).json();
    if (parsed && typeof parsed === "object" && parsed.hosts) return parsed as AuthFile;
  } catch {
    // missing or unreadable: treat as logged out
  }
  return { hosts: {} };
}

/** Writes a file only the current user can read (0600), inside a 0700 directory. */
export async function writePrivateFile(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, contents, { mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined); // tighten a file that already existed
}

export async function saveLogin(apiUrl: string, login: SavedLogin) {
  const data = await readAuthFile();
  data.hosts[apiUrl] = login;
  await writePrivateFile(authFile(), JSON.stringify(data, null, 2) + "\n");
}

export async function loadLogin(apiUrl: string): Promise<SavedLogin | null> {
  return (await readAuthFile()).hosts[apiUrl] ?? null;
}

export async function removeLogin(apiUrl: string) {
  const data = await readAuthFile();
  delete data.hosts[apiUrl];
  if (Object.keys(data.hosts).length === 0) await rm(authFile(), { force: true });
  else await writePrivateFile(authFile(), JSON.stringify(data, null, 2) + "\n");
}

export type GlobalOptions = {
  json?: boolean;
  token?: string;
  apiUrl?: string;
};

export function resolveApiUrl(opts: GlobalOptions) {
  const url = (opts.apiUrl || process.env.NEPT_API_URL || defaultApiUrl()).replace(/\/+$/, "");
  const parsed = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || parsed.hostname.endsWith(".localhost");
  // Tokens must never travel over plain HTTP, except to your own machine.
  if (parsed.protocol !== "https:" && !local) {
    throw new Error(`Refusing to use ${url}: the API must use https:// (plain http is only allowed for localhost).`);
  }
  return url;
}

/** --token, then NEPT_TOKEN, then the saved login for this API URL. */
export async function resolveToken(opts: GlobalOptions, apiUrl: string): Promise<string | null> {
  if (opts.token) return opts.token;
  if (process.env.NEPT_TOKEN) return process.env.NEPT_TOKEN;
  if (process.env.NEPT_API_KEY) return process.env.NEPT_API_KEY;
  return (await loadLogin(apiUrl))?.token ?? null;
}
