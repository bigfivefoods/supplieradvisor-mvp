/**
 * Brief 129, step 4. CI guard: a PR whose migrations add or alter columns or tables must
 * also refresh supabase/schema-snapshot/public-columns.json (or say "schema-snapshot: n/a"
 * in the PR body). Pull requests only; reads git history and files, never a database.
 *
 *   PR_BODY="$BODY" npx tsx scripts/check-schema-snapshot.ts [baseRef]
 *
 * With no baseRef it diffs the PR merge commit against its first parent (HEAD^1..HEAD),
 * which is what actions/checkout gives a pull_request run with fetch-depth 2.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { checkSchemaSnapshot, parseNameStatus } from '../lib/testing/schema-snapshot-guard';

const base = process.argv[2] || 'HEAD^1';
const output = execFileSync('git', ['diff', '--name-status', '--no-renames', base, 'HEAD'], { encoding: 'utf8' });
const result = checkSchemaSnapshot({
  changedFiles: parseNameStatus(output),
  readFile: (path) => readFileSync(path, 'utf8'),
  prBody: process.env.PR_BODY,
});
console.log(result.message);
if (!result.ok) process.exit(1);
