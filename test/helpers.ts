import { DatabaseSync } from "node:sqlite";
import { migrate, type Sql } from "../src/db";

export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  const sql: Sql = {
    all: <T>(query: string, ...params: unknown[]) =>
      db.prepare(query).all(...(params as never[])).map((row: object) => ({ ...row })) as T[],
    run: (query: string, ...params: unknown[]) => {
      db.prepare(query).run(...(params as never[]));
    },
  };
  migrate(sql);
  return sql;
}

/** Monday 7 December 2026, 15:00 UTC = 10:00 AM in New York. */
export const MONDAY = new Date("2026-12-07T15:00:00Z");
