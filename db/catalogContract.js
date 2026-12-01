import { createHash } from "node:crypto";

const REQUIRED_FIELDS = ["name", "desc", "category", "price"];

export function parseCatalogSource(source) {
  const marker = source.indexOf("window.PRODUCTS");
  const equals = marker < 0 ? -1 : source.indexOf("=", marker);
  const start = equals < 0 ? -1 : source.indexOf("{", equals);
  if (start < 0) throw new Error("No se encontró la asignación window.PRODUCTS en data/catalog.js");
  const candidate = source.slice(start).trim().replace(/;$/, "");
  let products;
  try {
    products = JSON.parse(candidate);
  } catch (error) {
    throw new Error("data/catalog.js no contiene un objeto JSON válido: " + error.message);
  }
  if (!products || Array.isArray(products) || typeof products !== "object") {
    throw new Error("El catálogo debe ser un objeto indexado por product_id");
  }
  return products;
}

export function sha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function mapCatalogProduct(productId, sourceProduct, sourcePosition = null) {
  if (!productId || typeof productId !== "string") throw new Error("product_id vacío o inválido");
  if (!sourceProduct || typeof sourceProduct !== "object" || Array.isArray(sourceProduct)) {
    throw new Error("Producto inválido: " + productId);
  }
  if (sourcePosition !== null && (!Number.isInteger(sourcePosition) || sourcePosition < 0)) {
    throw new Error("Posición de catálogo inválida: " + productId);
  }
  for (const field of REQUIRED_FIELDS) {
    if (!(field in sourceProduct) || sourceProduct[field] === null || sourceProduct[field] === "") {
      throw new Error("Campo obligatorio ausente (" + field + "): " + productId);
    }
  }
  const priceText = String(sourceProduct.price);
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(priceText)) {
    throw new Error("Precio no representable exactamente con dos decimales: " + productId);
  }
  if (!Number.isFinite(Number(sourceProduct.price)) || Number(sourceProduct.price) < 0) {
    throw new Error("Precio inválido: " + productId);
  }
  const parts = priceText.split(".");
  const exactPrice = parts[0] + "." + (parts[1] || "").padEnd(2, "0");
  const optionalText = (value) => value === undefined || value === null || value === "" ? null : String(value);
  return {
    product_id: productId,
    source_position: sourcePosition,
    name: String(sourceProduct.name),
    description: String(sourceProduct.desc),
    tag: optionalText(sourceProduct.tag),
    category: String(sourceProduct.category),
    default_sale_mode: "weight",
    price_per_kg: exactPrice,
    currency: "EUR",
    image: optionalText(sourceProduct.image),
    image_verified: sourceProduct.imageVerified === true,
    image_credit: optionalText(sourceProduct.imageCredit),
    image_source: optionalText(sourceProduct.imageSource),
    image_license: optionalText(sourceProduct.imageLicense),
    active: true,
    source_snapshot: sourceProduct
  };
}

export function buildCatalogRows(products) {
  return Object.entries(products).map(([id, product], sourcePosition) => mapCatalogProduct(id, product, sourcePosition));
}

export function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}
