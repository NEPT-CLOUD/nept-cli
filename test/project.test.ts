import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  mergeSettings,
  parseEnvPairs,
  readEnvFile,
  readLink,
  readNeptJson,
  slugifyProjectName,
  writeLink,
} from "../src/project.ts";
import { cleanupTemps, tempProject } from "./helpers.ts";

afterAll(cleanupTemps);

describe("slugifyProjectName", () => {
  test.each([
    ["My Cool_App!", "my-cool-app"],
    ["--hello--world--", "hello-world"],
    ["UPPER", "upper"],
    ["a".repeat(80), "a".repeat(50)],
    ["ünïcode café", "n-code-caf"],
  ])("%p -> %p", (input, expected) => {
    expect(slugifyProjectName(input)).toBe(expected);
  });
});

describe("env parsing", () => {
  test("parseEnvPairs keeps everything after the first =", () => {
    expect(parseEnvPairs(["A=1", "URL=postgres://u:p@h/db?x=1"])).toEqual({ A: "1", URL: "postgres://u:p@h/db?x=1" });
  });

  test("parseEnvPairs rejects a pair without a key", () => {
    expect(() => parseEnvPairs(["=oops"])).toThrow(/KEY=VALUE/);
    expect(() => parseEnvPairs(["NOVALUE"])).toThrow(/KEY=VALUE/);
  });

  test("readEnvFile handles comments, export, quotes and inline comments", async () => {
    const dir = await tempProject(null, {
      ".env": ['# comment', "export A=1", 'B="two words"', "C='single'", "D=plain # trailing comment", "", "not a pair"].join("\n"),
    });
    expect(await readEnvFile(join(dir, ".env"))).toEqual({ A: "1", B: "two words", C: "single", D: "plain" });
  });
});

describe("settings", () => {
  test("mergeSettings: the first defined value wins", () => {
    const merged = mergeSettings({ port: 8080 }, { port: 3000, runCommand: "node a.js" }, { runCommand: "node b.js", outputDir: "dist" });
    expect(merged).toEqual({ port: 8080, runCommand: "node a.js", outputDir: "dist" });
  });

  test("readNeptJson validates types and accepts a single build command", async () => {
    const ok = await tempProject(null, { "nept.json": JSON.stringify({ framework: "Vite", buildCommand: "npm run build", port: 5173 }) });
    expect(await readNeptJson(ok)).toMatchObject({ framework: "Vite", buildCommand: ["npm run build"], port: 5173 });

    const bad = await tempProject(null, { "nept.json": JSON.stringify({ port: "3000" }) });
    expect(readNeptJson(bad)).rejects.toThrow(/port/);
  });

  test("writeLink saves the link and git-ignores .nept", async () => {
    const dir = await tempProject(null, { ".gitignore": "node_modules" });
    await writeLink(dir, { projectId: "p1", name: "demo" });
    expect(await readLink(dir)).toEqual({ projectId: "p1", name: "demo" });
    expect(await Bun.file(join(dir, ".gitignore")).text()).toBe("node_modules\n.nept\n");
    await writeLink(dir, { projectId: "p1", name: "demo" });
    expect(await Bun.file(join(dir, ".gitignore")).text()).toBe("node_modules\n.nept\n"); // not added twice
  });
});
