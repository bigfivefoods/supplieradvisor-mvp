/**
 * Minimal in-memory PostgREST-style fake for bank-match regression tests.
 * Supports the query shapes used by lib/banking/match-engine.ts and
 * lib/accounting/allocate.ts matchBankToInvoice. Unknown tables read empty.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

export type Row = Record<string, any>;
export type FakeDb = {
  tables: Record<string, Row[]>;
  /** Columns that do not exist on a table (selecting them returns an error). */
  missingColumns?: Record<string, string[]>;
  log: Array<{ table: string; op: string; payload?: any }>;
  selects: Array<{ table: string; columns: string }>;
};

export const fakeDb: FakeDb = { tables: {}, log: [], selects: [] };

export function resetFakeDb(tables: Record<string, Row[]>, missingColumns?: Record<string, string[]>) {
  fakeDb.tables = JSON.parse(JSON.stringify(tables));
  fakeDb.missingColumns = missingColumns;
  fakeDb.log = [];
  fakeDb.selects = [];
}

let nextId = 1000;

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

class Query implements PromiseLike<{ data: any; error: any }> {
  private filters: Array<(r: Row) => boolean> = [];
  private op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  private payload: any = null;
  private columns = '*';
  private singleMode: 'none' | 'single' | 'maybe' = 'none';
  private limitN: number | null = null;
  private orderBy: { col: string; asc: boolean } | null = null;
  private wantRows = false;

  constructor(private table: string) {}

  select(columns = '*') {
    if (this.op !== 'select') this.wantRows = true;
    this.columns = columns;
    fakeDb.selects.push({ table: this.table, columns });
    return this;
  }
  insert(payload: any) {
    this.op = 'insert';
    this.payload = payload;
    return this;
  }
  update(payload: any) {
    this.op = 'update';
    this.payload = payload;
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  eq(col: string, val: any) {
    this.filters.push((r) => String(r[col]) === String(val));
    return this;
  }
  neq(col: string, val: any) {
    this.filters.push((r) => String(r[col]) !== String(val));
    return this;
  }
  in(col: string, vals: any[]) {
    const set = new Set(vals.map(String));
    this.filters.push((r) => set.has(String(r[col])));
    return this;
  }
  is(col: string, val: any) {
    this.filters.push((r) => (val === null ? r[col] == null : r[col] === val));
    return this;
  }
  gt(col: string, val: any) {
    this.filters.push((r) => Number(r[col]) > Number(val));
    return this;
  }
  gte(col: string, val: any) {
    this.filters.push((r) => r[col] >= val);
    return this;
  }
  lt(col: string, val: any) {
    this.filters.push((r) => Number(r[col]) < Number(val));
    return this;
  }
  lte(col: string, val: any) {
    this.filters.push((r) => r[col] <= val);
    return this;
  }
  ilike(col: string, pattern: string) {
    const p = String(pattern).toLowerCase().replace(/%/g, '');
    this.filters.push((r) => String(r[col] ?? '').toLowerCase().includes(p));
    return this;
  }
  like(col: string, pattern: string) {
    return this.ilike(col, pattern);
  }
  contains() {
    return this;
  }
  not(col: string, oper: string, val: any) {
    if (oper === 'is' && val === null) this.filters.push((r) => r[col] != null);
    return this;
  }
  or(expr: string) {
    const parts = splitTop(expr).map((p) => {
      const [col, oper, ...rest] = p.split('.');
      const val = rest.join('.');
      return (r: Row) => {
        if (oper === 'eq') return String(r[col]) === val;
        if (oper === 'is' && val === 'null') return r[col] == null;
        return false;
      };
    });
    this.filters.push((r) => parts.some((f) => f(r)));
    return this;
  }
  filter(col: string, oper: string, val: any) {
    const key = col.includes('->>') ? col.split('->>')[1] : col;
    this.filters.push((r) => {
      const v = col.includes('->>') ? (r[col.split('->>')[0]] || {})[key] : r[col];
      if (oper === 'eq') return String(v) === String(val);
      return true;
    });
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) {
    this.orderBy = { col, asc: opts?.ascending !== false };
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  range() {
    return this;
  }
  maybeSingle() {
    this.singleMode = 'maybe';
    return this;
  }
  single() {
    this.singleMode = 'single';
    return this;
  }

  private run(): { data: any; error: any } {
    const rows = (fakeDb.tables[this.table] ||= []);
    if (this.op === 'select') {
      const missing = fakeDb.missingColumns?.[this.table] || [];
      const cols = this.columns.split(',').map((c) => c.trim());
      const bad = cols.find((c) => missing.includes(c));
      if (bad) {
        return {
          data: null,
          error: { message: `column ${this.table}.${bad} does not exist`, code: '42703' },
        };
      }
    }
    const match = (r: Row) => this.filters.every((f) => f(r));
    let result: Row[] = [];
    if (this.op === 'select') {
      result = rows.filter(match);
      if (this.orderBy) {
        const { col, asc } = this.orderBy;
        result = [...result].sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (asc ? 1 : -1));
      }
      if (this.limitN != null) result = result.slice(0, this.limitN);
    } else if (this.op === 'insert') {
      const list = Array.isArray(this.payload) ? this.payload : [this.payload];
      for (const p of list) {
        const row = { id: p.id ?? nextId++, ...p };
        rows.push(row);
        result.push(row);
      }
      fakeDb.log.push({ table: this.table, op: 'insert', payload: this.payload });
    } else if (this.op === 'update') {
      for (const r of rows.filter(match)) {
        Object.assign(r, this.payload);
        result.push(r);
      }
      fakeDb.log.push({ table: this.table, op: 'update', payload: this.payload });
    } else if (this.op === 'delete') {
      fakeDb.tables[this.table] = rows.filter((r) => !match(r));
      fakeDb.log.push({ table: this.table, op: 'delete' });
    }
    const cloned = JSON.parse(JSON.stringify(result));
    if (this.singleMode === 'maybe') return { data: cloned[0] ?? null, error: null };
    if (this.singleMode === 'single') {
      return cloned[0]
        ? { data: cloned[0], error: null }
        : { data: null, error: { message: 'no rows' } };
    }
    return { data: cloned, error: null };
  }

  then<T1 = any, T2 = any>(
    onfulfilled?: ((v: { data: any; error: any }) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: any) => T2 | PromiseLike<T2>) | null
  ): PromiseLike<T1 | T2> {
    return Promise.resolve()
      .then(() => this.run())
      .then(onfulfilled, onrejected);
  }
}

export function getSupabaseServer() {
  return {
    from: (table: string) => new Query(table),
    rpc: async () => ({ data: null, error: null }),
  } as any;
}
