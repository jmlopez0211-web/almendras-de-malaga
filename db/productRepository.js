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


/**
 * Devuelve el snapshot del catálogo completo y en el orden de origen.
 * No filtra por active ni limita filas: el snapshot JSON es la fuente comercial
 * de esta subfase y el estado operativo no debe ocultar fichas del catálogo.
 * La vista expone únicamente los datos necesarios y puede leerse con un rol
 * que no tenga SELECT directo sobre products ni product_revisions.
 */
export async function listAssistantCatalog(client) {
  const result = await client.query(
    `SELECT product_id, active, source_position, source_snapshot
       FROM public.assistant_catalog_snapshot
      ORDER BY source_position ASC, product_id ASC`
  );
  return result.rows;
}
