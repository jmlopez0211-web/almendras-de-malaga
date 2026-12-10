import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "dist");
const PUBLIC_DIRECTORIES = ["assets", "data", "js", "blog", "productos", "categorias", "img"];
const PUBLIC_ROOT_EXTENSIONS = new Set([".css", ".ico", ".png", ".svg", ".webmanifest"]);
const EXCLUDED = /(^|[\\/])(?:\.git|node_modules|\.env|dist|\.venv|venv)(?:[\\/]|$)/;
const CONTACT_LINKS = 'a[href^="tel:"],a[href*="wa.me/"],a[href*="api.whatsapp.com/"]';

const STAGING_GUARD = `<script data-staging-safety>
(() => {
  const selector = '${CONTACT_LINKS}';
  const disableLinks = () => document.querySelectorAll(selector).forEach(link => {
    link.removeAttribute("href");
    link.hidden = true;
    link.setAttribute("aria-disabled", "true");
  });
  const nativeOpen = window.open;
  window.open = function(url, ...args) {
    if (/^(?:tel:)|(?:https?:\\/\\/(?:wa\\.me|api\\.whatsapp\\.com)\\/)/i.test(String(url || ""))) return null;
    return nativeOpen.call(window, url, ...args);
  };
  document.addEventListener("click", event => {
    if (event.target?.closest?.(selector)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  document.addEventListener("submit", event => {
    if (event.target?.id === "b2bForm") {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  disableLinks();
  new MutationObserver(disableLinks).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["href"]
  });
  if (!document.getElementById("stagingSafetyBanner")) {
    const banner = document.createElement("aside");
    banner.id = "stagingSafetyBanner";
    banner.textContent = "ENTORNO DE PRUEBAS · No se realizan pedidos comerciales ni pagos reales.";
    banner.setAttribute("role", "status");
    banner.style.cssText = "padding:12px 16px;background:#fff0c2;color:#563d00;text-align:center;font:700 13px/1.4 Arial,sans-serif;position:relative;z-index:99999";
    document.body.prepend(banner);
  }
})();
</script>`;

async function collectHtml(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectHtml(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".html")) files.push(full);
  }
  return files;
}

function prepareStagingHtml(source) {
  let html = source;
  const robots = '<meta name="robots" content="noindex,nofollow,noarchive">';
  if (/<meta\s+name=["']robots["'][^>]*>/i.test(html)) {
    html = html.replace(/<meta\s+name=["']robots["'][^>]*>/i, robots);
  } else {
    html = html.replace(/<head[^>]*>/i, match => match + "\n" + robots);
  }
  if (!html.includes("data-staging-safety")) {
    if (/<\/body>/i.test(html)) html = html.replace(/<\/body>/i, STAGING_GUARD + "\n</body>");
    else html += STAGING_GUARD;
  }
  return html;
}

async function buildStagingWeb() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  for (const entry of await readdir(ROOT, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const extension = path.extname(entry.name).toLowerCase();
    if (extension === ".html") {
      const source = await readFile(path.join(ROOT, entry.name), "utf8");
      await writeFile(path.join(OUT, entry.name), prepareStagingHtml(source));
    } else if (PUBLIC_ROOT_EXTENSIONS.has(extension) || entry.name === "assistant-config.js") {
      await cp(path.join(ROOT, entry.name), path.join(OUT, entry.name));
    }
  }

  for (const directory of PUBLIC_DIRECTORIES) {
    await cp(path.join(ROOT, directory), path.join(OUT, directory), {
      recursive: true,
      filter: source => !EXCLUDED.test(source)
    });
  }

  const htmlFiles = await collectHtml(OUT);
  for (const file of htmlFiles) {
    const source = await readFile(file, "utf8");
    const prepared = prepareStagingHtml(source);
    if (prepared !== source) await writeFile(file, prepared);
  }

  const required = ["index.html", "frutos-secos-profesionales-malaga.html", "nuestra-historia.html", "blog/index.html"];
  for (const file of required) {
    if (!htmlFiles.includes(path.join(OUT, file))) throw new Error("Falta una página pública requerida en staging: " + file);
  }
  console.log(`Staging static build ready: ${htmlFiles.length} HTML pages; noindex applied; commercial contacts disabled.`);
}

buildStagingWeb().catch(error => {
  console.error("Staging web build failed:", error.message);
  process.exitCode = 1;
});
