-- Entrega 1.2b: orden original del catálogo y vista de lectura aislada.
-- No modifica la migración 001 ni los datos fuente. Re-ejecutable.
BEGIN;
ALTER TABLE public.product_revisions ADD COLUMN IF NOT EXISTS source_position INTEGER;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='product_revisions_source_position_nonnegative' AND conrelid='public.product_revisions'::regclass) THEN
    ALTER TABLE public.product_revisions ADD CONSTRAINT product_revisions_source_position_nonnegative CHECK (source_position IS NULL OR source_position >= 0);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_revisions_catalog_source_position
  ON public.product_revisions (catalog_version_id, source_position) WHERE source_position IS NOT NULL;
CREATE OR REPLACE VIEW public.assistant_catalog_snapshot AS
SELECT p.product_id, p.active, r.source_position, r.source_snapshot
FROM public.products AS p
JOIN public.product_revisions AS r
  ON r.product_id=p.product_id AND r.catalog_version_id=p.catalog_version_id
WHERE r.source_position IS NOT NULL;
REVOKE ALL ON public.assistant_catalog_snapshot FROM PUBLIC;
INSERT INTO public.schema_migrations (version, description)
VALUES ('002_catalog_source_order','Posición de origen por revisión y vista de lectura aislada del catálogo')
ON CONFLICT (version) DO NOTHING;
COMMIT;
