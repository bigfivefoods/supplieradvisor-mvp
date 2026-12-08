-- READ-ONLY. Produces the column-shape snapshot committed at
-- supabase/schema-snapshot/public-columns.json.
--
-- Columns only: no rows, no data, no secrets. Run it against production with a
-- read-only SELECT (Supabase SQL editor, the Supabase MCP execute_sql, or psql),
-- then save the single jsonb value it returns with:
--
--   node scripts/schema-snapshot-write.mjs <file-with-the-query-output>
--
-- CI never connects to production. Refresh the snapshot after ANY production
-- migration, from this repo or from the bigfivegroup.africa repo.
SELECT coalesce(
  jsonb_object_agg(t.table_name, t.cols ORDER BY t.table_name),
  '{}'::jsonb
) AS tables
FROM (
  SELECT
    c.table_name,
    jsonb_object_agg(
      c.column_name,
      jsonb_build_object(
        'data_type', c.data_type,
        'udt_name', c.udt_name,
        'is_nullable', c.is_nullable,
        'is_generated', c.is_generated,
        'generation_expression', c.generation_expression,
        'is_identity', c.is_identity,
        'column_default', c.column_default
      )
      ORDER BY c.column_name
    ) AS cols
  FROM information_schema.columns c
  JOIN information_schema.tables t
    ON t.table_schema = c.table_schema
   AND t.table_name = c.table_name
   AND t.table_type = 'BASE TABLE'
  WHERE c.table_schema = 'public'
  GROUP BY c.table_name
) t;
