-- Text search uses ILIKE '%…%'; trigram GIN indexes keep it off full-table scans.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX "listing_translations_title_trgm_idx" ON "listing_translations" USING GIN ("title" gin_trgm_ops);
CREATE INDEX "listing_translations_description_trgm_idx" ON "listing_translations" USING GIN ("description" gin_trgm_ops);
