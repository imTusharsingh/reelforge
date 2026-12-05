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
