-- Read-only check after a suspected lost migration-17 commit acknowledgement.
-- Bind the quoted schema-qualified table name as $1 (for example public.run_render_tasks).
SELECT CASE
  WHEN to_regclass($1::text) IS NULL THEN 'missing-table'
  WHEN attribute.attname IS NULL THEN 'not-applied'
  WHEN attribute.atttypid = 'pg_catalog.bool'::regtype AND attribute.atttypmod = -1
    AND NOT attribute.attnotnull AND NOT attribute.atthasdef
    AND attribute.attidentity = '' AND attribute.attgenerated = ''
    THEN 'applied-exactly'
  ELSE 'unexpected-definition'
END AS dispatch_authority_migration
FROM (SELECT 1) AS probe
LEFT JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = to_regclass($1::text)
  AND attribute.attname = 'dispatch_authorized' AND NOT attribute.attisdropped
  AND attribute.attnum > 0;
