// Minimal D1 stand-in on node:sqlite so tests run the real SQL and the real migration.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function fakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  // vitest runs from the package directory
  db.exec(readFileSync(join(process.cwd(), "migrations", "0001_init.sql"), "utf8"));

  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...params: unknown[]) => statement(sql, params),
    run: async () => {
      db.prepare(sql).run(...(args as never[]));
      return { success: true };
    },
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
    first: async () => db.prepare(sql).get(...(args as never[])) ?? null,
  });

  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: { run: () => Promise<unknown> }[]) => {
      for (const s of statements) await s.run();
      return [];
    },
  } as unknown as D1Database;
}
