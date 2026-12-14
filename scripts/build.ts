#!/usr/bin/env bun
/**
 * Compiles nept for every platform Bun supports into dist/release:
 * one folder per target (the binary + README), one archive per target
 * (.zip for Windows, .tar.gz elsewhere) and checksums.txt.
 *
 *   bun scripts/build.ts            # version from `git describe`, or "dev"
 *   bun scripts/build.ts v1.2.3
 *   bun scripts/build.ts --only=bun-darwin-arm64,bun-linux-x64
 *
 * Each binary embeds the Bun runtime, so users install nothing else.
 */
import { $ } from "bun";
import { zipSync } from "fflate";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const TARGETS = [
  // [Bun target, release name]
  ["bun-darwin-arm64", "darwin_arm64"], // Apple Silicon
  ["bun-darwin-x64", "darwin_x64"], // Intel Macs
  ["bun-linux-x64", "linux_x64"], // glibc: Ubuntu, Debian, Fedora, ...
  ["bun-linux-x64-baseline", "linux_x64-baseline"], // CPUs without AVX2 (pre-2013)
  ["bun-linux-arm64", "linux_arm64"], // Graviton, Ampere, Raspberry Pi (64-bit OS)
  ["bun-linux-x64-musl", "linux_x64-musl"], // Alpine
  ["bun-linux-x64-musl-baseline", "linux_x64-musl-baseline"],
  ["bun-linux-arm64-musl", "linux_arm64-musl"],
  ["bun-windows-x64", "windows_x64"],
  ["bun-windows-x64-baseline", "windows_x64-baseline"],
  ["bun-windows-arm64", "windows_arm64"], // Snapdragon / Surface
  ["bun-freebsd-x64", "freebsd_x64"], // no CI runner: built, not tested
] as const;

const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith("--only="))?.slice("--only=".length).split(",");
const versionArg = args.find((a) => !a.startsWith("--"));
const described = versionArg ?? (await $`git describe --tags --always --dirty`.nothrow().quiet().text()).trim();
const version = (described || "dev").replace(/^v/, "");

const root = join(import.meta.dir, "..");
const out = join(root, "dist", "release");
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const archives: string[] = [];
for (const [target, platform] of TARGETS) {
  if (only && !only.includes(target)) continue;
  const name = `nept_${version}_${platform}`;
  const dir = join(out, name);
  const exe = target.includes("windows") ? "nept.exe" : "nept";
  console.log(`building ${name}`);
  await mkdir(dir, { recursive: true });
  await $`bun build ./index.ts --compile --minify --target=${target} \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --define ${`NEPT_VERSION=${JSON.stringify(version)}`} \
    --define ${`NEPT_PLATFORM=${JSON.stringify(platform)}`} \
    --outfile ${join(dir, exe)}`
    .cwd(root)
    .quiet();
  await Bun.write(join(dir, "README.md"), Bun.file(join(root, "README.md")));

  if (exe.endsWith(".exe")) {
    const zip = zipSync({
      [name]: {
        [exe]: new Uint8Array(await Bun.file(join(dir, exe)).arrayBuffer()),
        "README.md": new Uint8Array(await Bun.file(join(dir, "README.md")).arrayBuffer()),
      },
    });
    await Bun.write(join(out, `${name}.zip`), zip);
    archives.push(`${name}.zip`);
  } else {
    await $`tar -czf ${`${name}.tar.gz`} ${name}`.cwd(out).quiet();
    archives.push(`${name}.tar.gz`);
  }
}

let sums = "";
for (const archive of archives) {
  const hash = new Bun.CryptoHasher("sha256").update(await Bun.file(join(out, archive)).arrayBuffer()).digest("hex");
  sums += `${hash}  ${archive}\n`;
}
await Bun.write(join(out, "checksums.txt"), sums);
// The installer is published with every release, so .../releases/latest/download/install.sh always works.
await Bun.write(join(out, "install.sh"), Bun.file(join(root, "scripts", "install.sh")));
console.log(`done: ${archives.length} archives in dist/release (version ${version})`);
