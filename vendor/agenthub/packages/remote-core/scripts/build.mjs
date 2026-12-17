import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(pkgRoot, "dist");
rmSync(distDir, { recursive: true, force: true });

const tscEntry = createRequire(import.meta.url).resolve("typescript/bin/tsc");
execFileSync(
  process.execPath,
  [tscEntry, "-p", join(pkgRoot, "tsconfig.build.json")],
  {
    cwd: pkgRoot,
    stdio: "inherit",
  },
);

mkdirSync(join(distDir, "styles"), { recursive: true });
cpSync(
  join(pkgRoot, "src", "styles", "primitives.css"),
  join(distDir, "styles", "primitives.css"),
);
