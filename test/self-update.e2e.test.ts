/**
 * Real self-update: compiles nept 0.0.1 and 0.0.2 for this machine, serves 0.0.2
 * from a fake releases page, and checks that the 0.0.1 binary replaces itself:
 * with `nept update`, and on its own in the background.
 *
 * Compiling takes a while, so this runs only with NEPT_SELF_UPDATE_E2E=1 (CI sets it on every OS).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import { zipSync } from "fflate";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetName } from "../src/update.ts";

const windows = process.platform === "win32";
const exe = windows ? "nept.exe" : "nept";
const root = join(import.meta.dir, "..");
const platform = `${{ darwin: "darwin", linux: "linux", win32: "windows" }[process.platform as string]}_${process.arch === "arm64" ? "arm64" : "x64"}`;

describe.skipIf(!process.env.NEPT_SELF_UPDATE_E2E)("self-update of a compiled nept", () => {
  let dir: string;
  let server: ReturnType<typeof Bun.serve>;
  const builds: Record<string, string> = {};

  async function compile(version: string) {
    const out = join(dir, "build", version, exe);
    await $`bun build ./index.ts --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
      --define ${`NEPT_VERSION=${JSON.stringify(version)}`} --define ${`NEPT_PLATFORM=${JSON.stringify(platform)}`} --outfile ${out}`
      .cwd(root)
      .quiet();
    builds[version] = out;
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nept-self-update-"));
    await compile("0.0.1");
    await compile("0.0.2");

    // Package 0.0.2 exactly like scripts/build.ts does.
    const folder = `nept_0.0.2_${platform}`;
    const name = assetName("0.0.2", platform);
    const pack = join(dir, "pack");
    await mkdir(join(pack, folder), { recursive: true });
    await copyFile(builds["0.0.2"]!, join(pack, folder, exe));
    if (windows) {
      await Bun.write(join(pack, name), zipSync({ [folder]: { [exe]: new Uint8Array(await Bun.file(join(pack, folder, exe)).arrayBuffer()) } }));
    } else {
      await $`tar -czf ${name} ${folder}`.cwd(pack).quiet();
    }
    const archive = new Uint8Array(await Bun.file(join(pack, name)).arrayBuffer());
    const sum = new Bun.CryptoHasher("sha256").update(archive).digest("hex");

    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/releases/latest") return new Response(null, { status: 302, headers: { location: "/releases/tag/v0.0.2" } });
        if (path === `/releases/download/v0.0.2/${name}`) return new Response(archive);
        if (path === "/releases/download/v0.0.2/checksums.txt") return new Response(`${sum}  ${name}\n`);
        return new Response("not found", { status: 404 });
      },
    });
  }, 300_000);

  afterAll(async () => {
    server?.stop(true);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  /** A fresh install of nept 0.0.1 with its own config folder. */
  async function install(label: string) {
    const bin = join(dir, label, exe);
    await mkdir(join(dir, label), { recursive: true });
    await copyFile(builds["0.0.1"]!, bin);
    const env: Record<string, string | undefined> = { ...process.env, NEPT_UPDATE_URL: `http://localhost:${server.port}/releases`, NEPT_CONFIG_DIR: join(dir, label, "config"), NO_COLOR: "1" };
    delete env.NEPT_NO_UPDATE;
    const run = async (...args: string[]) => {
      const quiet = args[0] === "--no-auto-update";
      if (quiet) args = args.slice(1);
      const proc = Bun.spawn([bin, ...args], { env: quiet ? { ...env, NEPT_NO_UPDATE: "1" } : env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, stdout: stdout.trim(), stderr };
    };
    return { bin, run };
  }

  test("nept update installs the newest release", async () => {
    const { run } = await install("foreground");
    // No background update here, so this test is about `nept update` alone.
    expect((await run("--no-auto-update", "--version")).stdout).toBe("0.0.1");
    const check = await run("update", "--check", "--json");
    expect(check.code).toBe(0);
    expect(JSON.parse(check.stdout)).toMatchObject({ current: "0.0.1", latest: "0.0.2", updated: false, updateAvailable: true });

    const update = await run("update", "--json");
    expect(JSON.parse(update.stdout)).toMatchObject({ current: "0.0.1", latest: "0.0.2", updated: true });
    expect(update.code).toBe(0);
    expect((await run("--version")).stdout).toBe("0.0.2");
  }, 120_000);

  test("nept update waits for a background update instead of racing it", async () => {
    const { run } = await install("race");
    await run("--version"); // starts a background update
    const update = await run("update", "--json");
    expect(JSON.parse(update.stdout)).toMatchObject({ latest: "0.0.2" });
    expect(update.code).toBe(0);
    expect((await run("--version")).stdout).toBe("0.0.2");
  }, 120_000);

  test("a release binary updates itself in the background, and says so once", async () => {
    const { run } = await install("background");
    // This run starts the background check; the command itself does not wait for it.
    const first = await run("--version");
    expect(first.stdout).toBe("0.0.1");

    let version = "0.0.1";
    for (let i = 0; i < 120 && version !== "0.0.2"; i++) {
      await Bun.sleep(500);
      version = (await Bun.file(join(dir, "background", "config", "update.json")).json().catch(() => ({}))).updatedTo ?? "0.0.1";
    }
    expect(version).toBe("0.0.2");

    const after = await run("--version");
    expect(after.stdout).toBe("0.0.2");
    expect(after.stderr).toContain("nept updated itself from 0.0.1 to 0.0.2");
    expect((await run("--version")).stderr).not.toContain("updated itself");
  }, 120_000);
});
