'use strict';
/**
 * Database access (PostgreSQL). In production this is Supabase Postgres via DATABASE_URL.
 * Without DATABASE_URL (local development / tests) an embedded Postgres (PGlite) is used instead,
 * stored in DATA_DIR/pgdata — the SQL is identical.
 *
 * All helpers are async. SQL uses `?` placeholders, converted to $1..$n.
 * db.tx(fn) runs fn in a transaction; every db.* call made inside it (even in nested functions)
 * uses the transaction's connection (AsyncLocalStorage).
 */
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { config } = require('./config');

const SCHEMA = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
const MIGRATIONS = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations.sql'), 'utf8');
const txStore = new AsyncLocalStorage();

// Every ARCHFLOW table lives in the "archflow" schema. Table names are qualified in each query, so the app
// does not depend on search_path — it works through any Supabase pooler (session or transaction mode).
const TABLES = [...SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS archflow\.(\w+)/g)].map((m) => m[1]);
const TABLE_RE = new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)\\s+(${TABLES.join('|')})\\b`, 'gi');
const sqlCache = new Map();
function toPg(sql) {
  let out = sqlCache.get(sql);
  if (out === undefined) {
    let i = 0;
    out = sql.replace(TABLE_RE, '$1 archflow.$2').replace(/\?/g, () => `$${++i}`);
    if (sqlCache.size < 5000) sqlCache.set(sql, out);
  }
  return out;
}
function norm(params) {
  return params.map((v) => (v === undefined || v === '' ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
}

// ---------------------------------------------------------------- drivers
let driver;
if (config.databaseUrl) {
  const pg = require('pg');
  pg.types.setTypeParser(20, (v) => Number(v)); // bigint (COUNT/SUM) -> number
  pg.types.setTypeParser(1700, (v) => Number(v)); // numeric -> number
  const ssl = /localhost|127\.0\.0\.1/.test(config.databaseUrl) || /sslmode=disable/.test(config.databaseUrl) ? false : { rejectUnauthorized: false };
  const pool = new pg.Pool({
    connectionString: config.databaseUrl, ssl,
    max: Number(process.env.DB_POOL_SIZE || (process.env.VERCEL ? 3 : 10)),
    idleTimeoutMillis: process.env.VERCEL ? 5000 : 30000,
  });
  if (process.env.VERCEL) {
    // let Vercel close idle connections before a function instance is suspended
    try { require('@vercel/functions').attachDatabasePool(pool); } catch { /* older runtime */ }
  }
  pool.on('error', (e) => console.error('[db] idle client error', e.message));
  driver = {
    name: 'postgres',
    query: (sql, params, client) => (client || pool).query(sql, params),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await txStore.run(client, fn);
        await client.query('COMMIT');
        return r;
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    },
    exec: (sql) => pool.query(sql),
    end: () => pool.end(),
  };
} else {
  const { PGlite } = require('@electric-sql/pglite');
  const dir = process.env.PGLITE_DIR || path.join(config.dataDir, 'pgdata');
  fs.mkdirSync(dir, { recursive: true });
  const parse = (v) => Number(v);
  const lite = new PGlite(dir, { parsers: { 20: parse, 1700: parse } });
  driver = {
    name: 'pglite',
    query: (sql, params, client) => (client || lite).query(sql, params),
    tx: (fn) => lite.transaction((t) => txStore.run(t, fn)),
    exec: (sql) => lite.exec(sql),
    end: () => lite.close(),
  };
}

let readyPromise = null;
/** Create the schema if it does not exist yet (idempotent; a single quick check when already present). */
function ready() {
  if (!readyPromise) {
    readyPromise = (async () => {
      const r = await driver.query(`SELECT to_regclass('archflow.${TABLES[TABLES.length - 1]}') AS t`, []);
      if (!r.rows[0] || !r.rows[0].t) await driver.exec(SCHEMA);
      // upgrades for databases created by older versions (only run when the newest change is missing)
      // Keep this check pointed at the NEWEST entry in db/migrations.sql.
      const m = await driver.query(`SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'archflow' AND table_name = 'users' AND column_name = 'verify_sent_at'`, []);
      const p = await driver.query("SELECT to_regclass('archflow.plan_payments') AS t", []);
      const d = await driver.query(`SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'archflow' AND table_name = 'orgs' AND column_name = 'subdomain'`, []);
      const ps = await driver.query("SELECT to_regclass('archflow.platform_settings') AS t", []);
      const br = await driver.query(`SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'archflow' AND table_name = 'orgs' AND column_name = 'brand_ver'`, []);
      if (!m.rows.length || !p.rows[0] || !p.rows[0].t || !d.rows.length || !ps.rows[0] || !ps.rows[0].t || !br.rows.length) await driver.exec(MIGRATIONS);
    })().catch((e) => { readyPromise = null; throw e; });
  }
  return readyPromise;
}

async function q(sql, params = []) {
  await ready();
  const client = txStore.getStore();
  if (process.env.DEBUG_SQL) console.error('[sql]', client ? 'TX' : '  ', sql.replace(/\s+/g, ' ').slice(0, 110));
  const res = await driver.query(toPg(sql), norm(params), client);
  return res;
}

const db = {
  driver: () => driver.name,
  ready,
  async get(sql, ...p) { return (await q(sql, p)).rows[0]; },
  async all(sql, ...p) { return (await q(sql, p)).rows; },
  async run(sql, ...p) {
    const r = await q(sql, p);
    return { changes: r.rowCount ?? r.affectedRows ?? 0, rows: r.rows };
  },
  async insert(table, obj) {
    const keys = Object.keys(obj);
    const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) RETURNING id`;
    return (await db.get(sql, ...keys.map((k) => obj[k]))).id;
  },
  async update(table, id, obj) {
    const keys = Object.keys(obj);
    if (!keys.length) return;
    await db.run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => obj[k]), id);
  },
  async tx(fn) {
    await ready();
    if (txStore.getStore()) return fn();
    return driver.tx(fn);
  },
  /** Run fn outside any surrounding transaction (for background work that outlives the request). */
  outsideTx: (fn) => txStore.exit(fn),
  end: () => driver.end(),
};

module.exports = db;
