import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTestCatalog, tempProject, cleanupTemps } from "./helpers.ts";

/** Runs the real CLI against a fake engine and records what it sends. */
type Call = { method: string; path: string; body: any };
let calls: Call[] = [];
let features: object | undefined;
const { frameworks } = await loadTestCatalog();
const connection = { host: "db", port: 5432, database: "d", username: "u", password: "p", connectionString: "postgresql://u:p@db:5432/d", externalConnectionString: null };
const database = { id: "db1", name: "shop", type: "postgresql", projectId: null };

const engine: Bun.Server<undefined> = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname.replace("/api/v1", "");
    const text = await req.text();
    calls.push({ method: req.method, path, body: text && req.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null });
    if (path === "/frameworks") return Response.json({ frameworks, features });
    if (path === "/uploads") return Response.json({ upload: { id: "up1" }, target: { url: `${engine.url}api/v1/uploads/up1/content`, method: "PUT", direct: false, requiresAuth: true } });
    if (path.startsWith("/uploads/")) return Response.json({});
    if (path === "/deployments") {
      return Response.json({ deployment: { id: "d1", projectId: "p1", status: "succeeded", url: "http://app.localhost", instant: "live" }, project: { id: "p1", name: "app", framework: "Express.js" }, database });
    }
    if (path.startsWith("/databases")) return Response.json(req.method === "GET" && path === "/databases" ? { databases: [database] } : { database, connection, stats: null });
    return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
  },
});
const config = await mkdtemp(join(tmpdir(), "nept-db-test-"));
// A real empty file: /dev/null does not exist on Windows.
const emptyBunfig = join(config, "bunfig.toml");
await writeFile(emptyBunfig, "");
beforeEach(() => {
  calls = [];
  features = { databases: true, inlineArchiveBytes: 5_000_000 };
});
afterAll(async () => {
  engine.stop(true);
  await cleanupTemps();
  await rm(config, { recursive: true, force: true });
});

async function nept(...args: string[]) {
  const proc = Bun.spawn(["bun", "--no-env-file", `--config=${emptyBunfig}`, join(import.meta.dir, "../index.ts"), ...args, "--json"], {
    env: { ...process.env, NEPT_API_URL: `http://localhost:${engine.port}`, NEPT_TOKEN: "nept_test", NEPT_CONFIG_DIR: config, NEPT_NO_UPDATE: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  return { code: await proc.exited, stdout };
}

const app = () =>
  tempProject(null, {
    "package.json": JSON.stringify({ name: "app", scripts: { start: "node index.js" }, dependencies: { express: "^5.0.0" } }),
    "index.js": `require("express")().listen(3000, "0.0.0.0"); process.env.DATABASE_URL;`,
  });

test("deploy --db sends the code and the database wish in one request and does not wait for a build", async () => {
  const { code, stdout } = await nept("deploy", await app(), "--db");
  expect(code).toBe(0);
  expect(calls.filter((c) => c.method !== "GET").map((c) => c.path)).toEqual(["/deployments"]);
  const body = calls.at(-1)!.body;
  expect(body.database).toBe(true);
  expect(Buffer.from(body.archive, "base64").subarray(0, 2).toString()).toBe("PK");
  const result = stdout.trim().split("\n").map((l) => JSON.parse(l)).at(-1);
  expect(result).toMatchObject({ type: "result", ok: true, done: true, database: { name: "shop" }, deployment: { instant: "live" } });
});

test("an engine without the new features gets the three-step upload, and --db is refused before uploading", async () => {
  features = undefined;
  expect((await nept("deploy", await app())).code).toBe(0);
  expect(calls.filter((c) => c.method !== "GET").map((c) => c.path)).toEqual(["/uploads", "/uploads/up1/content", "/uploads/up1/complete", "/deployments"]);
  expect(calls.at(-1)!.body).toMatchObject({ uploadId: "up1" });
  calls = [];
  const refused = await nept("deploy", await app(), "--db");
  expect(refused.code).toBe(1);
  expect(refused.stdout).toContain("databases_unavailable");
  expect(calls.every((c) => c.method === "GET")).toBe(true);
});

test("db commands", async () => {
  expect(JSON.parse((await nept("db", "create", "shop")).stdout)).toMatchObject({ ok: true, connection: { connectionString: connection.connectionString } });
  expect(JSON.parse((await nept("db", "ls")).stdout).databases).toHaveLength(1);
  expect((await nept("db", "show", "shop")).code).toBe(0);
  expect((await nept("db", "reset-password", "shop")).code).toBe(0);
  calls = [];
  const unconfirmed = await nept("db", "rm", "shop");
  expect(unconfirmed.code).toBe(2);
  expect(unconfirmed.stdout).toContain("confirmation_required");
  expect(calls).toHaveLength(0);
  expect((await nept("db", "rm", "shop", "--yes")).code).toBe(0);
  expect(calls).toMatchObject([{ method: "DELETE", path: "/databases/shop" }]);
});
