import { expect, test } from "bun:test";
import { followLogs } from "../src/commands/shared.ts";

async function attemptsFor(lines: [level: string, message: string][]) {
  const logs = lines.map(([level, message], i) => ({ timestamp: new Date(1e12 + i * 10).toISOString(), level, message, status: null }));
  const ctx = { client: { request: async () => ({ logs, status: "failed", done: true }) }, out: { json: true, event() {} } };
  const attempts: { version: string | null; errors: string[] }[] = [];
  await followLogs(ctx as never, "d1", { attempts });
  return attempts;
}

test("one failed build counts as one attempt", async () => {
  expect(await attemptsFor([["info", "Build initialization..."], ["info", "Using version 26 for build"], ["error", "src/main.jsx:2:67 Expected `,`"]]))
    .toEqual([{ version: "26", errors: ["src/main.jsx:2:67 Expected `,`"] }]);
});

test("every runtime version tried is an attempt, and errors before the first build are kept", async () => {
  expect((await attemptsFor([["info", "Using version 26 for build"], ["error", "a"], ["info", "Using version 22 for build"], ["error", "b"]])).map((a) => a.version)).toEqual(["26", "22"]);
  expect(await attemptsFor([["info", "Build initialization..."], ["error", "no storage"]])).toEqual([{ version: null, errors: ["no storage"] }]);
});
