import { randomUUID } from "node:crypto";

// In-memory erstatning for Supabase-klienten i tests: kun den del af PostgREST-query-API'et, som db-laget bruger
// (filtre, sortering, sider, indlejrede relationer, insert/update/upsert/delete). Ingen netværk eller rigtig database,
// så testene kan køre i CI uden secrets. Bruges via vi.mock("../db/supabase.js") i testfilerne.

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null; count?: number | null };

// Relationer, som selects kan indlejre: "quote_items(...)" på quotes og "quotes!inner(org_id)" på quote_items.
const RELATIONS: Record<string, { table: string; kind: "many" | "one"; localKey: string; foreignKey: string }> = {
  "construction.quotes>quote_items": { table: "construction.quote_items", kind: "many", localKey: "id", foreignKey: "quote_id" },
  "construction.quote_items>quotes": { table: "construction.quotes", kind: "one", localKey: "quote_id", foreignKey: "id" },
  "public.users>organizations": { table: "organizations", kind: "one", localKey: "org_id", foreignKey: "id" },
};

export class FakeDatabase {
  tables = new Map<string, Row[]>();

  rows(table: string): Row[] {
    const key = table.includes(".") ? table : `public.${table}`;
    if (!this.tables.has(key)) this.tables.set(key, []);
    return this.tables.get(key)!;
  }

  seed(table: string, rows: Row[]): Row[] {
    const stored = rows.map((row) => ({ id: randomUUID(), created_at: new Date().toISOString(), ...row }));
    this.rows(table).push(...stored);
    return stored;
  }

  client(schema = "public") {
    return {
      from: (table: string) => new FakeQuery(this, `${schema}.${table}`),
      schema: (name: string) => this.client(name),
    };
  }
}

type Filter = (row: Row) => boolean;

class FakeQuery implements PromiseLike<Result> {
  private filters: Filter[] = [];
  private embeds: { name: string; inner: boolean }[] = [];
  private embedFilters: { relation: string; column: string; value: unknown }[] = [];
  private orders: { column: string; ascending: boolean; nullsFirst: boolean }[] = [];
  private rangeFrom = 0;
  private rangeTo: number | null = null;
  private mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private payload: Row[] = [];
  private patch: Row = {};
  private upsertOptions: { onConflict?: string; ignoreDuplicates?: boolean } = {};
  private returning = false;
  private singleMode: "one" | "maybe" | null = null;
  private countOnly = false;

  constructor(
    private db: FakeDatabase,
    private table: string,
  ) {}

  select(columns = "*", options?: { count?: string; head?: boolean }) {
    if (this.mode === "select") {
      for (const match of columns.matchAll(/(\w+)(!inner)?(?:!\w+)?\(/g)) this.embeds.push({ name: match[1]!, inner: Boolean(match[2]) });
      this.countOnly = Boolean(options?.head);
    } else {
      this.returning = true;
    }
    return this;
  }
  insert(rows: Row | Row[]) {
    this.mode = "insert";
    this.payload = Array.isArray(rows) ? rows : [rows];
    return this;
  }
  update(patch: Row) {
    this.mode = "update";
    this.patch = patch;
    return this;
  }
  upsert(rows: Row | Row[], options: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
    this.mode = "upsert";
    this.payload = Array.isArray(rows) ? rows : [rows];
    this.upsertOptions = options;
    return this;
  }
  delete() {
    this.mode = "delete";
    return this;
  }

  // "quotes.org_id" filtrerer på en indlejret relation (som PostgREST med !inner).
  eq(column: string, value: unknown) {
    if (column.includes(".")) {
      const [relation, field] = column.split(".") as [string, string];
      this.embedFilters.push({ relation, column: field, value });
    } else {
      this.filters.push((row) => row[column] === value);
    }
    return this;
  }
  in(column: string, values: unknown[]) {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }
  gte(column: string, value: string | number) {
    this.filters.push((row) => row[column] != null && (row[column] as string | number) >= value);
    return this;
  }
  lt(column: string, value: string | number) {
    this.filters.push((row) => row[column] != null && (row[column] as string | number) < value);
    return this;
  }
  lte(column: string, value: string | number) {
    this.filters.push((row) => row[column] != null && (row[column] as string | number) <= value);
    return this;
  }
  not(column: string, operator: string, value: unknown) {
    if (operator === "is" && value === null) this.filters.push((row) => row[column] != null);
    return this;
  }
  // Kun "kolonne.ilike.*tekst*"-led, som kundesøgningen bruger.
  or(expression: string) {
    const terms = expression.split(",").map((part) => {
      const [column, , pattern] = part.split(".") as [string, string, string];
      return { column, text: pattern.replace(/\*/g, "").toLowerCase() };
    });
    this.filters.push((row) => terms.some(({ column, text }) => String(row[column] ?? "").toLowerCase().includes(text)));
    return this;
  }
  order(column: string, options: { ascending?: boolean; nullsFirst?: boolean } = {}) {
    this.orders.push({ column, ascending: options.ascending !== false, nullsFirst: options.nullsFirst ?? options.ascending === false });
    return this;
  }
  range(from: number, to: number) {
    this.rangeFrom = from;
    this.rangeTo = to;
    return this;
  }
  limit(count: number) {
    this.rangeTo = this.rangeFrom + count - 1;
    return this;
  }
  maybeSingle() {
    this.singleMode = "maybe";
    return this;
  }
  single() {
    this.singleMode = "one";
    return this;
  }

  then<A = Result, B = never>(onFulfilled?: ((value: Result) => A | PromiseLike<A>) | null, onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null) {
    return Promise.resolve()
      .then(() => this.execute())
      .then(onFulfilled, onRejected);
  }

  private withEmbeds(row: Row): Row | null {
    const result: Row = { ...row };
    for (const { name, inner } of this.embeds) {
      const relation = RELATIONS[`${this.table}>${name}`];
      if (!relation) throw new Error(`FakeDatabase: ukendt relation ${this.table} → ${name}`);
      const related = this.db.rows(relation.table).filter((r) => r[relation.foreignKey] === row[relation.localKey]);
      const filtered = related.filter((r) => this.embedFilters.every((f) => f.relation !== name || r[f.column] === f.value));
      if (inner && !filtered.length) return null;
      result[name] = relation.kind === "many" ? filtered.map((r) => ({ ...r })) : (filtered[0] ? { ...filtered[0] } : null);
    }
    return result;
  }

  private matching(): Row[] {
    return this.db.rows(this.table).filter((row) => this.filters.every((f) => f(row)));
  }

  private sorted(rows: Row[]): Row[] {
    return [...rows].sort((a, b) => {
      for (const { column, ascending, nullsFirst } of this.orders) {
        const [x, y] = [a[column], b[column]];
        if (x === y) continue;
        if (x == null) return nullsFirst ? -1 : 1;
        if (y == null) return nullsFirst ? 1 : -1;
        const result = x < y ? -1 : 1;
        return ascending ? result : -result;
      }
      return 0;
    });
  }

  private conflictKey(row: Row): string | null {
    if (!this.upsertOptions.onConflict) return null;
    return this.upsertOptions.onConflict.split(",").map((c) => String(row[c.trim()])).join("|");
  }

  private execute(): Result {
    const table = this.db.rows(this.table);
    let affected: Row[] = [];
    switch (this.mode) {
      case "insert":
        affected = this.payload.map((row) => ({ id: randomUUID(), created_at: new Date().toISOString(), ...row }));
        table.push(...affected);
        break;
      case "upsert":
        for (const row of this.payload) {
          const key = this.conflictKey(row);
          const existing = key === null ? undefined : table.find((r) => this.conflictKey(r) === key);
          if (existing) {
            if (this.upsertOptions.ignoreDuplicates) continue;
            Object.assign(existing, row);
            affected.push(existing);
          } else {
            const created = { id: randomUUID(), created_at: new Date().toISOString(), ...row };
            table.push(created);
            affected.push(created);
          }
        }
        break;
      case "update":
        affected = this.matching();
        for (const row of affected) Object.assign(row, this.patch);
        break;
      case "delete":
        affected = this.matching();
        for (const row of affected) table.splice(table.indexOf(row), 1);
        // ON DELETE CASCADE, som i skemaet: linjeposter med tilbuddet.
        if (this.table === "construction.quotes") {
          const items = this.db.rows("construction.quote_items");
          for (const item of [...items]) if (affected.some((q) => q.id === item.quote_id)) items.splice(items.indexOf(item), 1);
        }
        break;
      case "select": {
        const rows = this.sorted(this.matching())
          .map((row) => this.withEmbeds(row))
          .filter((row): row is Row => row !== null);
        if (this.countOnly) return { data: null, error: null, count: rows.length };
        affected = rows.slice(this.rangeFrom, this.rangeTo === null ? undefined : this.rangeTo + 1);
        break;
      }
    }
    const data = affected.map((row) => ({ ...row }));
    if (this.mode !== "select" && !this.returning) return { data: null, error: null };
    if (this.singleMode === "one") return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { message: `Forventede én række, fik ${data.length}` } };
    if (this.singleMode === "maybe") return data.length > 1 ? { data: null, error: { message: "Flere rækker" } } : { data: data[0] ?? null, error: null };
    return { data, error: null };
  }
}
