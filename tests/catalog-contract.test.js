import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseCatalogSource, sha256, buildCatalogRows, mapCatalogProduct } from "../db/catalogContract.js";

test("el catálogo operativo contiene 151 productos", async () => {
  const source = await readFile(new URL("../data/catalog.js", import.meta.url), "utf8");
  const products = parseCatalogSource(source);
  const rows = buildCatalogRows(products);
  assert.equal(rows.length, 151);
  assert.equal(new Set(rows.map((row) => row.product_id)).size, 151);
});

test("el mapeo conserva precios y metadatos de imagen sin completar ausencias", () => {
  const row = mapCatalogProduct("sample", {
    name: "Producto", desc: "Descripción", category: "frutos", price: 12.3,
    image: "", imageVerified: undefined, imageCredit: undefined,
    imageSource: "fuente", imageLicense: undefined
  });
  assert.equal(row.price_per_kg, "12.30");
  assert.equal(row.image, null);
  assert.equal(row.image_verified, false);
  assert.equal(row.image_credit, null);
  assert.equal(row.image_source, "fuente");
  assert.equal(row.image_license, null);
  assert.equal(row.source_snapshot.imageVerified, undefined);
  assert.equal(row.default_sale_mode, "weight");
});

test("rechaza precios con más de dos decimales y campos obligatorios ausentes", () => {
  assert.throws(() => mapCatalogProduct("bad-price", {
    name: "X", desc: "X", category: "x", price: 1.234
  }), /Precio no representable/);
  assert.throws(() => mapCatalogProduct("bad-name", {
    desc: "X", category: "x", price: 1
  }), /Campo obligatorio ausente/);
});

test("SHA-256 del mismo origen es determinista", () => {
  assert.equal(sha256("catalog"), sha256("catalog"));
  assert.match(sha256("catalog"), /^[a-f0-9]{64}$/);
});


test("buildCatalogRows conserva el orden original mediante posiciones contiguas", async () => {
  const source = await readFile(new URL("../data/catalog.js", import.meta.url), "utf8");
  const products = parseCatalogSource(source);
  const rows = buildCatalogRows(products);
  assert.deepEqual(rows.map((row) => row.product_id), Object.keys(products));
  assert.deepEqual(rows.map((row) => row.source_position), rows.map((_, index) => index));
  assert.throws(() => mapCatalogProduct("bad-position", {
    name: "Producto", desc: "Descripción", category: "frutos", price: 1
  }, -1), /Posición de catálogo inválida/);
});
