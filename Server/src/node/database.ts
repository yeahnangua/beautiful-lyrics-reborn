import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { Database, Statement } from "../database";

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function openDatabase(path: string, migrations: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
  // Use D1's migration ledger so an imported database can be upgraded in place.
  db.exec(`CREATE TABLE IF NOT EXISTS d1_migrations(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  transaction(db, () => {
    const applied = db.prepare("SELECT 1 FROM d1_migrations WHERE name=?");
    const mark = db.prepare("INSERT INTO d1_migrations(name) VALUES(?)");
    for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
      if (applied.get(name)) continue;
      db.exec(readFileSync(join(migrations, name), "utf8"));
      mark.run(name);
    }
  });
  return db;
}

class Query implements Statement {
  constructor(readonly stmt: StatementSync, private readonly args: SQLInputValue[] = []) {}
  bind(...values: SQLInputValue[]) { return new Query(this.stmt, values); }
  async first<T>() { return (this.stmt.get(...this.args) ?? null) as T | null; }
  async run() { return this.stmt.run(...this.args); }
  async all<T>() { return this.execute<T>(); }
  execute<T>() {
    if (this.stmt.columns().length) {
      return { results: this.stmt.all(...this.args) as T[], meta: { changes: 0 } };
    }
    return { results: [], meta: { changes: Number(this.stmt.run(...this.args).changes) } };
  }
}

export function feedbackDatabase(db: DatabaseSync): Database {
  const statements = new Map<string, StatementSync>();
  return {
    prepare(sql) {
      let stmt = statements.get(sql);
      if (!stmt) {
        stmt = db.prepare(sql);
        if (statements.size >= 128) statements.delete(statements.keys().next().value!);
        statements.set(sql, stmt);
      }
      return new Query(stmt);
    },
    async batch(queries) {
      return transaction(db, () => queries.map(query => {
        if (!(query instanceof Query)) throw Error("Unknown statement");
        return query.execute();
      }));
    }
  };
}
