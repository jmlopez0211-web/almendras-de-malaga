export async function importCatalogSnapshot(client, { sourcePath, sourceRef, sourceSha256, rows }) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("La importación requiere productos");
  const versionResult = await client.query(
    `INSERT INTO catalog_versions (source_path, source_ref, source_sha256, product_count, notes)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (source_sha256) DO UPDATE
       SET source_ref = COALESCE(EXCLUDED.source_ref, catalog_versions.source_ref),
           product_count = EXCLUDED.product_count
     RETURNING id`,
    [sourcePath, sourceRef ?? null, sourceSha256, rows.length, "Importación idempotente desde el catálogo fuente"]
  );
  const versionId = versionResult.rows[0].id;

  for (const row of rows) {
    await client.query(
      `INSERT INTO products (
         product_id, catalog_version_id, name, description, tag, category,
         default_sale_mode, price_per_kg, currency, image, image_verified,
         image_credit, image_source, image_license, active
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (product_id) DO UPDATE SET
         catalog_version_id = EXCLUDED.catalog_version_id,
         name = EXCLUDED.name, description = EXCLUDED.description, tag = EXCLUDED.tag,
         category = EXCLUDED.category, default_sale_mode = EXCLUDED.default_sale_mode,
         price_per_kg = EXCLUDED.price_per_kg, currency = EXCLUDED.currency,
         image = EXCLUDED.image, image_verified = EXCLUDED.image_verified,
         image_credit = EXCLUDED.image_credit, image_source = EXCLUDED.image_source,
         image_license = EXCLUDED.image_license, active = EXCLUDED.active,
         source_updated_at = now(), imported_at = now()`,
      [row.product_id, versionId, row.name, row.description, row.tag, row.category,
       row.default_sale_mode, row.price_per_kg, row.currency, row.image, row.image_verified,
       row.image_credit, row.image_source, row.image_license, row.active]
    );
    await client.query(
      `INSERT INTO product_revisions (
         product_id, catalog_version_id, source_snapshot, name_snapshot,
         category_snapshot, price_per_kg_snapshot, active_snapshot, source_position
       ) VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8)
       ON CONFLICT (product_id, catalog_version_id) DO UPDATE
         SET source_position = EXCLUDED.source_position`,
      [row.product_id, versionId, JSON.stringify(row.source_snapshot), row.name,
       row.category, row.price_per_kg, row.active, row.source_position]
    );
  }
  return { versionId, imported: rows.length };
}

export async function getCatalogVersion(client, sourceSha256) {
  const result = await client.query(
    "SELECT id, source_path, source_ref, source_sha256, product_count, imported_at FROM catalog_versions WHERE source_sha256 = $1",
    [sourceSha256]
  );
  return result.rows[0] ?? null;
}
