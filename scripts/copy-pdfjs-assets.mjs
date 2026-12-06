// Copies PDF.js character maps and standard font data into /public so that
// documents with non-embedded fonts or CJK text render correctly offline.
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pkgDir = dirname(require.resolve("pdfjs-dist/package.json"));
const outDir = join(process.cwd(), "public", "pdfjs");

for (const dir of ["cmaps", "standard_fonts"]) {
  const from = join(pkgDir, dir);
  const to = join(outDir, dir);
  if (!existsSync(from)) continue;
  if (existsSync(to)) continue;
  mkdirSync(to, { recursive: true });
  cpSync(from, to, { recursive: true });
  console.log(`[pdfjs] copied ${dir}`);
}
