import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PrismaPg } from "@prisma/adapter-pg";
import { expect, it } from "vitest";

const sql = (name: string): Promise<string> =>
  readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");

it.skipIf(!process.env.DATABASE_URL)(
  "retries recovery install after an interrupted preview",
  async () => {
    const adapter = await new PrismaPg({ connectionString: process.env.DATABASE_URL }).connect();
    const pool = adapter.underlyingDriver();
    const schema = `text_recovery_${randomUUID().replaceAll("-", "")}`;
    const connection = await pool.connect(),
      writer = await pool.connect();
    try {
      const install = await sql("20261204010000_render_and_text_recovery");
      const bootstrap = await sql("20261204020000_bootstrap_text_recovery");
      await connection.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
      const attempt = await populatedPreview(connection);
      // Frozen first transaction from the interrupted preview, independent of today's installer.
      await connection.query(`
        ALTER TABLE run_render_tasks ADD COLUMN adopt_after_expiry boolean NOT NULL DEFAULT false;
        CREATE TABLE text_recovery_work (
          workspace_id uuid NOT NULL,
          attempt_id uuid NOT NULL,
          token uuid NOT NULL DEFAULT gen_random_uuid(),
          has_spool boolean NOT NULL DEFAULT false,
          PRIMARY KEY (workspace_id, attempt_id),
          FOREIGN KEY (workspace_id, attempt_id) REFERENCES video_run_steps(workspace_id, id)
            ON DELETE CASCADE ON UPDATE CASCADE
        );
      `);
      await writer.query(
        `SET search_path TO ${schema}; BEGIN; LOCK TABLE text_attempt_evidence IN ROW EXCLUSIVE MODE`,
      );
      await expect(connection.query(install.replace("'5s'", "'20ms'"))).rejects.toMatchObject({
        code: "55P03",
      });
      await connection.query("ROLLBACK");
      await writer.query("COMMIT");

      await connection.query(install);
      await connection.query(bootstrap);
      expect(
        (await connection.query("SELECT attempt_id, has_spool FROM text_recovery_work")).rows,
      ).toEqual([{ attempt_id: attempt, has_spool: true }]);
      const oldToken = (await connection.query("SELECT token FROM text_recovery_work")).rows[0]
        ?.token;
      await connection.query(
        "INSERT INTO text_attempt_evidence VALUES ($1, $2, 3, 'REJECTED', 'fixture-arm')",
        [workspace, attempt],
      );
      expect(
        (await connection.query("SELECT token FROM text_recovery_work")).rows[0]?.token,
      ).not.toBe(oldToken);
    } finally {
      await writer.query("ROLLBACK");
      await connection.query("ROLLBACK");
      await connection.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      writer.release();
      connection.release();
      await adapter.dispose();
    }
  },
);

const workspace = randomUUID();
type PgPool = ReturnType<Awaited<ReturnType<PrismaPg["connect"]>>["underlyingDriver"]>;

async function populatedPreview(connection: Pick<PgPool, "query">): Promise<string> {
  const attempt = randomUUID();
  await connection.query(`
    CREATE TABLE run_render_tasks (id uuid PRIMARY KEY);
    CREATE TABLE video_run_steps (workspace_id uuid, id uuid, PRIMARY KEY (workspace_id, id));
    CREATE TABLE text_attempt_evidence
      (workspace_id uuid, attempt_id uuid, sequence integer, kind text, nonce text);
    CREATE TABLE text_attempt_projections (workspace_id uuid, attempt_id uuid, applied_sequence integer);
    CREATE TABLE character_templates (starter_asset_key text, license_type text, rights_holder text);
    CREATE TABLE assets (ownership text, object_key text, license_type text, rights_holder text);
  `);
  await connection.query("INSERT INTO video_run_steps VALUES ($1, $2)", [workspace, attempt]);
  await connection.query(
    "INSERT INTO text_attempt_evidence VALUES ($1, $2, 1, 'ARMED', 'fixture-arm'), ($1, $2, 2, 'OWNER_CONFIRMED', NULL)",
    [workspace, attempt],
  );
  await connection.query("INSERT INTO text_attempt_projections VALUES ($1, $2, 2)", [
    workspace,
    attempt,
  ]);
  return attempt;
}

it.skipIf(!process.env.DATABASE_URL)(
  "reindexes an applied preview preparation without changing its sender revision",
  async () => {
    const adapter = await new PrismaPg({ connectionString: process.env.DATABASE_URL }).connect();
    const pool = adapter.underlyingDriver();
    const connection = await pool.connect();
    const schema = `text_prepared_${randomUUID().replaceAll("-", "")}`;
    try {
      await connection.query(`
        CREATE SCHEMA ${schema}; SET search_path TO ${schema};
        CREATE TABLE video_runs (id uuid PRIMARY KEY, revision int);
        CREATE TABLE video_run_steps (workspace_id uuid, id uuid, state text, key text, run_id uuid);
        CREATE TABLE text_attempt_evidence (workspace_id uuid, attempt_id uuid, kind text);
        CREATE TABLE text_attempt_projections (workspace_id uuid, attempt_id uuid, applied_sequence int);
        CREATE TABLE text_recovery_work (workspace_id uuid, attempt_id uuid, has_spool boolean DEFAULT false,
          PRIMARY KEY (workspace_id, attempt_id));
      `);
      const run = randomUUID();
      await connection.query("INSERT INTO video_runs VALUES ($1, 7)", [run]);
      const prepared = randomUUID();
      const armed = randomUUID();
      const existing = randomUUID();
      const finished = randomUUID();
      await connection.query(
        `
        INSERT INTO video_run_steps VALUES
          ($1, $2, 'RUNNING', 'media:text:director', $6),
          ($1, $3, 'RUNNING', 'media:text:director', $6),
          ($1, $4, 'RUNNING', 'media:text:director', $6),
          ($1, $5, 'CANCELLED', 'media:text:director', $6)
      `,
        [workspace, prepared, armed, existing, finished, run],
      );
      await connection.query(
        `
        INSERT INTO text_attempt_evidence VALUES
          ($1, $2, 'PREPARED'), ($1, $3, 'PREPARED'), ($1, $3, 'ARMED'),
          ($1, $4, 'PREPARED'), ($1, $5, 'PREPARED'), ($1, $5, 'NOT_DISPATCHED')
      `,
        [workspace, prepared, armed, existing, finished],
      );
      await connection.query("INSERT INTO text_recovery_work VALUES ($1, $2, true)", [
        workspace,
        existing,
      ]);
      await connection.query("INSERT INTO text_attempt_projections VALUES ($1, $2, 1)", [
        workspace,
        prepared,
      ]);
      const migration = await sql("20261204090000_backfill_unarmed_text_preparations");
      await connection.query(migration);
      await connection.query(migration);
      expect(
        (await connection.query("SELECT attempt_id, has_spool FROM text_recovery_work")).rows,
      ).toEqual(
        expect.arrayContaining([
          { attempt_id: prepared, has_spool: false },
          { attempt_id: existing, has_spool: true },
        ]),
      );
      expect((await connection.query("SELECT attempt_id FROM text_recovery_work")).rowCount).toBe(
        2,
      );
      expect(
        (await connection.query("SELECT revision FROM video_runs WHERE id = $1", [run])).rows,
      ).toEqual([{ revision: 7 }]);
    } finally {
      await connection.query("ROLLBACK");
      await connection.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      connection.release();
      await adapter.dispose();
    }
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "adds retirement origin safely to preview tasks and preserves it on replay",
  async () => {
    const adapter = await new PrismaPg({ connectionString: process.env.DATABASE_URL }).connect();
    const connection = await adapter.underlyingDriver().connect();
    const schema = `render_retirement_${randomUUID().replaceAll("-", "")}`;
    try {
      await connection.query(
        `CREATE SCHEMA ${schema}; SET search_path TO ${schema}; CREATE TABLE run_render_tasks(id int primary key); INSERT INTO run_render_tasks VALUES(1)`,
      );
      const migration = await sql("20261205000000_preserve_render_retirement_origin");
      await connection.query(migration);
      expect(
        (await connection.query("SELECT verify_before_replacement FROM run_render_tasks")).rows,
      ).toEqual([{ verify_before_replacement: false }]);
      await connection.query("UPDATE run_render_tasks SET verify_before_replacement = true");
      await connection.query(migration);
      expect(
        (await connection.query("SELECT verify_before_replacement FROM run_render_tasks")).rows,
      ).toEqual([{ verify_before_replacement: true }]);
    } finally {
      await connection.query("ROLLBACK");
      await connection.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      connection.release();
      await adapter.dispose();
    }
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "keeps parked preview work dormant on migration replay and wakes it on the next evidence token",
  async () => {
    const adapter = await new PrismaPg({ connectionString: process.env.DATABASE_URL }).connect();
    const connection = await adapter.underlyingDriver().connect();
    const schema = `director_dormant_${randomUUID().replaceAll("-", "")}`;
    try {
      await connection.query(
        `CREATE SCHEMA ${schema}; SET search_path TO ${schema}; CREATE TABLE text_recovery_work(token uuid); INSERT INTO text_recovery_work VALUES(gen_random_uuid())`,
      );
      const migration = await sql("20261205010000_park_dormant_text_recovery");
      await connection.query(migration);
      expect((await connection.query("SELECT dormant FROM text_recovery_work")).rows).toEqual([
        { dormant: false },
      ]);
      await connection.query("UPDATE text_recovery_work SET dormant = true");
      await connection.query(migration);
      expect((await connection.query("SELECT dormant FROM text_recovery_work")).rows).toEqual([
        { dormant: true },
      ]);
      expect(
        (
          await connection.query(
            "UPDATE text_recovery_work SET token = gen_random_uuid() RETURNING dormant",
          )
        ).rows,
      ).toEqual([{ dormant: false }]);
    } finally {
      await connection.query("ROLLBACK");
      await connection.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      connection.release();
      await adapter.dispose();
    }
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "indexes only the runnable prefix and detects an interrupted concurrent build before rollout",
  async () => {
    const adapter = await new PrismaPg({ connectionString: process.env.DATABASE_URL }).connect();
    const db = await adapter.underlyingDriver().connect();
    const schema = `text_runnable_${randomUUID().replaceAll("-", "")}`;
    try {
      await db.query(`
        CREATE SCHEMA ${schema};
        SET search_path TO ${schema};
        CREATE TABLE text_recovery_work (
          workspace_id uuid NOT NULL, attempt_id uuid NOT NULL, token uuid NOT NULL DEFAULT gen_random_uuid(),
          last_probed_at timestamptz NOT NULL, PRIMARY KEY (workspace_id, attempt_id)
        );
        CREATE TABLE text_attempt_evidence (workspace_id uuid NOT NULL, attempt_id uuid NOT NULL, kind text NOT NULL);
        CREATE INDEX evidence_by_attempt ON text_attempt_evidence(workspace_id, attempt_id, kind);
        CREATE INDEX text_recovery_work_oldest ON text_recovery_work(workspace_id, last_probed_at, attempt_id);
      `);
      await db.query(await sql("20261205010000_park_dormant_text_recovery"));
      const ids = await db.query<{ attempt_id: string }>(
        `
        WITH ints AS (SELECT n FROM generate_series(1, 12040) AS n), work AS (
          INSERT INTO text_recovery_work(workspace_id, attempt_id, last_probed_at, dormant)
          SELECT $1, gen_random_uuid(), '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second', n <= 12000
          FROM ints RETURNING attempt_id, workspace_id, last_probed_at, dormant
        ), evidence AS (
          INSERT INTO text_attempt_evidence SELECT workspace_id, attempt_id, 'ARMED' FROM work
        )
        SELECT attempt_id FROM work WHERE NOT dormant ORDER BY last_probed_at, attempt_id
      `,
        [workspace],
      );
      const indexName = "text_recovery_work_runnable_oldest";
      const build = await sql("20261205030000_index_runnable_text_recovery");
      const validate = await sql("20261205040000_verify_runnable_text_recovery_index");
      // A failed concurrent build leaves a same-name catalog entry, but it is unusable.
      await expect(
        db.query(
          `CREATE UNIQUE INDEX CONCURRENTLY ${indexName} ON text_recovery_work(workspace_id)`,
        ),
      ).rejects.toMatchObject({ code: "23505" });
      await db.query(build);
      await expect(db.query(validate)).rejects.toThrow("invalid or mismatched");
      await db.query("ROLLBACK");
      await db.query(`DROP INDEX CONCURRENTLY ${indexName}`);
      await db.query(build);
      await db.query(validate);
      await db.query(build);
      await db.query(validate);
      await db.query("ANALYZE text_recovery_work; ANALYZE text_attempt_evidence");
      const selection = `SELECT w.attempt_id FROM text_recovery_work w
        WHERE w.workspace_id = $1 AND w.dormant = $2 AND EXISTS (
          SELECT 1 FROM text_attempt_evidence e WHERE e.workspace_id = w.workspace_id
            AND e.attempt_id = w.attempt_id AND e.kind IN ('ARMED', 'NOT_DISPATCHED')
        ) ORDER BY w.last_probed_at, w.attempt_id LIMIT $3`;
      const plan = await db.query("EXPLAIN (FORMAT JSON) " + selection, [workspace, false, 20]);
      const planJson = JSON.stringify(plan.rows);
      expect(planJson).toContain(indexName);
      expect(planJson).toMatch(/Index Cond.{0,200}dormant/u);
      const result = await db.query(selection, [workspace, false, 20]);
      expect(result.rows).toEqual(ids.rows.slice(0, 20));
      const oldest = await db.query<{ attempt_id: string }>(
        "SELECT attempt_id FROM text_recovery_work WHERE dormant ORDER BY last_probed_at LIMIT 1",
      );
      await db.query("UPDATE text_recovery_work SET token=gen_random_uuid() WHERE attempt_id=$1", [
        oldest.rows[0]?.attempt_id,
      ]);
      expect((await db.query(selection, [workspace, false, 20])).rows).toEqual([
        ...oldest.rows,
        ...ids.rows.slice(0, 19),
      ]);
    } finally {
      await db.query("ROLLBACK");
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      db.release();
      await adapter.dispose();
    }
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "clears old render grants without blocking reads or clearing current decisions",
  async () => {
    const adapter = await new PrismaPg({ connectionString: process.env.DATABASE_URL }).connect();
    const pool = adapter.underlyingDriver();
    const setup = await pool.connect(),
      migration = await pool.connect(),
      reader = await pool.connect();
    const schema = `render_grants_${randomUUID().replaceAll("-", "")}`;
    try {
      const script = (await sql("20261205020000_render_replacement_decisions")).replaceAll(
        "'5s'",
        "'15s'",
      );
      const [ddl, cleanup] = script.split(/(?<=COMMIT;)\s*(?=BEGIN;)/u);
      expect(cleanup).toBeDefined();
      await setup.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};
        CREATE TABLE run_render_tasks (id int PRIMARY KEY, replacement_authorized_actor_id uuid);
        INSERT INTO run_render_tasks SELECT n, gen_random_uuid() FROM generate_series(1,12000) AS n;`);
      await setup.query(ddl!);
      await setup.query(`UPDATE run_render_tasks SET replacement_decision_id = gen_random_uuid() WHERE id = 2;
        BEGIN; SELECT id FROM run_render_tasks WHERE id = 1 FOR UPDATE;`);
      await migration.query(`SET search_path TO ${schema}`);
      const {
        rows: [session],
      } = await migration.query("SELECT pg_backend_pid() AS pid");
      const pending = migration.query(cleanup!);
      try {
        let blocked = false;
        for (let attempts = 0; attempts < 50 && !blocked; attempts++) {
          const {
            rows: [activity],
          } = await reader.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [
            session?.pid,
          ]);
          blocked = activity?.wait_event_type === "Lock";
          if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(blocked).toBe(true);
        await reader.query(`SET search_path TO ${schema}; SET statement_timeout = 500`);
        const { rows } = await reader.query("SELECT count(*)::int AS n FROM run_render_tasks");
        expect(rows).toEqual([{ n: 12000 }]);
      } finally {
        await setup.query("COMMIT");
        await pending;
      }
      await migration.query(script);
      expect(
        (
          await reader.query(`SELECT id FROM run_render_tasks
        WHERE replacement_authorized_actor_id IS NOT NULL ORDER BY id`)
        ).rows,
      ).toEqual([{ id: 2 }]);
    } finally {
      await setup.query("ROLLBACK");
      await migration.query("ROLLBACK");
      await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      reader.release();
      migration.release();
      setup.release();
      await adapter.dispose();
    }
  },
);
