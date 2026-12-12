import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Catalog } from "../src/catalog.ts";
import { newestMajorInRange, runCheck, shellQuote, type CheckInput } from "../src/check.ts";
import { cleanupTemps, loadTestCatalog, offlineClient, tempProject } from "./helpers.ts";

let catalog: Catalog;
beforeAll(async () => {
  catalog = await loadTestCatalog();
});
afterAll(cleanupTemps);

async function check(dir: string, input: Partial<CheckInput> = {}) {
  const { report } = await runCheck(
    { dir, flags: {}, neptJson: {}, client: offlineClient, ...input },
    { catalog },
  );
  return report;
}
const codes = (report: { issues: { code: string }[] }) => report.issues.map((i) => i.code).sort();

describe("nept check", () => {
  test("static site: detected, .env never uploaded", async () => {
    const dir = await tempProject("static-site", { ".env": "SECRET_TOKEN=x" });
    const report = await check(dir);
    expect(report.ok).toBe(true);
    expect(report.settings.framework).toBe("html-css-js");
    expect(report.settings.frameworkSource).toBe("detected");
    expect(report.upload.envFilesSkipped).toEqual([".env"]);
    expect(codes(report)).toContain("env_file_not_uploaded");
  });

  test("Express app that will work: version from .nvmrc, env vars listed", async () => {
    const report = await check(await tempProject("express-ok"));
    expect(report.ok).toBe(true);
    expect(report.settings).toMatchObject({ framework: "Express.js", version: "22", versionSource: ".nvmrc", port: 3000 });
    expect(report.envVars.referenced).toEqual(["GREETING"]);
    expect(report.issues.filter((i) => i.severity !== "info")).toEqual([]);
  });

  test("env vars set with --env are not reported as missing", async () => {
    const report = await check(await tempProject("express-ok"), { providedEnv: ["GREETING"] });
    expect(report.envVars.notProvided).toEqual([]);
    expect(codes(report)).not.toContain("env_not_provided");
  });

  test("broken Express app: every problem has a code and a fix", async () => {
    const report = await check(await tempProject("express-broken"));
    expect(report.ok).toBe(false);
    expect(codes(report)).toEqual(
      expect.arrayContaining(["binds_localhost", "dockerfile_replaced", "import_case_mismatch", "lockfile_not_used", "missing_entrypoint", "port_mismatch"]),
    );
    const entry = report.issues.find((i) => i.code === "missing_entrypoint")!;
    expect(entry.fix).toContain("node server.js"); // package.json "main"
    const port = report.issues.find((i) => i.code === "port_mismatch")!;
    expect(port.fix).toContain("--port 8080");
    for (const issue of report.issues.filter((i) => i.severity === "error")) expect(issue.fix).toBeTruthy();
  });

  test("flags win over detection, and fix the problems they cover", async () => {
    const report = await check(await tempProject("express-broken"), {
      flags: { runCommand: "node server.js", port: 8080 },
    });
    expect(codes(report)).not.toContain("missing_entrypoint");
    expect(codes(report)).not.toContain("port_mismatch");
    expect(codes(report)).toContain("binds_localhost"); // still listening on localhost only
  });

  test("Flask app.run() without host=0.0.0.0", async () => {
    const report = await check(await tempProject("flask-broken"));
    expect(report.settings).toMatchObject({ framework: "Flask", version: "3.12", versionSource: ".python-version" });
    expect(codes(report)).toContain("binds_localhost");
    expect(report.envVars.referenced).toEqual(["WELCOME"]);
  });

  test('Next.js with output: "export" is rejected', async () => {
    const report = await check(await tempProject("next-export"));
    expect(report.settings.framework).toBe("Next.js");
    expect(codes(report)).toContain("next_static_export");
  });

  test("SvelteKit: `node build` loads output the build creates, so it is not flagged", async () => {
    const report = await check(
      await tempProject(null, {
        "package.json": JSON.stringify({ type: "module", scripts: { build: "vite build" }, devDependencies: { "@sveltejs/kit": "^2.0.0", "@sveltejs/adapter-node": "^5.0.0" } }),
        "svelte.config.js": `import adapter from "@sveltejs/adapter-node";\nexport default { kit: { adapter: adapter() } };\n`,
        "src/routes/+page.svelte": "<h1>hi</h1>\n",
      }),
    );
    expect(report.settings).toMatchObject({ framework: "SvelteKit", runCommand: "node build" });
    expect(codes(report)).not.toContain("missing_entrypoint");
  });

  test("a frontend without a build script is told to add one, not to skip the build", async () => {
    const report = await check(
      await tempProject(null, { "package.json": JSON.stringify({ dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^7.0.0" } }), "index.html": "<div id=root></div>\n" }),
      { flags: { framework: "Vite" } },
    );
    const issue = report.issues.find((i) => i.code === "missing_build_script")!;
    expect(issue.apply).toBeUndefined();
    expect(issue.fix).toContain(`Add a "build" script`);
  });

  test("missing start script: the fix names the framework's own server", async () => {
    const report = await check(
      await tempProject(null, {
        "package.json": JSON.stringify({ scripts: { build: "nest build" }, dependencies: { "@nestjs/core": "^11.0.0", "@nestjs/common": "^11.0.0" } }),
        "nest-cli.json": "{}",
        "src/main.ts": "async function bootstrap() {}\nbootstrap();\n",
      }),
      { flags: { framework: "Nest.js" } },
    );
    const start = report.issues.find((i) => i.code === "missing_start_script")!;
    expect(start.fix).toContain(`"start": "node dist/main"`);
  });

  test("Bun app without build or start scripts: the fixes use Bun commands", async () => {
    const report = await check(
      await tempProject(null, {
        "package.json": JSON.stringify({ type: "module", dependencies: { nanoid: "^5.0.0" } }),
        "server.ts": `Bun.serve({ hostname: "0.0.0.0", port: 3000, fetch: () => new Response("hi") });\n`,
      }),
      { flags: { framework: "Bun" } },
    );
    expect(report.issues.find((i) => i.code === "missing_build_script")!.fix).toContain(`--build-command "bun i"`);
    expect(report.issues.find((i) => i.code === "missing_start_script")!.fix).toContain(`--run-command "bun server.ts"`);
  });

  test("FastAPI app in app.py: the fix loads the right module", async () => {
    const report = await check(
      await tempProject(null, {
        "requirements.txt": "fastapi\nuvicorn\n",
        "app.py": "from fastapi import FastAPI\n\napp = FastAPI()\n",
      }),
      { flags: { framework: "FastAPI" } },
    );
    const entry = report.issues.find((i) => i.code === "missing_entrypoint")!;
    expect(entry.fix).toContain(`--run-command "uvicorn app:app --host 0.0.0.0 --port 8000"`);
  });

  test("Flask app that never starts a server: `python app.py` would exit at once", async () => {
    const files = { "app.py": "from flask import Flask\n\napp = Flask(__name__)\n\n@app.get('/')\ndef index():\n    return 'hi'\n" };
    const withGunicorn = await check(await tempProject(null, { ...files, "requirements.txt": "Flask\ngunicorn\n" }), { flags: { framework: "Flask" } });
    const issue = withGunicorn.issues.find((i) => i.code === "server_not_started")!;
    expect(issue.severity).toBe("error");
    expect(issue.fix).toContain(`--run-command "gunicorn --bind 0.0.0.0:5000 app:app"`);

    const without = await check(await tempProject(null, { ...files, "requirements.txt": "Flask\n" }), { flags: { framework: "Flask" } });
    expect(without.issues.find((i) => i.code === "server_not_started")!.fix).toContain("add gunicorn to requirements.txt");
  });

  test("Astro with output: \"server\" is rejected (Nept serves Astro as static files)", async () => {
    const report = await check(
      await tempProject(null, {
        "package.json": JSON.stringify({ type: "module", scripts: { build: "astro build" }, dependencies: { astro: "^5.0.0", "@astrojs/node": "^9.0.0" } }),
        "astro.config.mjs": `import node from "@astrojs/node";\nexport default { output: "server", adapter: node({ mode: "standalone" }) };\n`,
      }),
      { flags: { framework: "Astro" } },
    );
    expect(codes(report)).toContain("astro_server_output");
  });

  test("start script that runs a development server", async () => {
    const report = await check(
      await tempProject(null, {
        "package.json": JSON.stringify({ scripts: { build: "qwik build", start: "vite --open --mode ssr", serve: "node server/entry.node-server.js" } }),
      }),
      { flags: { framework: "Qwik" } },
    );
    const issue = report.issues.find((i) => i.code === "start_runs_dev_server")!;
    expect(issue.fix).toContain(`--run-command "npm run serve"`);
  });

  test("bun.lock: the fix installs with Bun and keeps the framework's own build steps", async () => {
    const report = await check(
      await tempProject(null, {
        "package.json": JSON.stringify({ type: "module", scripts: { build: "vite build" }, devDependencies: { "@sveltejs/kit": "^2.0.0" } }),
        "bun.lock": "{}",
      }),
      { flags: { framework: "SvelteKit" } },
    );
    const issue = report.issues.find((i) => i.code === "lockfile_not_used")!;
    expect(issue.apply?.buildCommand).toEqual([
      "command -v bun || npm i -g bun",
      "bun i --frozen-lockfile",
      "bun add -d @sveltejs/adapter-node@5",
      `sed -i "s|@sveltejs/adapter-auto|@sveltejs/adapter-node|g" svelte.config.js`,
      "npm run build",
    ]);
    // the fix text is a command line that survives the shell
    expect(issue.fix).toContain(`--build-command 'sed -i "s|@sveltejs/adapter-auto|@sveltejs/adapter-node|g" svelte.config.js'`);
  });

  test("issues carry the settings that fix them (apply)", async () => {
    const report = await check(await tempProject("express-broken"));
    expect(report.issues.find((i) => i.code === "missing_entrypoint")!.apply).toEqual({ runCommand: "node server.js" });
    expect(report.issues.find((i) => i.code === "port_mismatch")!.apply).toEqual({ port: 8080 });
  });

  test("engines.node ranges use the newest LTS version they allow, not their first number", async () => {
    const offered = ["26", "25", "24", "23", "22", "21", "20", "19", "18"];
    expect(newestMajorInRange("^18.17.0 || ^20.3.0 || >=21.0.0", offered)).toBe("26");
    expect(newestMajorInRange(">=18 <25", offered)).toBe("24");
    expect(newestMajorInRange("~20.11.0", offered)).toBe("20");
    expect(newestMajorInRange("18.x", offered)).toBe("18");
    expect(newestMajorInRange("^16", offered)).toBe(null); // not offered: reported as unsupported

    const report = await check(await tempProject("express-ok", { ".nvmrc": "", "package.json": JSON.stringify({ main: "index.js", engines: { node: ">=18" }, dependencies: { express: "^5.1.0" } }) }));
    expect(report.settings).toMatchObject({ version: "26", versionSource: "package.json engines.node" });
  });

  test("Ruby, Rocket, Go and Spring Boot: entry file, listen address, port, Maven wrapper", async () => {
    const ruby = await check(await tempProject(null, { Gemfile: `source "https://rubygems.org"\n`, "app.rb": `require "socket"\nserver = TCPServer.new("0.0.0.0", 4567)\n` }), { flags: { framework: "Ruby" } });
    expect(ruby.issues.find((i) => i.code === "missing_entrypoint")!.apply).toEqual({ runCommand: "ruby app.rb" });

    const rocketFiles = { "Cargo.toml": `[package]\nname = "app"\n[dependencies]\nrocket = "0.5"\n`, "src/main.rs": "#[launch]\nfn rocket() -> _ { rocket::build() }\n" };
    const rocket = await check(await tempProject(null, rocketFiles), { flags: { framework: "Rocket" } });
    expect(rocket.issues.find((i) => i.code === "binds_localhost")!.apply).toEqual({ env: { ROCKET_ADDRESS: "0.0.0.0" } });
    const rocketWithEnv = await check(await tempProject(null, rocketFiles), { flags: { framework: "Rocket" }, providedEnv: ["ROCKET_ADDRESS"] });
    expect(codes(rocketWithEnv)).not.toContain("binds_localhost");

    const go = await check(
      await tempProject(null, { "go.mod": "module app\n\ngo 1.24\n", "main.go": `package main\nimport "net/http"\nfunc main() { http.ListenAndServe("127.0.0.1:3000", nil) }\n` }),
      { flags: { framework: "Go" } },
    );
    expect(codes(go)).toEqual(expect.arrayContaining(["binds_localhost", "port_mismatch"]));
    expect(go.issues.find((i) => i.code === "port_mismatch")!.apply).toEqual({ port: 3000 });

    const spring = await check(await tempProject(null, { "pom.xml": "<project></project>\n", "src/main/java/App.java": "class App {}\n" }), { flags: { framework: "Spring Boot" } });
    expect(codes(spring)).toContain("missing_maven_wrapper");
  });

  test("shellQuote round-trips through sh", async () => {
    for (const value of ["bun i", `sed -i "s|a|b|g" f.js`, "it's $HOME", "a || b"]) {
      const back = await Bun.$`sh -c ${"printf %s " + shellQuote(value)}`.text();
      expect(back).toBe(value);
    }
  });

  test("unknown project, unknown framework and unsupported version", async () => {
    const empty = await check(await tempProject(null, { "notes.txt": "hello" }));
    expect(codes(empty)).toContain("framework_not_detected");

    const unknown = await check(await tempProject("static-site"), { flags: { framework: "Cobol on Cogs" } });
    expect(codes(unknown)).toContain("unsupported_framework");

    const version = await check(await tempProject("express-ok"), { flags: { version: "7" } });
    expect(codes(version)).toContain("unsupported_version");
  });

  test("the existing project's settings apply, the project files' runtime version wins", async () => {
    const dir = await tempProject("express-ok");
    const report = await check(dir, { remote: { framework: "Express.js", port: 4000, version: "20" } });
    expect(report.settings.port).toBe(4000);
    expect(report.settings.version).toBe("22"); // .nvmrc beats the project's last version
  });

  test("offline: framework-specific checks are skipped, not failed", async () => {
    const { report } = await runCheck(
      { dir: await tempProject("express-ok"), flags: {}, neptJson: {}, client: offlineClient },
      { catalog: null },
    );
    expect(report.catalog).toBe("unavailable");
    expect(codes(report)).toContain("catalog_unavailable");
    expect(report.ok).toBe(true);
  });
});
