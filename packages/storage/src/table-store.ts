import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { eq, getTableColumns, SQL, sql } from "drizzle-orm";
import { type SQLiteColumn, SQLiteSyncDialect, type SQLiteTable } from "drizzle-orm/sqlite-core";

type Bindable<T> = { [K in keyof T]: T[K] | SQL };
type Row = Record<string, SQLOutputValue>;

const dialect = new SQLiteSyncDialect();

// Use Drizzle's column codecs and SQL builder with the built-in synchronous driver.
export class TableStore<T extends SQLiteTable & { id: SQLiteColumn }> {
  private readonly columns: Record<string, SQLiteColumn>;

  constructor(private readonly sqlite: DatabaseSync, private readonly table: T) {
    this.columns = getTableColumns(table);
  }

  get(id: string): T["$inferSelect"] | undefined {
    return this.find(eq(this.table.id, id));
  }

  find(where: SQL): T["$inferSelect"] | undefined {
    return this.list(where, [], 1)[0];
  }

  list(where?: SQL, orderBy: SQL[] = [], limit?: number): T["$inferSelect"][] {
    return this.query(sql`
      SELECT * FROM ${this.table}
      ${where ? sql`WHERE ${where}` : sql.empty()}
      ${orderBy.length ? sql`ORDER BY ${sql.join(orderBy, sql`, `)}` : sql.empty()}
      ${limit === undefined ? sql.empty() : sql`LIMIT ${limit}`}
    `);
  }

  query(query: SQL): T["$inferSelect"][] {
    const { sql: statement, params } = dialect.sqlToQuery(query);
    return this.prepareQuery(statement)(...params as SQLInputValue[]);
  }

  prepareQuery(statement: string) {
    const prepared = this.sqlite.prepare(statement);
    return (...params: SQLInputValue[]) => prepared.all(...params).map(row => this.decode(row));
  }

  insert(value: Bindable<T["$inferInsert"]>): T["$inferSelect"] {
    return this.returning(this.insertSql(value))!;
  }

  insertIfAbsent(value: Bindable<T["$inferInsert"]>, uniqueColumn: SQLiteColumn): T["$inferSelect"] | undefined {
    return this.returning(sql`${this.insertSql(value)} ON CONFLICT (${sql.identifier(uniqueColumn.name)}) DO NOTHING`);
  }

  upsert(value: Bindable<T["$inferInsert"]>): T["$inferSelect"] {
    const id = sql.identifier(this.table.id.name);
    const fields = this.fields(value).filter(([column]) => column !== this.table.id);
    const assignments = fields.map(([column]) => {
      const name = sql.identifier(column.name);
      return sql`${name} = excluded.${name}`;
    });
    return this.returning(sql`
      ${this.insertSql(value)} ON CONFLICT (${id}) DO UPDATE SET ${sql.join(assignments, sql`, `)}
    `)!;
  }

  update(where: SQL, patch: Bindable<Partial<Omit<T["$inferInsert"], "id">>>): T["$inferSelect"] | undefined {
    const fields = this.fields(patch);
    if (fields.length === 0) return this.find(where);
    const assignments = fields.map(([column, value]) => sql`${sql.identifier(column.name)} = ${value}`);
    return this.returning(sql`UPDATE ${this.table} SET ${sql.join(assignments, sql`, `)} WHERE ${where}`);
  }

  delete(where: SQL): boolean {
    const { sql: statement, params } = dialect.sqlToQuery(sql`DELETE FROM ${this.table} WHERE ${where}`);
    return Number(this.sqlite.prepare(statement).run(...params as SQLInputValue[]).changes) > 0;
  }

  deleteById(id: string): boolean {
    return this.delete(eq(this.table.id, id));
  }

  private insertSql(value: Bindable<T["$inferInsert"]>): SQL {
    const fields = this.fields(value);
    const columns = fields.map(([column]) => sql.identifier(column.name));
    const values = fields.map(([, value]) => value);
    return sql`
      INSERT INTO ${this.table} (${sql.join(columns, sql`, `)}) VALUES (${sql.join(values, sql`, `)})
    `;
  }

  private fields(value: object): [SQLiteColumn, SQL | ReturnType<typeof sql.param>][] {
    return Object.entries(value).filter(([, entry]) => entry !== undefined).map(([key, entry]) => {
      const column = Object.hasOwn(this.columns, key) ? this.columns[key] : undefined;
      if (!column) throw new Error(`Unknown column ${key}`);
      return [column, entry instanceof SQL ? entry : sql.param(entry, column)];
    });
  }

  private returning(query: SQL): T["$inferSelect"] | undefined {
    const { sql: statement, params } = dialect.sqlToQuery(sql`${query} RETURNING *`);
    const row = this.sqlite.prepare(statement).get(...params as SQLInputValue[]);
    return row && this.decode(row);
  }

  private decode(row: Row): T["$inferSelect"] {
    return Object.fromEntries(Object.entries(this.columns).map(([key, column]) => {
      const value = row[column.name];
      return [key, value === null ? null : column.mapFromDriverValue(value)];
    })) as T["$inferSelect"];
  }
}
