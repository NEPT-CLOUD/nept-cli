import { join, posix } from "node:path";
import type { Client } from "./api.ts";
import { findFramework, loadCatalog, type Catalog, type Framework } from "./catalog.ts";
import { detectFrameworkFromProjectFiles, isFrameworkDetectionFile } from "./detect.ts";
import { selectFiles, type FileSelection } from "./pack.ts";
import { mergeSettings, type ProjectSettings } from "./project.ts";

/**
 * `nept check`: everything we can learn about a project before uploading it.
 * Each problem is an Issue with a stable `code` and, where possible, a `fix`,
 * so an AI agent can correct the project and run the check again.
 */

export type Severity = "error" | "warning" | "info";
/** Settings that fix an issue: pass them as flags or write them to nept.json (`env` only with --env). */
export type IssueSettings = { framework?: string; buildCommand?: string[]; runCommand?: string; port?: number; env?: Record<string, string> };
export type Issue = { severity: Severity; code: string; message: string; fix?: string; file?: string; apply?: IssueSettings };

export type ResolvedSettings = {
  framework: string | null;
  frameworkSource: "flag" | "nept.json" | "project" | "detected" | null;
  stackType: Framework["stackType"] | null;
  buildCommand: string[];
  runCommand: string;
  outputDir: string;
  rootDir: string;
  port: number | null;
  version: string | null;
  versionSource: string | null;
};

export type CheckReport = {
  ok: boolean;
  directory: string;
  settings: ResolvedSettings;
  upload: { files: number; bytes: number; envFilesSkipped: string[]; symlinksSkipped: string[]; ignored: number };
  envVars: { referenced: string[]; provided: string[]; notProvided: string[] };
  issues: Issue[];
  catalog: "api" | "cache" | "unavailable";
};

export type CheckInput = {
  dir: string;
  flags: ProjectSettings;
  neptJson: ProjectSettings;
  /** Settings of the existing project on Nept, when linked and logged in. */
  remote?: ProjectSettings | null;
  /** Env var names that will be set on the deployment (--env, --env-file, project env). */
  providedEnv?: string[];
  client: Client;
};

// ─── helpers ────────────────────────────────────────────────────────────────

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|go|rb|php)$/;
const JS_EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const MAX_SCANNED_FILES = 4_000;
const MAX_SCANNED_BYTES = 1024 * 1024;
const BUILTIN_ENV = new Set([
  "NODE_ENV", "PORT", "HOST", "HOSTNAME", "HOME", "PATH", "PWD", "CI", "TZ", "DEV", "PROD", "SSR", "MODE",
  "BASE_URL", "npm_package_version", "VERCEL", "VERCEL_ENV", "VERCEL_URL", "NEXT_RUNTIME", "TERM", "SHELL",
]);
const ENTRY_FRAMEWORKS_WITH_OWN_SERVER = new Set(["Next.js", "Nuxt.js", "Remix", "SvelteKit", "Qwik", "Astro", "Gatsby"]);
/** Build steps that only install dependencies or a package manager (they cannot create the app's entry file). */
const INSTALL_STEP = /^(?:npm (?:i|install|ci)|yarn(?: install)?|pnpm (?:i|install)|bun (?:i|install))(?:\s|$)|^command -v \S+ \|\| npm i -g \S+$/;
/** Folders that build tools write to: an entry file in one of them may not exist until the build has run. */
const BUILD_OUTPUT_DIRS = new Set(["dist", "build", "out", ".output", "lib", "server", ".next", ".svelte-kit"]);
/** Start scripts that run a development server (slow, and it usually only listens on localhost). */
const DEV_SERVER_SCRIPT =
  /^(?:vite(?:\s+(?:dev|serve))?(?:\s+-|\s*$)|next dev|nuxi? dev|astro dev|remix (?:vite:)?dev|ng serve|react-scripts start|vue-cli-service serve|nodemon|ts-node-dev|webpack(?:-dev-server| serve))/;

class Context {
  issues: Issue[] = [];
  /** Env var names the deployment will set (--env, --env-file, the project's variables). */
  providedEnv = new Set<string>();
  private cache = new Map<string, string | null>();
  readonly fileSet: Set<string>;
  readonly lowerIndex = new Map<string, string>();

  constructor(
    readonly root: string,
    readonly selection: FileSelection,
    readonly settings: ResolvedSettings,
    readonly framework: Framework | undefined,
  ) {
    this.fileSet = new Set(selection.files.map((f) => f.path));
    for (const path of this.fileSet) this.lowerIndex.set(path.toLowerCase(), path);
  }

  /** Path inside the upload for a file relative to rootDir. */
  app(path: string) {
    const prefix = this.settings.rootDir === "." ? "" : this.settings.rootDir.replace(/\/+$/, "") + "/";
    return posix.normalize(prefix + path);
  }

  has(appPath: string) {
    return this.fileSet.has(this.app(appPath));
  }

  /** The path relative to rootDir of a file in the upload, or null when it is outside rootDir. */
  rel(path: string) {
    const prefix = this.settings.rootDir === "." ? "" : this.settings.rootDir.replace(/\/+$/, "") + "/";
    return path.startsWith(prefix) ? path.slice(prefix.length) : null;
  }

  async text(path: string): Promise<string | null> {
    if (this.cache.has(path)) return this.cache.get(path)!;
    const file = Bun.file(join(this.root, path));
    const text = (await file.exists()) && file.size <= MAX_SCANNED_BYTES ? await file.text() : null;
    this.cache.set(path, text);
    return text;
  }

  add(severity: Severity, code: string, message: string, extra: { fix?: string; file?: string; apply?: IssueSettings } = {}) {
    this.issues.push({ severity, code, message, ...extra });
  }

  /** Source files inside rootDir that are worth scanning. */
  sourceFiles(pattern = SOURCE_EXTENSIONS) {
    const prefix = this.settings.rootDir === "." ? "" : this.settings.rootDir.replace(/\/+$/, "") + "/";
    return this.selection.files
      .filter((f) => f.path.startsWith(prefix) && pattern.test(f.path) && f.size <= MAX_SCANNED_BYTES)
      .slice(0, MAX_SCANNED_FILES)
      .map((f) => f.path);
  }
}

function firstLine(text: string | null) {
  return text?.split(/\r?\n/).find((l) => l.trim())?.trim() ?? null;
}

// ─── framework, settings and runtime version ───────────────────────────────

async function detectFramework(root: string, rootDir: string, selection: FileSelection) {
  const prefix = rootDir === "." ? "" : rootDir.replace(/\/+$/, "") + "/";
  const candidates = selection.files.filter((f) => {
    if (!f.path.startsWith(prefix)) return false;
    const rel = f.path.slice(prefix.length);
    const depth = rel.split("/").length;
    return isFrameworkDetectionFile(rel) && (depth === 1 || (depth === 2 && /\.(?:csproj|fsproj)$/.test(rel)));
  });
  const files = await Promise.all(
    candidates.map(async (f) => ({
      path: f.path.slice(prefix.length),
      content: f.size <= MAX_SCANNED_BYTES ? await Bun.file(join(root, f.path)).text() : undefined,
    })),
  );
  return detectFrameworkFromProjectFiles(files);
}

/** The newest offered major version that a semver range allows; LTS (even) majors first. */
export function newestMajorInRange(range: string, versions: string[]) {
  const majors = versions
    .filter((v) => /^\d+$/.test(v))
    .sort((a, b) => Number(a) % 2 - Number(b) % 2 || Number(b) - Number(a));
  // Versions the range names ("~20.11.0") count too: x.999.999 is not inside every range for major x.
  const named = [...range.matchAll(/(\d+)\.(\d+)(?:\.(\d+))?/g)].map((m) => `${m[1]}.${m[2]}.${m[3] ?? 0}`);
  for (const major of majors) {
    const candidates = [`${major}.999.999`, `${major}.0.0`, ...named.filter((v) => v.startsWith(`${major}.`))];
    try {
      if (candidates.some((c) => Bun.semver.satisfies(c, range))) return major;
    } catch {
      return null; // not a semver range
    }
  }
  return null;
}

async function detectRuntimeVersion(ctx: Context, framework: Framework, pkg: any) {
  const read = async (path: string) => (ctx.has(path) ? ctx.text(ctx.app(path)) : null);
  let raw: string | null = null;
  let source: string | null = null;

  if (framework.runtime === "node") {
    for (const file of [".nvmrc", ".node-version"]) {
      raw = firstLine(await read(file));
      if (raw) {
        source = file;
        break;
      }
    }
    if (!raw && typeof pkg?.engines?.node === "string") {
      raw = pkg.engines.node.trim();
      source = "package.json engines.node";
      // A range ("^18.17.0 || >=21"): use the newest version it allows, like Vercel. Its first number is
      // usually the oldest allowed version, too old for current dependencies.
      const newest = newestMajorInRange(raw!, framework.versions);
      if (newest) return { version: newest, source, raw };
    }
    const major = raw?.match(/(\d{1,2})/)?.[1];
    return major ? { version: major, source, raw } : null;
  }
  if (framework.runtime === "python") {
    for (const file of [".python-version", "runtime.txt"]) {
      raw = firstLine(await read(file));
      if (raw) {
        source = file;
        break;
      }
    }
    const minor = raw?.match(/(\d+\.\d+)/)?.[1];
    return minor ? { version: minor, source, raw } : null;
  }
  if (framework.runtime === "go") {
    const goVersion = (await read("go.mod"))?.match(/^go\s+(\d+\.\d+)/m)?.[1];
    return goVersion ? { version: goVersion, source: "go.mod", raw: goVersion } : null;
  }
  return null;
}

// ─── analyzers ──────────────────────────────────────────────────────────────

function checkUploadContents(ctx: Context) {
  const { selection } = ctx;
  if (selection.files.length === 0) {
    ctx.add("error", "empty_upload", "No files would be uploaded.", {
      fix: "Run the command in your project folder, and check .gitignore/.neptignore are not excluding everything.",
    });
  }
  if (selection.totalBytes > 200 * 1024 * 1024) {
    ctx.add("warning", "upload_too_large", "The project is over 200 MB before compression and may exceed the upload limit.", {
      fix: "Add build output, media and data files to .neptignore.",
    });
  }
  for (const f of selection.files.filter((f) => f.size > 25 * 1024 * 1024).slice(0, 5)) {
    ctx.add("warning", "large_file", `${f.path} is ${(f.size / 1024 / 1024).toFixed(0)} MB.`, {
      file: f.path,
      fix: "Add it to .neptignore if the app does not need it at runtime.",
    });
  }
  if (selection.envFiles.length > 0) {
    ctx.add(
      "warning",
      "env_file_not_uploaded",
      `${selection.envFiles.join(", ")} ${selection.envFiles.length === 1 ? "is" : "are"} never uploaded (they usually hold secrets).`,
      { fix: "Pass the values as environment variables: `nept deploy --env-file .env` or `--env KEY=value`." },
    );
  }
  if (selection.symlinks.length > 0) {
    ctx.add("warning", "symlinks_skipped", `${selection.symlinks.length} symbolic link(s) are not uploaded: ${selection.symlinks.slice(0, 5).join(", ")}.`, {
      fix: "Replace them with real files or folders if the app needs them.",
    });
  }
}

async function checkSecrets(ctx: Context) {
  const secretName = /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|[^/]*\.pem|[^/]*\.p12|[^/]*\.pfx|[^/]*\.keystore|credentials\.json|[^/]*service[-_]?account[^/]*\.json|\.pypirc|\.netrc)$/i;
  for (const path of ctx.fileSet) {
    if (secretName.test(path)) {
      ctx.add("warning", "possible_secret_file", `${path} looks like a credential and would be uploaded.`, {
        file: path,
        fix: "Add it to .neptignore and pass the secret as an environment variable instead.",
      });
    }
    if (path.endsWith(".npmrc") && /_authToken|_password/.test((await ctx.text(path)) || "")) {
      ctx.add("warning", "possible_secret_file", `${path} contains a registry token and would be uploaded.`, {
        file: path,
        fix: "Use ${NPM_TOKEN} in .npmrc and pass NPM_TOKEN with --env.",
      });
    }
  }
}

function checkDockerfile(ctx: Context) {
  if (ctx.has("Dockerfile")) {
    ctx.add("warning", "dockerfile_replaced", "Nept builds with its own Dockerfile for this framework; yours will be replaced.", {
      file: ctx.app("Dockerfile"),
      fix: "Express the build in the build/run commands (nept.json), or deploy a prebuilt image from the dashboard.",
    });
  }
}

/** The file that a `node <file>` or `bun <file>` run command loads, or null if it names none. */
function runCommandEntry(runCommand: string) {
  const [bin, ...rest] = runCommand.trim().split(/\s+/);
  if (bin !== "node" && bin !== "bun") return null;
  const args: string[] = [];
  for (let i = 0; i < rest.length && args.length < 2; i++) {
    const token = rest[i]!;
    if (/^(?:-e|--eval|-p|--print)$/.test(token)) return null; // inline code, no file
    if (/^(?:-r|--require|--import|--loader|--experimental-loader|--env-file|-C|--conditions)$/.test(token)) {
      i++; // the flag's value
      continue;
    }
    if (token.startsWith("-")) continue;
    if (/[;&|$`<>]/.test(token)) break;
    args.push(token);
  }
  const file = bin === "bun" ? (args[0] === "run" ? args[1] : args[0]) : args[0];
  if (!file) return null;
  // `bun run start` runs a script: only a path with an extension is a file.
  if (bin === "bun" && !/\.[cm]?[jt]sx?$/.test(file)) return null;
  return file.replace(/^\.\//, "");
}

/** Whether the entry is in the upload, looked up the way Node does: the file, file.js/.json, or folder/index.js. */
function resolveEntry(ctx: Context, entry: string, runtime: "node" | "bun") {
  const base = posix.normalize(entry.replace(/^\.\//, "")).replace(/\/+$/, "");
  const candidates = runtime === "bun" ? [base] : [base, `${base}.js`, `${base}.json`, `${base}/index.js`, `${base}/index.json`];
  return candidates.some((c) => ctx.has(c));
}

/**
 * A command that starts this app in production, for fix messages: the framework's
 * own server, a production script, package.json "main", or a file that starts a server.
 */
async function suggestStartCommand(ctx: Context, pkg: any, runtime: "node" | "bun"): Promise<string | null> {
  const scripts: Record<string, string> = pkg?.scripts || {};
  const deps: Record<string, string> = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const current = ctx.settings.runCommand.trim();
  const pick = (command: string) => (command !== current ? command : null);

  switch (ctx.settings.framework) {
    case "Next.js":
      return pick("npx next start");
    case "Nuxt.js":
      return pick("node .output/server/index.mjs");
    case "Nest.js":
      return pick("node dist/main");
    case "SvelteKit":
      return pick("node build");
    case "Remix":
      if (deps["@remix-run/serve"]) {
        const vite = ["vite.config.ts", "vite.config.js", "vite.config.mjs"].some((f) => ctx.has(f));
        return pick(`npx remix-serve ./build${vite ? "/server" : ""}/index.js`);
      }
      break;
  }
  for (const name of ["start:prod", "start:production", "prod", "serve"]) {
    if (scripts[name] && /^(?:node|bun)\s/.test(scripts[name]!)) return pick(`${runtime === "bun" ? "bun" : "npm"} run ${name}`);
  }
  if (typeof pkg?.main === "string" && resolveEntry(ctx, pkg.main, runtime)) return pick(`${runtime} ${pkg.main.replace(/^\.\//, "")}`);

  const extensions = runtime === "bun" ? [".ts", ".js", ".tsx", ".mjs"] : [".js", ".mjs", ".cjs"];
  const files = ["server", "app", "index", "main", "src/server", "src/app", "src/index", "src/main"]
    .flatMap((name) => extensions.map((ext) => name + ext))
    .filter((file) => ctx.has(file));
  for (const file of files) {
    const text = (await ctx.text(ctx.app(file))) || "";
    if (/\.listen\(|Bun\.serve\(|\bserve\(\s*\{|createServer\(/.test(text)) return pick(`${runtime} ${file}`);
  }
  return files[0] ? pick(`${runtime} ${files[0]}`) : null;
}

/** Fix text for a missing or wrong start command. `script`: also offer adding a "start" script. */
function startFix(suggestion: string | null, script: boolean) {
  if (!suggestion) {
    return script ? `Add a "start" script that starts your server to package.json, or set --run-command.` : `Point --run-command at the file that starts your server.`;
  }
  const scriptValue = /^(?:npm|bun) run /.test(suggestion) ? null : suggestion.replace(/^npx /, "");
  return script && scriptValue
    ? `Add "start": "${scriptValue}" to the scripts in package.json, or deploy with --run-command "${suggestion}".`
    : `Deploy with --run-command "${suggestion}" (or set "runCommand" in nept.json).`;
}

/** Quotes a value for a POSIX shell command line. */
export function shellQuote(value: string) {
  return /["$`\\!]/.test(value) ? `'${value.replace(/'/g, `'\\''`)}'` : `"${value}"`;
}

/** `--build-command "a" --build-command "b"` */
function buildFlags(commands: string[]) {
  return commands.map((c) => `--build-command ${shellQuote(c)}`).join(" ");
}

/** The build commands with npm's install steps done by the project's own package manager, so its lockfile is used. */
function installWith(tool: "bun" | "pnpm" | "yarn", buildCommand: string[]) {
  const install = { bun: "bun i --frozen-lockfile", pnpm: "pnpm i --frozen-lockfile", yarn: "yarn install --frozen-lockfile" }[tool];
  const addDev = { bun: "bun add -d", pnpm: "pnpm add -D", yarn: "yarn add -D" }[tool];
  const commands = [`command -v ${tool} || npm i -g ${tool}`];
  for (const command of buildCommand) {
    const dev = command.trim().match(/^npm (?:i|install) (?:-D|--save-dev) (.+)$/);
    commands.push(/^npm (?:i|install|ci)$/.test(command.trim()) ? install : dev ? `${addDev} ${dev[1]}` : command);
  }
  return commands;
}

async function checkNode(ctx: Context, pkg: any, pkgError: string | null) {
  const { settings } = ctx;
  if (pkgError) {
    ctx.add("error", "invalid_package_json", `package.json is not valid JSON: ${pkgError}`, { file: ctx.app("package.json") });
    return;
  }
  if (!pkg) {
    ctx.add("error", "missing_package_json", `${settings.framework} needs a package.json in ${settings.rootDir === "." ? "the project root" : settings.rootDir}.`, {
      fix: "Run the command from the folder that contains package.json, or set rootDir.",
    });
    return;
  }
  const scripts: Record<string, string> = pkg.scripts || {};
  const runtime = ctx.framework?.runtime === "bun" ? "bun" : "node";

  const buildStep = settings.buildCommand.find((c) => /\b(?:npm|yarn|pnpm|bun) run build\b/.test(c));
  if (buildStep && !scripts.build) {
    const installOnly = settings.buildCommand.filter((c) => INSTALL_STEP.test(c));
    if (installOnly.length === 0) installOnly.push(runtime === "bun" ? "bun i" : "npm i");
    // Only a backend can skip the build: frontends and fullstack apps are served from what it creates.
    const canSkipBuild = settings.stackType === "backend" && !(runtime === "node" && ctx.has("tsconfig.json"));
    ctx.add("error", "missing_build_script", `The build runs \`${buildStep}\`, but package.json has no "build" script.`, {
      file: ctx.app("package.json"),
      fix: canSkipBuild
        ? `If the app needs no build step, deploy with ${buildFlags(installOnly)}; otherwise add a "build" script to package.json.`
        : `Add a "build" script to package.json (for example ${settings.stackType === "backend" ? `"tsc"` : `"vite build"`}).`,
      apply: canSkipBuild ? { buildCommand: installOnly } : undefined,
    });
  }

  const servesContainer = settings.stackType === "backend" || settings.stackType === "fullstack";
  const usesStartScript = /^(?:npm|yarn|pnpm|bun)(?: run)? start\b/.test(settings.runCommand);
  if (servesContainer && usesStartScript && !scripts.start) {
    const suggestion = await suggestStartCommand(ctx, pkg, runtime);
    ctx.add("error", "missing_start_script", `The app starts with \`${settings.runCommand}\`, but package.json has no "start" script.`, {
      file: ctx.app("package.json"),
      fix: startFix(suggestion, true),
      apply: suggestion ? { runCommand: suggestion } : undefined,
    });
  } else if (servesContainer && usesStartScript && DEV_SERVER_SCRIPT.test(scripts.start!.trim())) {
    const suggestion = await suggestStartCommand(ctx, pkg, runtime);
    ctx.add("warning", "start_runs_dev_server", `The "start" script runs \`${scripts.start}\`, a development server: it is slow and usually only listens on localhost, where Nept cannot reach it.`, {
      file: ctx.app("package.json"),
      fix: suggestion ? startFix(suggestion, false) : `Make "start" run the production server, or set --run-command.`,
      apply: suggestion ? { runCommand: suggestion } : undefined,
    });
  }

  const entry = runCommandEntry(settings.runCommand);
  if (servesContainer && entry && !resolveEntry(ctx, entry, runtime)) {
    const builtLater =
      settings.buildCommand.some((c) => !INSTALL_STEP.test(c)) &&
      (BUILD_OUTPUT_DIRS.has(entry.split("/")[0]!) || posix.normalize(entry).startsWith(posix.normalize(settings.outputDir) + "/"));
    // `node build` (SvelteKit), `node dist/main` (Nest): the build step creates the file. `nept check --build` verifies it.
    if (!builtLater) {
      const suggestion = await suggestStartCommand(ctx, pkg, runtime);
      ctx.add("error", "missing_entrypoint", `The run command \`${settings.runCommand}\` needs ${entry}, which is not in the upload.`, {
        fix: startFix(suggestion, false),
        apply: suggestion ? { runCommand: suggestion } : undefined,
      });
    }
  }

  const hasNpmLock = ctx.has("package-lock.json") || ctx.has("npm-shrinkwrap.json");
  const otherLock = ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].find((f) => ctx.has(f));
  const buildUsesNpm = settings.buildCommand.some((c) => /^npm (?:i|install|ci)\b/.test(c));
  if (buildUsesNpm && otherLock && !hasNpmLock) {
    const tool = otherLock.startsWith("pnpm") ? "pnpm" : otherLock === "yarn.lock" ? "yarn" : "bun";
    const commands = installWith(tool, settings.buildCommand);
    ctx.add("warning", "lockfile_not_used", `The build installs with npm, so ${otherLock} is ignored: npm picks its own dependency versions, which can fail where yours work.`, {
      file: ctx.app(otherLock),
      fix: `Install with ${tool} so ${otherLock} is used: ${buildFlags(commands)} (or set "buildCommand" in nept.json).`,
      apply: { buildCommand: commands },
    });
  } else if (buildUsesNpm && !hasNpmLock && !otherLock) {
    ctx.add("warning", "no_lockfile", "No lockfile: every build may install different dependency versions.", {
      fix: "Run `npm install` and commit package-lock.json.",
    });
  }

  if (settings.framework === "Next.js") {
    for (const name of ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"]) {
      if (!ctx.has(name)) continue;
      const text = (await ctx.text(ctx.app(name))) || "";
      if (/output\s*:\s*['"]export['"]/.test(text)) {
        ctx.add("error", "next_static_export", `${name} sets output: "export", but Next.js is deployed as a server (\`next start\` refuses static exports).`, {
          file: ctx.app(name),
          fix: `Remove output: "export", or build locally and deploy the out/ folder with --framework html-css-js.`,
        });
      }
    }
  }

  // Nept serves Astro's build output as static files: server output would 404, and the
  // server bundle (which can hold build-time secrets) would be public.
  if (settings.framework === "Astro" && settings.stackType === "frontend") {
    for (const name of ["astro.config.mjs", "astro.config.js", "astro.config.ts", "astro.config.mts", "astro.config.cjs"]) {
      if (!ctx.has(name)) continue;
      const output = ((await ctx.text(ctx.app(name))) || "").match(/output\s*:\s*['"](server|hybrid)['"]/)?.[1];
      if (!output) continue;
      ctx.add("error", "astro_server_output", `${name} sets output: "${output}", but Nept serves Astro sites as static files, so server-rendered pages would not work.`, {
        file: ctx.app(name),
        fix:
          `Remove output: "${output}" and the adapter to build a static site. To run it as a Node server instead (needs @astrojs/node in standalone mode): ` +
          `--framework Express.js --build-command "npm i" --build-command "npm run build" --run-command "node dist/server/entry.mjs" --port 4321 --env HOST=0.0.0.0.`,
        apply: { framework: "Express.js", buildCommand: ["npm i", "npm run build"], runCommand: "node dist/server/entry.mjs", port: 4321, env: { HOST: "0.0.0.0" } },
      });
    }
  }
}

type PythonApp = { file: string; module: string; variable: string; kind: "asgi" | "wsgi" | "script"; startsServer: boolean };

/** Python files that create an ASGI/WSGI app or start a server, top-level files first. */
async function findPythonApps(ctx: Context): Promise<PythonApp[]> {
  const apps: PythonApp[] = [];
  for (const path of ctx.sourceFiles(/\.py$/)) {
    const rel = ctx.rel(path);
    if (!rel || rel.split("/").length > 3 || /(?:^|\/)(?:tests?|migrations|scripts)\//.test(rel)) continue;
    const text = await ctx.text(path);
    if (!text) continue;
    const module = rel.replace(/\.py$/, "").replace(/\//g, ".").replace(/\.__init__$/, "");
    const startsServer = /(?:\b\w+\.run|\brun_simple|\brun_app|\bserve_forever|\bserve)\s*\(/.test(text);
    const asgi = text.match(/^(\w+)\s*(?::[^=\n]+)?=\s*(?:FastAPI|Starlette|Quart|Litestar|get_asgi_application)\(/m);
    const wsgi = text.match(/^(\w+)\s*(?::[^=\n]+)?=\s*(?:Flask|get_wsgi_application)\(/m) ?? text.match(/^def\s+(app|application)\s*\(\s*environ\b/m);
    if (asgi) apps.push({ file: rel, module, variable: asgi[1]!, kind: "asgi", startsServer });
    else if (wsgi) apps.push({ file: rel, module, variable: wsgi[1]!, kind: "wsgi", startsServer });
    else if (startsServer && /__name__\s*==\s*['"]__main__['"]/.test(text)) apps.push({ file: rel, module, variable: "", kind: "script", startsServer });
  }
  const preferred = ["main", "app", "server", "asgi", "wsgi", "run"];
  const rank = (a: PythonApp) => a.file.split("/").length * 10 + (preferred.indexOf(a.file.replace(/\.py$/, "").split("/").pop()!) + 1 || 9);
  return apps.sort((a, b) => rank(a) - rank(b));
}

/** A run command that starts the app, with the package it needs in requirements.txt. */
function suggestPythonStart(apps: PythonApp[], port: number, requirements: string | null, exclude: string) {
  const has = (name: string) => requirements !== null && new RegExp(`^\\s*${name}\\b`, "m").test(requirements);
  const pick = (command: string, needs?: string) => (command !== exclude ? { command, needs: needs && !has(needs) ? needs : undefined } : null);
  const asgi = apps.find((a) => a.kind === "asgi");
  if (asgi) return pick(`uvicorn ${asgi.module}:${asgi.variable} --host 0.0.0.0 --port ${port}`, "uvicorn");
  const wsgi = apps.find((a) => a.kind === "wsgi");
  if (wsgi && has("gunicorn")) return pick(`gunicorn --bind 0.0.0.0:${port} ${wsgi.module}:${wsgi.variable}`);
  const script = apps.find((a) => a.startsServer);
  if (script) return pick(`python ${script.file}`);
  if (wsgi) return pick(`gunicorn --bind 0.0.0.0:${port} ${wsgi.module}:${wsgi.variable}`, "gunicorn");
  return null;
}

function pythonApply(suggestion: { command: string; needs?: string } | null): IssueSettings | undefined {
  return suggestion ? { runCommand: suggestion.command } : undefined;
}

function pythonFix(suggestion: { command: string; needs?: string } | null, fallback: string) {
  if (!suggestion) return fallback;
  return `Deploy with --run-command "${suggestion.command}" (or set "runCommand" in nept.json)${suggestion.needs ? `, and add ${suggestion.needs} to requirements.txt` : ""}.`;
}

async function checkPython(ctx: Context) {
  const { settings } = ctx;
  const port = settings.port ?? 8000;
  const needsRequirements = settings.buildCommand.some((c) => c.includes("-r requirements.txt"));
  const requirements = ctx.has("requirements.txt") ? ((await ctx.text(ctx.app("requirements.txt"))) || "").toLowerCase() : null;
  if (needsRequirements && requirements === null) {
    ctx.add("error", "missing_requirements", "The build runs `pip install -r requirements.txt`, but there is no requirements.txt.", {
      fix: "Create it with `pip freeze > requirements.txt` (or export it from Poetry/uv).",
    });
  }
  const builtExtra = settings.buildCommand.join(" ").toLowerCase();
  for (const server of ["uvicorn", "gunicorn"]) {
    if (settings.runCommand.startsWith(server) && requirements !== null && !requirements.includes(server) && !builtExtra.includes(server)) {
      ctx.add("error", "missing_dependency", `The app starts with ${server}, but it is not in requirements.txt.`, {
        file: ctx.app("requirements.txt"),
        fix: `Add ${server} to requirements.txt.`,
      });
    }
  }

  const apps = await findPythonApps(ctx);
  const suggestion = () => suggestPythonStart(apps, port, requirements, settings.runCommand.trim());

  // python app.py
  const script = settings.runCommand.match(/^python3?\s+(?:-u\s+)?([^\s;&|]+\.py)(?:\s|$)/)?.[1]?.replace(/^\.\//, "");
  if (script && !ctx.has(script)) {
    ctx.add("error", "missing_entrypoint", `The run command \`${settings.runCommand}\` needs ${script}, which is not in the upload.`, {
      fix: pythonFix(suggestion(), "Point --run-command at the file that starts your app."),
      apply: pythonApply(suggestion()),
    });
  } else if (script) {
    const app = apps.find((a) => a.file === script);
    const text = (await ctx.text(ctx.app(script))) || "";
    if (app && app.kind !== "script" && !app.startsServer) {
      ctx.add("error", "server_not_started", `${script} creates the app but never starts a server, so \`${settings.runCommand}\` exits at once.`, {
        file: ctx.app(script),
        fix: pythonFix(
          suggestion(),
          `Add at the end of ${script}: if __name__ == "__main__": ${app.variable}.run(host="0.0.0.0", port=${port})`,
        ),
        apply: pythonApply(suggestion()),
      });
    }
    const run = text.match(/\.run\(([^)]*)\)/);
    if (run && !/host\s*=\s*['"]0\.0\.0\.0['"]/.test(run[1] || "")) {
      ctx.add("error", "binds_localhost", `${script} calls .run() without host="0.0.0.0", so the app is unreachable inside a container.`, {
        file: ctx.app(script),
        fix: `Use app.run(host="0.0.0.0", port=${port}).`,
      });
    }
  }

  // uvicorn main:app, gunicorn config.wsgi:application
  if (/^(?:uvicorn|gunicorn|hypercorn)\s/.test(settings.runCommand) && !/\s--(?:chdir|app-dir)\b/.test(settings.runCommand)) {
    const target = settings.runCommand
      .replace(/\s(?:--bind|-b)[\s=]\S+/g, " ")
      .match(/\s([A-Za-z_][\w.]*):([A-Za-z_]\w*)(?:\(.*?\))?(?=\s|$)/);
    if (target) {
      const modulePath = target[1]!.replace(/\./g, "/");
      if (!ctx.has(`${modulePath}.py`) && !ctx.has(`${modulePath}/__init__.py`)) {
        ctx.add("error", "missing_entrypoint", `The run command loads ${target[1]}:${target[2]}, but ${modulePath}.py is not in the upload.`, {
          fix: pythonFix(suggestion(), "Point --run-command at the module that creates your app (module:variable)."),
          apply: pythonApply(suggestion()),
        });
      }
    }
  }
}

/** Java: Nept builds Spring Boot and Quarkus with the Maven wrapper (./mvnw), even for the install step. */
async function checkJava(ctx: Context) {
  const { settings } = ctx;
  const usesWrapper = settings.buildCommand.some((c) => c.includes("mvnw")) || ["Spring Boot", "Quarkus"].includes(settings.framework || "");
  if (!usesWrapper) return;
  if (!ctx.has("mvnw")) {
    const gradle = ["gradlew", "build.gradle", "build.gradle.kts"].some((f) => ctx.has(f));
    ctx.add("error", "missing_maven_wrapper", `Nept builds ${settings.framework} apps with the Maven wrapper (./mvnw), which is not in the upload.`, {
      fix: gradle
        ? "Nept builds Java apps with Maven: add a pom.xml and the Maven wrapper (`mvn wrapper:wrapper`), and commit mvnw and the .mvn folder."
        : "Run `mvn wrapper:wrapper` in the project, and commit mvnw and the .mvn folder.",
    });
    return;
  }
  if (!ctx.has(".mvn/wrapper/maven-wrapper.properties")) {
    ctx.add("error", "missing_maven_wrapper", "mvnw is there, but .mvn/wrapper/maven-wrapper.properties (which it needs) is not in the upload.", {
      fix: "Commit the .mvn folder (and check .gitignore/.neptignore do not exclude it).",
    });
  }
  if (((await ctx.text(ctx.app("mvnw"))) || "").includes("\r\n")) {
    ctx.add("error", "crlf_line_endings", "mvnw has Windows line endings, so Linux cannot run it (\"bad interpreter\").", {
      file: ctx.app("mvnw"),
      fix: "Convert mvnw to LF line endings (for example `git add --renormalize .` with `mvnw text eol=lf` in .gitattributes).",
    });
  }
}

/** Ruby: `ruby main.rb` needs main.rb. */
async function checkRuby(ctx: Context) {
  const { settings } = ctx;
  const script = settings.runCommand.match(/^(?:bundle exec\s+)?ruby\s+([^\s;&|]+\.rb)(?:\s|$)/)?.[1]?.replace(/^\.\//, "");
  if (!script || ctx.has(script)) return;
  const preferred = ["app.rb", "server.rb", "main.rb", "index.rb", "web.rb"];
  const files = ctx
    .sourceFiles(/\.rb$/)
    .map((p) => ctx.rel(p))
    .filter((p): p is string => !!p && !p.includes("/"))
    .sort((a, b) => ((preferred.indexOf(a) + 1) || 99) - ((preferred.indexOf(b) + 1) || 99));
  let suggestion: string | null = null;
  for (const file of files) {
    if (/TCPServer|WEBrick|Sinatra|Rack::|\brun!|Puma|HTTPServer|\.listen\b/.test((await ctx.text(ctx.app(file))) || "")) {
      suggestion = `ruby ${file}`;
      break;
    }
  }
  suggestion ??= files[0] ? `ruby ${files[0]}` : null;
  ctx.add("error", "missing_entrypoint", `The run command \`${settings.runCommand}\` needs ${script}, which is not in the upload.`, {
    fix: startFix(suggestion, false),
    apply: suggestion ? { runCommand: suggestion } : undefined,
  });
}

/** Go and Rust servers: a loopback address, or a fixed port other than the deployment's. */
async function checkCompiledServer(ctx: Context) {
  const { settings } = ctx;
  const isGo = ctx.framework?.runtime === "go";
  const ports = new Set<number>();
  let loopback: string | null = null;
  for (const path of ctx.sourceFiles(isGo ? /\.go$/ : /\.rs$/)) {
    if (/_test\.go$|(?:^|\/)(?:tests?|examples|benches)\//.test(path)) continue;
    const text = await ctx.text(path);
    if (!text) continue;
    for (const line of text.split("\n")) {
      if (!/ListenAndServe|\.Run\(|\.Start\(|Listen\(|bind\(|\.serve\(/.test(line) || /^\s*\/\//.test(line)) continue;
      const address = line.match(/"(\[?[\w.:-]*?\]?):(\d{2,5})"/) ?? line.match(/\(\s*"([^"]+)"\s*,\s*(\d{2,5})\s*\)/);
      if (!address) continue;
      if (/^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/.test(address[1]!)) loopback ??= path;
      ports.add(Number(address[2]));
    }
  }
  if (loopback) {
    ctx.add("error", "binds_localhost", `${loopback} listens on a loopback address, so the app is unreachable inside a container.`, {
      file: loopback,
      fix: "Listen on all interfaces: 0.0.0.0 (for Go, \":8080\" also works).",
    });
  }
  const [port] = [...ports];
  if (ports.size === 1 && settings.port !== null && port !== settings.port) {
    ctx.add("error", "port_mismatch", `The app listens on port ${port}, but the deployment sends traffic to port ${settings.port}.`, {
      fix: `Deploy with --port ${port} (or set "port": ${port} in nept.json).`,
      apply: { port: port! },
    });
  }
  // Rocket listens on 127.0.0.1 unless its address is configured.
  if (settings.framework === "Rocket" && !ctx.providedEnv.has("ROCKET_ADDRESS")) {
    const toml = ctx.has("Rocket.toml") ? (await ctx.text(ctx.app("Rocket.toml"))) || "" : "";
    let configured = /address\s*=\s*"0\.0\.0\.0"/.test(toml);
    for (const path of ctx.sourceFiles(/\.rs$/)) {
      if (configured) break;
      configured = /address\s*[:=][^;\n]*(?:0\.0\.0\.0|UNSPECIFIED|new\(0,\s*0,\s*0,\s*0\))/.test((await ctx.text(path)) || "");
    }
    if (!configured) {
      ctx.add("error", "binds_localhost", "Rocket listens on 127.0.0.1 unless told otherwise, so the app is unreachable inside a container.", {
        fix: "Deploy with --env ROCKET_ADDRESS=0.0.0.0 (or set address = \"0.0.0.0\" in Rocket.toml).",
        apply: { env: { ROCKET_ADDRESS: "0.0.0.0" } },
      });
    }
  }
}

/** Express/Koa/Fastify/etc.: the server must listen on 0.0.0.0 and on the deployment's port. */
async function checkNodeServer(ctx: Context) {
  const { settings } = ctx;
  if (settings.stackType !== "backend" || ENTRY_FRAMEWORKS_WITH_OWN_SERVER.has(settings.framework || "")) return;
  for (const path of ctx.sourceFiles(JS_EXTENSIONS)) {
    const text = await ctx.text(path);
    if (!text || !text.includes(".listen(")) continue;

    if (/\.listen\([^)]*['"](?:localhost|127\.0\.0\.1)['"]/.test(text)) {
      ctx.add("error", "binds_localhost", `${path} listens on localhost, so the app is unreachable inside a container.`, {
        file: path,
        fix: "Listen on all interfaces: app.listen(port, \"0.0.0.0\") or leave the host out.",
      });
    }
    // Nept does not set PORT: the app must listen on the configured port itself.
    const literal = text.match(/\.listen\(\s*(\d{2,5})\s*[,)]/)?.[1];
    const fallback = text.match(/process\.env\.PORT\s*(?:\|\||\?\?)\s*(\d{2,5})/)?.[1];
    const port = literal ?? fallback;
    if (port && settings.port !== null && Number(port) !== settings.port) {
      ctx.add("error", "port_mismatch", `${path} listens on port ${port}, but the deployment sends traffic to port ${settings.port}.`, {
        file: path,
        fix: `Deploy with --port ${port} (or set "port": ${port} in nept.json).`,
        apply: { port: Number(port) },
      });
    }
  }
}

/** Imports that only work on case-insensitive file systems (macOS, Windows) break the Linux build. */
async function checkImportCase(ctx: Context) {
  const specifier =
    /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"\n?#]+)['"]/g;
  const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".vue", ".svelte", ".css", ".scss"];
  let reported = 0;
  for (const path of ctx.sourceFiles(JS_EXTENSIONS)) {
    const text = await ctx.text(path);
    if (!text) continue;
    for (const match of text.matchAll(specifier)) {
      const base = posix.normalize(posix.join(posix.dirname(path), match[1]!));
      const candidates = [
        ...extensions.map((ext) => base + ext),
        ...extensions.slice(1).map((ext) => `${base}/index${ext}`),
        ...(base.endsWith(".js") ? [base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx")] : []),
      ];
      if (candidates.some((c) => ctx.fileSet.has(c))) continue;
      const actual = candidates.map((c) => ctx.lowerIndex.get(c.toLowerCase())).find(Boolean);
      if (!actual) continue; // unresolved (alias, generated file): not our business
      ctx.add("error", "import_case_mismatch", `${path} imports "${match[1]}", but the file is ${actual}. This builds on macOS but fails on Linux.`, {
        file: path,
        fix: `Change the import to match the file name's letter case exactly (${actual}).`,
      });
      if (++reported >= 10) return;
    }
  }
}

async function collectEnvReferences(ctx: Context) {
  const patterns = [
    /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /process\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g,
    /import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /os\.environ(?:\.get)?\s*[\[(]\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
    /os\.getenv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
    /os\.Getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g,
    /Deno\.env\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  ];
  const names = new Set<string>();
  for (const path of ctx.sourceFiles()) {
    const text = await ctx.text(path);
    if (!text) continue;
    for (const pattern of patterns) for (const m of text.matchAll(pattern)) names.add(m[1]!);
  }
  return [...names].filter((n) => !BUILTIN_ENV.has(n) && !n.startsWith("npm_")).sort();
}

// ─── entry point ────────────────────────────────────────────────────────────

export async function runCheck(input: CheckInput, preloaded?: { selection?: FileSelection; catalog?: Catalog | null }) {
  const { dir, client } = input;
  const selection = preloaded?.selection ?? (await selectFiles(dir));
  const catalog = preloaded?.catalog !== undefined ? preloaded.catalog : await loadCatalog(client);

  const explicit = mergeSettings(input.flags, input.neptJson);
  const rootDir = (explicit.rootDir ?? input.remote?.rootDir ?? ".").replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";

  // Framework: flag > nept.json > existing project > detection
  let frameworkName: string | null = null;
  let frameworkSource: ResolvedSettings["frameworkSource"] = null;
  if (input.flags.framework) [frameworkName, frameworkSource] = [input.flags.framework, "flag"];
  else if (input.neptJson.framework) [frameworkName, frameworkSource] = [input.neptJson.framework, "nept.json"];
  else if (input.remote?.framework) [frameworkName, frameworkSource] = [input.remote.framework, "project"];
  else {
    frameworkName = await detectFramework(dir, rootDir, selection);
    if (frameworkName) frameworkSource = "detected";
  }

  const framework = findFramework(catalog, frameworkName ?? undefined);
  if (framework) frameworkName = framework.name; // canonical spelling
  // The existing project's settings only apply while it uses the same framework.
  // Its runtime version is a fallback: a version the project files ask for wins.
  const { version: remoteVersion, ...remote } =
    input.remote && input.remote.framework === frameworkName ? input.remote : ({} as ProjectSettings);
  const merged = mergeSettings(explicit, remote, {
    buildCommand: framework?.buildCommand,
    runCommand: framework?.runCommand,
    outputDir: framework?.outputDirectory,
    port: framework?.defaultPort,
  });

  const settings: ResolvedSettings = {
    framework: frameworkName,
    frameworkSource,
    stackType: framework?.stackType ?? null,
    buildCommand: merged.buildCommand ?? [],
    runCommand: merged.runCommand ?? "",
    outputDir: merged.outputDir ?? ".",
    rootDir,
    port: merged.port ?? null,
    version: merged.version ?? null,
    versionSource: merged.version ? (input.flags.version ? "flag" : "nept.json") : null,
  };

  const ctx = new Context(dir, selection, settings, framework);
  ctx.providedEnv = new Set(input.providedEnv ?? []);

  if (rootDir !== "." && !selection.files.some((f) => f.path.startsWith(rootDir + "/"))) {
    ctx.add("error", "root_dir_missing", `rootDir "${rootDir}" has no files in the upload.`, {
      fix: "Set rootDir to the folder that contains your app (relative to where you run the command).",
    });
  }

  if (!frameworkName) {
    ctx.add("error", "framework_not_detected", "Could not tell which framework this project uses.", {
      fix: `Pass --framework <name> (see \`nept frameworks\`), or add "framework" to nept.json.`,
    });
  } else if (catalog && !framework) {
    ctx.add("error", "unsupported_framework", `"${frameworkName}" is not a framework Nept can deploy.`, {
      fix: `Use one of: ${catalog.frameworks.filter((f) => f.supported).map((f) => f.name).join(", ")}.`,
    });
  } else if (framework && !framework.supported) {
    // A Node server (Koa, Hapi, ...) runs fine with the generic Node settings of Express.js.
    const asNode = framework.runtime === "node" && ctx.has("package.json");
    ctx.add("error", "unsupported_framework", `"${framework.name}" cannot be deployed from source yet.`, {
      fix: asNode
        ? "Deploy it as a plain Node.js server: --framework Express.js (then run the check again for the start command and port)."
        : "Pick the closest supported framework with --framework and set the build and run commands.",
      apply: asNode ? { framework: "Express.js" } : undefined,
    });
  } else if (!catalog) {
    ctx.add("info", "catalog_unavailable", "Could not reach Nept to load the framework list; framework-specific checks were skipped.");
  }

  checkUploadContents(ctx);
  await checkSecrets(ctx);

  let pkg: any = null;
  let pkgError: string | null = null;
  if (ctx.has("package.json")) {
    try {
      pkg = JSON.parse((await ctx.text(ctx.app("package.json"))) || "");
    } catch (error: any) {
      pkgError = error.message;
    }
  }

  if (framework) {
    if (framework.name !== "html-css-js") checkDockerfile(ctx);

    if (framework.name === "html-css-js") {
      const index = posix.join(settings.outputDir === "." ? "" : settings.outputDir, "index.html");
      if (!ctx.has(index)) {
        ctx.add("error", "missing_index_html", `A static site needs ${ctx.app(index)}.`, {
          fix: "Add an index.html, or pick the framework that builds your site.",
        });
      }
    } else if (framework.runtime === "node" || framework.runtime === "bun") {
      await checkNode(ctx, pkg, pkgError);
      await checkNodeServer(ctx);
      await checkImportCase(ctx);
    } else if (framework.runtime === "python") {
      await checkPython(ctx);
    } else if (framework.runtime === "go" || framework.runtime === "rust") {
      if (framework.runtime === "go" && !ctx.has("go.mod")) {
        ctx.add("error", "missing_go_mod", "Go projects need a go.mod in the project root.", { fix: "Run `go mod init <module>`." });
      }
      await checkCompiledServer(ctx);
    } else if (framework.runtime === "java") {
      await checkJava(ctx);
    } else if (framework.runtime === "ruby") {
      await checkRuby(ctx);
    }

    // Runtime version: an explicit version must exist; otherwise pin the one the project asks for.
    if (settings.version) {
      if (!framework.versions.includes(settings.version)) {
        ctx.add("error", "unsupported_version", `${framework.name} version "${settings.version}" is not available.`, {
          fix: `Use one of: ${framework.versions.slice(0, 12).join(", ")}.`,
        });
      }
    } else {
      const detected = await detectRuntimeVersion(ctx, framework, pkg);
      if (detected && framework.versions.includes(detected.version)) {
        settings.version = detected.version;
        settings.versionSource = detected.source;
      } else if (detected) {
        ctx.add("warning", "unsupported_version", `${detected.source} asks for ${detected.raw}, which Nept does not offer; the newest version will be tried first.`, {
          fix: `Pin a supported version with --runtime-version (one of: ${framework.versions.slice(0, 8).join(", ")}).`,
        });
      }
      if (!settings.version && remoteVersion && framework.versions.includes(remoteVersion)) {
        settings.version = remoteVersion;
        settings.versionSource = "project";
      }
    }
  }

  const referenced = await collectEnvReferences(ctx);
  const provided = [...new Set(input.providedEnv ?? [])].sort();
  const notProvided = referenced.filter((n) => !provided.includes(n));
  if (notProvided.length > 0) {
    ctx.add("info", "env_not_provided", `The code reads ${notProvided.length} environment variable(s) that are not being set: ${notProvided.slice(0, 15).join(", ")}${notProvided.length > 15 ? ", …" : ""}.`, {
      fix: "Set the ones the app needs with --env KEY=value or --env-file .env. Frontend variables (VITE_*, NEXT_PUBLIC_*) are baked in at build time.",
    });
  }

  const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
  ctx.issues.sort((a, b) => order[a.severity] - order[b.severity]);

  const report: CheckReport = {
    ok: !ctx.issues.some((i) => i.severity === "error"),
    directory: dir,
    settings,
    upload: {
      files: selection.files.length,
      bytes: selection.totalBytes,
      envFilesSkipped: selection.envFiles,
      symlinksSkipped: selection.symlinks,
      ignored: selection.ignoredCount,
    },
    envVars: { referenced, provided, notProvided },
    issues: ctx.issues,
    catalog: catalog?.source ?? "unavailable",
  };
  return { report, selection, catalog, framework };
}
