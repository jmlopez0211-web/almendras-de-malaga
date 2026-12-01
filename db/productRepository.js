export async function findById(client, productId) {
  const result = await client.query(
    `SELECT product_id, name, description, tag, category, default_sale_mode,
            price_per_kg::text AS price_per_kg, currency, image, image_verified,
            image_credit, image_source, image_license, active, catalog_version_id
       FROM products WHERE product_id = $1`,
    [productId]
  );
  return result.rows[0] ?? null;
}

export async function listActive(client, { category, limit = 200, offset = 0 } = {}) {
  const result = await client.query(
    `SELECT product_id, name, description, tag, category, default_sale_mode,
            price_per_kg::text AS price_per_kg, currency, image, image_verified,
            image_credit, image_source, image_license, active, catalog_version_id
       FROM products
      WHERE active = TRUE AND ($1::text IS NULL OR category = $1)
      ORDER BY product_id
      LIMIT $2 OFFSET $3`,
    [category ?? null, limit, offset]
  );
  return result.rows;
}
