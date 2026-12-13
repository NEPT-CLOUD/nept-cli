import { afterAll, expect, test } from "bun:test";
import type { Client } from "../src/api.ts";
import { sendArchive } from "../src/commands/deploy.ts";

const seen: { method: string; path: string; auth: string | null; bytes: number }[] = [];
const engine = Bun.serve({
  port: 0,
  async fetch(req) {
    seen.push({
      method: req.method,
      path: new URL(req.url).pathname,
      auth: req.headers.get("authorization"),
      bytes: (await req.arrayBuffer()).byteLength,
    });
    return Response.json({ uploaded: true });
  },
});
afterAll(() => engine.stop(true));

const client = { apiUrl: `http://localhost:${engine.port}`, token: "tok", requireToken: () => "tok" } as unknown as Client;

test("an upload through the engine goes to the engine the CLI is using, not the host the engine names", async () => {
  seen.length = 0;
  await sendArchive(
    client,
    {
      // ENGINE_URL defaults to production, which a local engine does not mean.
      url: "https://server.nept.cloud/api/v1/uploads/abc/content",
      method: "PUT",
      headers: { "content-type": "application/zip", "content-length": "3" },
      direct: false,
      requiresAuth: true,
    },
    new Uint8Array([1, 2, 3]),
  );
  expect(seen).toEqual([{ method: "PUT", path: "/api/v1/uploads/abc/content", auth: "Bearer tok", bytes: 3 }]);
});
