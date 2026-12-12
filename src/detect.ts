// Copied from Nept-Cloud-v2/lib/framework-detection.ts so the CLI and the dashboard
// detect the same framework for the same project. Keep the two in sync.

type DependencyMap = Record<string, string> | null | undefined;

export interface PackageJsonLike {
  dependencies?: DependencyMap;
  devDependencies?: DependencyMap;
  peerDependencies?: DependencyMap;
  optionalDependencies?: DependencyMap;
  scripts?: Record<string, string>;
}

export interface FrameworkDetectionFile {
  path: string;
  content?: string;
}

const CONFIG_FILE_FRAMEWORKS: Array<[RegExp, string]> = [
  [/^next\.config\.(?:js|mjs|cjs|ts)$/, "Next.js"],
  [/^nuxt\.config\.(?:js|mjs|ts)$/, "Nuxt.js"],
  [/^astro\.config\.(?:js|mjs|cjs|ts)$/, "Astro"],
  [/^svelte\.config\.(?:js|mjs|cjs|ts)$/, "SvelteKit"],
  [/^gatsby-config\.(?:js|mjs|cjs|ts)$/, "Gatsby"],
  [/^remix\.config\.(?:js|mjs|cjs|ts)$/, "Remix"],
  [/^angular\.json$/, "Angular"],
];

const MANIFEST_FILE_NAMES = new Set([
  "package.json",
  "composer.json",
  "manage.py",
  "pipfile",
  "pyproject.toml",
  "go.mod",
  "cargo.toml",
  "gemfile",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "deno.json",
  "deno.jsonc",
  "bun.lock",
  "bun.lockb",
  "bunfig.toml",
  "index.html",
]);

function hasAnyDependency(
  dependencies: Record<string, string>,
  packageNames: string[],
): boolean {
  return packageNames.some((packageName) => packageName in dependencies);
}

function baseName(path: string): string {
  return path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
}

function pathDepth(path: string): number {
  return path.replace(/^\.\//, "").replace(/\\/g, "/").split("/").filter(Boolean)
    .length;
}

function sortShallowestFirst<T extends FrameworkDetectionFile>(files: T[]): T[] {
  return [...files].sort(
    (a, b) => pathDepth(a.path) - pathDepth(b.path) || a.path.localeCompare(b.path),
  );
}

function hasToken(content: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9_.-])${escaped}(?=$|[^a-z0-9_.-])`, "im").test(
    content,
  );
}

function parseJson(content?: string): Record<string, unknown> | null {
  if (!content) return null;

  try {
    const value: unknown = JSON.parse(content);
    return value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function detectFrameworkFromDependencies(
  dependencies: DependencyMap = {},
  devDependencies: DependencyMap = {},
  peerDependencies: DependencyMap = {},
  optionalDependencies: DependencyMap = {},
): string | null {
  const allDependencies = {
    ...(dependencies || {}),
    ...(devDependencies || {}),
    ...(peerDependencies || {}),
    ...(optionalDependencies || {}),
  };

  // Specific meta-frameworks must win over the libraries and runtimes they use.
  if (hasAnyDependency(allDependencies, ["next"])) return "Next.js";
  if (hasAnyDependency(allDependencies, ["nuxt", "nuxt3"])) return "Nuxt.js";
  if (hasAnyDependency(allDependencies, ["@sveltejs/kit"])) return "SvelteKit";
  if (hasAnyDependency(allDependencies, ["gatsby"])) return "Gatsby";
  if (hasAnyDependency(allDependencies, ["astro"])) return "Astro";
  if (
    hasAnyDependency(allDependencies, [
      "@remix-run/react",
      "@remix-run/node",
      "@remix-run/dev",
      "@remix-run/server-runtime",
    ])
  ) {
    return "Remix";
  }
  if (hasAnyDependency(allDependencies, ["@angular/core"])) return "Angular";
  if (hasAnyDependency(allDependencies, ["@builder.io/qwik", "@builder.io/qwik-city"])) {
    return "Qwik";
  }
  if (hasAnyDependency(allDependencies, ["@solidjs/start", "solid-start"])) {
    return "Solid.js";
  }

  // Backend frameworks must win over their underlying HTTP adapters.
  if (hasAnyDependency(allDependencies, ["@nestjs/core"])) return "Nest.js";

  if (
    hasAnyDependency(allDependencies, [
      "vue",
      "@vitejs/plugin-vue",
      "@vitejs/plugin-vue2",
    ])
  ) {
    return "Vue.js";
  }
  if (
    hasAnyDependency(allDependencies, [
      "react",
      "react-dom",
      "react-scripts",
      "@vitejs/plugin-react",
      "@vitejs/plugin-react-swc",
    ])
  ) {
    return "React";
  }
  if (hasAnyDependency(allDependencies, ["svelte"])) return "Svelte";
  if (hasAnyDependency(allDependencies, ["solid-js"])) return "Solid.js";

  if (hasAnyDependency(allDependencies, ["fastify"])) return "Fastify";
  if (hasAnyDependency(allDependencies, ["express"])) return "Express.js";
  if (hasAnyDependency(allDependencies, ["koa"])) return "Koa";
  if (hasAnyDependency(allDependencies, ["vite"])) return "Vite";

  return null;
}

export function detectFrameworkFromPackageJson(
  packageJson: PackageJsonLike,
): string | null {
  const dependencyMatch = detectFrameworkFromDependencies(
    packageJson.dependencies,
    packageJson.devDependencies,
    packageJson.peerDependencies,
    packageJson.optionalDependencies,
  );
  if (dependencyMatch) return dependencyMatch;

  const scripts = Object.values(packageJson.scripts || {}).join("\n");
  const scriptRules: Array<[RegExp, string]> = [
    [/(?:^|\s)next(?:\s|$)/m, "Next.js"],
    [/(?:^|\s)nuxt(?:\s|$)/m, "Nuxt.js"],
    [/(?:^|\s)astro(?:\s|$)/m, "Astro"],
    [/(?:^|\s)remix(?:\s|$)/m, "Remix"],
    [/(?:^|\s)ng(?:\s|$)/m, "Angular"],
    [/(?:^|\s)vite(?:\s|$)/m, "Vite"],
  ];

  return scriptRules.find(([pattern]) => pattern.test(scripts))?.[1] || null;
}

export function isFrameworkDetectionFile(path: string): boolean {
  const name = baseName(path);
  return (
    MANIFEST_FILE_NAMES.has(name) ||
    /^requirements(?:[-_.][a-z0-9-]+)?\.txt$/.test(name) ||
    /\.(?:csproj|fsproj)$/.test(name) ||
    CONFIG_FILE_FRAMEWORKS.some(([pattern]) => pattern.test(name)) ||
    /^vite\.config\.(?:js|mjs|cjs|ts)$/.test(name)
  );
}

export function detectFrameworkFromProjectFiles(
  projectFiles: FrameworkDetectionFile[],
): string | null {
  const files = sortShallowestFirst(
    projectFiles.filter((file) => isFrameworkDetectionFile(file.path)),
  );
  if (files.length === 0) return null;

  const named = (name: string) => files.filter((file) => baseName(file.path) === name);

  for (const file of named("package.json")) {
    const packageJson = parseJson(file.content) as PackageJsonLike | null;
    if (!packageJson) continue;

    const detected = detectFrameworkFromPackageJson(packageJson);
    if (detected) return detected;
  }

  for (const file of files) {
    const name = baseName(file.path);
    const configuredFramework = CONFIG_FILE_FRAMEWORKS.find(([pattern]) =>
      pattern.test(name),
    )?.[1];
    if (configuredFramework) return configuredFramework;

    if (/^vite\.config\.(?:js|mjs|cjs|ts)$/.test(name)) {
      if (hasToken(file.content || "", "@vitejs/plugin-react")) return "React";
      if (hasToken(file.content || "", "@vitejs/plugin-vue")) return "Vue.js";
    }
  }

  if (named("manage.py").length > 0) return "Django";

  const pythonFiles = files.filter((file) => {
    const name = baseName(file.path);
    return (
      name === "pipfile" ||
      name === "pyproject.toml" ||
      /^requirements(?:[-_.][a-z0-9-]+)?\.txt$/.test(name)
    );
  });
  for (const file of pythonFiles) {
    const content = file.content || "";
    if (hasToken(content, "django")) return "Django";
    if (hasToken(content, "fastapi")) return "FastAPI";
    if (hasToken(content, "flask")) return "Flask";
  }
  if (pythonFiles.length > 0) return "Python";

  for (const file of named("composer.json")) {
    const composerJson = parseJson(file.content);
    const content = file.content || "";
    const requirements = {
      ...((composerJson?.require as Record<string, string> | undefined) || {}),
      ...((composerJson?.["require-dev"] as Record<string, string> | undefined) || {}),
    };
    if ("laravel/framework" in requirements || hasToken(content, "laravel/framework")) {
      return "Laravel";
    }
    if (
      "symfony/framework-bundle" in requirements ||
      hasToken(content, "symfony/framework-bundle")
    ) {
      return "Symfony";
    }
  }
  if (named("composer.json").length > 0) return "PHP";

  for (const file of named("go.mod")) {
    const content = file.content || "";
    if (content.includes("github.com/gin-gonic/gin")) return "Gin";
    if (content.includes("github.com/labstack/echo")) return "Echo";
  }
  if (named("go.mod").length > 0) return "Go";

  for (const file of named("cargo.toml")) {
    const content = file.content || "";
    if (hasToken(content, "actix-web")) return "Actix";
    if (hasToken(content, "rocket")) return "Rocket";
  }
  if (named("cargo.toml").length > 0) return "Rust";

  const javaFiles = files.filter((file) =>
    ["pom.xml", "build.gradle", "build.gradle.kts"].includes(baseName(file.path)),
  );
  for (const file of javaFiles) {
    const content = file.content || "";
    if (content.includes("spring-boot")) return "Spring Boot";
    if (content.includes("io.quarkus") || hasToken(content, "quarkus")) return "Quarkus";
  }
  if (javaFiles.length > 0) return "Java";

  for (const file of named("gemfile")) {
    if (/\bgem\s*\(?\s*["']rails["']/i.test(file.content || "")) {
      return "Ruby on Rails";
    }
  }
  if (named("gemfile").length > 0) return "Ruby";

  const dotnetFiles = files.filter((file) => /\.(?:csproj|fsproj)$/.test(baseName(file.path)));
  for (const file of dotnetFiles) {
    if (/Microsoft\.NET\.Sdk\.Web|Microsoft\.AspNetCore/i.test(file.content || "")) {
      return "ASP.NET Core";
    }
  }
  if (dotnetFiles.length > 0) return "C#";

  if (named("deno.json").length > 0 || named("deno.jsonc").length > 0) return "Deno";
  if (
    named("bun.lock").length > 0 ||
    named("bun.lockb").length > 0 ||
    named("bunfig.toml").length > 0
  ) {
    return "Bun";
  }

  const minimumDepth = Math.min(...projectFiles.map((file) => pathDepth(file.path)));
  if (named("index.html").some((file) => pathDepth(file.path) === minimumDepth)) {
    return "html-css-js";
  }

  return null;
}
