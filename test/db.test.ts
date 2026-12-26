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
let backup: Record<string, unknown>;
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
    if (path.endsWith("/download")) return new Response("PGDMP data");
    if (path.endsWith("/backups") && req.method === "GET") {
      // Finished by the first poll.
      return Response.json({ backups: [{ ...backup, status: backup.error && !backup.sizeBytes ? "failed" : "ready" }], limit: 10 });
    }
    if (path.includes("/backups")) return Response.json({ backup });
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
  backup = { id: "b1", name: "v1", status: "running", sizeBytes: 11, error: null, createdAt: "2026-12-26T00:00:00Z", finishedAt: null, restoredAt: null };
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

test("db backup waits for the result and reports a failure", async () => {
  const made = await nept("db", "backup", "shop", "--label", "v1");
  expect(made.code).toBe(0);
  expect(JSON.parse(made.stdout)).toMatchObject({ ok: true, backup: { id: "b1", status: "ready" } });
  expect(calls[0]).toMatchObject({ method: "POST", path: "/databases/shop/backups", body: { name: "v1" } });
  expect(JSON.parse((await nept("db", "backups", "shop")).stdout).backups).toHaveLength(1);
  backup = { ...backup, sizeBytes: null, error: "PostgreSQL said: no" };
  const failed = await nept("db", "backup", "shop");
  expect(failed.code).toBe(1);
  expect(JSON.parse(failed.stdout).error).toMatchObject({ code: "backup_failed", message: "PostgreSQL said: no" });
});

test("db restore and rm-backup need --yes, and a failed restore is an error", async () => {
  for (const command of ["restore", "rm-backup"]) {
    calls = [];
    const refused = await nept("db", command, "shop", "b1");
    expect(refused.code).toBe(2);
    expect(refused.stdout).toContain("confirmation_required");
    expect(calls).toHaveLength(0);
    expect((await nept("db", command, "shop", "b1", "--yes")).code).toBe(0);
  }
  backup = { ...backup, error: "The restore failed and your data was not changed." };
  const failed = await nept("db", "restore", "shop", "b1", "--yes");
  expect(failed.code).toBe(1);
  expect(failed.stdout).toContain("restore_failed");
});

test("db download saves the file and never overwrites one", async () => {
  const file = join(config, "shop.dump");
  const saved = await nept("db", "download", "shop", "b1", "-o", file);
  expect(JSON.parse(saved.stdout)).toEqual({ ok: true, file, bytes: 10 });
  expect(await Bun.file(file).text()).toBe("PGDMP data");
  const again = await nept("db", "download", "shop", "b1", "-o", file);
  expect(again.code).toBe(1);
  expect(again.stdout).toContain("file_exists");
});
