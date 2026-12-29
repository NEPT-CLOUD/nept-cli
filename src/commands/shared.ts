import type { Command } from "commander";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { CliError, createClient, type Client } from "../api.ts";
import type { GlobalOptions } from "../config.ts";
import { color, Output } from "../output.ts";
import { parseEnvPairs, readEnvFile, type ProjectSettings } from "../project.ts";

export type Context = { opts: GlobalOptions; out: Output; client: Client };

export async function context(cmd: Command): Promise<Context> {
  const opts = cmd.optsWithGlobals() as GlobalOptions;
  const out = new Output(Boolean(opts.json));
  const client = await createClient(opts);
  return { opts, out, client };
}

/** A project as returned by GET /api/v1/projects/:project. */
export type ApiProject = {
  id: string;
  name: string;
  framework: string | null;
  status: string | null;
  sourceType: string | null;
  url: string | null;
  domains: string[];
  buildCommand: string[] | null;
  runCommand: string | null;
  outputDir: string | null;
  rootDir: string | null;
  port: number | null;
  runtimeVersion: string | null;
  envKeys?: string[];
  createdAt: string;
  updatedAt: string;
};

export type ApiDeployment = {
  id: string;
  projectId: string;
  status: string;
  done: boolean;
  url: string | null;
  commitSha?: string | null;
  commitMessage?: string | null;
  branch?: string | null;
  runtimeVersion?: string | null;
  durationMs?: number | null;
  createdAt?: string;
};

export async function getProject(client: Client, idOrName: string): Promise<ApiProject | null> {
  try {
    const data = await client.request<{ project: ApiProject }>("GET", `/projects/${encodeURIComponent(idOrName)}`);
    return data.project;
  } catch (error) {
    if (error instanceof CliError && (error.code === "not_found" || error.code === "http_404")) return null;
    throw error;
  }
}

export function settingsFromProject(project: ApiProject): ProjectSettings {
  return {
    name: project.name,
    framework: project.framework ?? undefined,
    buildCommand: project.buildCommand?.length ? project.buildCommand : undefined,
    runCommand: project.runCommand || undefined,
    outputDir: project.outputDir || undefined,
    rootDir: project.rootDir || undefined,
    port: project.port ?? undefined,
    version: project.runtimeVersion && project.runtimeVersion !== "auto" ? project.runtimeVersion : undefined,
  };
}

export type SettingsFlags = {
  name?: string;
  framework?: string;
  buildCommand?: string[];
  runCommand?: string;
  outputDir?: string;
  rootDir?: string;
  port?: string;
  runtimeVersion?: string;
  env?: string[];
  envFile?: string;
};

export function settingsFromFlags(flags: SettingsFlags): ProjectSettings {
  let port: number | undefined;
  if (flags.port !== undefined) {
    port = Number(flags.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CliError(`--port must be a number between 1 and 65535, got "${flags.port}".`, "invalid_argument", undefined, 2);
    }
  }
  return {
    name: flags.name,
    framework: flags.framework,
    buildCommand: flags.buildCommand?.length ? flags.buildCommand : undefined,
    runCommand: flags.runCommand,
    outputDir: flags.outputDir,
    rootDir: flags.rootDir,
    port,
    version: flags.runtimeVersion,
  };
}

/** --env-file first, then --env KEY=VALUE pairs (which win). */
export async function envFromFlags(flags: SettingsFlags, dir: string) {
  const fromFile = flags.envFile ? await readEnvFile(resolve(dir, flags.envFile)) : {};
  return { ...fromFile, ...parseEnvPairs(flags.env) };
}

export async function projectDir(dirArg: string | undefined) {
  const dir = resolve(dirArg ?? ".");
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new CliError(`Not a directory: ${dir}`, "not_found", undefined, 2);
  return dir;
}

export const collect = (value: string, previous: string[] = []) => [...previous, value];

/** Options shared by `nept check` and `nept deploy`. */
export function addSettingsOptions(cmd: Command) {
  return cmd
    .option("--name <name>", "project name (default: nept.json name, or the folder name)")
    .option("--framework <name>", "framework (see `nept frameworks`); detected when omitted")
    .option("--build-command <cmd>", "build step; repeat for several steps", collect)
    .option("--run-command <cmd>", "command that starts the app")
    .option("--output-dir <dir>", "folder with the built site (frontend frameworks)")
    .option("--root-dir <dir>", "folder inside the project that contains the app")
    .option("--port <port>", "port the app listens on (Nept does not set PORT)")
    .option("--runtime-version <version>", "runtime version, e.g. 22 for Node.js 22")
    .option("--env <KEY=VALUE>", "environment variable; repeatable", collect)
    .option("--env-file <path>", "read environment variables from a .env file");
}

export function formatLogLine(log: { timestamp: string; level: string; message: string }) {
  const time = new Date(log.timestamp);
  const stamp = Number.isNaN(time.getTime()) ? "" : color.dim(time.toISOString().slice(11, 19)) + " ";
  const message = log.level === "error" ? color.red(log.message) : log.level === "warn" ? color.yellow(log.message) : log.message;
  return `${stamp}${message}`;
}

type LogsResponse = { status: string; done: boolean; logs: { timestamp: string; level: string; message: string }[] };

/**
 * Polls build logs until the deployment finishes. Returns the final status,
 * or null when `timeoutMs` passes first (the deployment keeps going).
 */
const ERROR_EXCERPT_LINES = 12;

export async function followLogs(
  ctx: Context,
  deploymentId: string,
  {
    timeoutMs = 30 * 60_000,
    stream = "stderr",
    attempts,
  }: {
    timeoutMs?: number;
    stream?: "stderr" | "stdout";
    /**
     * Collects error-level log messages per build attempt. When the output says the runtime
     * version is wrong, the engine tries other versions ("Using version N for build" starts each attempt);
     * the first attempt's errors are the project's real ones, later ones are often just
     * an old runtime failing to run the tools.
     */
    attempts?: { version: string | null; errors: string[] }[];
  } = {},
) {
  const { client, out } = ctx;
  const seen = new Set<string>();
  let after: string | null = null;
  let lastStatus: string | null = null;
  const deadline = Date.now() + timeoutMs;
  let failures = 0;

  while (Date.now() < deadline) {
    let data: LogsResponse;
    try {
      const query: string = after ? `?after=${encodeURIComponent(after)}` : "";
      data = await client.request<LogsResponse>("GET", `/deployments/${encodeURIComponent(deploymentId)}/logs${query}`);
      failures = 0;
    } catch (error) {
      // Logs can lag behind a fresh deployment; keep trying for a while.
      if (error instanceof CliError && ["logs_unavailable", "network_error", "http_502", "http_503"].includes(error.code) && ++failures < 20) {
        await Bun.sleep(3_000);
        continue;
      }
      throw error;
    }

    let newest: number = after ? Date.parse(after) + 1 : 0;
    for (const log of data.logs) {
      const key = `${log.timestamp}\u0000${log.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.event({ type: "log", deploymentId, ...log });
      if (attempts) {
        const start = /^Using version (\S+) for build/.exec(log.message);
        // Lines before the first build ("Build initialization…") are not an attempt, unless they fail.
        if (start || (attempts.length === 0 && log.level === "error")) attempts.push({ version: start?.[1] ?? null, errors: [] });
        const current = attempts[attempts.length - 1];
        // From the first error line on, keep the next lines whatever their level: the engine
        // guesses levels from keywords, so a compiler's "Expected `}` … src/App.jsx:3:1"
        // often arrives as "info" right after "error during build".
        const capturing = !!current?.errors.length;
        if (current && (log.level === "error" || capturing) && current.errors.length < ERROR_EXCERPT_LINES && !current.errors.includes(log.message)) {
          current.errors.push(log.message);
        }
      }
      if (!out.json) {
        if (stream === "stdout") process.stdout.write(`${formatLogLine(log)}\n`);
        else process.stderr.write(`  ${formatLogLine(log)}\n`);
      }
      const time = Date.parse(log.timestamp);
      if (!Number.isNaN(time)) newest = Math.max(newest, time);
    }
    // Ask again from 1 ms before the newest line: lines sharing that millisecond are de-duplicated above.
    if (newest > 0) after = new Date(newest - 1).toISOString();

    if (data.status !== lastStatus) {
      lastStatus = data.status;
      out.event({ type: "status", deploymentId, status: data.status, done: data.done });
    }
    if (data.done) return data.status;
    await Bun.sleep(2_000);
  }
  return null;
}
