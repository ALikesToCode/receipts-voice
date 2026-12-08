// A tiny SQL interface so the same code runs in a Durable Object and in Node tests.
export interface Sql {
  all<T = Record<string, unknown>>(query: string, ...params: unknown[]): T[];
  run(query: string, ...params: unknown[]): void;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS calls (
     id TEXT PRIMARY KEY,
     call_sid TEXT NOT NULL,
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     from_tail TEXT NOT NULL DEFAULT '',
     chaos INTEGER NOT NULL DEFAULT 0,
     chaos_seq INTEGER NOT NULL DEFAULT 0,
     blind INTEGER NOT NULL DEFAULT 0,
     model TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE TABLE IF NOT EXISTS lines (
     call_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     role TEXT NOT NULL,
     text TEXT NOT NULL,
     at INTEGER NOT NULL,
     PRIMARY KEY (call_id, seq)
   )`,
  `CREATE TABLE IF NOT EXISTS bookings (
     call_id TEXT NOT NULL,
     id TEXT NOT NULL,
     patient TEXT NOT NULL,
     slot TEXT NOT NULL,
     reason TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (call_id, id)
   )`,
  `CREATE TABLE IF NOT EXISTS receipts (
     call_id TEXT NOT NULL,
     id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     kind TEXT NOT NULL,
     claim TEXT NOT NULL,
     api_said TEXT NOT NULL,
     observed TEXT NOT NULL,
     verdict TEXT NOT NULL,
     detail TEXT NOT NULL,
     booking_id TEXT,
     at INTEGER NOT NULL,
     PRIMARY KEY (call_id, id)
   )`,
  `CREATE TABLE IF NOT EXISTS gate (
     call_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     sentence TEXT NOT NULL,
     kind TEXT NOT NULL,
     decision TEXT NOT NULL,
     reason TEXT NOT NULL,
     spoken TEXT NOT NULL,
     at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS faults (
     call_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     op TEXT NOT NULL,
     fault TEXT NOT NULL,
     detail TEXT NOT NULL,
     at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS calls_started ON calls (started_at)`,
];

export function migrate(sql: Sql): void {
  for (const statement of SCHEMA) sql.run(statement);
}

/** Next sequence number for an append-only per-call table. */
export function nextSeq(sql: Sql, table: "lines" | "receipts" | "gate" | "faults", callId: string): number {
  const row = sql.all<{ n: number | null }>(`SELECT MAX(seq) AS n FROM ${table} WHERE call_id = ?`, callId)[0];
  return (row?.n ?? 0) + 1;
}

// Long enough for a call recorded for the demo video to last until judging ends.
const RETENTION_MS = 45 * 24 * 60 * 60 * 1000;

/** Delete calls, and everything attached to them, older than the retention window. */
export function pruneOldCalls(sql: Sql, now: number): void {
  const cutoff = now - RETENTION_MS;
  const old = sql.all<{ id: string }>(`SELECT id FROM calls WHERE started_at < ?`, cutoff);
  for (const { id } of old) {
    for (const table of ["lines", "bookings", "receipts", "gate", "faults"]) {
      sql.run(`DELETE FROM ${table} WHERE call_id = ?`, id);
    }
    sql.run(`DELETE FROM calls WHERE id = ?`, id);
  }
}
