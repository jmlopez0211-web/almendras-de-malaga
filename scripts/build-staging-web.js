import { cp, mkdir, rm, copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "dist");

async function buildStagingWeb() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  for (const file of ["index.html", "assistant-config.js", "styles.css"]) {
    await copyFile(path.join(ROOT, file), path.join(OUT, file));
  }
  for (const directory of ["assets", "data", "js"]) {
    await cp(path.join(ROOT, directory), path.join(OUT, directory), {
      recursive: true,
      filter: source => !/(^|[\\/])(?:\.git|node_modules|\.env)(?:[\\/]|$)/.test(source)
    });
  }
  console.log("Staging static build ready: index.html, assistant-config.js, styles.css, assets/, data/, js/");
}

buildStagingWeb().catch(error => {
  console.error("Staging web build failed:", error.message);
  process.exitCode = 1;
});
