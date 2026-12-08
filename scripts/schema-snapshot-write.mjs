#!/usr/bin/env node
// Turns the output of scripts/schema-snapshot.sql into
// supabase/schema-snapshot/public-columns.json (stable key order, no data).
//
// Accepts: a file holding the raw jsonb value, the JSON array a SQL client
// returns ([{"tables": {...}}]), or an MCP "Below is the result of the SQL query"
// wrapper around either of those.
//
//   node scripts/schema-snapshot-write.mjs <query-output-file> [--source "production onkklullmgrdqoertngp"]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const FIELDS = ['data_type', 'udt_name', 'is_nullable', 'is_generated', 'generation_expression', 'is_identity', 'column_default'];

export function extractTables(input) {
  let raw = input;
  const start = raw.indexOf('{"result"');
  if (start > -1) raw = raw.slice(start, raw.lastIndexOf('}') + 1);
  let text = raw;
  // MCP wrapper: {"result":"...<untrusted-data-x>\n[...]\n</untrusted-data-x>..."}
  try {
    const outer = JSON.parse(raw);
    if (outer && typeof outer.result === 'string') text = outer.result;
  } catch {
    /* not wrapped */
  }
  if (text.includes('<untrusted-data-')) {
    const open = text.indexOf('[{');
    const close = text.lastIndexOf('}]');
    if (open > -1 && close > open) text = text.slice(open, close + 2);
  }
  let value = JSON.parse(text);
  if (Array.isArray(value)) value = value[0];
  if (value && value.tables) value = value.tables;
  if (!value || typeof value !== 'object') throw new Error('No tables object found in the query output');
  return value;
}

export function normaliseSnapshot(tables, source) {
  const out = {};
  for (const table of Object.keys(tables).sort()) {
    out[table] = {};
    for (const column of Object.keys(tables[table]).sort()) {
      const col = tables[table][column];
      out[table][column] = {};
      for (const field of FIELDS) {
        if (!(field in col)) throw new Error(`${table}.${column} is missing ${field}`);
        out[table][column][field] = col[field];
      }
    }
  }
  return {
    _comment:
      'Column shapes of the production public schema (information_schema.columns). Columns only: no rows, no data. Refresh with scripts/schema-snapshot.sql after any production migration, from this repo or from bigfivegroup.africa.',
    source,
    schema: 'public',
    tables: out,
  };
}

// One line per column keeps PR diffs readable.
export function formatSnapshot(snapshot) {
  const lines = ['{'];
  lines.push(` "_comment": ${JSON.stringify(snapshot._comment)},`);
  lines.push(` "source": ${JSON.stringify(snapshot.source)},`);
  lines.push(` "schema": ${JSON.stringify(snapshot.schema)},`);
  lines.push(' "tables": {');
  const tables = Object.keys(snapshot.tables);
  tables.forEach((table, ti) => {
    lines.push(`  ${JSON.stringify(table)}: {`);
    const cols = Object.keys(snapshot.tables[table]);
    cols.forEach((col, ci) => {
      lines.push(`   ${JSON.stringify(col)}: ${JSON.stringify(snapshot.tables[table][col])}${ci < cols.length - 1 ? ',' : ''}`);
    });
    lines.push(`  }${ti < tables.length - 1 ? ',' : ''}`);
  });
  lines.push(' }', '}', '');
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node scripts/schema-snapshot-write.mjs <query-output-file> [--source "..."]');
    process.exit(2);
  }
  const si = process.argv.indexOf('--source');
  const source = si > -1 ? process.argv[si + 1] : 'production (read-only SELECT)';
  const snapshot = normaliseSnapshot(extractTables(readFileSync(file, 'utf8')), source);
  const target = resolve('supabase/schema-snapshot/public-columns.json');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, formatSnapshot(snapshot));
  const tables = Object.keys(snapshot.tables);
  const columns = tables.reduce((n, t) => n + Object.keys(snapshot.tables[t]).length, 0);
  console.log(`Wrote ${target}: ${tables.length} tables, ${columns} columns`);
}
