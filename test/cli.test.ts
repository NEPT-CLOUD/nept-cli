import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveApiUrl } from "../src/config.ts";
import { cleanupTemps, FIXTURES, tempProject } from "./helpers.ts";

/**
 * Runs the real CLI against a small fake API (Bun.serve), so commands,
 * flags, exit codes and --json output are tested without a Nept server.
 */

const INDEX = join(import.meta.dir, "..", "index.ts");
let server: ReturnType<typeof Bun.serve>;
let configDir: string;
// An empty bunfig, so the project's bunfig preload never runs. Not os.devNull:
// on Windows that is \\.\nul, which Bun cannot open as a config file.
let emptyBunfig: string;
const TOKEN = "nept_" + "a".repeat(64);
const revoked = new Set<string>();
const received: any[] = [];

beforeAll(async () => {
  const catalog = await Bun.file(join(FIXTURES, "catalog.json")).json();
  configDir = await mkdtemp(join(tmpdir(), "nept-config-"));
  emptyBunfig = join(configDir, "empty-bunfig.toml");
  await Bun.write(emptyBunfig, "");
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      const authed = auth === `Bearer ${TOKEN}` && !revoked.has(TOKEN);
      const error = (status: number, code: string, message: string) => Response.json({ error: { code, message, status } }, { status });
      if (url.pathname === "/api/v1/frameworks") return Response.json(catalog);
      if (!authed) return error(401, "unauthorized", "Missing or invalid token. Run `nept login`.");
      if (url.pathname === "/api/v1/user") {
        return Response.json({ user: { id: "u1", email: "dev@example.test", name: "Dev" }, token: { id: "t1", name: "test", source: "cli", expiresAt: null } });
      }
      if (url.pathname === "/api/v1/tokens/current" && req.method === "DELETE") {
        revoked.add(TOKEN);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/v1/feedback" && req.method === "POST") {
        return req.json().then((body) => {
          received.push(body);
          return Response.json({ feedback: { id: "f1" } }, { status: 201 });
        });
      }
      if (url.pathname.startsWith("/api/v1/projects/")) return error(404, "not_found", "Project not found.");
      return error(404, "not_found", "No such route.");
    },
  });
});

afterAll(async () => {
  server?.stop(true);
  await rm(configDir, { recursive: true, force: true });
  await cleanupTemps();
});

async function nept(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", "--no-env-file", `--config=${emptyBunfig}`, INDEX, ...args], {
    env: { ...process.env, NEPT_API_URL: `http://localhost:${server.port}`, NEPT_CONFIG_DIR: configDir, NO_COLOR: "1", NEPT_TOKEN: "", NEPT_API_KEY: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

describe("nept CLI", () => {
  test("--help and --version", async () => {
    const help = await nept(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("deploy");
    expect((await nept(["--version"])).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("check --json: stdout is one JSON report, exit code follows the result", async () => {
    const good = await nept(["check", join(FIXTURES, "express-ok"), "--json"]);
    expect(good.code).toBe(0);
    const report = JSON.parse(good.stdout);
    expect(report.ok).toBe(true);
    expect(report.settings.framework).toBe("Express.js");

    const bad = await nept(["check", join(FIXTURES, "express-broken"), "--json"]);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.stdout).issues.some((i: any) => i.code === "binds_localhost")).toBe(true);
  });

  test("check --strict fails on warnings", async () => {
    const dir = await tempProject("static-site", { ".env": "A=1" });
    expect((await nept(["check", dir])).code).toBe(0);
    expect((await nept(["check", dir, "--strict"])).code).toBe(1);
  });

  test("errors are JSON with a stable code in --json mode", async () => {
    const result = await nept(["whoami", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ type: "error", error: { code: "unauthorized" } });
    expect((await nept(["check", "/definitely/not/here", "--json"])).code).toBe(2);
  });

  // An agent passing a wrong flag must still get JSON on stdout and exit 2, for commands and subcommands alike.
  test("usage errors are JSON with code usage_error and exit 2 in --json mode", async () => {
    for (const args of [["deploy", "--bogus", "--json"], ["inspect", "--json"], ["frobnicate", "--json"]]) {
      const result = await nept(args);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ type: "error", error: { code: "usage_error" } });
    }
    const plain = await nept(["deploy", "--bogus"]);
    expect(plain.code).toBe(2);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toContain("unknown option '--bogus'");
  });

  test("feedback sends the message without secrets", async () => {
    const env = { NEPT_TOKEN: TOKEN };
    const sent = await nept(["feedback", "the", "docs skip ports; ran API_KEY=abc123", "--category", "docs", "--rating", "3", "--agent", "tester", "--json"], env);
    expect(sent.code).toBe(0);
    expect(JSON.parse(sent.stdout)).toEqual({ ok: true, feedback: { id: "f1" } });
    expect(received.at(-1)).toEqual({ message: "the docs skip ports; ran API_KEY=[redacted]", category: "docs", rating: 3, agent: "tester" });

    for (const args of [["--rating", "9"], ["--category", "nope"]]) {
      const bad = await nept(["feedback", "x", ...args, "--json"], env);
      expect(bad.code).toBe(2);
      expect(JSON.parse(bad.stdout).error.code).toBe("invalid_argument");
    }
    expect(JSON.parse((await nept(["feedback", "x", "--json"])).stdout).error.code).toBe("unauthorized");
  });

  test("login --token saves a private login; logout revokes it", async () => {
    const login = await nept(["login", "--token", TOKEN, "--json"]);
    expect(login.code).toBe(0);
    expect(JSON.parse(login.stdout).user.email).toBe("dev@example.test");

    const file = join(configDir, "auth.json");
    // Windows has no Unix permission bits; the file is private through its folder's ACL.
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await nept(["whoami"])).stdout.trim()).toBe("dev@example.test");

    const logout = await nept(["logout", "--json"]);
    expect(JSON.parse(logout.stdout)).toMatchObject({ ok: true, loggedOut: true, revoked: true });
    expect((await nept(["whoami", "--json"])).code).toBe(1);
  });

  test("plain http is refused except for localhost", () => {
    expect(() => resolveApiUrl({ apiUrl: "http://example.com" })).toThrow(/https/);
    expect(resolveApiUrl({ apiUrl: "http://localhost:8000/" })).toBe("http://localhost:8000");
    // NODE_ENV=development: the local engine; otherwise production (unless NEPT_API_URL says otherwise)
    const env = process.env as Record<string, string | undefined>; // bun-types marks NODE_ENV read-only
    const saved = { api: process.env.NEPT_API_URL, node: env.NODE_ENV };
    delete process.env.NEPT_API_URL;
    try {
      env.NODE_ENV = "development";
      expect(resolveApiUrl({})).toBe("http://localhost:8000");
      env.NODE_ENV = "production";
      expect(resolveApiUrl({})).toBe("https://server.nept.cloud");
      delete env.NODE_ENV;
      expect(resolveApiUrl({})).toBe("https://server.nept.cloud");
    } finally {
      if (saved.api !== undefined) process.env.NEPT_API_URL = saved.api;
      if (saved.node !== undefined) env.NODE_ENV = saved.node;
      else delete env.NODE_ENV;
    }
    expect(resolveApiUrl({ apiUrl: "https://api.example.com" })).toBe("https://api.example.com");
  });
});
