// Yerel SQLite verisini (ayarlar, kampanyalar, leadler ve firma geçmişi) Postgres'e (Cloud SQL) bir kez taşır.
// Hedef tablolar yoksa önce uygulamayı Postgres'e karşı bir kez başlatın (db.js tabloları kurar).
//
// Kullanım (Cloud SQL Auth Proxy 127.0.0.1:5432'de açıkken):
//   PGHOST=127.0.0.1 PGUSER=leadgen PGPASSWORD=... PGDATABASE=leadgen node scripts/sqlite-to-postgres.js
// Kaynak dosya varsayılan olarak data/leadgen.db; farklıysa DB_FILE ile verin.
//
// Tekrar çalıştırmak güvenlidir: app_state anahtarları güncellenir, geçmiş olayları dedupe_key ile
// atlanır. Gmail token'ları taşınmaz; Cloud Run'da Gmail'i yeniden bağlayın.
const path = require('path');
const Database = require('better-sqlite3');
const { Client } = require('pg');

async function main() {
  const file = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'leadgen.db');
  const src = new Database(file, { readonly: true });
  const pg = new Client(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {});
  await pg.connect();

  const state = src.prepare('SELECT key, value, updated_at FROM app_state').all();
  for (const r of state) {
    await pg.query(`INSERT INTO app_state (key, value, updated_at) VALUES ($1, $2, $3)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [r.key, r.value, r.updated_at]);
  }

  // Kampanyalar ve leadler (satır bazında; eski yapıdaki veritabanında bu tablolar yoktur, app_state ile taşınır).
  const records = {};
  for (const [table, extra] of [['campaigns', []], ['leads', ['campaign_id', 'email', 'status']]]) {
    if (!src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue;
    const fields = ['id', 'profile_id', ...extra, 'data', 'version', 'updated_at'];
    records[table] = 0;
    for (const r of src.prepare(`SELECT ${fields.join(', ')} FROM ${table}`).all()) {
      records[table] += (await pg.query(`INSERT INTO ${table} (${fields.join(', ')}) VALUES (${fields.map((_, i) => `$${i + 1}`).join(', ')})
        ON CONFLICT (id) DO NOTHING`, fields.map((f) => r[f]))).rowCount;
    }
  }

  const cols = ['profile_id', 'company_key', 'company_name', 'company_domain', 'campaign_id', 'campaign_name', 'lead_id',
    'contact_key', 'contact_name', 'contact_title', 'contact_email', 'event_type', 'direction', 'subject', 'body', 'scenario',
    'category', 'rep', 'source', 'note', 'occurred_at', 'recorded_at', 'dedupe_key'];
  const hasHistory = src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'interaction_history'").get();
  let inserted = 0, total = 0;
  if (hasHistory) {
    const rows = src.prepare(`SELECT ${cols.join(', ')} FROM interaction_history ORDER BY id`).all();
    total = rows.length;
    const sql = `INSERT INTO interaction_history (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
      ON CONFLICT (dedupe_key) DO NOTHING`;
    for (const r of rows) inserted += (await pg.query(sql, cols.map((c) => r[c]))).rowCount;
  }

  await pg.end();
  console.log(`${Object.entries(records).map(([t, n]) => `${t}: ${n} kayıt · `).join('')}app_state: ${state.length} anahtar · interaction_history: ${inserted}/${total} olay eklendi (${total - inserted} zaten vardı)`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
