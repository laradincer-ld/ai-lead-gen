// Veritabanı katmanı: yerelde SQLite (data/leadgen.db), GCP'de PostgreSQL (Cloud SQL).
// DATABASE_URL veya PGHOST tanımlıysa Postgres kullanılır. Sorgular iki motorda da çalışan
// ortak SQL ile yazılır; yer tutucu olarak `?` kullanılır, Postgres için $1, $2… çevrilir.
const path = require('path');

const usePostgres = Boolean(process.env.DATABASE_URL || process.env.PGHOST);

const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS interaction_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id TEXT NOT NULL, company_key TEXT NOT NULL, company_name TEXT, company_domain TEXT,
    campaign_id INTEGER, campaign_name TEXT, lead_id INTEGER,
    contact_key TEXT, contact_name TEXT, contact_title TEXT, contact_email TEXT,
    event_type TEXT NOT NULL, direction TEXT, subject TEXT, body TEXT, scenario TEXT, category TEXT,
    rep TEXT, source TEXT, note TEXT,
    occurred_at TEXT NOT NULL, recorded_at TEXT, dedupe_key TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS idx_history_company ON interaction_history(profile_id, company_key, occurred_at);
  CREATE TRIGGER IF NOT EXISTS interaction_history_no_update BEFORE UPDATE ON interaction_history
    BEGIN SELECT RAISE(ABORT, 'interaction_history silinmez/değiştirilemez; yeni olay ekleyin'); END;
  CREATE TRIGGER IF NOT EXISTS interaction_history_no_delete BEFORE DELETE ON interaction_history
    BEGIN SELECT RAISE(ABORT, 'interaction_history silinmez/değiştirilemez; yeni olay ekleyin'); END;
  CREATE TABLE IF NOT EXISTS oauth_tokens (
    email TEXT PRIMARY KEY,
    refresh_token_enc TEXT NOT NULL,
    scope TEXT,
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS crm_log (
    dedupe_key TEXT PRIMARY KEY, status TEXT NOT NULL, note_id TEXT, error TEXT, synced_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_runs (
    id INTEGER PRIMARY KEY, profile_id TEXT NOT NULL, campaign_id INTEGER, goal TEXT NOT NULL, status TEXT NOT NULL,
    state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, imported_at TEXT
  );
  CREATE TABLE IF NOT EXISTS assistant_chats (
    id INTEGER PRIMARY KEY, profile_id TEXT NOT NULL, campaign_id INTEGER, title TEXT NOT NULL, status TEXT NOT NULL,
    state TEXT NOT NULL, lock_until TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS prospects (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, data TEXT NOT NULL,
    verdict TEXT, reason TEXT, seconds INTEGER, decided_by TEXT, decided_at TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
    size INTEGER NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY, profile_id TEXT NOT NULL, data TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY, profile_id TEXT NOT NULL, campaign_id INTEGER, email TEXT, status TEXT,
    data TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_leads_campaign ON leads(profile_id, campaign_id);
  CREATE TABLE IF NOT EXISTS scheduled_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id TEXT NOT NULL, lead_id INTEGER NOT NULL, step INTEGER NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
    subject TEXT NOT NULL, body TEXT NOT NULL, sender_name TEXT, thread_id TEXT, in_reply_to TEXT,
    due_at TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, gmail_message_id TEXT, created_at TEXT NOT NULL, sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_sends(status, due_at);
  CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id TEXT NOT NULL, lead_id INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE, from_addr TEXT, text TEXT,
    received_at TEXT NOT NULL, bounce INTEGER NOT NULL DEFAULT 0, category TEXT, reason TEXT, draft TEXT, engine TEXT,
    created_at TEXT NOT NULL, applied_at TEXT, thread_id TEXT, extra TEXT
  );
  CREATE TABLE IF NOT EXISTS thread_meta (
    thread_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, lead_id INTEGER NOT NULL, meta TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ai_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS send_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, original_recipient TEXT,
    subject TEXT, gmail_message_id TEXT, gmail_thread_id TEXT, lead_id INTEGER, profile_id TEXT,
    sent_at TEXT NOT NULL
  );
`;

const POSTGRES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS interaction_history (
    id BIGSERIAL PRIMARY KEY,
    profile_id TEXT NOT NULL, company_key TEXT NOT NULL, company_name TEXT, company_domain TEXT,
    campaign_id BIGINT, campaign_name TEXT, lead_id BIGINT,
    contact_key TEXT, contact_name TEXT, contact_title TEXT, contact_email TEXT,
    event_type TEXT NOT NULL, direction TEXT, subject TEXT, body TEXT, scenario TEXT, category TEXT,
    rep TEXT, source TEXT, note TEXT,
    occurred_at TEXT NOT NULL, recorded_at TEXT, dedupe_key TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS idx_history_company ON interaction_history(profile_id, company_key, occurred_at);
  CREATE OR REPLACE FUNCTION interaction_history_immutable() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'interaction_history silinmez/değiştirilemez; yeni olay ekleyin'; END
  $$ LANGUAGE plpgsql;
  CREATE OR REPLACE TRIGGER interaction_history_no_change BEFORE UPDATE OR DELETE ON interaction_history
    FOR EACH ROW EXECUTE FUNCTION interaction_history_immutable();
  CREATE OR REPLACE TRIGGER interaction_history_no_truncate BEFORE TRUNCATE ON interaction_history
    FOR EACH STATEMENT EXECUTE FUNCTION interaction_history_immutable();
  CREATE TABLE IF NOT EXISTS oauth_tokens (
    email TEXT PRIMARY KEY,
    refresh_token_enc TEXT NOT NULL,
    scope TEXT,
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS crm_log (
    dedupe_key TEXT PRIMARY KEY, status TEXT NOT NULL, note_id TEXT, error TEXT, synced_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_runs (
    id BIGINT PRIMARY KEY, profile_id TEXT NOT NULL, campaign_id BIGINT, goal TEXT NOT NULL, status TEXT NOT NULL,
    state JSONB NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, imported_at TEXT
  );
  CREATE TABLE IF NOT EXISTS assistant_chats (
    id BIGINT PRIMARY KEY, profile_id TEXT NOT NULL, campaign_id BIGINT, title TEXT NOT NULL, status TEXT NOT NULL,
    state JSONB NOT NULL, lock_until TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS prospects (
    id BIGSERIAL PRIMARY KEY, profile_id TEXT NOT NULL, data JSONB NOT NULL,
    verdict TEXT, reason TEXT, seconds INTEGER, decided_by TEXT, decided_at TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attachments (
    id BIGSERIAL PRIMARY KEY, profile_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
    size INTEGER NOT NULL, data BYTEA NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS campaigns (
    id BIGINT PRIMARY KEY, profile_id TEXT NOT NULL, data JSONB NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS leads (
    id BIGINT PRIMARY KEY, profile_id TEXT NOT NULL, campaign_id BIGINT, email TEXT, status TEXT,
    data JSONB NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_leads_campaign ON leads(profile_id, campaign_id);
  CREATE TABLE IF NOT EXISTS scheduled_sends (
    id BIGSERIAL PRIMARY KEY,
    profile_id TEXT NOT NULL, lead_id BIGINT NOT NULL, step INTEGER NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
    subject TEXT NOT NULL, body TEXT NOT NULL, sender_name TEXT, thread_id TEXT, in_reply_to TEXT,
    due_at TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, gmail_message_id TEXT, created_at TEXT NOT NULL, sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_sends(status, due_at);
  CREATE TABLE IF NOT EXISTS inbox (
    id BIGSERIAL PRIMARY KEY,
    profile_id TEXT NOT NULL, lead_id BIGINT NOT NULL, message_id TEXT NOT NULL UNIQUE, from_addr TEXT, text TEXT,
    received_at TEXT NOT NULL, bounce INTEGER NOT NULL DEFAULT 0, category TEXT, reason TEXT, draft TEXT, engine TEXT,
    created_at TEXT NOT NULL, applied_at TEXT, thread_id TEXT, extra TEXT
  );
  CREATE TABLE IF NOT EXISTS thread_meta (
    thread_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, lead_id BIGINT NOT NULL, meta TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ai_usage (
    id BIGSERIAL PRIMARY KEY, kind TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS send_log (
    id BIGSERIAL PRIMARY KEY,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, original_recipient TEXT,
    subject TEXT, gmail_message_id TEXT, gmail_thread_id TEXT, lead_id BIGINT, profile_id TEXT,
    sent_at TEXT NOT NULL
  );
`;

// Sonradan eklenen sütunlar (var olan veritabanlarına açılışta eklenir).
// inbox.thread_id: lead numaraları sıfırlamadan sonra yeniden kullanıldığı için sunucu kayıtları Gmail konuşma
// kimliğiyle eşleşir; eski satırlar gönderim kaydındaki son konuşmayla doldurulur.
// inbox.extra: Claude'un yanıttan çıkardığı ek bilgiler (hatırlatma tarihi, yönlendirilen kişi), JSON.
// scheduled_sends.attachment_ids: takip mailine eklenecek dosyaların kimlikleri, JSON dizi.
// scheduled_sends.held_at: vakti geldiği hâlde gönderilemeyen takibin ilk bekletildiği an; attempts: hata veren gönderim denemesi.
const ADDED_COLUMNS = [['inbox', 'thread_id', 'TEXT'], ['inbox', 'extra', 'TEXT'], ['scheduled_sends', 'attachment_ids', 'TEXT'],
  ['scheduled_sends', 'held_at', 'TEXT'], ['scheduled_sends', 'attempts', 'INTEGER']];
const BACKFILL_INBOX_THREAD = `UPDATE inbox SET thread_id = (SELECT s.gmail_thread_id FROM send_log s
  WHERE s.lead_id = inbox.lead_id AND s.profile_id = inbox.profile_id AND s.gmail_thread_id IS NOT NULL ORDER BY s.sent_at DESC LIMIT 1)
  WHERE thread_id IS NULL`;

let sqlite = null;
let pool = null;

async function init() {
  if (usePostgres) {
    const { Pool } = require('pg');
    pool = new Pool(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {});
    await pool.query(POSTGRES_SCHEMA);
    for (const [t, c, type] of ADDED_COLUMNS) await pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${c} ${type}`);
    await pool.query(BACKFILL_INBOX_THREAD);
  } else {
    // better-sqlite3 yalnızca yerelde gerekir; Cloud Run imajında yüklenmesine gerek yok.
    const Database = require('better-sqlite3');
    const file = process.env.DB_FILE || path.join(__dirname, 'data', 'leadgen.db');
    require('fs').mkdirSync(path.dirname(file), { recursive: true });
    sqlite = new Database(file);
    sqlite.pragma('journal_mode = WAL');
    sqlite.exec(SQLITE_SCHEMA);
    for (const [t, c, type] of ADDED_COLUMNS) {
      if (!sqlite.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) sqlite.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`);
    }
    sqlite.exec(BACKFILL_INBOX_THREAD);
  }
}

const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };

// Satırları döndürür.
async function all(sql, params = []) {
  if (pool) return (await pool.query(toPg(sql), params)).rows;
  return sqlite.prepare(sql).all(...params);
}

// Etkilenen satır sayısını döndürür.
async function run(sql, params = []) {
  if (pool) return (await pool.query(toPg(sql), params)).rowCount;
  return sqlite.prepare(sql).run(...params).changes;
}

// Aynı sorguyu birden çok parametre setiyle tek işlemde çalıştırır; toplam etkilenen satırı döndürür.
async function runMany(sql, paramSets) {
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let n = 0;
      for (const p of paramSets) n += (await client.query(toPg(sql), p)).rowCount;
      await client.query('COMMIT');
      return n;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  const stmt = sqlite.prepare(sql);
  let n = 0;
  sqlite.transaction(() => { for (const p of paramSets) n += stmt.run(...p).changes; })();
  return n;
}

// Postgres JSONB değeri nesne olarak, SQLite metin olarak döner; ikisini de nesneye çevirir.
// Postgres, değeri düz metin olan bir JSONB'yi ("2026-12-14") çözülmüş metin olarak verir; o yeniden çözülemez ve
// olduğu gibi döner (canlıda arka plan görevini düşürmüştü).
const parseJson = (v) => {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
};

module.exports = { init, all, run, runMany, parseJson, engine: () => (usePostgres ? 'postgres' : 'sqlite') };
