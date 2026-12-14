import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import { zipSync } from "fflate";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assetName,
  compareVersions,
  extractBinary,
  latestVersion,
  updateNow,
  verifyChecksum,
} from "../src/update.ts";

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

describe("versions", () => {
  test.each([
    ["0.0.2", "0.0.1", 1],
    ["0.0.1", "0.0.1", 0],
    ["0.1.0", "0.0.9", 1],
    ["1.0.0", "0.99.99", 1],
    ["0.0.10", "0.0.9", 1],
    ["v0.0.2", "0.0.1", 1],
    ["1.0.0", "1.0.0-rc.1", 1],
    ["1.0.0-rc.1", "1.0.0-rc.2", -1],
    ["0.0.1", "847f683", 1], // a dev build from `git describe` is older than any release
  ])("%s vs %s", (a, b, sign) => {
    expect(Math.sign(compareVersions(a, b))).toBe(sign);
  });

  test("asset names match scripts/build.ts", () => {
    expect(assetName("0.0.1", "linux_x64")).toBe("nept_0.0.1_linux_x64.tar.gz");
    expect(assetName("0.0.1", "linux_arm64-musl")).toBe("nept_0.0.1_linux_arm64-musl.tar.gz");
    expect(assetName("0.0.1", "windows_arm64")).toBe("nept_0.0.1_windows_arm64.zip");
  });
});

describe("archives", () => {
  test("verifyChecksum accepts the listed hash and refuses anything else", () => {
    const bytes = new TextEncoder().encode("binary");
    const sums = `${"0".repeat(64)}  other.tar.gz\n${sha256(bytes)}  nept_0.0.2_linux_x64.tar.gz\n`;
    expect(() => verifyChecksum(bytes, sums, "nept_0.0.2_linux_x64.tar.gz")).not.toThrow();
    expect(() => verifyChecksum(new TextEncoder().encode("tampered"), sums, "nept_0.0.2_linux_x64.tar.gz")).toThrow(/mismatch/);
    expect(() => verifyChecksum(bytes, sums, "nept_0.0.2_darwin_x64.tar.gz")).toThrow(/no entry/);
  });

  test("extractBinary reads nept.exe out of a Windows zip", () => {
    const exe = new TextEncoder().encode("MZ fake exe");
    const zip = zipSync({ "nept_0.0.2_windows_x64": { "nept.exe": exe, "README.md": new Uint8Array([1]) } });
    expect(extractBinary(zip, "0.0.2", "windows_x64")).toEqual(exe);
  });
});

/** A fake GitHub releases page: /latest redirects to /tag/v<latest>, /download/v<x>/<file> serves files. */
function releaseServer(latest: string | null, files: Record<string, Uint8Array | string>) {
  return Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/releases/latest") {
        // What GitHub does before the first release.
        if (!latest) return new Response(null, { status: 302, headers: { location: "/releases" } });
        return new Response(null, { status: 302, headers: { location: `/releases/tag/v${latest}` } });
      }
      const file = files[path.replace(/^\/releases\/download\//, "")];
      return file === undefined ? new Response("not found", { status: 404 }) : new Response(file);
    },
  });
}

// The flow needs a runnable fake binary: a shell script is not a Windows .exe.
describe.skipIf(process.platform === "win32")("updateNow", () => {
  let dir: string;
  let archive: Uint8Array;
  const platform = "linux_x64";
  const name = assetName("0.0.2", platform);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nept-update-"));
    // Packed the way scripts/build.ts packs a release (tar -czf of the folder).
    const folder = join(dir, "pack", "nept_0.0.2_linux_x64");
    await mkdir(folder, { recursive: true });
    await Bun.write(join(folder, "nept"), "#!/bin/sh\necho 0.0.2\n");
    await chmod(join(folder, "nept"), 0o755);
    await $`tar -czf ${name} nept_0.0.2_linux_x64`.cwd(join(dir, "pack")).quiet();
    archive = new Uint8Array(await Bun.file(join(dir, "pack", name)).arrayBuffer());
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  async function installedOld() {
    const target = join(dir, `nept-${crypto.randomUUID()}`);
    await Bun.write(target, "#!/bin/sh\necho 0.0.1\n");
    await chmod(target, 0o755);
    return target;
  }

  test("installs a newer, verified release over the current binary", async () => {
    const server = releaseServer("0.0.2", { [`v0.0.2/${name}`]: archive, "v0.0.2/checksums.txt": `${sha256(archive)}  ${name}\n` });
    try {
      const target = await installedOld();
      const base = `http://localhost:${server.port}/releases`;
      expect(await latestVersion(base)).toBe("0.0.2");

      const checked = await updateNow({ base, platform, current: "0.0.1", target, checkOnly: true });
      expect(checked).toMatchObject({ latest: "0.0.2", updated: false });
      expect(await readFile(target, "utf8")).toContain("0.0.1");

      const result = await updateNow({ base, platform, current: "0.0.1", target });
      expect(result).toMatchObject({ current: "0.0.1", latest: "0.0.2", updated: true, path: target });
      expect((await $`${target}`.text()).trim()).toBe("0.0.2");

      // Already newest: nothing to do.
      expect(await updateNow({ base, platform, current: "0.0.2", target })).toMatchObject({ updated: false });
    } finally {
      server.stop(true);
    }
  });

  test("a checksum mismatch leaves the current binary alone", async () => {
    const server = releaseServer("0.0.2", { [`v0.0.2/${name}`]: archive, "v0.0.2/checksums.txt": `${"0".repeat(64)}  ${name}\n` });
    try {
      const target = await installedOld();
      const base = `http://localhost:${server.port}/releases`;
      await expect(updateNow({ base, platform, current: "0.0.1", target })).rejects.toThrow(/Checksum mismatch/);
      expect((await $`${target}`.text()).trim()).toBe("0.0.1");
    } finally {
      server.stop(true);
    }
  });

  test("a binary that does not report the expected version is not installed", async () => {
    const server = releaseServer("0.0.3", {
      [`v0.0.3/${assetName("0.0.3", platform)}`]: archive, // contains nept_0.0.2_* only
      "v0.0.3/checksums.txt": `${sha256(archive)}  ${assetName("0.0.3", platform)}\n`,
    });
    try {
      const target = await installedOld();
      const base = `http://localhost:${server.port}/releases`;
      await expect(updateNow({ base, platform, current: "0.0.1", target })).rejects.toThrow(/no nept binary/);
      expect((await $`${target}`.text()).trim()).toBe("0.0.1");
    } finally {
      server.stop(true);
    }
  });

  test("no release yet is not an error", async () => {
    const server = releaseServer(null, {});
    try {
      const target = await installedOld();
      const base = `http://localhost:${server.port}/releases`;
      expect(await updateNow({ base, platform, current: "0.0.1", target })).toMatchObject({ latest: null, updated: false });
    } finally {
      server.stop(true);
    }
  });
});

test("running from source refuses to update itself, with a code agents can match", async () => {
  await expect(updateNow({ base: "http://localhost:1" })).rejects.toMatchObject({ code: "update_unsupported" });
});
