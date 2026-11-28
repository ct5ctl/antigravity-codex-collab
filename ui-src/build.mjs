#!/usr/bin/env node
/**
 * Bundles ui-src/app.mjs (with @modelcontextprotocol/ext-apps) into self-contained ui/dashboard.html.
 * End users of the plugin do NOT need to run this; ui/dashboard.html is pre-bundled in the repo.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const res = await build({
  entryPoints: [path.join(__dirname, "app.mjs")],
  bundle: true,
  minify: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  write: false,
});

const js = res.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const tpl = fs.readFileSync(path.join(__dirname, "template.html"), "utf8");
if (!tpl.includes("/* __INLINE_BUNDLE__ */")) {
  throw new Error("Placeholder /* __INLINE_BUNDLE__ */ missing in template.html");
}

const outHtml = tpl.replace("/* __INLINE_BUNDLE__ */", js);
const outDir = path.join(repoRoot, "ui");
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, "dashboard.html");
fs.writeFileSync(outFile, outHtml, "utf8");
console.log(`Built ${outFile} (${(Buffer.byteLength(outHtml, "utf8") / 1024).toFixed(1)} KB)`);
