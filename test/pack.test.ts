import { afterAll, expect, test } from "bun:test";
import { unzipSync } from "fflate";
import { chmod, symlink } from "node:fs/promises";
import { join } from "node:path";
import { createArchive, selectFiles } from "../src/pack.ts";
import { cleanupTemps, tempProject } from "./helpers.ts";

afterAll(cleanupTemps);

test("selectFiles skips dependencies, VCS, secrets and ignored files", async () => {
  const dir = await tempProject(null, {
    "index.js": "console.log(1)",
    "src/app.js": "export {}",
    "node_modules/x/index.js": "x",
    ".git/HEAD": "ref",
    ".env": "SECRET=1",
    ".env.production": "SECRET=2",
    ".env.example": "SECRET=",
    "debug.log": "noise",
    ".gitignore": "*.log\nbuild/\n",
    "build/out.js": "built",
    "pkg/.gitignore": "generated.js",
    "pkg/generated.js": "gen",
    "pkg/keep.js": "keep",
    ".neptignore": "fixtures/\n!debug.log\n",
    "fixtures/big.json": "{}",
  });
  await symlink(join(dir, "index.js"), join(dir, "link.js"));

  const selection = await selectFiles(dir);
  const paths = selection.files.map((f) => f.path).sort();
  expect(paths).toEqual([".env.example", ".gitignore", ".neptignore", "debug.log", "index.js", "pkg/.gitignore", "pkg/keep.js", "src/app.js"]);
  expect(selection.envFiles.sort()).toEqual([".env", ".env.production"]);
  expect(selection.symlinks).toEqual(["link.js"]);
});

test("createArchive is deterministic and keeps file modes", async () => {
  const dir = await tempProject(null, { "run.sh": "#!/bin/sh\necho hi\n", "a/b.txt": "b" });
  await chmod(join(dir, "run.sh"), 0o755);
  const { files } = await selectFiles(dir);

  const first = await createArchive(dir, files);
  await Bun.sleep(5);
  const second = await createArchive(dir, files);
  expect(first.sha256).toBe(second.sha256);
  expect(first.size).toBe(first.zip.byteLength);

  const entries = unzipSync(first.zip);
  expect(Object.keys(entries).sort()).toEqual(["a/b.txt", "run.sh"]);
  expect(new TextDecoder().decode(entries["a/b.txt"])).toBe("b");
  expect(files.find((f) => f.path === "run.sh")?.mode).toBe(0o755);
});
