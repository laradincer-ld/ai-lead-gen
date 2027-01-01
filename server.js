const express = require('express');
const fs = require('fs');
const path = require('path');
const apollo = require('./apollo');
const lusha = require('./lusha');
const db = require('./db');
const auth = require('./auth');
const gmail = require('./gmail');
const llm = require('./llm');
const hunter = require('./hunter');
const hubspot = require('./hubspot');
const sequences = require('./sequences');
const optout = require('./optout');
const demo = require('./demo');
const agent = require('./agent');
const assistant = require('./assistant');
const rules = require('./public/rules.js'); // tarayıcıyla ortak iş kuralları
const digestLib = require('./digest');
const crypto = require('crypto');
const dns = require('dns');
const nodemailer = require('nodemailer');

const app = express();
// PORT ve DB_FILE ortam değişkeniyle değiştirilebilir (ör. gerçek veriye dokunmayan ayrı bir test sunucusu için).
// DATABASE_URL veya PGHOST tanımlıysa SQLite yerine Postgres kullanılır (bkz. db.js).
const PORT = Number(process.env.PORT) || 3000;

app.disable('x-powered-by');

// Güvenlik başlıkları. Sayfa satır içi olay işleyicileri kullandığı için script-src 'unsafe-inline' içerir; yine de
// dışarıya bağlantı (connect-src), çerçeveye alınma ve form hedefi kısıtlanır: sayfaya sızan bir betik veriyi başka
// bir siteye kolayca gönderemez. Referrer kapalıdır (çıkış bağlantılarındaki imzalı kod başka siteye sızmasın).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  next();
});

// Başka bir sitenin tarayıcı üzerinden bu uygulamaya yazmasını engeller (özellikle giriş kapalıyken, yerelde):
// tarayıcı, siteler arası isteklerde Origin başlığını ekler; kendi adresimizden gelmeyen yazma isteği reddedilir.
// Tarayıcı dışı istemciler (Cloud Scheduler, posta istemcilerinin tek tık çıkış isteği) Origin göndermez.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  // Çıkış sayfasındaki onay formu: referrer kapalı olduğu için tarayıcı "Origin: null" gönderir. Yetki adresteki
  // imzalı koddur (oturum ya da çerez kullanılmaz), bu yüzden köken kontrolü burada bir şey korumaz.
  if (/^\/u\//.test(req.path)) return next();
  let host = null;
  try { host = new URL(origin).host; } catch { /* "null" ya da bozuk değer */ }
  if (host && host === req.headers.host) return next();
  res.status(403).json({ error: 'Bu istek başka bir siteden geldi', code: 'CROSS_ORIGIN' });
});

// Google girişi (GOOGLE_CLIENT_ID tanımlıysa): /auth/* uçları ve sonrasındaki her şey için giriş kontrolü.
// Gövde ayrıştırma bilerek girişten SONRA gelir: oturumu olmayan biri sunucuya 25 MB'lık gövdeler işletemez.
// Giriş gerektirmeyen yollar (cron, çıkış bağlantısı) gövde kullanmaz; onlarda hiç ayrıştırılmaz.
auth.install(app);
// Demo modu: salt okunur gösterim (bkz. demo.js). Yazma istekleri gövde ayrıştırılmadan reddedilir.
if (demo.enabled()) app.use(demo.middleware);
const parseJson = express.json({ limit: '25mb' });
app.use((req, res, next) => (auth.isPublicPath(req.path) ? next() : parseJson(req, res, next)));
// Arayüzün varsayılan dili: UI_LANG=en ise sayfa <html lang="en"> ile sunulur ve dil katmanı (public/i18n.js) İngilizce
// açar. Kullanıcının tarayıcıda yaptığı dil seçimi bunu geçersiz kılar.
if (demo.uiLang() === 'en') {
  const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').replace('<html lang="tr">', '<html lang="en">');
  app.get(['/', '/index.html'], (req, res) => res.type('html').send(page));
}
app.use(express.static(path.join(__dirname, 'public')));

// Async route'larda yakalanmayan hatalar Express 4'te işlenmediği için sarmalanır.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ── Kalıcı uygulama durumu (tarayıcı localStorage'ının sunucu kopyası) ──
app.get('/api/state', wrap(async (req, res) => {
  const out = {};
  for (const r of await db.all('SELECT key, value FROM app_state')) {
    try { out[r.key] = db.parseJson(r.value); } catch { /* bozuk kayıt atlanır */ }
  }
  res.json(out);
}));

// PUT (fetch) ve POST (sendBeacon, sayfa kapanırken) aynı işi yapar
const saveStateKey = wrap(async (req, res) => {
  if (!/^[a-z_]{1,40}$/.test(req.params.key)) return res.status(400).json({ error: 'Geçersiz anahtar' });
  // Leadler ve kampanyalar artık /api/records ile satır satır saklanır; eski sürümü açık kalmış bir sekme yazamaz.
  if (req.params.key === 'leads' || req.params.key === 'campaigns') {
    return res.status(410).json({ error: 'Uygulama güncellendi; sayfayı yenileyin', code: 'RELOAD_REQUIRED' });
  }
  const value = req.body && req.body.value;
  if (value === undefined) return res.status(400).json({ error: 'value gerekli' });
  await db.run(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [req.params.key, JSON.stringify(value), new Date().toISOString()]);
  // "Tüm verileri sıfırla" leadleri siler; onlara zamanlanmış takip mailleri de iptal edilir.
  if (req.params.key === 'reset_at') await seq.cancelAll('veriler sıfırlandı');
  res.json({ success: true });
});
app.put('/api/state/:key', saveStateKey);
// sendBeacon gövdeyi application/json olarak gönderir; başka içerik türü kabul edilmez (başka sitelerin "basit" istekleri).
app.post('/api/state/:key', saveStateKey);

app.delete('/api/state/:key', wrap(async (req, res) => {
  if (!/^[a-z_]{1,40}$/.test(req.params.key)) return res.status(400).json({ error: 'Geçersiz anahtar' });
  await db.run('DELETE FROM app_state WHERE key = ?', [req.params.key]);
  res.json({ success: true });
}));

app.delete('/api/state', wrap(async (req, res) => {
  await db.run('DELETE FROM app_state');
  res.json({ success: true });
}));

// ── Leadler ve kampanyalar: satır bazında saklama ve eşitleme ──
// Eskiden app_state'te tek birer JSON dizisiydi ve her değişiklikte tarayıcı dizinin tamamını geri yazıyordu;
// iki pencere birbirinin değişikliğini eziyordu. Artık her kayıt kendi satırında, sürüm numarasıyla durur.
// Tarayıcı yalnızca değişen kayıtları, gördüğü son sürümle (base) gönderir; sürüm tutmuyorsa kayıt başkası
// tarafından değiştirilmiştir, yazılmaz ve güncel hâli "conflicts" içinde döner (sunucudaki kazanır).
// İş kuralları hâlâ tarayıcıdadır; kaydın içeriği `data` sütununda bütün olarak tutulur.
const RECORD_KINDS = {
  leads: { extra: ['campaign_id', 'email', 'status'],
    values: (d) => [Number(d.campaign_id) || null, d.email ? String(d.email).toLowerCase().trim().slice(0, 320) : null, d.status ? String(d.status).slice(0, 40) : null] },
  campaigns: { extra: [], values: () => [] }
};
const validId = (v) => Number.isSafeInteger(Number(v)) && Number(v) > 0;

app.get('/api/records', wrap(async (req, res) => {
  const profile = validProfile(req.query.profile) ? req.query.profile : 'main';
  const out = {};
  for (const kind of Object.keys(RECORD_KINDS)) {
    const rows = await db.all(`SELECT id, data, version FROM ${kind} WHERE profile_id = ? ORDER BY id`, [profile]);
    out[kind] = rows.map((r) => ({ id: Number(r.id), version: Number(r.version), data: { ...db.parseJson(r.data), id: Number(r.id) } }));
  }
  res.json(out);
}));

app.post('/api/records/sync', wrap(async (req, res) => {
  const body = req.body || {};
  const profile = validProfile(body.profile_id) ? body.profile_id : 'main';
  const now = new Date().toISOString();
  const out = {};
  for (const [kind, def] of Object.entries(RECORD_KINDS)) {
    const upsert = Array.isArray(body[kind] && body[kind].upsert) ? body[kind].upsert : [];
    const remove = Array.isArray(body[kind] && body[kind].remove) ? body[kind].remove : [];
    if (upsert.length + remove.length > 5000) return res.status(400).json({ error: 'Tek istekte en fazla 5000 kayıt' });
    if (upsert.some((u) => !u || !validId(u.id) || !u.data || typeof u.data !== 'object' || Array.isArray(u.data)) || remove.some((id) => !validId(id))) {
      return res.status(400).json({ error: `Geçersiz ${kind} kaydı` });
    }
    const applied = [], conflicts = [];
    const current = async (id) => {
      const [row] = await db.all(`SELECT data, version FROM ${kind} WHERE id = ? AND profile_id = ?`, [id, profile]);
      return row ? { id, version: Number(row.version), data: { ...db.parseJson(row.data), id } } : { id, deleted: true };
    };
    for (const u of upsert) {
      const id = Number(u.id);
      const json = JSON.stringify({ ...u.data, id });
      const cols = def.values(u.data);
      if (u.base == null) {
        const n = await db.run(`INSERT INTO ${kind} (id, profile_id, ${def.extra.map((c) => `${c}, `).join('')}data, version, updated_at)
          VALUES (?, ?, ${def.extra.map(() => '?, ').join('')}?, 1, ?) ON CONFLICT (id) DO NOTHING`, [id, profile, ...cols, json, now]);
        if (n) applied.push({ id, version: 1 }); else conflicts.push(await current(id));
      } else {
        const n = await db.run(`UPDATE ${kind} SET ${def.extra.map((c) => `${c} = ?, `).join('')}data = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND profile_id = ? AND version = ?`, [...cols, json, now, id, profile, Number(u.base)]);
        if (n) applied.push({ id, version: Number(u.base) + 1 }); else conflicts.push(await current(id));
      }
    }
    for (const id of remove) await db.run(`DELETE FROM ${kind} WHERE id = ? AND profile_id = ?`, [Number(id), profile]);
    out[kind] = { applied, removed: remove.map(Number), conflicts };
  }
  res.json(out);
}));

// "Tüm verileri sıfırla": kampanyalar ve leadler gerçekten silinir (etkileşim geçmişi ve ret listesi kalır).
app.post('/api/records/reset', wrap(async (req, res) => {
  const profile = validProfile(req.body && req.body.profile_id) ? req.body.profile_id : 'main';
  let n = 0;
  for (const kind of Object.keys(RECORD_KINDS)) n += await db.run(`DELETE FROM ${kind} WHERE profile_id = ?`, [profile]);
  await db.run('DELETE FROM attachments WHERE profile_id = ?', [profile]); // kampanyalarla birlikte ek dosyalar da
  await db.run('DELETE FROM prospects WHERE profile_id = ?', [profile]); // aday havuzu ve kararlar da
  await db.run('DELETE FROM agent_runs WHERE profile_id = ?', [profile]); // ajan çalıştırmaları (bulunan kişiler dahil)
  await db.run('DELETE FROM assistant_chats WHERE profile_id = ?', [profile]); // asistan sohbetleri (kodların karşılığı olan adlar dahil)
  res.json({ success: true, deleted: n });
}));

// Eski yapıdaki veriyi (app_state içindeki "leads" ve "campaigns" dizileri) açılışta bir kez satırlara taşır.
// Kimlikler korunur (geçmiş kayıtları onlara bağlıdır). Tekrar çalışması zararsızdır: var olan satıra dokunmaz.
// Eski dizi silinmez, "legacy_leads" / "legacy_campaigns" adıyla yedekte kalır (sıfırlamada silinir).
async function migrateRecords() {
  const moved = {};
  for (const [kind, def] of Object.entries(RECORD_KINDS)) {
    const list = await loadState(kind);
    if (list === null) continue;
    const now = new Date().toISOString();
    moved[kind] = 0;
    for (const d of Array.isArray(list) ? list : []) {
      if (!d || !validId(d.id)) continue;
      moved[kind] += await db.run(`INSERT INTO ${kind} (id, profile_id, ${def.extra.map((c) => `${c}, `).join('')}data, version, updated_at)
        VALUES (?, 'main', ${def.extra.map(() => '?, ').join('')}?, 1, ?) ON CONFLICT (id) DO NOTHING`, [Number(d.id), ...def.values(d), JSON.stringify(d), now]);
    }
    await db.run('DELETE FROM app_state WHERE key = ?', [`legacy_${kind}`]);
    await db.run('UPDATE app_state SET key = ? WHERE key = ?', [`legacy_${kind}`, kind]);
  }
  if (Object.keys(moved).length) console.log(`  Eski kayıtlar satırlara taşındı: ${Object.entries(moved).map(([k, n]) => `${k} ${n}`).join(', ')}`);
}

// ── Uygulamayı tamamen sıfırlama ──
// Şirket Profili, kampanyalar, leadler ve tüm Gmail bağlantıları silinir, oturum kapanır; uygulama ilk kurulum
// ekranından başlar. Silinmez etkileşim geçmişi (ret listesi dahil), gönderim kaydı ve AI kullanım sayacı korunur;
// böylece günlük sınırlar ve "listeden çıktı" kayıtları sıfırlamayla atlatılamaz.
app.post('/api/admin/reset', wrap(async (req, res) => {
  if (!req.body || req.body.confirm !== 'SIFIRLA') return res.status(400).json({ error: 'Onay metni eksik' });
  await db.run('DELETE FROM app_state');
  await db.run('DELETE FROM leads');
  await db.run('DELETE FROM campaigns');
  await db.run('DELETE FROM prospects');
  await db.run('DELETE FROM agent_runs');
  await db.run('DELETE FROM assistant_chats');
  await db.run('DELETE FROM attachments');
  await db.run(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)`,
    ['reset_at', JSON.stringify(new Date().toISOString()), new Date().toISOString()]);
  const gmail = await db.run('DELETE FROM oauth_tokens');
  await seq.cancelAll('veriler sıfırlandı');
  auth.clearSession(res);
  res.json({ success: true, gmail_disconnected: gmail, auth_enabled: auth.enabled() });
}));

// ── Firma bazlı etkileşim geçmişi (silinmez) ──
// app_state'ten ayrı tutulur: "Sıfırla" ve /api/state silmeleri bu tabloya dokunmaz. Tetikleyiciler
// UPDATE/DELETE'i veritabanı seviyesinde engeller (bkz. db.js); düzeltme gerekirse yeni bir olay eklenir.
// Kayıtlar kişiye değil firmaya (company_key) bağlıdır; kişi ayrılsa da firma geçmişi kalır.
const HISTORY_EVENTS = {
  email_approved: 'Mail onaylandı', email_sent: 'Mail gönderildi', email_opened: 'Mail açıldı',
  email_bounced: 'Mail ulaşmadı (bounce)', reply_received: 'Yanıt geldi', reply_sent: 'Yanıta cevap gönderildi', auto_reply: 'Otomatik yanıt (ofis dışı)',
  contact_left: 'Kişi şirketten ayrıldı', contact_active: 'Ayrıldı işareti geri alındı',
  opt_out: 'Listeden çıkma talebi (bir daha yazılmaz)', opt_out_revoked: 'Listeden çıkma kaydı geri alındı',
  handoff: 'Satış temsilcisine devredildi (tanıştırma maili)', rep_changed: 'Temsilci elle değiştirildi',
  // Arama listesinden işaretlenen telefon araması: sonucu `category`, temsilcinin notu `note` alanında durur.
  call_logged: 'Telefon araması'
};
const HISTORY_FIELDS = ['profile_id', 'company_key', 'company_name', 'company_domain', 'campaign_id', 'campaign_name', 'lead_id',
  'contact_key', 'contact_name', 'contact_title', 'contact_email', 'event_type', 'direction', 'subject', 'body', 'scenario',
  'category', 'rep', 'source', 'note', 'occurred_at', 'dedupe_key', 'recorded_at'];
const INSERT_HISTORY = `INSERT INTO interaction_history (${HISTORY_FIELDS.join(', ')})
  VALUES (${HISTORY_FIELDS.map(() => '?').join(', ')}) ON CONFLICT (dedupe_key) DO NOTHING`;
const validProfile = (p) => /^[a-z0-9_]{1,30}$/.test(String(p || ''));

// Toplu ekleme. dedupe_key aynı olay tekrar gelirse (yeniden deneme, açılıştaki geriye dönük doldurma) yok sayılır.
app.post('/api/history', wrap(async (req, res) => {
  const events = Array.isArray(req.body && req.body.events) ? req.body.events : [];
  if (!events.length || events.length > 1000) return res.status(400).json({ error: 'events (1-1000) gerekli' });
  const now = new Date().toISOString();
  const rows = [];
  for (const e of events) {
    if (!e || !validProfile(e.profile_id) || !HISTORY_EVENTS[e.event_type] || !e.company_key || !e.occurred_at) {
      return res.status(400).json({ error: 'Geçersiz olay', event: e && e.event_type });
    }
    // Ret listesi bu olaylardaki adresten türetilir ve arayüzde gösterilir; bozuk adres kabul edilmez.
    if (/^opt_out/.test(e.event_type) && !EMAIL_RE.test(String(e.contact_email || '').trim())) {
      return res.status(400).json({ error: 'Ret kaydı için geçerli bir e-posta adresi gerekli', event: e.event_type });
    }
    rows.push(HISTORY_FIELDS.map((f) => {
      if (f === 'recorded_at') return now;
      const v = e[f] === undefined || e[f] === '' ? null : e[f];
      return (f === 'campaign_id' || f === 'lead_id') ? (v == null ? null : Number(v) || null) : v;
    }));
  }
  const inserted = await db.runMany(INSERT_HISTORY, rows);
  res.json({ success: true, inserted, ignored: rows.length - inserted });
  if (inserted) mirrorHistoryToCrm(); // yanıtı bekletmeden arka planda
}));

// Kişi bazında son "ayrıldı / geri alındı" olayına göre güncel durum.
async function contactStatuses(profileId, companyKey) {
  const rows = await db.all(`SELECT company_key, contact_key, event_type FROM interaction_history
    WHERE profile_id = ? AND event_type IN ('contact_left','contact_active') ${companyKey ? 'AND company_key = ?' : ''}
    ORDER BY occurred_at, id`, [profileId, companyKey].filter(Boolean));
  const out = {};
  rows.forEach((r) => { out[`${r.company_key}|${r.contact_key}`] = r.event_type === 'contact_left'; });
  return out;
}

// ── Ret (listeden çıkma) listesi ──
// Kaynak silinmez etkileşim geçmişidir: e-posta adresi başına son "opt_out / opt_out_revoked" olayı
// geçerlidir. Böylece "Tüm verileri sıfırla" ret listesini silmez ve her kampanyada geçerli olur.
async function suppressionList(profileId) {
  const rows = await db.all(`SELECT contact_email, company_name, event_type, source, note, occurred_at FROM interaction_history
    WHERE profile_id = ? AND event_type IN ('opt_out','opt_out_revoked') AND contact_email IS NOT NULL
    ORDER BY occurred_at, id`, [profileId]);
  const last = {};
  rows.forEach((r) => { last[r.contact_email.toLowerCase().trim()] = r; });
  return Object.entries(last).filter(([, r]) => r.event_type === 'opt_out')
    .map(([email, r]) => ({ email, company_name: r.company_name, source: r.source, note: r.note, occurred_at: r.occurred_at }));
}

app.get('/api/suppression', wrap(async (req, res) => {
  const profile = req.query.profile;
  if (!validProfile(profile)) return res.status(400).json({ error: 'profile gerekli' });
  res.json({ entries: await suppressionList(profile) });
}));

app.get('/api/history/companies', wrap(async (req, res) => {
  const profile = req.query.profile;
  if (!validProfile(profile)) return res.status(400).json({ error: 'profile gerekli' });
  const rows = await db.all(`
    SELECT company_key, MAX(company_name) AS company_name, MAX(company_domain) AS company_domain,
      COUNT(*) AS events, COUNT(DISTINCT contact_key) AS contacts,
      SUM(CASE WHEN event_type = 'email_sent' THEN 1 ELSE 0 END) AS sent,
      SUM(CASE WHEN event_type = 'reply_received' THEN 1 ELSE 0 END) AS replies,
      COUNT(DISTINCT campaign_id) AS campaigns, MAX(occurred_at) AS last_at
    FROM interaction_history WHERE profile_id = ? GROUP BY company_key ORDER BY last_at DESC`, [profile]);
  const left = await contactStatuses(profile);
  // Postgres sayıları (bigint) metin döndürür; ikisinde de sayıya çevrilir.
  const companies = rows.map((c) => ({
    ...c, events: Number(c.events), contacts: Number(c.contacts), sent: Number(c.sent), replies: Number(c.replies),
    campaigns: Number(c.campaigns),
    contacts_left: Object.entries(left).filter(([k, v]) => v && k.startsWith(c.company_key + '|')).length
  }));
  res.json({ companies });
}));

app.get('/api/history/company', wrap(async (req, res) => {
  const { profile, key } = req.query;
  if (!validProfile(profile) || !key) return res.status(400).json({ error: 'profile ve key gerekli' });
  const events = await db.all(`SELECT * FROM interaction_history WHERE profile_id = ? AND company_key = ?
    ORDER BY occurred_at DESC, id DESC`, [profile, key]);
  const left = await contactStatuses(profile, key);
  const contacts = {};
  [...events].reverse().forEach((e) => {
    if (!e.contact_key) return;
    const c = contacts[e.contact_key] || (contacts[e.contact_key] = { contact_key: e.contact_key, events: 0, last_at: null });
    if (e.contact_name) c.contact_name = e.contact_name;
    if (e.contact_title) c.contact_title = e.contact_title;
    if (e.contact_email) c.contact_email = e.contact_email;
    c.events++;
    c.last_at = e.occurred_at;
    c.left = Boolean(left[`${key}|${e.contact_key}`]);
  });
  res.json({ events, contacts: Object.values(contacts), labels: HISTORY_EVENTS });
}));

// Excel'in Türkçe karakterleri doğru açması için UTF-8 BOM ile.
app.get('/api/history/export.csv', wrap(async (req, res) => {
  const { profile, key } = req.query;
  if (!validProfile(profile)) return res.status(400).json({ error: 'profile gerekli' });
  const rows = await db.all(`SELECT * FROM interaction_history WHERE profile_id = ? ${key ? 'AND company_key = ?' : ''}
    ORDER BY company_key, occurred_at, id`, [profile, key].filter(Boolean));
  const cols = [['occurred_at', 'Zaman'], ['company_name', 'Firma'], ['company_domain', 'Domain'], ['campaign_name', 'Kampanya'],
    ['contact_name', 'Kişi'], ['contact_title', 'Unvan'], ['contact_email', 'E-posta'], ['event_type', 'Olay'], ['direction', 'Yön'],
    ['scenario', 'Senaryo'], ['subject', 'Konu'], ['body', 'İçerik'], ['category', 'Yanıt sınıfı'], ['rep', 'Temsilci'],
    ['source', 'Kaynak'], ['note', 'Not'], ['recorded_at', 'Kayıt zamanı']];
  // = + - @ ile başlayan hücreyi Excel formül sayar (yanıt metni dışarıdan gelir); başına ' konarak metin yapılır.
  const cell = rules.csvCell;
  // Zaman ISO (UTC) saklanır; CSV'de Türkiye saatiyle okunur biçimde verilir.
  const trTime = (iso) => { const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' }); };
  const lines = [cols.map(([, h]) => cell(h)).join(',')];
  rows.forEach((r) => lines.push(cols.map(([f]) => cell(
    f === 'occurred_at' || f === 'recorded_at' ? trTime(r[f])
      : f === 'event_type' ? (HISTORY_EVENTS[r[f]] || r[f])
      : f === 'direction' ? ({ out: 'Giden', in: 'Gelen', internal: 'İç' }[r[f]] || '')
      : r[f])).join(',')));
  const slug = key ? String(rows[0] && (rows[0].company_domain || rows[0].company_name) || 'firma').replace(/[^\w.-]+/g, '-') : 'tum-firmalar';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="etkilesim-gecmisi-${slug}-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('﻿' + lines.join('\n'));
}));

// ── Gmail test gönderimi ──
// Yalnızca .env'deki TEST_SEND_TO (yoksa GMAIL_USER) adresine gider; alıcı istemciden alınmaz,
// bu yüzden arayüzden gerçek bir leade mail gönderilemez.
function mailConfig() {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) return null;
  const to = (process.env.TEST_SEND_TO || user).split(',').map((x) => x.trim()).filter(Boolean);
  return { user, pass, to };
}

// Gmail bağlıysa test maili Gmail API'den, değilse .env'deki uygulama şifresiyle gider.
// Havuzda birden fazla kutu olabilir; test maili, alan adı kontrolü gibi tek kutuluk işler için "ana" kutu döner:
// giriş yapan hesabın kendi kutusu, yoksa ilk bağlanan kutu.
async function gmailUser(req) {
  if (!auth.enabled()) return null;
  const boxes = await auth.listMailboxes();
  const email = req.user && req.user.email;
  return boxes.includes(email) ? email : boxes[0] || null;
}

app.get('/api/mail/status', wrap(async (req, res) => {
  const g = await gmailUser(req);
  if (g) return res.json({ configured: true, via: 'gmail_api', to: (process.env.TEST_SEND_TO || g).split(',').map((x) => x.trim()) });
  const c = mailConfig();
  res.json({ configured: Boolean(c), via: c ? 'app_password' : null, to: c ? c.to : [] });
}));

app.post('/api/emails/test-send', wrap(async (req, res) => {
  const oneLine = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim();
  const subject = oneLine(req.body && req.body.subject);
  const body = String((req.body && req.body.body) || '');
  if (!subject || !body.trim()) return res.status(400).json({ error: 'Konu ve mail içeriği gerekli' });
  const originalTo = oneLine(req.body.original_to);
  const senderName = oneLine(req.body.sender_name).replace(/"/g, '');
  const text = `${body}\n\n—\nBu bir test gönderimidir; yalnızca test adresine gider.${originalTo ? ` Asıl alıcı olacaktı: ${originalTo}` : ''}`;

  const g = await gmailUser(req);
  if (g) {
    const to = (process.env.TEST_SEND_TO || g).split(',').map((x) => x.trim()).filter(Boolean);
    const r = await gmail.send(g, { to: to.join(', '), subject: `[TEST] ${subject}`, body: text, fromName: senderName });
    return res.json({ success: true, to, id: r.id });
  }
  const c = mailConfig();
  if (!c) return res.status(400).json({ error: "Gmail bağlı değil ve GMAIL_USER / GMAIL_APP_PASSWORD .env içinde tanımlı değil." });
  try {
    const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user: c.user, pass: c.pass } });
    const info = await transporter.sendMail({
      from: senderName ? `"${senderName}" <${c.user}>` : c.user, to: c.to.join(', '), subject: `[TEST] ${subject}`, text
    });
    res.json({ success: true, to: c.to, id: info.messageId });
  } catch (e) {
    res.status(502).json({ error: `Gmail gönderimi başarısız: ${e.response || e.message}` });
  }
}));

// ── Gerçek gönderim (Gmail API) ──
// Son 24 saatte DAILY_SEND_LIMIT'ten (varsayılan 30) fazla mail gönderilmez: kişisel Gmail'in
// itibarını korumak için. MAIL_REDIRECT_TO tanımlıysa tüm gönderimler o adrese yönlendirilir (test modu).
// Yalnızca sade adresler: harf, rakam ve . _ % + - (tırnak, parantez, boşluk yok). Adresler arayüzde gösterildiği ve
// dışarıdan (gelen mail, CSV, Claude çıktısı) gelebildiği için desen bilerek dardır.
const EMAIL_RE = gmail.EMAIL_RE;

// ── Ek dosyalar (sunum, vaka analizi…) ──
// Dosyalar veritabanında saklanır ve yalnızca maile eklenmek üzere okunur; uygulama bunları tarayıcıya geri sunmaz.
// Yalnızca belge ve görsel türleri kabul edilir (çalıştırılabilir dosya, arşiv, HTML yok). Dosya başına 5 MB, mail başına 15 MB.
const ATTACHMENT_TYPES = {
  pdf: 'application/pdf', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg'
};
const ATTACHMENT_MAX = 5 * 1024 * 1024;
const ATTACHMENT_MAIL_MAX = 15 * 1024 * 1024;
const attachmentIds = (v) => [...new Set((Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 5);

// Kimlikleri verilen dosyaları içerikleriyle yükler; biri bile yoksa ya da toplam boyut sınırı aşılıyorsa hata verir
// (eksik ekle mail göndermek, ekin hiç gitmemesinden daha kötü bir sürprizdir).
async function loadAttachments(profile, ids) {
  const wanted = attachmentIds(ids);
  if (!wanted.length) return [];
  const rows = await db.all(`SELECT id, name, mime, size, data FROM attachments WHERE profile_id = ? AND id IN (${wanted.map(() => '?').join(',')})`, [profile || 'main', ...wanted]);
  if (rows.length !== wanted.length) throw Object.assign(new Error('Maile eklenecek dosya bulunamadı (silinmiş olabilir)'), { status: 400, code: 'ATTACHMENT_MISSING' });
  if (rows.reduce((a, r) => a + Number(r.size), 0) > ATTACHMENT_MAIL_MAX) throw Object.assign(new Error('Ekler toplam 15 MB sınırını aşıyor'), { status: 400, code: 'ATTACHMENT_TOO_LARGE' });
  const byId = Object.fromEntries(rows.map((r) => [Number(r.id), r]));
  return wanted.map((id) => ({ name: byId[id].name, mime: byId[id].mime, data: Buffer.from(byId[id].data) }));
}

app.get('/api/attachments', wrap(async (req, res) => {
  const profile = validProfile(req.query.profile) ? req.query.profile : 'main';
  const rows = await db.all('SELECT id, name, mime, size, created_at FROM attachments WHERE profile_id = ? ORDER BY id', [profile]);
  res.json({ files: rows.map((r) => ({ ...r, id: Number(r.id), size: Number(r.size) })), max_bytes: ATTACHMENT_MAX, types: Object.keys(ATTACHMENT_TYPES) });
}));

app.post('/api/attachments', wrap(async (req, res) => {
  const profile = validProfile(req.body && req.body.profile_id) ? req.body.profile_id : 'main';
  // Yalnızca dosya adı (klasör yolu atılır); tırnak, ters bölü ve denetim karakterleri çıkarılır.
  const name = String((req.body && req.body.name) || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f"\\<>]/g, '').trim().slice(0, 120);
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1];
  const mime = ext && ATTACHMENT_TYPES[ext.toLowerCase()];
  if (!name || !mime) return res.status(400).json({ error: `Desteklenen dosya türleri: ${Object.keys(ATTACHMENT_TYPES).join(', ')}`, code: 'ATTACHMENT_TYPE' });
  const data = Buffer.from(String((req.body && req.body.data_base64) || ''), 'base64');
  if (!data.length) return res.status(400).json({ error: 'Dosya boş' });
  if (data.length > ATTACHMENT_MAX) return res.status(400).json({ error: 'Dosya 5 MB sınırını aşıyor', code: 'ATTACHMENT_TOO_LARGE' });
  const [{ n }] = await db.all('SELECT COUNT(*) AS n FROM attachments WHERE profile_id = ?', [profile]);
  if (Number(n) >= 20) return res.status(400).json({ error: 'En fazla 20 dosya saklanabilir; kullanılmayanları silin' });
  const [row] = await db.all('INSERT INTO attachments (profile_id, name, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
    [profile, name, mime, data.length, data, new Date().toISOString()]);
  res.json({ success: true, file: { id: Number(row.id), name, mime, size: data.length } });
}));

app.delete('/api/attachments/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const waiting = (await db.all(`SELECT attachment_ids FROM scheduled_sends WHERE status = 'scheduled' AND attachment_ids IS NOT NULL`))
    .some((r) => { try { return JSON.parse(r.attachment_ids).map(Number).includes(id); } catch { return false; } });
  if (waiting) return res.status(409).json({ error: 'Bu dosya zamanlanmış bir takip mailine ekli; önce o takibi durdurun', code: 'ATTACHMENT_IN_USE' });
  res.json({ success: true, deleted: await db.run('DELETE FROM attachments WHERE id = ?', [id]) });
}));

// ── Gönderen itibarını koruma ──
// Isınma: yeni bağlanan bir hesap ilk günlerde az mail atar (1–3. gün 10, 4–7. gün 20), sonra DAILY_SEND_LIMIT geçerli olur.
// Aniden yüksek hacim, yeni hesaplarda spam işaretlenmenin en sık nedenidir. WARMUP=off ile kapatılır.
async function sendLimit(sender) {
  const full = Number(process.env.DAILY_SEND_LIMIT) || 30;
  if (process.env.WARMUP === 'off') return { limit: full, warmup: null };
  const [first] = await db.all('SELECT MIN(sent_at) AS t FROM send_log WHERE sender = ?', [sender]);
  const day = first && first.t ? Math.floor((Date.now() - new Date(first.t).getTime()) / 86400000) + 1 : 1;
  const ramp = day <= 3 ? 10 : day <= 7 ? 20 : Infinity;
  return ramp < full ? { limit: ramp, warmup: { day, full_limit: full } } : { limit: full, warmup: null };
}

// Bounce freni: son 14 günde (ya da son "devam et" onayından beri) gönderilen konuşmaların en az
// BOUNCE_PAUSE_PERCENT'i (varsayılan %10) ulaşmadıysa yeni gönderim ve takipler durur. Liste kalitesi kötüyken
// göndermeye devam etmek hesabın itibarını kalıcı olarak düşürür; kullanıcı listeyi düzeltip elle devam ettirir.
const BOUNCE_WINDOW_DAYS = 14;
const BOUNCE_MIN_SENDS = 10;
async function bounceStats(sender) {
  const threshold = Number(process.env.BOUNCE_PAUSE_PERCENT) || 10;
  const d = await loadState('deliverability');
  const ack = d && d.bounce_ack && d.bounce_ack[sender];
  const windowStart = new Date(Date.now() - BOUNCE_WINDOW_DAYS * 86400000).toISOString();
  const since = ack && ack > windowStart ? ack : windowStart;
  const [s] = await db.all('SELECT COUNT(DISTINCT gmail_thread_id) AS n FROM send_log WHERE sender = ? AND sent_at >= ?', [sender, since]);
  const [b] = await db.all(`SELECT COUNT(DISTINCT thread_id) AS n FROM inbox WHERE bounce = 1 AND received_at >= ?
    AND thread_id IN (SELECT gmail_thread_id FROM send_log WHERE sender = ?)`, [since, sender]);
  const sent = Number(s.n), bounced = Number(b.n);
  const rate = sent ? Math.round(bounced / sent * 1000) / 10 : 0;
  return { sent, bounced, rate, threshold, window_days: BOUNCE_WINDOW_DAYS, since, paused: sent >= BOUNCE_MIN_SENDS && rate >= threshold };
}

// ── Gönderim kutusu havuzu ──
// Her kutunun limiti, ısınması ve bounce freni ayrıdır. İlk temas maili için kutu şöyle seçilir: aynı firmaya (alan
// adına) daha önce yazan kutu uygunsa o; değilse bugün en çok yeri kalan kutu, eşitlikte en uzun süredir yazmayan.
// Takip, cevap ve devir her zaman konuşmanın başladığı kutudan gider.
async function mailboxStatus(sender) {
  const { limit, warmup } = await sendLimit(sender);
  const [{ n, last_at: last }] = await db.all('SELECT COUNT(*) AS n, MAX(sent_at) AS last_at FROM send_log WHERE sender = ? AND sent_at >= ?', [sender, new Date(Date.now() - 86400000).toISOString()]);
  return { sender, limit, used_24h: Number(n), warmup, bounce: await bounceStats(sender), last_sent_at: last || null };
}
async function poolStatus() {
  if (!auth.enabled()) return [];
  const out = [];
  for (const sender of await auth.listMailboxes()) out.push(await mailboxStatus(sender));
  return out;
}
async function pickSender(to) {
  const boxes = await poolStatus();
  if (!boxes.length) return { error: 'GMAIL_NOT_CONNECTED' };
  const open = boxes.filter((b) => !b.bounce.paused && b.used_24h < b.limit);
  if (!open.length) {
    const paused = boxes.filter((b) => b.bounce.paused);
    if (paused.length === boxes.length) {
      const b = paused[0].bounce;
      return { error: 'BOUNCE_PAUSE', message: `${boxes.length > 1 ? 'Bütün gönderim kutularında ulaşmayan mail oranı çok yüksek' : `Son ${b.sent} gönderimin ${b.bounced} tanesi ulaşmadı (%${b.rate})`}; gönderim durduruldu. E-posta adreslerini doğrulayıp E-posta Kampanyası sayfasından devam ettirin.` };
    }
    const one = boxes.length === 1 ? boxes[0] : null;
    return { error: 'DAILY_LIMIT', message: one && one.warmup
      ? `Gönderen hesap ısınma döneminde (${one.warmup.day}. gün): 24 saatte en fazla ${one.limit} mail. 7. günden sonra günlük limit ${one.warmup.full_limit} olur.`
      : one ? `Son 24 saatte ${one.limit} mail gönderildi; günlük limit doldu. Gmail itibarını korumak için yarın devam edin.`
      : `Bütün gönderim kutularının günlük limiti doldu (${boxes.map((b) => `${b.sender}: ${b.used_24h}/${b.limit}`).join(', ')}). Yarın devam edin ya da yeni bir kutu bağlayın.` };
  }
  const domain = String(to).toLowerCase().split('@')[1] || '';
  const prior = await db.all(`SELECT sender FROM send_log WHERE LOWER(COALESCE(original_recipient, recipient)) LIKE ? ORDER BY sent_at DESC, id DESC LIMIT 1`, [`%@${domain}`]);
  const sticky = prior.length && open.find((b) => b.sender === prior[0].sender);
  if (sticky) return { sender: sticky.sender };
  open.sort((a, b) => (b.limit - b.used_24h) - (a.limit - a.used_24h) || String(a.last_sent_at || '').localeCompare(String(b.last_sent_at || '')));
  return { sender: open[0].sender };
}

app.get('/api/deliverability', wrap(async (req, res) => {
  const boxes = await poolStatus();
  if (!boxes.length) return res.json({ connected: false });
  // Üst düzey alanlar havuzun toplamıdır (tek kutuda o kutunun değerleri); kutu kutu durum `mailboxes`'tadır.
  const main = boxes.find((b) => b.bounce.paused) || boxes[0];
  res.json({ connected: true, sender: boxes[0].sender, limit: boxes.reduce((n, b) => n + b.limit, 0), used_24h: boxes.reduce((n, b) => n + b.used_24h, 0),
    warmup: boxes.length === 1 ? boxes[0].warmup : null, bounce: { ...main.bounce, paused: boxes.every((b) => b.bounce.paused) },
    mailboxes: boxes, cooldown_days: contactCooldownDays(), test_mode: Boolean(process.env.MAIL_REDIRECT_TO) });
}));

// Bir gönderim kutusunun bağlantısını keser. O kutudan başlamış konuşmaların bekleyen takipleri gönderilemez (bekletilir; 14 gün içinde yeniden bağlanmazsa düşer).
app.post('/api/mailboxes/disconnect', wrap(async (req, res) => {
  const email = String((req.body && req.body.email) || '').toLowerCase().trim();
  if (!(await auth.listMailboxes()).includes(email)) return res.status(404).json({ error: 'Bu kutu bağlı değil' });
  await auth.deleteRefreshToken(email);
  res.json({ success: true, mailboxes: await auth.listMailboxes() });
}));

// Kullanıcı listeyi düzelttikten sonra freni kaldırır; oran bu andan sonraki gönderimlerle yeniden hesaplanır.
app.post('/api/deliverability/resume', wrap(async (req, res) => {
  const boxes = auth.enabled() ? await auth.listMailboxes() : [];
  if (!boxes.length) return res.status(400).json({ error: 'Gmail bağlı değil', code: 'GMAIL_NOT_CONNECTED' });
  // Kutu verilmişse yalnızca o, verilmemişse freni çekmiş bütün kutular devam ettirilir.
  const asked = String((req.body && req.body.sender) || '').toLowerCase().trim();
  if (asked && !boxes.includes(asked)) return res.status(404).json({ error: 'Bu kutu bağlı değil' });
  const targets = asked ? [asked] : boxes;
  const sender = targets[0];
  const now = new Date().toISOString();
  const d = (await loadState('deliverability')) || {};
  const value = { ...d, bounce_ack: { ...(d.bounce_ack || {}), ...Object.fromEntries(targets.map((t) => [t, now])) } };
  await db.run(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, ['deliverability', JSON.stringify(value), new Date().toISOString()]);
  res.json({ success: true, bounce: await bounceStats(sender) });
}));

// Gönderen alan adının SPF, DKIM ve DMARC kayıtları. Bunlar eksikse Gmail ve Outlook mailleri spam'e atar ya da reddeder.
// DKIM seçicisi alan adından bilinemez; Google Workspace'in varsayılanı ("google") denenir.
async function txtRecords(name) {
  try { return (await dns.promises.resolveTxt(name)).map((parts) => parts.join('')); } catch { return []; }
}
app.get('/api/deliverability/dns', wrap(async (req, res) => {
  const sender = await gmailUser(req);
  const domain = String(req.query.domain || (sender ? sender.split('@')[1] : '')).toLowerCase().trim();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return res.status(400).json({ error: 'Geçerli bir alan adı gerekli' });
  if (['gmail.com', 'googlemail.com'].includes(domain)) {
    return res.json({ domain, personal: true, note: 'Kişisel Gmail adresi: SPF, DKIM ve DMARC Google tarafından yönetilir. Düşük hacimli denemeler için uygundur; düzenli soğuk mail için kendi alan adınızla Google Workspace hesabı kullanın.' });
  }
  const [root, dmarcTxt, dkimTxt] = await Promise.all([txtRecords(domain), txtRecords(`_dmarc.${domain}`), txtRecords(`google._domainkey.${domain}`)]);
  const spf = root.find((t) => /^v=spf1\b/i.test(t)) || null;
  const dmarc = dmarcTxt.find((t) => /^v=DMARC1\b/i.test(t)) || null;
  const policy = dmarc && (dmarc.match(/\bp=(\w+)/i) || [])[1];
  res.json({
    domain, personal: false,
    spf: { found: Boolean(spf), ok: Boolean(spf && /include:_spf\.google\.com/i.test(spf)), record: spf,
      note: !spf ? 'SPF kaydı yok. Alan adınıza "v=spf1 include:_spf.google.com ~all" TXT kaydı ekleyin.'
        : /include:_spf\.google\.com/i.test(spf) ? 'SPF kaydı Google\'ı yetkilendiriyor.' : 'SPF kaydı var ama Google\'ı (include:_spf.google.com) içermiyor; Gmail\'den giden mailler SPF\'ten geçmez.' },
    dkim: { found: dkimTxt.length > 0, ok: dkimTxt.length > 0,
      note: dkimTxt.length ? 'DKIM anahtarı bulundu (seçici: google).' : 'Varsayılan "google" seçicisinde DKIM anahtarı bulunamadı. Google Admin → Uygulamalar → Gmail → E-postanın kimliğini doğrula bölümünden DKIM\'i açın (farklı bir seçici kullanıyorsanız bu uyarı yanlış olabilir).' },
    dmarc: { found: Boolean(dmarc), ok: Boolean(dmarc), policy: policy || null, record: dmarc,
      note: !dmarc ? 'DMARC kaydı yok. "_dmarc" için en azından "v=DMARC1; p=none; rua=mailto:…" TXT kaydı ekleyin; Gmail ve Yahoo toplu gönderenlerden bunu ister.'
        : `DMARC kaydı var (politika: ${policy || 'belirtilmemiş'}).` }
  });
}));

// Aynı adrese yakın zamanda ilk temas maili gittiyse yenisi gönderilmez (farklı kampanya, sıfırlama sonrası yeniden
// yükleme…). Test modunda uygulanmaz; CONTACT_COOLDOWN_DAYS=0 ile kapatılır. Takipler ve yanıtlar bu kuralın dışındadır.
const contactCooldownDays = () => (process.env.CONTACT_COOLDOWN_DAYS === undefined || process.env.CONTACT_COOLDOWN_DAYS === '' ? 30 : Math.max(0, Number(process.env.CONTACT_COOLDOWN_DAYS) || 0));
async function recentContact(to) {
  const days = contactCooldownDays();
  if (!days || process.env.MAIL_REDIRECT_TO) return null;
  // Hangi kutudan yazıldığı fark etmez: aynı kişiye başka kutudan da yeniden yazılmaz.
  const rows = await db.all(`SELECT sent_at FROM send_log WHERE LOWER(recipient) = ? AND original_recipient IS NULL AND sent_at >= ?
    ORDER BY sent_at DESC`, [String(to).toLowerCase().trim(), new Date(Date.now() - days * 86400000).toISOString()]);
  return rows.length ? { sent_at: rows[0].sent_at, days } : null;
}

// Gmail'den izlenen gönderim: günlük limit, test yönlendirmesi ve send_log kaydı. Hem onaylı ilk mailler hem
// takip mailleri buradan geçer. threadId + inReplyTo ile aynı konuşmaya yanıt olarak gider.
// `exempt`: bize yazmış birine verilen yanıt; limit ve bounce frenine takılmaz ama kayda geçer.
async function sendTracked({ sender, to, cc, subject, body, fromName, leadId, profile, threadId, inReplyTo, exempt = false, attachmentIds: fileIds = [] }) {
  const { limit, warmup } = await sendLimit(sender);
  const since = new Date(Date.now() - 86400000).toISOString();
  const [{ n }] = await db.all('SELECT COUNT(*) AS n FROM send_log WHERE sender = ? AND sent_at >= ?', [sender, since]);
  if (!exempt && Number(n) >= limit) {
    const msg = warmup
      ? `Gönderen hesap ısınma döneminde (${warmup.day}. gün): 24 saatte en fazla ${limit} mail. 7. günden sonra günlük limit ${warmup.full_limit} olur.`
      : `Son 24 saatte ${limit} mail gönderildi; günlük limit doldu. Gmail itibarını korumak için yarın devam edin.`;
    throw Object.assign(new Error(msg), { code: 'DAILY_LIMIT', status: 429 });
  }
  if (!exempt) {
    const b = await bounceStats(sender);
    if (b.paused) {
      throw Object.assign(new Error(`Son ${b.sent} gönderimin ${b.bounced} tanesi ulaşmadı (%${b.rate}); gönderim durduruldu. E-posta adreslerini doğrulayıp E-posta Kampanyası sayfasından devam ettirin.`), { code: 'BOUNCE_PAUSE', status: 429 });
    }
  }
  const redirect = process.env.MAIL_REDIRECT_TO;
  const actualTo = redirect || to;
  // Test modunda önek "Re:"den sonra gelir ki Gmail takibi aynı konuşmada tutsun.
  const reMatch = String(subject).match(/^(re:\s*)(.*)$/i);
  const finalSubject = !redirect ? subject : reMatch ? `${reMatch[1]}[TEST → ${to}] ${reMatch[2]}` : `[TEST → ${to}] ${subject}`;
  // İlk temas ve takip maillerine alıcıya özel tek tıkla çıkış bağlantısı eklenir (temsilcinin birebir cevabına eklenmez).
  // Bağlantı biçimli sürümde Şirket Profili'ndeki metne (varsayılan "Listeden çık") gömülür; düz metin sürümünde adres açık yazılır.
  const unsub = exempt ? null : unsubUrl(String(to).toLowerCase().trim(), profile);
  const testNote = redirect ? `\n\n—\nTest modu: bu mail ${to} adresine${cc ? ` (bilgi (CC): ${cc})` : ''} gidecekti; MAIL_REDIRECT_TO nedeniyle size yönlendirildi.` : '';
  const content = unsub ? optout.withLink(body, unsub, optout.labelFor(await loadCompany()), testNote) : { text: `${body}${testNote}`, html: null };
  const files = await loadAttachments(profile, fileIds);
  const r = await gmail.send(sender, {
    to: actualTo, cc: redirect ? null : cc, subject: finalSubject, fromName, threadId, inReplyTo, unsubscribeUrl: unsub,
    optOutSubject: optout.isEnglish(await loadCompany()) ? gmail.OPT_OUT_SUBJECT_EN : gmail.OPT_OUT_SUBJECT,
    body: content.text, html: content.html, attachments: files
  });
  await db.run(`INSERT INTO send_log (sender, recipient, original_recipient, subject, gmail_message_id, gmail_thread_id, lead_id, profile_id, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [sender, actualTo, redirect ? to : null, subject, r.id, r.threadId, Number(leadId) || null, profile || null, new Date().toISOString()]);
  return { id: r.id, threadId: r.threadId, redirected_to: redirect || null, sent_count: Number(n) + 1, limit, attachments: files.map((f) => f.name) };
}

const META_FIELDS = ['company_key', 'company_name', 'company_domain', 'campaign_id', 'campaign_name', 'contact_key', 'contact_name', 'contact_title', 'contact_email', 'scenario', 'rep'];

// İnsan onayı sunucu kuralıdır: ilk mail ve takipleri yalnızca sunucudaki lead kaydında onaylanmış (human_approved) metinle,
// o kaydın adresine gider. Tarayıcı onayı kayda yazar; onaysız ya da kayıttakinden farklı metinle gelen istek reddedilir.
// Gövdenin sonuna yalnızca alt bilgi (gönderen kimliği ve ret metni) eklenebilir: onaylı metnin ardından en çok bu kadar karakter.
// Onaylı metnin arkasına yalnızca alt bilgi eklenebilir (tarayıcıda app.js → emailFooter): ayırıcı, Şirket Profili'ndeki
// gönderen kimliği, varsa sicil satırı ve ret metni. Serbest metin eklenemez. Gövde ret metnini zaten taşıyorsa ek yoktur.
// Boşluk ve satır farkı önemsenmez. Tarayıcıdaki profil eskiyse (başka pencerede değişmişse) alt bilgi tutmaz ve mail
// reddedilir; sayfa yenilenince düzelir.
const squash = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
function footerOnly(extra, company) {
  const t = String(extra || '').trim();
  if (!t) return true;
  const out = String(optout.textFor(company)).replace(/\r\n/g, '\n').trim();
  if (!t.startsWith('—\n') || !t.endsWith(out)) return false;
  const mid = squash(t.slice(1, t.length - out.length));
  if (!mid) return true;
  const identity = squash([company.legal_name || company.name, company.address, company.phone, company.website].filter(Boolean).join(' · '));
  if (!identity || !mid.startsWith(identity)) return false;
  const rest = mid.slice(identity.length).trim();
  if (!rest) return true;
  const reg = squash(company.registry_no);
  // Sicil satırı: kısa bir etiket ("MERSİS / VKN:", İngilizce mailde karşılığı) ve profildeki numara.
  return Boolean(reg) && rest.endsWith(reg) && /^[\p{L} /.]{1,40}:\s*$/u.test(rest.slice(0, rest.length - reg.length));
}
const sameText = (sent, approved, company) => {
  const a = String(approved || '').replace(/\r\n/g, '\n').trimEnd(), s = String(sent || '').replace(/\r\n/g, '\n');
  return Boolean(a) && s.startsWith(a) && footerOnly(s.slice(a.length), company);
};
async function approvalProblem(profile, leadId, { to, subject, body, steps }, company) {
  const none = { status: 403, code: 'NOT_APPROVED', error: 'Bu mail onaylanmamış; gönderilmedi. Maili E-posta Kampanyası sayfasında onaylayın.' };
  if (!validId(leadId)) return none;
  const [row] = await db.all('SELECT data FROM leads WHERE id = ? AND profile_id = ?', [Number(leadId), profile]);
  const lead = row && db.parseJson(row.data);
  if (!lead || lead.human_approved !== true) return none;
  const differs = { status: 409, code: 'APPROVAL_MISMATCH', error: 'Gönderilmek istenen mail onaylanan mailden farklı; gönderilmedi. Sayfayı yenileyip maili yeniden onaylayın.' };
  if (String(lead.email || '').toLowerCase().trim() !== String(to).toLowerCase().trim()) return differs;
  if (String(lead.ai_email_subject || '').trim() !== String(subject).trim() || !sameText(body, lead.ai_email_content, company)) return differs;
  // Takipler: her adım onaylanan bir takiple aynı metni, konuyu ve günü taşır; onaylanan bir takip yalnızca bir kez zamanlanır.
  const approved = lead.followups_enabled === false ? [] : (Array.isArray(lead.followups) ? lead.followups : []).filter((a) => a && typeof a === 'object');
  const title = (f, first) => String(f.subject || `Re: ${first}`).trim();
  const used = new Set();
  for (const f of steps) {
    const i = approved.findIndex((a, k) => !used.has(k) && sameText(f.body, a.body, company) && title(a, lead.ai_email_subject) === title(f, subject) && Number(a.day) === Number(f.day));
    if (i < 0) return differs;
    used.add(i);
  }
  return null;
}

app.post('/api/gmail/send', wrap(async (req, res) => {
  if (!(await gmailUser(req))) return res.status(400).json({ error: "Gmail bağlı değil. Kenar çubuğundan \"Gmail'i bağla\" ile bağlayın.", code: 'GMAIL_NOT_CONNECTED' });
  const { to, subject, body, sender_name, lead_id, profile_id, followups, meta, attachments } = req.body || {};
  if (!EMAIL_RE.test(String(to || ''))) return res.status(400).json({ error: 'Geçerli bir alıcı e-posta adresi gerekli' });
  if (!String(subject || '').trim() || !String(body || '').trim()) return res.status(400).json({ error: 'Konu ve içerik gerekli' });

  // Ticari ileti kuralları: her mailde gönderen kimliği ve ret yolu bulunur; listeden çıkmış kişiye yazılmaz.
  const company = await loadCompany();
  if (!company || !company.address) {
    return res.status(400).json({ error: "Gerçek gönderim için Şirket Profili'nde adres dolu olmalı", code: 'COMPANY_INCOMPLETE' });
  }
  const steps = (Array.isArray(followups) ? followups : []).slice(0, 3)
    .filter((f) => f && String(f.body || '').trim() && Number(f.day) > 0 && Number(f.day) <= 90);
  if (![body, ...steps.map((f) => f.body)].every((b) => String(b).includes(optout.textFor(company)))) {
    return res.status(400).json({ error: 'Mailde ret (listeden çıkma) satırı yok; gönderilmedi', code: 'OPTOUT_MISSING' });
  }
  const profile = validProfile(profile_id) ? profile_id : 'main';
  if ((await suppressionList(profile)).some((s) => s.email === String(to).toLowerCase().trim())) {
    return res.status(409).json({ error: `${to} listeden çıkmak istedi; bu adrese mail gönderilmez`, code: 'SUPPRESSED' });
  }

  const unapproved = await approvalProblem(profile, lead_id, { to, subject, body, steps }, company);
  if (unapproved) return res.status(unapproved.status).json({ error: unapproved.error, code: unapproved.code });

  // Ekler gönderimden önce doğrulanır: ilk mailin ya da bir takibin eki eksikse hiçbir şey gönderilmez.
  await loadAttachments(profile, attachments);
  for (const f of steps) await loadAttachments(profile, f.attachments);

  const recent = await recentContact(to);
  if (recent) {
    return res.status(409).json({ error: `${to} adresine ${new Date(recent.sent_at).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' })} tarihinde yazıldı; ${recent.days} gün dolmadan yeni bir ilk temas maili gönderilmez`, code: 'RECENTLY_CONTACTED', sent_at: recent.sent_at });
  }

  const pick = await pickSender(to);
  if (pick.error === 'GMAIL_NOT_CONNECTED') return res.status(400).json({ error: "Gmail bağlı değil. Kenar çubuğundan \"Gmail'i bağla\" ile bağlayın.", code: 'GMAIL_NOT_CONNECTED' });
  if (pick.error) return res.status(429).json({ error: pick.message, code: pick.error });
  const sender = pick.sender;
  let r;
  try {
    r = await sendTracked({ sender, to, subject, body, fromName: sender_name, leadId: lead_id, profile, attachmentIds: attachmentIds(attachments) });
  } catch (e) {
    if (e.code === 'DAILY_LIMIT' || e.code === 'BOUNCE_PAUSE') return res.status(429).json({ error: e.message, code: e.code });
    throw e;
  }
  const leadId = Number(lead_id) || null;
  if (leadId && meta && typeof meta === 'object') {
    const m = Object.fromEntries(META_FIELDS.map((f) => [f, meta[f] == null ? null : String(meta[f]).slice(0, 300)]));
    await db.run(`INSERT INTO thread_meta (thread_id, profile_id, lead_id, meta) VALUES (?, ?, ?, ?)
      ON CONFLICT (thread_id) DO UPDATE SET meta = excluded.meta`, [r.threadId, profile, leadId, JSON.stringify({ ...m, profile_id: profile, lead_id: leadId })]);
  }
  // Onaylı takip mailleri zamanlanır; yanıt gelirse arka plan görevi iptal eder.
  let scheduled = [];
  if (leadId && steps.length) {
    let inReplyTo = null;
    try { inReplyTo = await gmail.messageIdHeader(sender, r.id); } catch { /* başlık alınamazsa yine aynı konuşmaya (threadId) gider */ }
    await db.run(`UPDATE scheduled_sends SET status = 'cancelled', reason = 'yeniden gönderildi' WHERE profile_id = ? AND lead_id = ? AND status = 'scheduled'`, [profile, leadId]);
    for (const [i, f] of steps.entries()) {
      const due = new Date(Date.now() + Number(f.day) * 86400000).toISOString();
      await db.run(`INSERT INTO scheduled_sends (profile_id, lead_id, step, sender, recipient, subject, body, sender_name, thread_id, in_reply_to, due_at, status, created_at, attachment_ids)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`,
        [profile, leadId, i + 1, sender, String(to).toLowerCase().trim(), String(f.subject || `Re: ${subject}`).slice(0, 300), String(f.body), sender_name || null, r.threadId, inReplyTo, due, new Date().toISOString(),
          JSON.stringify(attachmentIds(f.attachments))]);
      scheduled.push({ step: i + 1, due_at: due });
    }
  }
  res.json({ success: true, sender, message_id: r.id, thread_id: r.threadId, redirected_to: r.redirected_to, sent_count: r.sent_count, limit: r.limit, scheduled, attachments: r.attachments });
}));

// Yanıtlar artık arka plan görevinde okunur (bkz. sequences.js, /api/inbox/sync).

// ── Maildeki tek tıkla "listeden çık" bağlantısı ──
// Her giden maile alıcıya özel imzalı bir bağlantı eklenir (APP_BASE_URL ve SESSION_SECRET tanımlıysa). Bağlantı
// giriş gerektirmez; içindeki adres imzayla korunur, başkası başka bir adresi listeden çıkaramaz.
// Sayfayı açmak tek başına kayıt yapmaz (mail tarayıcıları ve güvenlik yazılımları bağlantıları kendiliğinden açar);
// kişi düğmeye basınca ya da posta istemcisi tek tık isteğini (POST) gönderince ret listesine yazılır.
function unsubSign(payload) {
  const key = crypto.createHash('sha256').update('alg-unsub:' + (process.env.SESSION_SECRET || '')).digest();
  return crypto.createHmac('sha256', key).update(payload).digest('base64url').slice(0, 27);
}
function unsubUrl(email, profile) {
  const base = String(process.env.APP_BASE_URL || '').replace(/\/$/, '');
  if (!base || String(process.env.SESSION_SECRET || '').length < 32) return null;
  const payload = Buffer.from(JSON.stringify({ e: email, p: profile || 'main' })).toString('base64url');
  return `${base}/u/${payload}.${unsubSign(payload)}`;
}
function readUnsubToken(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig || String(process.env.SESSION_SECRET || '').length < 32) return null;
  const expected = unsubSign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return EMAIL_RE.test(String(d.e || '')) ? { email: String(d.e).toLowerCase(), profile: validProfile(d.p) ? d.p : 'main' } : null;
  } catch { return null; }
}
const htmlEscape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Çıkış sayfası alıcıya mailin diliyle açılır (Şirket Profili → mail dili).
const UNSUB_TEXT = {
  tr: { invalid: 'Bağlantı geçersiz', invalidHelp: 'Bu bağlantı tanınmadı. Listeden çıkmak için aldığınız e-postayı "Listeden çıkar" yazarak yanıtlayabilirsiniz.', invalidShort: 'Bu bağlantı tanınmadı.',
    ask: 'Listeden çıkmak istiyor musunuz?', will: (email, who) => `<strong>${email}</strong> adresine ${who} tarafından bir daha e-posta gönderilmeyecek.`, sender: 'bu gönderen', confirm: 'Evet, listeden çıkar',
    done: 'Listeden çıkarıldınız', doneBody: (email) => `<strong>${email}</strong> adresine bir daha e-posta gönderilmeyecek. Rahatsızlık verdiysek özür dileriz.` },
  en: { invalid: 'Invalid link', invalidHelp: 'This link was not recognised. To unsubscribe, reply to the email you received with "Unsubscribe".', invalidShort: 'This link was not recognised.',
    ask: 'Do you want to unsubscribe?', will: (email, who) => `${who} will not send any further emails to <strong>${email}</strong>.`, sender: 'This sender', confirm: 'Yes, unsubscribe',
    done: 'You have been unsubscribed', doneBody: (email) => `No further emails will be sent to <strong>${email}</strong>. We apologise for any inconvenience.` }
};
const unsubLang = (company) => (optout.isEnglish(company) ? 'en' : 'tr');
const unsubPage = (title, body, lang = 'tr') => `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${htmlEscape(title)}</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:80px auto;padding:0 20px;line-height:1.6;color:#1f2937">
<h2 style="font-size:22px">${htmlEscape(title)}</h2>${body}</body></html>`;

app.get('/u/:token', wrap(async (req, res) => {
  const t = readUnsubToken(req.params.token);
  const company = (await loadCompany()) || {};
  const lang = unsubLang(company), T = UNSUB_TEXT[lang];
  if (!t) return res.status(400).send(unsubPage(T.invalid, `<p>${htmlEscape(T.invalidHelp)}</p>`, lang));
  res.send(unsubPage(T.ask, `<p>${T.will(htmlEscape(t.email), htmlEscape(company.name || T.sender))}</p>
<form method="post"><button style="font-size:16px;padding:10px 20px;border:0;border-radius:8px;background:#b91c1c;color:#fff;cursor:pointer">${htmlEscape(T.confirm)}</button></form>`, lang));
}));

app.post('/u/:token', wrap(async (req, res) => {
  const t = readUnsubToken(req.params.token);
  const lang = unsubLang(await loadCompany()), T = UNSUB_TEXT[lang];
  if (!t) return res.status(400).send(unsubPage(T.invalid, `<p>${htmlEscape(T.invalidShort)}</p>`, lang));
  // Anahtar güne bağlıdır: aynı gün tekrar tıklama yeni kayıt açmaz, kayıt geri alındıktan sonraki bir talep yine yazılır.
  await seq.optOut(t.email, { source: 'link', note: 'Maildeki "listeden çık" bağlantısı', key: `link:${new Date().toISOString().slice(0, 10)}` });
  res.send(unsubPage(T.done, `<p>${T.doneBody(htmlEscape(t.email))}</p>`, lang));
}));

// ── Temsilcinin cevabını aynı konuşmaya gönderme ──
// Alıcı istemciden alınmaz: yalnızca bu hesabın daha önce yazdığı bir konuşmaya, o konuşmanın asıl alıcısına gider.
// Metni temsilci onaylar (arayüzde "gönder"e basar); AI kendiliğinden cevap göndermez.
app.post('/api/gmail/reply', wrap(async (req, res) => {
  if (!(await gmailUser(req))) return res.status(400).json({ error: "Gmail bağlı değil. Kenar çubuğundan \"Gmail'i bağla\" ile bağlayın.", code: 'GMAIL_NOT_CONNECTED' });
  const { thread_id, body, sender_name, meta, attachments } = req.body || {};
  if (!String(body || '').trim()) return res.status(400).json({ error: 'Cevap metni boş' });
  // Taslaktaki doldurulmamış yer tutucu ([gün/saat], [sunum] gibi) müşteriye gitmesin (arayüzdeki kontrolle aynı desen).
  const placeholder = String(body).match(/\[[^\]\n]{1,40}\]/);
  if (placeholder) return res.status(400).json({ error: `Cevapta doldurulmamış bir yer tutucu var: ${placeholder[0]}. Yerine gerçek bilgiyi yazın ya da o kısmı silin.`, code: 'PLACEHOLDER' });
  // Konuşma hangi kutudan başladıysa cevap da o kutudan gider.
  const [first] = await db.all(`SELECT sender, recipient, original_recipient, subject, lead_id, profile_id FROM send_log
    WHERE gmail_thread_id = ? ORDER BY sent_at, id`, [String(thread_id || '')]);
  if (!first) return res.status(404).json({ error: 'Bu konuşma uygulamadan gönderilmiş bir maile ait değil', code: 'THREAD_NOT_FOUND' });
  const sender = first.sender;
  if (!(await auth.loadRefreshToken(sender))) return res.status(400).json({ error: `Bu konuşma ${sender} kutusundan başladı ve o kutu artık bağlı değil. Kutuyu yeniden bağlayın.`, code: 'GMAIL_NOT_CONNECTED' });
  const to = String(first.original_recipient || first.recipient).toLowerCase();
  const profile = first.profile_id || 'main';
  if ((await suppressionList(profile)).some((s) => s.email === to)) {
    return res.status(409).json({ error: `${to} listeden çıkmak istedi; bu adrese mail gönderilmez`, code: 'SUPPRESSED' });
  }
  // Müşterinin son mesajına yanıt olarak gider; başlığı alınamazsa yine aynı konuşmaya (threadId) düşer.
  const [last] = await db.all('SELECT message_id FROM inbox WHERE thread_id = ? AND bounce = 0 ORDER BY received_at DESC, id DESC', [thread_id]);
  let inReplyTo = null;
  if (last) { try { inReplyTo = await gmail.messageIdHeader(sender, last.message_id); } catch { /* threadId yeterli */ } }
  const subject = `Re: ${String(first.subject || '').replace(/^\s*(re|ynt|yanıt)\s*:\s*/i, '')}`;
  const r = await sendTracked({ sender, to, subject, body: String(body), fromName: sender_name, leadId: first.lead_id, profile, threadId: thread_id, inReplyTo, exempt: true, attachmentIds: attachmentIds(attachments) });
  await seq.cancelLead(profile, Number(first.lead_id), 'reply', thread_id);
  const stored = await db.all('SELECT meta FROM thread_meta WHERE thread_id = ?', [thread_id]);
  const m = stored.length ? db.parseJson(stored[0].meta)
    : (meta && typeof meta === 'object' ? { ...Object.fromEntries(META_FIELDS.map((f) => [f, meta[f] == null ? null : String(meta[f]).slice(0, 300)])), profile_id: profile, lead_id: Number(first.lead_id) } : null);
  if (m) {
    await insertHistory(m, 'reply_sent', { direction: 'out', subject, body: String(body), source: r.redirected_to ? 'gmail_test' : 'gmail',
      note: [r.attachments.length ? `Ek: ${r.attachments.join(', ')}` : '', r.redirected_to ? `Test modu: ${r.redirected_to} adresine yönlendirildi` : ''].filter(Boolean).join(' · '),
      occurred_at: new Date().toISOString(), dedupe_key: `${profile}:reply_sent:gmail:${r.id}` });
  }
  res.json({ success: true, message_id: r.id, thread_id: r.threadId, redirected_to: r.redirected_to, attachments: r.attachments });
}));

// ── Satış temsilcisine devretme (BDR → temsilci) ──
// Tanıştırma maili müşteriye aynı konuşmadan gider, temsilci bilgidedir (CC): müşteri "tümünü yanıtla" dediğinde yanıt
// temsilcinin kutusuna da düşer. Ne müşterinin ne temsilcinin adresi istemciden alınır: müşteri konuşmanın asıl alıcısı,
// temsilci Şirket Profili'ndeki listeden adıyla bulunur. Metni kullanıcı onaylar. Temsilciye ayrıca iç özet gider.
const parseRepList = (text) => String(text || '').split('\n').map((line) => line.split(',').map((x) => x.trim()))
  .filter((p) => p[0]).map(([name, email]) => ({ name, email: String(email || '').toLowerCase() }));

app.post('/api/gmail/handoff', wrap(async (req, res) => {
  if (!(await gmailUser(req))) return res.status(400).json({ error: "Gmail bağlı değil. Kenar çubuğundan \"Gmail'i bağla\" ile bağlayın.", code: 'GMAIL_NOT_CONNECTED' });
  const { thread_id, body, rep, sender_name, meta } = req.body || {};
  if (!String(body || '').trim()) return res.status(400).json({ error: 'Tanıştırma metni boş' });
  const placeholder = String(body).match(/\[[^\]\n]{1,40}\]/);
  if (placeholder) return res.status(400).json({ error: `Metinde doldurulmamış bir yer tutucu var: ${placeholder[0]}. Yerine gerçek bilgiyi yazın ya da o kısmı silin.`, code: 'PLACEHOLDER' });
  const company = (await loadCompany()) || {};
  const wanted = String(rep || '').trim().toLocaleLowerCase('tr');
  const person = parseRepList(company.reps).find((r) => r.name.toLocaleLowerCase('tr') === wanted);
  if (!person) return res.status(400).json({ error: "Bu temsilci Şirket Profili'ndeki listede yok", code: 'REP_UNKNOWN' });
  if (!EMAIL_RE.test(person.email)) return res.status(400).json({ error: `${person.name} için Şirket Profili'nde geçerli bir e-posta adresi yok; önce onu ekleyin`, code: 'REP_EMAIL_MISSING' });
  // Konuşma hangi kutudan başladıysa cevap da o kutudan gider.
  const [first] = await db.all(`SELECT sender, recipient, original_recipient, subject, lead_id, profile_id FROM send_log
    WHERE gmail_thread_id = ? ORDER BY sent_at, id`, [String(thread_id || '')]);
  if (!first) return res.status(404).json({ error: 'Bu konuşma uygulamadan gönderilmiş bir maile ait değil', code: 'THREAD_NOT_FOUND' });
  const sender = first.sender;
  if (!(await auth.loadRefreshToken(sender))) return res.status(400).json({ error: `Bu konuşma ${sender} kutusundan başladı ve o kutu artık bağlı değil. Kutuyu yeniden bağlayın.`, code: 'GMAIL_NOT_CONNECTED' });
  const to = String(first.original_recipient || first.recipient).toLowerCase();
  const profile = first.profile_id || 'main';
  if ((await suppressionList(profile)).some((x) => x.email === to)) {
    return res.status(409).json({ error: `${to} listeden çıkmak istedi; bu adrese mail gönderilmez`, code: 'SUPPRESSED' });
  }
  const [last] = await db.all('SELECT message_id, text FROM inbox WHERE thread_id = ? AND bounce = 0 ORDER BY received_at DESC, id DESC', [thread_id]);
  let inReplyTo = null;
  if (last) { try { inReplyTo = await gmail.messageIdHeader(sender, last.message_id); } catch { /* threadId yeterli */ } }
  const subject = `Re: ${String(first.subject || '').replace(/^\s*(re|ynt|yanıt)\s*:\s*/i, '')}`;
  const r = await sendTracked({ sender, to, cc: person.email, subject, body: String(body), fromName: sender_name, leadId: first.lead_id, profile, threadId: thread_id, inReplyTo, exempt: true });
  await seq.cancelLead(profile, Number(first.lead_id), 'handoff', thread_id);
  const stored = await db.all('SELECT meta FROM thread_meta WHERE thread_id = ?', [thread_id]);
  const m = stored.length ? db.parseJson(stored[0].meta)
    : (meta && typeof meta === 'object' ? { ...Object.fromEntries(META_FIELDS.map((f) => [f, meta[f] == null ? null : String(meta[f]).slice(0, 300)])), profile_id: profile, lead_id: Number(first.lead_id) } : null);
  // Devir konuşmanın kaydına yazılır: arka plan görevi bu konuşmadaki sonraki yanıtları temsilciye iletir.
  await db.run(`INSERT INTO thread_meta (thread_id, profile_id, lead_id, meta) VALUES (?, ?, ?, ?)
    ON CONFLICT (thread_id) DO UPDATE SET meta = excluded.meta`, [String(thread_id), profile, Number(first.lead_id),
    JSON.stringify({ ...(m || { profile_id: profile, lead_id: Number(first.lead_id), contact_email: to }), handoff: { rep: person.name, rep_email: person.email, at: new Date().toISOString() } })]);
  if (m) {
    await insertHistory({ ...m, rep: person.name }, 'handoff', { direction: 'out', subject, body: String(body), source: r.redirected_to ? 'gmail_test' : 'gmail',
      note: [`Temsilci: ${person.name} <${person.email}>`, r.redirected_to ? `Test modu: ${r.redirected_to} adresine yönlendirildi` : ''].filter(Boolean).join(' · '),
      occurred_at: new Date().toISOString(), dedupe_key: `${profile}:handoff:gmail:${r.id}` });
  }
  // İç özet: temsilci konuyu tek mailde görsün. Limite sayılmaz; test modunda o da test adresine gider. Hata devri bozmaz.
  let repNotified = false;
  try {
    const redirect = process.env.MAIL_REDIRECT_TO;
    const who = m ? [m.contact_name, m.contact_title].filter(Boolean).join(' · ') : '';
    const title = `Size devredildi: ${(m && m.company_name) || to}`;
    const text = [`${(m && m.company_name) || 'Firma'}${who ? ` · ${who}` : ''}`, `E-posta: ${to}`, '',
      'Müşteriye sizi tanıştıran bir mail gönderildi; bilgi (CC) alanındasınız. Müşteri "tümünü yanıtla" derse yanıt doğrudan size de gelir. Bundan sonraki yazışmayı siz yürütürsünüz.',
      '', '— İlk gönderilen mailin konusu —', String(first.subject || ''),
      ...(last && last.text ? ['', '— Müşterinin yanıtı —', String(last.text).slice(0, 1500)] : []),
      '', '— Gönderilen tanıştırma maili —', String(body)].join('\n');
    await gmail.send(sender, { to: redirect || person.email, subject: redirect ? `[TEST → ${person.email}] ${title}` : title, body: text, fromName: company.name || 'AI Lead Gen' });
    repNotified = true;
  } catch (e) { console.error('Temsilciye özet gönderilemedi:', e.message); }
  res.json({ success: true, message_id: r.id, thread_id: r.threadId, redirected_to: r.redirected_to, rep: person.name, rep_email: person.email, rep_notified: repNotified });
}));

// ── Takip dizileri ve arka planda yanıt okuma ──
async function insertHistory(meta, type, extra) {
  const row = { ...meta, event_type: type, recorded_at: new Date().toISOString(), ...extra };
  if (!row.company_key || !row.occurred_at || !HISTORY_EVENTS[type]) return 0;
  return db.runMany(INSERT_HISTORY, [HISTORY_FIELDS.map((f) => {
    if (f === 'recorded_at') return row.recorded_at;
    const v = row[f] === undefined || row[f] === '' ? null : row[f];
    return (f === 'campaign_id' || f === 'lead_id') ? (v == null ? null : Number(v) || null) : v;
  })]);
}

const seq = sequences.create({
  db, gmail, llm, auth, loadCompany, suppressionList, insertHistory, sendTracked,
  aiAllowed: async () => (await aiUsedLast24h()) < aiLimit(),
  recordAiUse: (kind, model) => db.run('INSERT INTO ai_usage (kind, model, created_at) VALUES (?, ?, ?)', [kind, model || null, new Date().toISOString()])
});

// ── Gelen yanıtların lead kaydına işlenmesi (sunucu) ──
// Arka plan görevinin inbox'a yazdığı yanıt, bounce ve devir sonrası yanıtlar burada lead kaydına işlenir; böylece
// tarayıcı kapalıyken de lead "yanıtlandı" olur ve temsilci atanır. Kurallar tarayıcıyla ortaktır (public/rules.js).
// Kayıt sürümle güncellenir: araya başka bir yazma girdiyse bu tur atlanır, sonraki turda yeniden denenir.
// Sunucunun eşleştiremediği satırlar (lead kaydı yok ya da konuşma kimliği kayıtta değil) uygulanmamış kalır ve
// /api/inbox/sync ile tarayıcıya gider; tarayıcı eskisi gibi kendisi işler.
const trDateTime = (iso) => new Date(iso).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' });
const jsonOr = (text, fallback) => { try { return JSON.parse(text || ''); } catch { return fallback; } };
async function writeLead(profile, lead, version) {
  return db.run(`UPDATE leads SET campaign_id = ?, email = ?, status = ?, data = ?, version = version + 1, updated_at = ?
    WHERE id = ? AND profile_id = ? AND version = ?`, [...RECORD_KINDS.leads.values(lead), JSON.stringify(lead), new Date().toISOString(), Number(lead.id), profile, version]);
}
async function applyInbox() {
  const out = { replies: 0, bounces: 0, later: 0 };
  const rows = await db.all(`SELECT id, profile_id, lead_id, thread_id, message_id, text, received_at, bounce, category, reason, draft, engine, extra
    FROM inbox WHERE applied_at IS NULL ORDER BY received_at, id`);
  if (!rows.length) return out;
  const company = (await loadCompany()) || {};
  const reps = rules.repsFromText(company.reps);
  for (const r of rows) {
    const profile = r.profile_id || 'main';
    const id = Number(r.lead_id);
    const [row] = await db.all('SELECT data, version FROM leads WHERE id = ? AND profile_id = ?', [id, profile]);
    if (!row) continue;
    const lead = { ...db.parseJson(row.data), id };
    // Lead numarası tek başına yetmez: kayıttaki konuşma kimliği de eşleşmeli (eski kayıtlar tarayıcıya kalır).
    if (!r.thread_id || lead.gmail_thread_id !== r.thread_id) continue;
    const done = () => db.run('UPDATE inbox SET applied_at = ? WHERE id = ?', [new Date().toISOString(), r.id]);
    if ((lead.gmail_seen || []).includes(r.message_id)) { await done(); continue; }
    lead.gmail_seen = [...(lead.gmail_seen || []), r.message_id];
    const at = trDateTime(r.received_at);
    const extra = jsonOr(r.extra, {}) || {};
    let kind = null, hot = false;
    if (Number(r.bounce)) {
      lead.status = 'bounced';
      lead.bounce_message_id = r.message_id;
      kind = 'bounces';
    } else if (r.category === 'handoff_reply') {
      lead.handoff = lead.handoff || { rep: extra.rep || lead.assigned_rep || '', rep_email: '', at: '' };
      lead.handoff.later = [...(lead.handoff.later || []), { text: r.text || '', at, forwarded: Boolean(extra.forwarded) }];
      lead.interaction_at = at;
      kind = 'later';
    } else {
      const ai = r.engine === 'ai' ? { category: r.category, reason: r.reason, draft_paragraphs: jsonOr(r.draft, []), follow_up_on: extra.follow_up_on, referral: extra.referral } : null;
      const allLeads = (await db.all('SELECT id, data FROM leads WHERE profile_id = ?', [profile])).map((x) => ({ ...db.parseJson(x.data), id: Number(x.id) }));
      const res = rules.applyReply(lead, { text: r.text || '', at, source: 'gmail', ai, messageId: r.message_id },
        { reps, allLeads, rule: company.rep_rule, fallbackName: company.sender_name });
      if (res.counted) kind = 'replies';
      hot = Boolean(res.hot);
    }
    if (!(await writeLead(profile, lead, Number(row.version)))) continue;
    await done();
    if (kind) out[kind]++;
    // Sıcak yanıtta HubSpot'ta fırsat açılır (notları mirrorHistoryToCrm düşer). Hata yanıtın işlenmesini bozmaz.
    if (hot && hubspot.isConfigured() && EMAIL_RE.test(String(lead.email || '')) && !(lead.crm && lead.crm.deal_id)) {
      try {
        const str = (v, n = 200) => String(v || '').slice(0, n);
        const companyId = await hubspot.upsertCompany({ name: str(lead.company_name), domain: str(lead.company_domain).toLowerCase() });
        const contactId = await hubspot.upsertContact({ email: str(lead.email).toLowerCase(), firstName: str(lead.contact_name, 100), lastName: str(lead.contact_surname, 100), jobTitle: str(lead.title, 150) }, companyId);
        const dealId = await hubspot.createDeal(str(`${lead.company_name} — ${company.name || 'AI Lead Gen'}`), contactId, companyId);
        const crm = lead.crm || { synced: [] };
        lead.crm = { ...crm, contact_id: contactId, company_id: companyId || crm.company_id, deal_id: dealId, synced: [...(crm.synced || []), `deal:${r.message_id}`], synced_at: at };
        await writeLead(profile, lead, Number(row.version) + 1);
      } catch (e) { console.error('HubSpot fırsatı açılamadı:', e.message); }
    }
  }
  return out;
}

// ── Haftalık özet ──
// Çeyrek hedefine göre gidişat, haftanın sayıları ve CRM'deki fırsatların özeti. Dashboard kartı (GET /api/digest) ve
// haftalık mail aynı veriyi kullanır. Sayıları kod hesaplar (rules.weeklyDigest, digest.summarizeDeals); model yoktur.
// CRM yalnızca okunur. Mail iç bildirimdir (Şirket Profili'ndeki bildirim adresine): limite ve çıkış bağlantısına
// tabi değildir. Gerçek gönderim de CRM verisi de yoksa mail gitmez: simülasyon sayıları posta kutusuna düşmesin.
let crmCache = null;
async function crmSummary(company, { now = new Date(), fresh = false } = {}) {
  if (!hubspot.isConfigured()) return { status: 'not_configured' };
  const stage = String((company || {}).meeting_stage || '').trim().slice(0, 80);
  if (!fresh && crmCache && crmCache.stage === stage && now.getTime() - crmCache.at < 5 * 60000) return crmCache.value;
  try {
    const pipelines = await hubspot.dealPipelines();
    const list = await hubspot.listDeals(1000);
    const value = { status: 'ok', ...digestLib.summarizeDeals(list.deals, pipelines, { now, quarterStart: rules.quarterOf(now).start, meetingStage: stage, truncated: list.truncated }) };
    crmCache = { stage, at: now.getTime(), value };
    return value;
  } catch (e) {
    console.error('CRM özeti okunamadı:', e.message);
    return { status: 'error', error: String(e.message || 'hata').slice(0, 200) };
  }
}
async function buildDigest(profile, opts = {}) {
  const company = (await loadCompany()) || {};
  const leads = (await db.all('SELECT id, data FROM leads WHERE profile_id = ?', [profile])).map((x) => ({ ...db.parseJson(x.data), id: Number(x.id) }));
  return rules.weeklyDigest({ leads, company, icp: (await loadState('icp')) || {}, crm: await crmSummary(company, opts), now: opts.now || new Date() });
}
const setState = (key, value) => db.run(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [key, JSON.stringify(value), new Date().toISOString()]);
async function sendDigest() {
  const company = (await loadCompany()) || {};
  const to = String(company.notify_email || '').split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => EMAIL_RE.test(e));
  if (!to.length) return { sent: false, reason: 'no_address' };
  const [box] = await db.all('SELECT email FROM oauth_tokens ORDER BY email');
  if (!box) return { sent: false, reason: 'no_mailbox' };
  const d = await buildDigest('main', { fresh: true });
  if (d.mode !== 'real' && !(d.crm && d.crm.status === 'ok')) return { sent: false, reason: 'nothing_real' };
  await gmail.send(box.email, { to: to.join(', '), subject: `Haftalık özet: ${d.quarter.year} yılı ${d.quarter.n}. çeyrek`,
    body: digestLib.mailText(d, { base: String(process.env.APP_BASE_URL || '').replace(/\/$/, '') }), fromName: company.name || 'AI Lead Gen' });
  return { sent: true, recipients: to.length };
}
// Arka plan görevinden çağrılır: Şirket Profili'nde açıksa haftada bir gönderir. Anahtar önce yazılır ki aynı anda
// gelen iki çalışma iki mail atmasın; gönderilemezse geri alınır ve bir sonraki çalışmada yeniden denenir.
async function digestIfDue(now = new Date()) {
  const company = await loadCompany();
  if (!company || company.weekly_digest !== 'on') return null;
  // Değer nesne olarak saklanır ({ week }): düz metin iki veritabanında farklı okunur. Eski kayıt düz metin olabilir.
  const key = digestLib.weekKey(now), stored = await loadState('digest_sent');
  const last = stored && typeof stored === 'object' ? String(stored.week || '') : String(stored || '');
  if (last === key) return null;
  await setState('digest_sent', { week: key });
  try {
    const r = await sendDigest();
    if (!r.sent) await setState('digest_sent', { week: last });
    return r;
  } catch (e) {
    await setState('digest_sent', { week: last });
    console.error('Haftalık özet gönderilemedi:', e.message);
    return { sent: false, reason: 'error' };
  }
}
app.get('/api/digest', wrap(async (req, res) => {
  res.json(await buildDigest(validProfile(req.query.profile_id) ? req.query.profile_id : 'main'));
}));
const DIGEST_WHY = { no_address: 'Şirket Profili\'nde bildirim e-postası tanımlı değil', no_mailbox: 'Bağlı bir Gmail gönderim kutusu yok',
  nothing_real: 'Henüz gerçek gönderim ya da CRM verisi yok; özet maili gönderilmedi' };
app.post('/api/digest/send', wrap(async (req, res) => {
  const r = await sendDigest();
  if (!r.sent) return res.status(400).json({ error: DIGEST_WHY[r.reason] || 'Özet gönderilemedi', code: r.reason });
  res.json(r);
}));

// Cloud Scheduler saatte bir çağırır. Giriş gerektirmez; X-Cron-Secret başlığı CRON_SECRET ile eşleşmelidir.
app.post('/api/cron/tick', wrap(async (req, res) => {
  const secret = process.env.CRON_SECRET || '';
  const given = String(req.get('X-Cron-Secret') || '');
  const ok = secret.length >= 32 && given.length === secret.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
  if (!ok) return res.status(403).json({ error: 'Yetkisiz' });
  const summary = await seq.tick();
  summary.applied = await applyInbox();
  summary.crm = await mirrorHistoryToCrm(50);
  summary.digest = await digestIfDue();
  res.json(summary);
}));

// Tarayıcı açılışta ve açıkken birkaç dakikada bir çağırır: aynı işi yapar, uygulanmamış yanıtları döner.
app.post('/api/inbox/sync', wrap(async (req, res) => {
  const profile = validProfile(req.body && req.body.profile_id) ? req.body.profile_id : 'main';
  const summary = await seq.tick();
  const applied = await applyInbox(); // sunucunun işleyebildikleri kayda yazılır; kalanlar tarayıcıya döner
  mirrorHistoryToCrm();
  const pending = await db.all(`SELECT id, lead_id, thread_id, message_id, from_addr, text, received_at, bounce, category, reason, draft, engine, extra
    FROM inbox WHERE profile_id = ? AND applied_at IS NULL ORDER BY received_at`, [profile]);
  // Postgres BIGINT sütunlarını metin döndürür; tarayıcı kimlikleri sayı olarak karşılaştırır.
  res.json({ summary, applied, pending: pending.map((p) => ({ ...p, id: Number(p.id), lead_id: Number(p.lead_id), bounce: Boolean(Number(p.bounce)),
    draft: (() => { try { return JSON.parse(p.draft || '[]'); } catch { return []; } })(), extra: (() => { try { return JSON.parse(p.extra || '{}'); } catch { return {}; } })() })) });
}));

app.post('/api/inbox/ack', wrap(async (req, res) => {
  const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(Boolean).slice(0, 500);
  if (ids.length) await db.run(`UPDATE inbox SET applied_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`, [new Date().toISOString(), ...ids]);
  res.json({ success: true });
}));

app.get('/api/sequences', wrap(async (req, res) => {
  const profile = validProfile(req.query.profile) ? req.query.profile : 'main';
  const rows = await db.all(`SELECT lead_id, thread_id, step, due_at, status, reason, sent_at FROM scheduled_sends WHERE profile_id = ? ORDER BY lead_id, step, id`, [profile]);
  // Bekleyen takibi olup artık bağlı olmayan kutular ve bir süredir gönderilemeyen takipler: ana sayfada uyarı olarak gösterilir.
  const waiting = await db.all(`SELECT sender, held_at, reason FROM scheduled_sends WHERE profile_id = ? AND status = 'scheduled'`, [profile]);
  const linked = new Set((await db.all('SELECT email FROM oauth_tokens')).map((r) => r.email));
  const off = waiting.filter((w) => !linked.has(w.sender));
  const since = new Date(Date.now() - 3 * 3600000).toISOString(); // tek seferlik aksama uyarı vermez
  // Limit ya da fren yüzünden bekleyenler burada sayılmaz: kutunun durumu E-posta Kampanyası sayfasında zaten görünür.
  const stuck = waiting.filter((w) => linked.has(w.sender) && w.held_at && w.held_at <= since && w.reason !== sequences.HOLD.limit);
  const alert = { disconnected: [...new Set(off.map((w) => w.sender))], disconnected_count: off.length, stuck_count: stuck.length, stuck_reason: stuck.length ? stuck[0].reason : null, hold_days: sequences.HOLD_DAYS, window_open: seq.inSendWindow() };
  res.json({ alert, steps: rows.map((r) => ({ ...r, lead_id: Number(r.lead_id), step: Number(r.step) })), in_window: seq.inSendWindow(), cron: Boolean(process.env.CRON_SECRET) });
}));

app.post('/api/sequences/cancel', wrap(async (req, res) => {
  const profile = validProfile(req.body && req.body.profile_id) ? req.body.profile_id : 'main';
  const leadId = Number(req.body && req.body.lead_id);
  if (!leadId) return res.status(400).json({ error: 'lead_id gerekli' });
  res.json({ success: true, cancelled: await seq.cancelLead(profile, leadId, String((req.body && req.body.reason) || 'elle durduruldu').slice(0, 100),
    req.body.thread_id ? String(req.body.thread_id).slice(0, 100) : null) });
}));

// ── AI mail üretimi (Claude) ──
// Şirket profili istemciden değil sunucudaki app_state'ten okunur; böylece mailler her zaman
// kayıtlı profilin bilgileriyle yazılır. Anahtar yoksa tarayıcı şablonla üretir.
async function loadState(key) {
  const rows = await db.all('SELECT value FROM app_state WHERE key = ?', [key]);
  return rows.length ? db.parseJson(rows[0].value) : null;
}
function loadCompany() { return loadState('company'); }

// Harcama sınırı: son 24 saatte en fazla DAILY_AI_LIMIT (varsayılan 100) Claude çağrısı. Dolunca istemci şablona düşer.
const aiLimit = () => Number(process.env.DAILY_AI_LIMIT) || 100;
async function aiUsedLast24h() {
  const [{ n }] = await db.all('SELECT COUNT(*) AS n FROM ai_usage WHERE created_at >= ?', [new Date(Date.now() - 86400000).toISOString()]);
  return Number(n);
}

app.get('/api/ai/status', wrap(async (req, res) => {
  const configured = llm.isConfigured();
  res.json({ configured, provider: llm.provider(), model: configured ? llm.model() : null, used_24h: configured ? await aiUsedLast24h() : 0, daily_limit: aiLimit() });
}));

app.post('/api/emails/generate', wrap(async (req, res) => {
  if (!llm.isConfigured()) return res.status(400).json({ error: llm.missing(), code: 'AI_NOT_CONFIGURED' });
  const company = await loadCompany();
  if (!company || !company.name) return res.status(400).json({ error: 'Önce Şirket Profili\'ni doldurun', code: 'NO_COMPANY' });
  const { lead, pain, competitor, variant, previous_subject, followup_days } = req.body || {};
  // Takip günleri Şirket Profili'nden gelir: en fazla iki takip, 1–60. gün. Gönderilmediyse 3 ve 7.
  const followupDays = Array.isArray(followup_days) ? followup_days.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 60).slice(0, 2) : [3, 7];
  if (!lead || !lead.company_name) return res.status(400).json({ error: 'lead.company_name gerekli' });
  const str = (v, n = 300) => String(v || '').slice(0, n);
  if (await aiUsedLast24h() >= aiLimit()) {
    return res.status(429).json({ error: `Son 24 saatte ${aiLimit()} AI işlemi yapıldı; günlük harcama sınırı doldu`, code: 'AI_DAILY_LIMIT' });
  }
  try {
    const out = await llm.generateEmail({
      company,
      lead: {
        company_name: str(lead.company_name, 200), sector: str(lead.sector, 200), title: str(lead.title, 200),
        city: str(lead.city, 100), employee_count: Number(lead.employee_count) || null, hook: str(lead.hook, 600), hook_custom: Boolean(lead.hook_custom)
      },
      pain: str(pain), competitor: str(competitor, 100), variant: Number(variant) || 0, previousSubject: str(previous_subject, 200), followupDays
    });
    await db.run('INSERT INTO ai_usage (kind, model, created_at) VALUES (?, ?, ?)', ['email', out.model || null, new Date().toISOString()]);
    res.json(out);
  } catch (e) {
    const d = llm.describeError(e);
    if (d.status >= 500) console.error('Mail üretimi:', e);
    res.status(d.status).json({ error: d.error });
  }
}));

// Gelen yanıtı Claude ile sınıflandırır ve temsilci için cevap taslağı yazar. Günlük AI sınırına dahildir;
// hata veya sınır durumunda istemci kural tabanlı sınıflandırmaya döner.
app.post('/api/replies/classify', wrap(async (req, res) => {
  if (!llm.isConfigured()) return res.status(400).json({ error: llm.missing(), code: 'AI_NOT_CONFIGURED' });
  const { reply_text, lead = {}, sent_subject } = req.body || {};
  if (!String(reply_text || '').trim()) return res.status(400).json({ error: 'reply_text gerekli' });
  if (await aiUsedLast24h() >= aiLimit()) {
    return res.status(429).json({ error: `Son 24 saatte ${aiLimit()} AI işlemi yapıldı; günlük harcama sınırı doldu`, code: 'AI_DAILY_LIMIT' });
  }
  const str = (v, n = 300) => String(v || '').slice(0, n);
  try {
    const out = await llm.classifyReply({
      company: (await loadCompany()) || {}, lead: { company_name: str(lead.company_name, 200), title: str(lead.title, 200) },
      sentSubject: str(sent_subject, 300), replyText: str(reply_text, 5000)
    });
    await db.run('INSERT INTO ai_usage (kind, model, created_at) VALUES (?, ?, ?)', ['reply', out.model || null, new Date().toISOString()]);
    res.json(out);
  } catch (e) {
    const d = llm.describeError(e);
    if (d.status >= 500) console.error('Yanıt sınıflandırma:', e);
    res.status(d.status).json({ error: d.error });
  }
}));

// ── Arama listesi: telefon görüşmesi için konuşma notu (Claude) ──
// Sunucu hiçbir şeyi kaydetmez; notu tarayıcı lead kaydına yazar. Modele yalnızca firma düzeyindeki alanlar ve
// unvan gider: kişi adı, e-posta, telefon ve mail gövdesi (hitap ve imza taşır) gitmez. Günlük AI sınırına dahildir.
app.post('/api/calls/brief', wrap(async (req, res) => {
  if (!llm.isConfigured()) return res.status(400).json({ error: llm.missing(), code: 'AI_NOT_CONFIGURED' });
  const lead = (req.body && req.body.lead) || {};
  // İkinci katman: tarayıcı kişinin adını maskeler; e-posta ve telefon biçimindeki her şey burada da silinir.
  const str = (v, n = 300) => String(v || '').replace(/[^\s<>()]+@[^\s<>()]+\.[^\s<>()]+/g, '[e-posta]').replace(/\+?\d[\d\s().-]{8,}\d/g, (m) => (m.replace(/\D/g, '').length >= 10 ? '[telefon]' : m)).slice(0, n);
  if (!str(lead.company_name).trim()) return res.status(400).json({ error: 'lead.company_name gerekli' });
  const company = await loadCompany();
  if (!company || !company.name) return res.status(400).json({ error: 'Önce Şirket Profili kaydedilmeli', code: 'NO_COMPANY' });
  if (await aiUsedLast24h() >= aiLimit()) {
    return res.status(429).json({ error: `Son 24 saatte ${aiLimit()} AI işlemi yapıldı; günlük harcama sınırı doldu`, code: 'AI_DAILY_LIMIT' });
  }
  try {
    const out = await llm.callBrief({ company, lead: {
      company_name: str(lead.company_name, 200), sector: str(lead.sector, 100), city: str(lead.city, 100), title: str(lead.title, 200),
      subject: str(lead.subject, 300), hook: str(lead.hook, 500), pain: str(lead.pain, 500),
      mails: Math.min(9, Math.max(0, Number(lead.mails) || 0)), days: Math.min(999, Math.max(0, Number(lead.days) || 0)) } });
    await db.run('INSERT INTO ai_usage (kind, model, created_at) VALUES (?, ?, ?)', ['call_brief', out.model || null, new Date().toISOString()]);
    res.json(out);
  } catch (e) {
    const d = llm.describeError(e);
    if (d.status >= 500) console.error('Konuşma notu:', e);
    res.status(d.status).json({ error: d.error });
  }
}));

// ── Apollo (real lead data) ──
app.get('/api/apollo/status', (req, res) => {
  res.json({ configured: Boolean(process.env.APOLLO_API_KEY), lusha_configured: lusha.isConfigured(),
    hunter_configured: hunter.isConfigured(), hubspot_configured: hubspot.isConfigured() });
});

const APOLLO_SECTOR_TR_TO_EN = {
  'tekstil': 'textiles', 'e-ticaret': 'e-commerce', 'eticaret': 'e-commerce',
  'perakende': 'retail', 'moda': 'fashion', 'lojistik': 'logistics',
  'ambalaj': 'packaging', 'fulfillment': 'fulfillment', 'giyim': 'apparel',
  'finans': 'financial services', 'banka': 'banking', 'sigorta': 'insurance', 'telekom': 'telecommunications',
  'oyun': 'computer games', 'enerji': 'oil & energy', 'üretim': 'manufacturing', 'medya': 'media', 'kamu': 'government'
};

const APOLLO_TITLE_TR_TO_EN = {
  'operasyon müdürü': 'operations manager', 'operasyon yöneticisi': 'operations manager',
  'operasyon sorumlusu': 'operations specialist', 'operasyon direktörü': 'operations director',
  'lojistik müdürü': 'logistics manager', 'lojistik yöneticisi': 'logistics manager',
  'depo müdürü': 'warehouse manager', 'depo sorumlusu': 'warehouse supervisor', 'tedarik zinciri müdürü': 'supply chain manager',
  'satın alma müdürü': 'procurement manager',
  'genel müdür yardımcısı': 'deputy general manager',
  'bt direktörü': 'it director', 'bt müdürü': 'it manager', 'veri direktörü': 'head of data', 'veri lideri': 'head of data',
  'dijital dönüşüm direktörü': 'director of digital transformation', 'dwh müdürü': 'data warehouse manager'
};

const TR_ASCII_MAP = { 'İ':'I','ı':'i','Ş':'S','ş':'s','Ğ':'G','ğ':'g','Ü':'U','ü':'u','Ö':'O','ö':'o','Ç':'C','ç':'c' };

function normalizeLocationForApollo(loc) {
  if (!loc) return 'Istanbul, Turkey';
  let out = String(loc).replace(/[İıŞşĞğÜüÖöÇç]/g, (c) => TR_ASCII_MAP[c] || c).trim();
  if (/^(turkey|turkiye)$/i.test(out)) return 'Turkey';
  if (!/turkey|turkiye/i.test(out)) out += ', Turkey';
  return out;
}

function normalizeEmailStatus(email, apolloStatus) {
  if (!email) return 'pending';
  const s = (apolloStatus || '').toLowerCase();
  if (s === 'verified') return 'valid';
  if (s === 'unavailable' || s === 'invalid') return 'invalid';
  return 'pending'; // guessed / likely_to_engage / unknown — needs human review before sending
}

// ── Kanca (hook) üretimi: yalnızca Apollo'nun döndürdüğü gerçek verilerden ──
function monthsSince(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (isNaN(d)) return null;
  const now = new Date();
  return (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
}

function buildSignals(enriched, org) {
  const cur = ((enriched && enriched.employment_history) || []).find((e) => e.current);
  const roleStart = cur && cur.start_date ? cur.start_date : null;
  const num = (v) => (typeof v === 'number' ? v : null);
  return {
    employee_count: org.estimated_num_employees || null,
    headcount_growth_12m: num(org.organization_headcount_twelve_month_growth),
    headcount_growth_6m: num(org.organization_headcount_six_month_growth),
    founded_year: org.founded_year || null,
    retail_location_count: org.retail_location_count || 0,
    role_start: roleStart,
    months_in_role: monthsSince(roleStart),
    seniority: (enriched && enriched.seniority) || null,
    ecommerce: (org.keywords || []).some((k) => /e-?commerce|e-ticaret/i.test(k))
  };
}

// Öncelik: yeni göreve başlama > çalışan artışı > çok lokasyonlu yapı > e-ticaret. Sunucu yalnızca
// olguları (facts) ve kanıtı üretir; cümleyi aktif profilin diliyle tarayıcı kurar. "text" yedek (nötr) metindir.
function buildHook(sig, company, title) {
  const retrieved_at = new Date().toISOString().slice(0, 10);
  const pct = (v) => Math.round(v * 100);
  if (sig.months_in_role !== null && sig.months_in_role >= 0 && sig.months_in_role <= 9) {
    const when = sig.months_in_role === 0 ? 'bu ay' : `yaklaşık ${sig.months_in_role} ay önce`;
    return { type: 'new_role', strength: 3, source: 'Apollo kişi iş geçmişi', retrieved_at,
      facts: { months: sig.months_in_role, role_start: sig.role_start },
      evidence: `${title || 'Mevcut görev'} — başlangıç ${sig.role_start}`,
      text: `${company}'de ${title || 'yeni görevinize'} ${when} başladığınızı gördüm.` };
  }
  if (sig.headcount_growth_12m !== null && sig.headcount_growth_12m >= 0.10) {
    return { type: 'growth', strength: 2, source: 'Apollo şirket verisi', retrieved_at,
      facts: { growth12: sig.headcount_growth_12m, growth6: sig.headcount_growth_6m, employees: sig.employee_count },
      evidence: `12 aylık çalışan artışı %${pct(sig.headcount_growth_12m)}${sig.headcount_growth_6m !== null ? `, 6 aylık %${pct(sig.headcount_growth_6m)}` : ''}${sig.employee_count ? ` (≈${sig.employee_count} çalışan)` : ''}`,
      text: `Son 12 ayda ${company}'nin çalışan sayısının yaklaşık %${pct(sig.headcount_growth_12m)} arttığını gördüm.` };
  }
  if (sig.retail_location_count >= 3) {
    return { type: 'locations', strength: 1, source: 'Apollo şirket verisi', retrieved_at,
      facts: { count: sig.retail_location_count },
      evidence: `${sig.retail_location_count} perakende lokasyonu`,
      text: `${company}'nin yaklaşık ${sig.retail_location_count} lokasyonlu bir yapısı olduğunu gördüm.` };
  }
  if (sig.ecommerce) {
    return { type: 'ecommerce', strength: 1, source: 'Apollo şirket anahtar kelimeleri', retrieved_at,
      facts: {},
      evidence: 'Firma profilinde e-ticaret anahtar kelimesi',
      text: `${company}'nin e-ticaret faaliyetini gördüm.` };
  }
  return null;
}

// ICP'deki "dışlanacak sektörler" için Türkçe terimler → Apollo tarafındaki karşılıklar.
// naics: aramada Apollo'ya dışlama filtresi olarak gönderilir; name: firma adında geçerse
// zenginleştirme (kredi) öncesi elenir; industry: zenginleştirme sonrası sektör alanına bakılır.
const EXCLUDE_SECTOR_MAP = {
  'gıda': { naics: ['311', '312', '722'], name: ['gıda', 'gida', 'food', 'döner', 'doner', 'börek', 'pastane', 'restoran', 'fırın', 'çikolata', 'baklava', 'yemek'], industry: ['food', 'beverage', 'restaurant', 'dairy', 'agriculture'] },
  'ilaç': { naics: ['3254'], name: ['ilaç', 'ilac', 'pharma', 'eczane', 'farma'], industry: ['pharma', 'biotech', 'medical', 'drug'] },
  'menkul kıymet': { naics: ['523'], name: ['menkul', 'securities', 'yatırım menkul'], industry: ['capital markets', 'securities', 'investment banking', 'brokerage'] },
  'aracı kurum': { naics: ['523'], name: ['aracı kurum', 'menkul', 'securities'], industry: ['capital markets', 'securities', 'brokerage'] },
  'sağlık': { naics: ['621', '622'], name: ['hastane', 'klinik', 'sağlık', 'saglik'], industry: ['hospital', 'health', 'medical'] }
};

function resolveExcludedSectors(text) {
  const terms = String(text || '').split(',').map((t) => t.trim().toLocaleLowerCase('tr-TR')).filter(Boolean);
  const out = { naics: new Set(), name: new Set(), industry: new Set() };
  for (const t of terms) {
    const m = EXCLUDE_SECTOR_MAP[t];
    if (m) { m.naics.forEach((x) => out.naics.add(x)); m.name.forEach((x) => out.name.add(x)); m.industry.forEach((x) => out.industry.add(x)); }
    else { out.name.add(t); out.industry.add(t); } // bilinmeyen terim: olduğu gibi ara
  }
  return { naics: [...out.naics], name: [...out.name], industry: [...out.industry] };
}

// "Koton Mağazacılık A.Ş." / "Koton" gibi yazım farklarını aynı firmaya indirger.
const COMPANY_STOPWORDS = new Set(['ltd', 'şti', 'sti', 'san', 'tic', 've', 'inc', 'llc', 'anonim', 'şirketi', 'limited', 'co', 'corp', 'as', 'aş', 'group', 'grup', 'holding']);
function companyNamesMatch(x, y) {
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 5 && long.startsWith(short + ' ');
}

function normalizeCompanyName(name) {
  return String(name || '').toLocaleLowerCase('tr-TR')
    .replace(/[.,'’"()&\-]/g, ' ').split(/\s+/)
    .filter((t) => t.length > 1 && !COMPANY_STOPWORDS.has(t)).join(' ');
}

// Lusha e-posta yedeği: confidence notu A+/A olanlar doğrulanmış sayılır, diğerleri
// (B, C…) gönderimden önce insan kontrolü ister — Apollo'nun "guessed" adresleri gibi.
function lushaEmailStatus(confidence) {
  const c = String(confidence || '').toUpperCase();
  return c === 'A+' || c === 'A' ? 'valid' : 'pending';
}

function pickLushaEmail(emails) {
  const list = (emails || []).filter((e) => e && e.email);
  const rank = (e) => (e.type === 'work' ? 0 : 1) * 10 + (lushaEmailStatus(e.confidence) === 'valid' ? 0 : 1);
  return list.sort((a, b) => rank(a) - rank(b))[0] || null;
}

// Apollo'nun e-posta bulamadığı (ya da geçersiz dediği) leadler için Lusha'ya sorar.
// Lead objelerini yerinde günceller. Lusha hatası aramayı bozmaz; not olarak döner.
async function fillEmailsFromLusha(leads, progress) {
  const out = { attempted: 0, found: 0, credits: 0, skipped_no_identity: 0, error: null };
  const missing = leads.filter((l) => !l.email || l.email_verified === 'invalid');
  if (!missing.length) { progress({ stage: 'lusha', done: 0, total: 0, found: 0 }); return out; }

  // Lusha'nın kişiyi bulabilmesi için ya LinkedIn URL ya da ad + soyad + şirket gerekli.
  const lookups = [];
  missing.forEach((l, i) => {
    const hasName = l.contact_name && l.contact_surname && (l.company_domain || l.company_name !== '-');
    if (!l.linkedin_url && !hasName) { out.skipped_no_identity++; return; }
    const c = { clientReferenceId: String(i) };
    if (l.linkedin_url) c.linkedinUrl = l.linkedin_url;
    if (hasName) {
      c.firstName = l.contact_name;
      c.lastName = l.contact_surname;
      if (l.company_domain) c.companyDomain = l.company_domain;
      if (l.company_name && l.company_name !== '-') c.companyName = l.company_name;
    }
    lookups.push({ lead: l, contact: c });
  });
  out.attempted = lookups.length;
  if (!lookups.length) { progress({ stage: 'lusha', done: 0, total: 0, found: 0, skipped_no_identity: out.skipped_no_identity }); return out; }

  progress({ stage: 'lusha', done: 0, total: lookups.length, found: 0 });
  try {
    for (let i = 0; i < lookups.length; i += 100) {
      const chunk = lookups.slice(i, i + 100);
      const result = await lusha.searchAndEnrichEmails(chunk.map((x) => x.contact));
      out.credits += Number(result?.billing?.creditsCharged) || 0;
      const byRef = {};
      (result.results || []).forEach((r) => { if (r && r.clientReferenceId != null) byRef[r.clientReferenceId] = r; });
      chunk.forEach(({ lead, contact }) => {
        const r = byRef[contact.clientReferenceId];
        const picked = r && pickLushaEmail(r.emails);
        if (!picked) return;
        lead.email = picked.email;
        lead.email_verified = lushaEmailStatus(picked.confidence);
        lead.email_source = 'lusha';
        lead.email_confidence = picked.confidence || null;
        lead.lusha_contact_id = r.id || null;
        lead.source_channel = 'Apollo + Lusha';
        out.found++;
      });
      progress({ stage: 'lusha', done: Math.min(i + 100, lookups.length), total: lookups.length, found: out.found, skipped_no_identity: out.skipped_no_identity });
    }
  } catch (e) {
    out.error = e.message || 'Lusha API hatası';
    progress({ stage: 'lusha', done: lookups.length, total: lookups.length, found: out.found, error: out.error });
  }
  return out;
}

// Real lead sourcing via Apollo.io. Stateless — does not persist to SQLite; the
// caller (browser) is responsible for storing the returned leads.
// Apollo araması. `progress` her aşamada gerçek sayılarla çağrılır (arayüzdeki canlı ilerleme için).
async function runApolloSearch(body, progress = () => {}) {
  const { sector = '', location = '', titles = '', per_page = 10, enrich_emails = true, lusha_fallback = true, start_page = 1, exclude = {}, excluded_sectors = '', employee_min, employee_max } = body || {};
  const perPage = Math.max(1, Math.min(Number(per_page) || 10, 50));
  const startPage = Math.max(1, Math.min(Number(start_page) || 1, 500));

  // Zaten pipeline'da / mevcut müşteri olan kişi, firma ve domain'ler — kredi harcamadan atlanır.
  const excludeNames = new Set((exclude.names || []).map(normalizeCompanyName).filter(Boolean));
  const excludeDomains = new Set((exclude.domains || []).map((d) => String(d || '').toLowerCase().trim()).filter(Boolean));
  const excludePersonIds = new Set((exclude.person_ids || []).filter(Boolean));
  let skippedExisting = 0;
  let skippedBySector = 0;
  const sectorExclusions = resolveExcludedSectors(excluded_sectors);

  const titleList = String(titles).split(',').map((t) => t.trim()).filter(Boolean);
  const translatedTitles = titleList.map((t) => APOLLO_TITLE_TR_TO_EN[t.toLowerCase()] || t);
  const personTitles = [...new Set([...titleList, ...translatedTitles])];

  const sectorList = String(sector).split(',').map((s) => s.trim()).filter(Boolean);
  const keywordTags = [...new Set(sectorList.flatMap((s) => [s, APOLLO_SECTOR_TR_TO_EN[s.toLowerCase()] || s]))];

  const searchParamsBase = {
    organization_locations: [normalizeLocationForApollo(location)],
    person_titles: personTitles.length ? personTitles : ['Operations Manager'],
    include_similar_titles: true,
    per_page: perPage
  };
  if (keywordTags.length) searchParamsBase.q_organization_keyword_tags = keywordTags;
  if (sectorExclusions.naics.length) searchParamsBase.not_organization_naics_codes = sectorExclusions.naics;
  const empMin = Number(employee_min) || 0;
  const empMax = Number(employee_max) || 0;
  if (empMin || empMax) searchParamsBase.organization_num_employees_ranges = [`${empMin || 1},${empMax || 1000000}`];

  // Apollo can return several people from the same company (e.g. multiple
  // "Operasyon Müdürü" at one firm). We want `perPage` distinct FIRMS, not
  // `perPage` people, so keep pulling pages — deduping by company name as we
  // go — until we hit the target or run out of results. Capped at MAX_PAGES
  // so a narrow ICP can't spiral into unbounded credit spend.
  const MAX_PAGES = 4;
  const seenCompanies = new Set();
  const people = [];
  let page = startPage;
  let nextPage = startPage;
  let pagesFetched = 0;
  let apolloExhausted = false;
  let totalFound = 0;
  let duplicates = 0;

  {
    progress({ stage: 'search', message: "Apollo'da ICP'ye uygun karar vericiler aranıyor" });
    while (people.length < perPage && pagesFetched < MAX_PAGES) {
      const searchResult = await apollo.searchPeople({ ...searchParamsBase, page });
      pagesFetched++;
      const rawPeople = searchResult.people || [];
      totalFound += rawPeople.length;
      if (rawPeople.length === 0) { apolloExhausted = true; break; }

      let i = 0;
      for (; i < rawPeople.length; i++) {
        if (people.length >= perPage) break;
        const p = rawPeople[i];
        const orgKey = normalizeCompanyName(p.organization && p.organization.name);
        if (excludePersonIds.has(p.id) || (orgKey && [...excludeNames].some((n) => companyNamesMatch(orgKey, n)))) { skippedExisting++; continue; }
        const rawName = String(p.organization && p.organization.name || '').toLocaleLowerCase('tr-TR');
        if (rawName && sectorExclusions.name.some((w) => rawName.includes(w))) { skippedBySector++; continue; }
        if (orgKey) {
          if (seenCompanies.has(orgKey)) { duplicates++; continue; }
          seenCompanies.add(orgKey);
        }
        people.push(p);
      }
      progress({ stage: 'search', page, found: totalFound, kept: people.length, skipped_existing: skippedExisting, skipped_by_sector: skippedBySector, duplicates });

      // Sayfa tamamen işlendiyse bir sonrakinden devam et; hedefe sayfa ortasında ulaşıldıysa
      // aynı sayfadan devam et (alınanlar artık exclude listesinde olacağı için tekrar gelmez).
      nextPage = i >= rawPeople.length ? page + 1 : page;
      if (rawPeople.length < perPage) { apolloExhausted = true; break; }
      page++;
    }

    progress({ stage: 'filter', found: totalFound, kept: people.length, skipped_existing: skippedExisting, skipped_by_sector: skippedBySector, duplicates });

    const enrichedById = {};
    if (enrich_emails && people.length) {
      progress({ stage: 'enrich', done: 0, total: people.length });
      for (let i = 0; i < people.length; i += 10) {
        const chunk = people.slice(i, i + 10);
        const bulkResult = await apollo.bulkMatchPeople(chunk.map((p) => ({ id: p.id })));
        (bulkResult.matches || []).forEach((m) => { if (m && m.id) enrichedById[m.id] = m; });
        progress({ stage: 'enrich', done: Math.min(i + 10, people.length), total: people.length });
      }
    }

    // Search results are heavily masked under most plans (city/industry/domain/last name
    // come back as "has_x: true" flags, not values) — the bulk_match enrichment below is
    // what actually reveals them. Prefer enriched fields whenever a match was found.
    const leads = people.map((p) => {
      const enriched = enrichedById[p.id] || null;
      const org = (enriched && enriched.organization) || p.organization || {};
      const sectorLabel = org.industry || sector || '';
      const signals = enriched ? buildSignals(enriched, org) : null;
      const hookTitle = (enriched && enriched.title) || p.title || '';
      return {
        company_name: org.name || '-',
        company_domain: org.primary_domain || '',
        sector: sectorLabel,
        shipment_potential: org.estimated_num_employees ? `${org.estimated_num_employees} çalışan (Apollo tahmini)` : '-',
        address: [org.city, org.state].filter(Boolean).join(', '),
        city: (enriched && enriched.city) || org.city || 'İstanbul',
        contact_name: (enriched && enriched.first_name) || p.first_name || '',
        contact_surname: (enriched && enriched.last_name) || '',
        title: (enriched && enriched.title) || p.title || '',
        email: (enriched && enriched.email) || null,
        phone: null,
        email_verified: normalizeEmailStatus(enriched && enriched.email, enriched && enriched.email_status),
        source_channel: 'Apollo',
        linkedin_url: (enriched && enriched.linkedin_url) || null,
        apollo_person_id: p.id,
        data_source: 'apollo',
        enriched: Boolean(enriched),
        employee_count: org.estimated_num_employees || null,
        signals,
        hook: signals ? buildHook(signals, org.name || '', hookTitle) : null
      };
    });

    // Zenginleştirme sonrası: dışlanan sektör ve mevcut kayıtlarla çakışan domain'leri ele.
    const industryByPerson = {};
    people.forEach((p) => {
      const en = enrichedById[p.id];
      const o = (en && en.organization) || {};
      industryByPerson[p.id] = [o.industry, ...(o.industries || [])].filter(Boolean).join(' ').toLowerCase();
    });
    const freshLeads = leads.filter((l) => {
      const ind = industryByPerson[l.apollo_person_id] || '';
      if (ind && sectorExclusions.industry.some((w) => ind.includes(w))) { skippedBySector++; return false; }
      if (l.company_domain && excludeDomains.has(l.company_domain.toLowerCase())) { skippedExisting++; return false; }
      return true;
    });
    leads.length = 0;
    leads.push(...freshLeads);

    let lushaNote = '';
    if (enrich_emails && lusha_fallback && lusha.isConfigured()) {
      const lr = await fillEmailsFromLusha(leads, progress);
      if (lr.attempted) {
        lushaNote = ` Lusha yedeği: ${lr.attempted} kişiden ${lr.found} e-posta bulundu (${lr.credits} Lusha kredisi).`;
      }
      if (lr.skipped_no_identity) lushaNote += ` ${lr.skipped_no_identity} kişi soyad/LinkedIn bilgisi olmadığı için Lusha'ya sorulmadı.`;
      if (lr.error) lushaNote += ` Lusha hatası: ${lr.error}`;
    }
    progress({ stage: 'hooks', with_hook: leads.filter((l) => l.hook).length, total: leads.length, verified: leads.filter((l) => l.email_verified === 'valid').length });

    let shortfallNote = '';
    if (leads.length < perPage) {
      shortfallNote = apolloExhausted
        ? ` (${perPage} istendi, bu kriterlere uygun Apollo'da sadece ${leads.length} benzersiz firma bulundu)`
        : ` (${perPage} istendi, ${MAX_PAGES} arama sayfası sınırına ulaşıldı — daha fazlası için per_page'i küçültüp tekrar deneyin veya ICP'yi genişletin)`;
    }

    return {
      success: true,
      count: leads.length,
      leads,
      skipped_existing: skippedExisting,
      skipped_by_sector: skippedBySector,
      exhausted: apolloExhausted && leads.length < perPage,
      next_page: apolloExhausted ? 1 : nextPage,
      credits_note: `Apollo kredisi harcandı: ${pagesFetched} arama sayfası${enrich_emails && people.length ? ` + ${people.length} kişi zenginleştirme (bazıları 0 kredi olabilir, eşleşmeyenler ücretsizdir)` : ''}.${shortfallNote}${lushaNote}`
    };
  }
}

app.post('/api/leads/apollo-search', async (req, res) => {
  try {
    apollo.getApiKey();
  } catch (e) {
    return res.status(400).json({ error: e.message, code: e.code });
  }
  const body = req.body || {};

  // stream=true: her aşama bir satır JSON (NDJSON) olarak anında gönderilir, en sonda sonuç satırı gelir.
  if (body.stream) {
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    const send = (o) => res.write(JSON.stringify(o) + '\n');
    try {
      const result = await runApolloSearch(body, (p) => send({ type: 'progress', ...p }));
      send({ type: 'result', ...result });
    } catch (e) {
      send({ type: 'error', error: e.message || 'Apollo API hatası', code: e.code, status: e.status });
    }
    return res.end();
  }

  try {
    res.json(await runApolloSearch(body));
  } catch (e) {
    const status = e.status && e.status >= 400 && e.status < 500 ? e.status : 502;
    res.status(status).json({ error: e.message || 'Apollo API hatası', code: e.code });
  }
});

// ── Lusha ile kişi araması (Apollo'ya alternatif kaynak) ──
// ICP unvanları ve konumu Lusha prospecting filtrelerine çevrilir; firma başına bir kişi alınır.
// Arama ücretsiz değildir (billing.creditsCharged), e-postalar ayrıca enrich ile açılır (e-posta başına kredi).
function lushaLocation(loc) {
  const ascii = String(loc || '').replace(/[İıŞşĞğÜüÖöÇç]/g, (c) => TR_ASCII_MAP[c] || c).trim();
  const parts = ascii.split(',').map((x) => x.trim()).filter(Boolean);
  const isCountry = (x) => /^(turkey|turkiye)$/i.test(x);
  const city = parts.find((x) => !isCountry(x));
  return [{ country: 'Turkey', ...(city ? { city } : {}) }];
}

app.post('/api/leads/lusha-search', wrap(async (req, res) => {
  if (!lusha.isConfigured()) return res.status(400).json({ error: 'LUSHA_API_KEY .env içinde tanımlı değil', code: 'LUSHA_NOT_CONFIGURED' });
  const { titles = '', location = '', per_page = 10, start_page = 0, exclude = {}, employee_min, employee_max } = req.body || {};
  const perPage = Math.max(1, Math.min(Number(per_page) || 10, 25));
  const titleList = String(titles).split(',').map((t) => t.trim()).filter(Boolean);
  const jobTitles = [...new Set([...titleList, ...titleList.map((t) => APOLLO_TITLE_TR_TO_EN[t.toLowerCase()] || t)])];
  if (!jobTitles.length) return res.status(400).json({ error: "Lusha araması için ICP'de en az bir hedef unvan gerekli" });
  const companies = { include: { locations: lushaLocation(location) } };
  const empMin = Number(employee_min) || 0, empMax = Number(employee_max) || 0;
  if (empMin || empMax) companies.include.sizes = [{ min: empMin || 1, max: empMax || 1000000 }];
  const filters = { contacts: { include: { jobTitles } }, companies };

  const page = Math.max(0, Math.min(Number(start_page) || 0, 1000));
  const search = await lusha.prospectContacts(filters, page, Math.max(10, perPage * 2), { maxContactsPerCompany: 1, excludeDnc: true });
  const excludeNames = new Set((exclude.names || []).map(normalizeCompanyName).filter(Boolean));
  const excludeDomains = new Set((exclude.domains || []).map((d) => String(d || '').toLowerCase().trim()).filter(Boolean));
  let skipped = 0;
  const picked = [];
  for (const r of search.results || []) {
    if (r.error || picked.length >= perPage) continue;
    const c = r.company || {};
    const orgKey = normalizeCompanyName(c.name);
    if ((c.domain && excludeDomains.has(String(c.domain).toLowerCase())) || (orgKey && [...excludeNames].some((n) => companyNamesMatch(orgKey, n)))) { skipped++; continue; }
    picked.push(r);
  }
  const withEmail = picked.filter((r) => (r.has || []).includes('emails')).map((r) => String(r.id));
  const emails = {};
  let enrichCredits = 0;
  if (withEmail.length) {
    const en = await lusha.enrichContacts(withEmail);
    enrichCredits = Number(en.billing && en.billing.creditsCharged) || 0;
    (en.results || []).forEach((x) => { if (x && x.id != null) emails[String(x.id)] = pickLushaEmail(x.emails); });
  }
  const leads = picked.map((r) => {
    const c = r.company || {}, e = emails[String(r.id)];
    return {
      company_name: c.name || '-', company_domain: c.domain || '', sector: c.industry || '',
      shipment_potential: '-', address: [r.location && r.location.city, r.location && r.location.country].filter(Boolean).join(', '),
      city: (r.location && r.location.city) || '', contact_name: r.firstName || '', contact_surname: r.lastName || '',
      title: (r.jobTitle && r.jobTitle.title) || '', email: e ? e.email : null,
      email_verified: e ? lushaEmailStatus(e.confidence) : 'pending', email_source: e ? 'lusha' : null, email_confidence: e ? e.confidence || null : null,
      phone: null, source_channel: 'Lusha', data_source: 'lusha', lusha_contact_id: String(r.id),
      linkedin_url: (r.socialLinks && r.socialLinks.linkedin) || null, enriched: Boolean(e), employee_count: null, signals: null, hook: null
    };
  });
  const searchCredits = Number(search.billing && search.billing.creditsCharged) || 0;
  res.json({
    success: true, count: leads.length, leads, skipped_existing: skipped,
    next_page: page + 1, total: search.pagination && search.pagination.total,
    credits_note: `Lusha kredisi: arama ${searchCredits} + e-posta açma ${enrichCredits}.`
  });
}));

// ── Apollo dışı leadler (CSV, Lusha) için sinyal ve kanca ──
// Kişi Apollo'da e-posta, LinkedIn ya da ad + soyad + firma ile eşleştirilir; kanca Apollo aramasındakiyle aynı
// kurallarla, yalnızca dönen veriden üretilir. Dönen kayıt aynı kişi olarak doğrulanamazsa (e-posta, LinkedIn
// ya da ad soyad tutmuyorsa) kullanılmaz: yanlış kişinin verisinden kanca yazmaktansa kancasız kalır.
const foldTr = (s) => String(s || '').replace(/[İıŞşĞğÜüÖöÇç]/g, (c) => TR_ASCII_MAP[c] || c).toLowerCase().trim();
const linkedinKey = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').split(/[?#]/)[0].replace(/\/+$/, '');
const bareDomain = (d) => String(d || '').toLowerCase().trim().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0];

function samePerson(m, lead) {
  if (!m) return false;
  if (lead.email && m.email && String(m.email).toLowerCase() === String(lead.email).toLowerCase()) return true;
  if (lead.linkedin_url && m.linkedin_url && linkedinKey(m.linkedin_url) === linkedinKey(lead.linkedin_url)) return true;
  return Boolean(lead.contact_name && lead.contact_surname)
    && foldTr(m.first_name) === foldTr(lead.contact_name) && foldTr(m.last_name) === foldTr(lead.contact_surname);
}

app.post('/api/leads/enrich-signals', wrap(async (req, res) => {
  try { apollo.getApiKey(); } catch (e) { return res.status(400).json({ error: e.message, code: e.code }); }
  const leads = (Array.isArray(req.body && req.body.leads) ? req.body.leads : []).slice(0, 25);
  const results = [];
  const ask = [];
  for (const l of leads) {
    const d = {};
    if (EMAIL_RE.test(String(l.email || ''))) d.email = String(l.email).toLowerCase();
    if (/^https?:\/\//.test(String(l.linkedin_url || ''))) d.linkedin_url = String(l.linkedin_url);
    if (l.contact_name && l.contact_surname && (l.company_domain || l.company_name)) {
      Object.assign(d, { first_name: String(l.contact_name), last_name: String(l.contact_surname) });
      if (l.company_domain) d.domain = bareDomain(l.company_domain); else d.organization_name = String(l.company_name);
    }
    if (Object.keys(d).length) ask.push({ lead: l, details: d });
    else results.push({ id: l.id, matched: false, reason: 'e-posta, LinkedIn ya da ad soyad + firma bilgisi yok' });
  }
  let matched = 0;
  try {
    for (let i = 0; i < ask.length; i += 10) {
      const chunk = ask.slice(i, i + 10);
      const matches = ((await apollo.bulkMatchPeople(chunk.map((x) => x.details))).matches || []).filter(Boolean);
      for (const { lead } of chunk) {
        const m = matches.find((x) => samePerson(x, lead));
        if (!m) { results.push({ id: lead.id, matched: false }); continue; }
        matched++;
        const org = m.organization || {};
        const out = { id: lead.id, matched: true, apollo_person_id: m.id || null, employee_count: org.estimated_num_employees || null, sector: org.industry || '' };
        // Apollo'daki güncel işyeri leadin firmasından farklıysa kişi ayrılmış olabilir: kanca üretilmez, uyarı döner.
        const theirs = bareDomain(org.primary_domain), ours = bareDomain(lead.company_domain);
        if (theirs && ours && theirs !== ours) {
          results.push({ ...out, employee_count: null, sector: '', company_mismatch: org.name || theirs, signals: null, hook: null });
          continue;
        }
        const signals = buildSignals(m, org);
        results.push({ ...out, signals, hook: buildHook(signals, lead.company_name || org.name || '', m.title || lead.title || '') });
      }
    }
  } catch (e) {
    const status = e.status && e.status >= 400 && e.status < 500 ? e.status : 502;
    return res.status(status).json({ error: e.message || 'Apollo API hatası', results });
  }
  res.json({ results, credits_note: `Apollo'ya ${ask.length} kişi soruldu, ${matched} eşleşme (eşleşen kişi başına kredi; eşleşmeyenler ücretsiz).` });
}));

// ── E-posta alan adı kontrolü (ücretsiz) ──
// Adresin alan adı gerçekten e-posta alıyor mu (MX kaydı var mı)? Posta kutusunun var olduğunu kanıtlamaz ama yazım
// hatalarını ve kapanmış alan adlarını gönderimden önce yakalar; kutu düzeyinde doğrulama için Hunter kullanılır.
app.post('/api/leads/check-domains', wrap(async (req, res) => {
  const domains = [...new Set((Array.isArray(req.body && req.body.domains) ? req.body.domains : [])
    .map((d) => String(d || '').toLowerCase().trim()).filter((d) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)))].slice(0, 200);
  const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('zaman aşımı'), { code: 'ETIMEOUT' })), ms));
  const results = await Promise.all(domains.map(async (domain) => {
    try {
      const mx = await Promise.race([dns.promises.resolveMx(domain), timeout(5000)]);
      return { domain, mx: mx.some((r) => r && r.exchange && r.exchange !== '.') };
    } catch (e) {
      // Kayıt yok / alan adı yok → kesin sonuç; zaman aşımı ya da sunucu hatası → bilinmiyor (lead'e dokunulmaz).
      return ['ENODATA', 'ENOTFOUND'].includes(e.code) ? { domain, mx: false } : { domain, mx: null, error: e.code || e.message };
    }
  }));
  res.json({ results });
}));

// ── Claude ile firma araştırması (web aramasıyla) ──
// Apollo gibi bir veri sağlayıcı olmadan da ICP'ye uyan firmaları bulur. Firma düzeyinde çalışır; kişiler ayrı bir
// adımda (Hunter alan adı araması, Lusha, CSV) bulunur. Web araması ayrıca ücretlendirildiği için günlük araştırma
// sayısı sınırlıdır (DAILY_RESEARCH_LIMIT, varsayılan 10) ve her araştırma günlük AI sınırına da sayılır.
const researchLimit = () => Number(process.env.DAILY_RESEARCH_LIMIT) || 10;
const researchUsedLast24h = async () => Number((await db.all("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'research' AND created_at >= ?", [new Date(Date.now() - 86400000).toISOString()]))[0].n);

// Şirket Profili için web sitesinden öneri: Claude yalnızca verilen alan adında arar. Hiçbir şey kaydedilmez;
// kullanıcı öneriyi ekranda seçer ve profili kendisi kaydeder. Günlük araştırma sınırına dahildir.
app.post('/api/company/from-website', wrap(async (req, res) => {
  if (!llm.isConfigured()) return res.status(400).json({ error: llm.missing(), code: 'AI_NOT_CONFIGURED' });
  const domain = bareDomain((req.body || {}).url);
  // Yalnızca genel alan adları: IP adresi, localhost ve tek parçalı adlar kabul edilmez.
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(domain) || domain.length > 200) return res.status(400).json({ error: 'Geçerli bir web sitesi adresi girin (ör. acme.com.tr)' });
  if (await researchUsedLast24h() >= researchLimit() || await aiUsedLast24h() >= aiLimit()) {
    return res.status(429).json({ error: 'Günlük araştırma sınırı doldu', code: 'AI_DAILY_LIMIT' });
  }
  try {
    const company = (await loadCompany()) || {};
    const out = await llm.profileFromWebsite({ domain, language: company.language });
    await db.run('INSERT INTO ai_usage (kind, model, created_at) VALUES (?, ?, ?)', ['research', out.model || null, new Date().toISOString()]);
    res.json({ domain, suggestion: out.suggestion, proof_candidates: out.proof_candidates, searches: out.searches });
  } catch (e) {
    const d = llm.describeError(e);
    if (d.status >= 500) console.error('Web sitesinden profil:', e);
    res.status(d.status).json({ error: d.error });
  }
}));
// Yanıtlardan öğrenme: gönderim sonuçlarından ICP önerisi. Tabloyu sunucu kendi kayıtlarından hesaplar (istemciden
// sayı alınmaz); hiçbir şey kaydedilmez, ICP'yi kullanıcı formda değiştirip kendisi kaydeder. Claude yalnızca gerçek
// gönderim varsa ve örnek yeterliyse çağrılır: simülasyon verisi için ücretli çağrı yapılmaz, modelin yorumu da gerçek
// sonuç gibi sunulmaz. Modelin her önerisi tabloya karşı yeniden denetlenir (rules.checkIcpSuggestion).
app.post('/api/icp/learn', wrap(async (req, res) => {
  const profile = String((req.body || {}).profile_id || 'main').slice(0, 60);
  // Kampanya verilmişse o kampanyanın leadleri kampanyanın kendi ICP'siyle karşılaştırılır (mailler o ICP ile yazıldı);
  // verilmemişse bütün leadler kayıtlı ICP ile.
  const campaignId = Number((req.body || {}).campaign_id) || null;
  const [campaign] = campaignId ? await db.all('SELECT data FROM campaigns WHERE id = ? AND profile_id = ?', [campaignId, profile]) : [];
  const all = (await db.all('SELECT id, data FROM leads WHERE profile_id = ?', [profile])).map((x) => ({ ...db.parseJson(x.data), id: Number(x.id) }));
  const leads = campaign ? all.filter((l) => Number(l.campaign_id) === campaignId) : all;
  const icp = (campaign && (db.parseJson(campaign.data) || {}).icp) || (await loadState('icp')) || {};
  const table = rules.replyOutcomes(leads, icp);
  const str = (v) => String(v || '').slice(0, 300);
  const out = { table, icp: { sector: str(icp.sector), target_titles: str(icp.target_titles) }, campaign_id: campaign ? campaignId : null, suggestions: rules.icpSuggestions(table), ai: null, ai_skipped: null };
  out.ai_skipped = !llm.isConfigured() ? 'not_configured' : table.mode !== 'real' ? 'simulation' : table.total.delivered < rules.LEARN_MIN_SAMPLE ? 'small'
    : await aiUsedLast24h() >= aiLimit() ? 'limit' : null;
  if (out.ai_skipped) return res.json(out);
  try {
    const ai = await llm.icpLearning({ company: (await loadCompany()) || {}, icp, table });
    await db.run('INSERT INTO ai_usage (kind, model, created_at) VALUES (?, ?, ?)', ['icp_learn', ai.model || null, new Date().toISOString()]);
    const seen = new Set();
    const kept = [];
    for (const s of ai.suggestions) {
      const ok = rules.checkIcpSuggestion(table, s && s.action, s && s.group);
      if (!ok || seen.has(ok.id)) continue;
      seen.add(ok.id);
      kept.push({ ...ok, reason: String(s.reason || '').replace(/\s+/g, ' ').trim().slice(0, 400) });
    }
    out.ai = { summary: ai.summary, suggestions: kept, dropped: ai.suggestions.length - kept.length };
  } catch (e) {
    const d = llm.describeError(e);
    if (d.status >= 500) console.error('Yanıtlardan öğrenme:', e);
    out.ai_skipped = 'error';
    out.ai_error = d.error;
  }
  res.json(out);
}));
app.post('/api/leads/research', wrap(async (req, res) => {
  if (!llm.isConfigured()) return res.status(400).json({ error: llm.missing(), code: 'AI_NOT_CONFIGURED' });
  const company = await loadCompany();
  if (!company || !company.name) return res.status(400).json({ error: 'Önce Şirket Profili\'ni doldurun', code: 'NO_COMPANY' });
  const { icp = {}, count, exclude = {} } = req.body || {};
  const str = (v, n = 300) => String(v || '').slice(0, n);
  const profile = { sector: str(icp.sector), location: str(icp.location, 120), target_titles: str(icp.target_titles), pain_points: str(icp.pain_points, 600),
    excluded_sectors: str(icp.excluded_sectors), notes: str(icp.notes, 600), employee_min: Number(icp.employee_min) || null, employee_max: Number(icp.employee_max) || null };
  if (!profile.sector && !profile.notes && !profile.target_titles) return res.status(400).json({ error: "Araştırma için ICP'de en az sektör ya da hedef unvan olmalı" });
  const [{ n }] = await db.all("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'research' AND created_at >= ?", [new Date(Date.now() - 86400000).toISOString()]);
  if (Number(n) >= researchLimit() || await aiUsedLast24h() >= aiLimit()) {
    return res.status(429).json({ error: `Son 24 saatte ${Number(n)} araştırma yapıldı; günlük sınır doldu`, code: 'AI_DAILY_LIMIT' });
  }
  const excludeNames = (exclude.names || []).map((x) => str(x, 120)).filter(Boolean).slice(0, 150);
  const excludeDomains = new Set((exclude.domains || []).map(bareDomain).filter(Boolean));
  const known = new Set(excludeNames.map(normalizeCompanyName).filter(Boolean));
  try {
    const out = await llm.researchCompanies({ company, icp: profile, count: Math.max(3, Math.min(Number(count) || 10, 20)), exclude: excludeNames });
    await db.run('INSERT INTO ai_usage (kind, model, created_at) VALUES (?, ?, ?)', ['research', out.model || null, new Date().toISOString()]);
    // Alan adı geçerli olmayan, zaten bilinen ya da listede iki kez geçen şirketler elenir.
    const seen = new Set();
    let skipped = 0;
    const companies = [];
    for (const c of out.companies) {
      const domain = bareDomain(c.domain);
      const validDomain = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) ? domain : '';
      const key = validDomain || normalizeCompanyName(c.name);
      const nameKey = normalizeCompanyName(c.name);
      if (!key || seen.has(key) || (validDomain && excludeDomains.has(validDomain)) || (nameKey && [...known].some((k) => companyNamesMatch(nameKey, k)))) { skipped++; continue; }
      seen.add(key);
      companies.push({ ...c, domain: validDomain });
    }
    res.json({ companies, skipped, searches: out.searches,
      note: `${out.searches} web araması yapıldı. Sonuçlar web'den derlenmiştir; eklemeden önce kaynağına bakın.` });
  } catch (e) {
    const d = llm.describeError(e);
    if (d.status >= 500) console.error('Firma araştırması:', e);
    res.status(d.status).json({ error: d.error });
  }
}));

// Başlıkları tanınmayan CSV için sütun eşleştirme. Örnek satırlar tarayıcıda maskelenmiş olarak gelir; burada da
// yeniden maskelenir ki kişisel veri hiçbir koşulda modele gitmesin.
app.post('/api/leads/map-columns', wrap(async (req, res) => {
  if (!llm.isConfigured()) return res.status(400).json({ error: llm.missing(), code: 'AI_NOT_CONFIGURED' });
  const headers = (Array.isArray(req.body && req.body.headers) ? req.body.headers : []).slice(0, 60).map((h) => String(h || '').slice(0, 80));
  if (headers.length < 2) return res.status(400).json({ error: 'En az iki sütun başlığı gerekli' });
  if (await aiUsedLast24h() >= aiLimit()) return res.status(429).json({ error: 'Günlük AI sınırı doldu', code: 'AI_DAILY_LIMIT' });
  const mask = (v) => String(v || '').slice(0, 40).replace(/\p{L}/gu, 'a').replace(/\d/g, '9');
  const samples = (Array.isArray(req.body.samples) ? req.body.samples : []).slice(0, 3).map((row) => headers.map((_, i) => mask(Array.isArray(row) ? row[i] : '')));
  try {
    const out = await llm.mapCsvColumns({ headers, samples });
    await db.run('INSERT INTO ai_usage (kind, model, created_at) VALUES (?, ?, ?)', ['csv', out.model || null, new Date().toISOString()]);
    res.json({ mapping: out.mapping });
  } catch (e) {
    const d = llm.describeError(e);
    res.status(d.status).json({ error: d.error });
  }
}));

// ── Firmadan kişiye: Hunter alan adı araması ──
// Kişisi olmayan leadlerin (ör. araştırmayla bulunan firmalar) alan adında, ICP'deki hedef unvanlara en uygun kişiyi
// bulur. Alan adı başına bir Hunter kredisi harcar; en fazla 15 alan adı.
const SENIORITY = /mudur|direktor|yonetici|baskan|manager|director|head|chief|vp|ceo|coo|cfo|cto|kurucu|founder|owner|genel|uzman|specialist|sorumlu|supervisor|lead|sef/;
function titleScore(title, targets) {
  const t = foldTr(title);
  if (!t) return 0;
  if (targets.some((x) => x && t.includes(x))) return 3;                                      // hedef unvanın kendisi
  // Alan kelimeleri: hedef unvandaki seviye kelimeleri ("müdür", "manager") alan sayılmaz; yoksa her müdür uyumlu çıkar.
  const stems = targets.flatMap((x) => x.split(/\s+/)).filter((w) => w.length >= 4 && !SENIORITY.test(w));
  const area = stems.some((w) => t.includes(w));                                               // aynı alan (ör. "operasyon")
  const senior = SENIORITY.test(t);
  return (area ? 1.5 : 0) + (senior ? 1 : 0);
}
// Hedef unvanlar hem Türkçe hem (biliniyorsa) İngilizce karşılığıyla aranır; Hunter unvanları çoğunlukla İngilizce döner.
function contactTitleVariants(titles) {
  const raw = String(titles || '').split(',').map((t) => t.trim()).filter(Boolean);
  return [...new Set(raw.flatMap((t) => [foldTr(t), foldTr(APOLLO_TITLE_TR_TO_EN[t.toLocaleLowerCase('tr-TR')] || '')]).filter(Boolean))];
}
// Bir alan adındaki kişilerden yazılacak olanı seçer. Geçersiz ya da ret listesindeki adresler elenir; kalanlar unvan
// uyumuna, sonra doğrulama durumuna göre sıralanır. Kullanılabilir kişi yoksa null.
function rankContacts(people, titleVariants, suppressed) {
  const usable = (people || []).filter((p) => EMAIL_RE.test(p.email) && p.email_verified !== 'invalid' && !suppressed.has(p.email));
  // Doğrulanmış adres sıralamada öne geçirir ama unvan uyumu sayılmaz: uyum yalnızca unvandan hesaplanır.
  const ranked = usable.map((p) => { const fit = titleScore(p.title, titleVariants); return { p, fit, score: fit + (p.email_verified === 'valid' ? 0.5 : 0) }; }).sort((a, b) => b.score - a.score);
  return ranked.length ? { person: ranked[0].p, title_match: ranked[0].fit >= 1.5, others: ranked.length - 1 } : null;
}
app.post('/api/leads/find-contacts', wrap(async (req, res) => {
  if (!hunter.isConfigured()) return res.status(400).json({ error: 'HUNTER_API_KEY .env içinde tanımlı değil', code: 'HUNTER_NOT_CONFIGURED' });
  const leads = (Array.isArray(req.body && req.body.leads) ? req.body.leads : []).slice(0, 15);
  const titleVariants = contactTitleVariants(req.body && req.body.titles);
  const department = hunter.departmentFor(req.body && req.body.titles);
  const suppressed = new Set((await suppressionList('main')).map((s) => s.email));
  const results = [];
  for (const l of leads) {
    const domain = bareDomain(l.company_domain);
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) { results.push({ id: l.id, found: false, reason: 'alan adı yok' }); continue; }
    try {
      const { people } = await hunter.domainSearch(domain, 10);
      let pick = rankContacts(people, titleVariants, suppressed);
      // İlk on kişide hedef unvan yoksa ve unvanlar tek bir bölümü gösteriyorsa aynı alan adı o bölümle bir kez daha
      // aranır (ikinci Hunter isteği). Yalnızca unvanı tutan biri çıkarsa onunla değiştirilir.
      if (people.length && !(pick && pick.title_match) && department) {
        const again = rankContacts((await hunter.domainSearch(domain, 10, department)).people, titleVariants, suppressed);
        if (again && again.title_match) pick = again;
      }
      if (!pick) { results.push({ id: l.id, found: false, reason: people.length ? 'kullanılabilir adres yok' : 'bu alan adında kişi bulunamadı' }); continue; }
      const best = pick.person;
      results.push({ id: l.id, found: true, title_match: pick.title_match, others: pick.others,
        contact: { contact_name: best.first_name, contact_surname: best.last_name, title: best.title, email: best.email, email_verified: best.email_verified,
          hunter_status: best.verification, linkedin_url: best.linkedin_url } });
    } catch (e) {
      if (e.status === 401 || e.status === 429) return res.status(e.status === 401 ? 400 : 429).json({ error: e.message, results });
      results.push({ id: l.id, found: false, reason: e.message });
    }
  }
  res.json({ results });
}));

// ── Hunter.io: eksik e-postayı bul, var olanı doğrula ──
// En fazla 25 lead; e-postası olan doğrulanır, olmayanın domain + ad soyadı ile e-postası aranır.
app.post('/api/hunter/enrich', wrap(async (req, res) => {
  if (!hunter.isConfigured()) return res.status(400).json({ error: 'HUNTER_API_KEY .env içinde tanımlı değil', code: 'HUNTER_NOT_CONFIGURED' });
  const leads = (Array.isArray(req.body && req.body.leads) ? req.body.leads : []).slice(0, 25);
  const results = [];
  for (const l of leads) {
    try {
      if (l.email) {
        const v = await hunter.verifyEmail(String(l.email));
        results.push({ id: l.id, action: 'verified', email: l.email, ...v });
      } else if (l.company_domain && l.contact_name && l.contact_surname) {
        const f = await hunter.findEmail({ domain: l.company_domain, firstName: l.contact_name, lastName: l.contact_surname });
        results.push(f ? { id: l.id, action: 'found', ...f } : { id: l.id, action: 'not_found' });
      } else {
        results.push({ id: l.id, action: 'skipped', reason: 'domain veya ad soyad eksik' });
      }
    } catch (e) {
      if (e.status === 401 || e.status === 429) return res.status(e.status === 401 ? 400 : 429).json({ error: e.message, results });
      results.push({ id: l.id, action: 'error', reason: e.message });
    }
  }
  res.json({ results });
}));

// ── HubSpot CRM ──
app.get('/api/crm/status', (req, res) => res.json({ provider: 'hubspot', configured: hubspot.isConfigured() }));

// ── Firma geçmişindeki gelişmeleri HubSpot'a not olarak düşme ──
// Gönderilen mail, takip, gelen yanıt, gönderilen cevap, bounce, listeden çıkma ve "kişi ayrıldı" olayları, kişi
// e-postası biliniyorsa HubSpot'ta o kişiye (ve firmasına) not olarak yazılır. Kaynak silinmez geçmiş tablosudur:
// olay nereden yazılmış olursa olsun (tarayıcı ya da arka plan görevi) aktarılır ve her olay yalnızca bir kez gider
// (crm_log). Geçici hatalarda (ağ, hız sınırı, yetki) olay işaretlenmez, sonraki turda yeniden denenir.
const CRM_EVENTS = ['email_sent', 'reply_received', 'reply_sent', 'email_bounced', 'auto_reply', 'opt_out', 'opt_out_revoked', 'contact_left', 'contact_active', 'handoff', 'rep_changed', 'call_logged'];
let crmMirroring = null;
function mirrorHistoryToCrm(limit = 25) {
  if (!hubspot.isConfigured()) return Promise.resolve({ synced: 0 });
  if (crmMirroring) return crmMirroring;
  crmMirroring = (async () => {
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const rows = await db.all(`SELECT h.* FROM interaction_history h LEFT JOIN crm_log c ON c.dedupe_key = h.dedupe_key
      WHERE c.dedupe_key IS NULL AND h.dedupe_key IS NOT NULL AND h.contact_email IS NOT NULL AND h.recorded_at >= ?
        AND (h.source IS NULL OR h.source <> 'simulation') AND h.event_type IN (${CRM_EVENTS.map(() => '?').join(',')})
      ORDER BY h.id LIMIT ?`, [since, ...CRM_EVENTS, limit]);
    const out = { synced: 0, error: null };
    const log = (key, status, noteId, error) => db.run(`INSERT INTO crm_log (dedupe_key, status, note_id, error, synced_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (dedupe_key) DO NOTHING`, [key, status, noteId || null, error || null, new Date().toISOString()]);
    for (const h of rows) {
      const email = String(h.contact_email).toLowerCase().trim();
      if (!EMAIL_RE.test(email)) { await log(h.dedupe_key, 'skipped', null, 'geçersiz e-posta'); continue; }
      const parts = String(h.contact_name || '').trim().split(/\s+/).filter(Boolean);
      const lastName = parts.length > 1 ? parts.pop() : '';
      const text = [`${HISTORY_EVENTS[h.event_type] || h.event_type}${h.note ? ` (${h.note})` : ''}`, h.campaign_name ? `Kampanya: ${h.campaign_name}` : '',
        h.category ? `${h.event_type === 'call_logged' ? 'Sonuç' : 'Sınıf'}: ${h.category}` : '', h.subject ? `Konu: ${h.subject}` : '', h.body ? `\n${h.body}` : ''].filter(Boolean).join('\n');
      try {
        const companyId = await hubspot.upsertCompany({ name: String(h.company_name || '').slice(0, 200), domain: String(h.company_domain || '').toLowerCase().slice(0, 200) });
        const contactId = await hubspot.upsertContact({ email, firstName: parts.join(' ').slice(0, 100), lastName: lastName.slice(0, 100), jobTitle: String(h.contact_title || '').slice(0, 150) }, companyId);
        const noteId = await hubspot.addNote(htmlEscape(text.slice(0, 20000)).replace(/\n/g, '<br>'), h.occurred_at, contactId, companyId);
        await log(h.dedupe_key, 'synced', noteId);
        out.synced++;
      } catch (e) {
        out.error = e.message;
        break; // aynı hata sıradakilerde de olur; sonraki turda yeniden denenir
      }
    }
    return out;
  })().catch((e) => ({ synced: 0, error: e.message })).finally(() => { crmMirroring = null; });
  return crmMirroring;
}

// HubSpot'ta "müşteri" aşamasındaki firmalar: çakışma kontrolündeki mevcut müşteri listesine aktarmak için.
app.get('/api/crm/customers', wrap(async (req, res) => {
  if (!hubspot.isConfigured()) return res.status(400).json({ error: 'HUBSPOT_ACCESS_TOKEN .env içinde tanımlı değil', code: 'HUBSPOT_NOT_CONFIGURED' });
  try {
    res.json(await hubspot.listCustomerCompanies());
  } catch (e) {
    res.status(e.status === 401 || e.status === 403 ? 400 : e.status === 429 ? 429 : 502).json({ error: e.message });
  }
}));

// Bir lead'i ve olayını (gönderilen mail, gelen yanıt) HubSpot'a yazar. İstemci, dönen kimlikleri lead'de saklar.
app.post('/api/crm/sync', wrap(async (req, res) => {
  if (!hubspot.isConfigured()) return res.status(400).json({ error: 'HUBSPOT_ACCESS_TOKEN .env içinde tanımlı değil', code: 'HUBSPOT_NOT_CONFIGURED' });
  const { lead = {}, note, at, create_deal } = req.body || {};
  if (!EMAIL_RE.test(String(lead.email || ''))) return res.status(400).json({ error: "CRM'e aktarmak için geçerli bir e-posta adresi gerekli" });
  const str = (v, n = 300) => String(v || '').slice(0, n);
  try {
    const companyId = await hubspot.upsertCompany({ name: str(lead.company_name, 200), domain: str(lead.company_domain, 200).toLowerCase() });
    const contactId = await hubspot.upsertContact({
      email: str(lead.email, 200).toLowerCase(), firstName: str(lead.contact_name, 100), lastName: str(lead.contact_surname, 100), jobTitle: str(lead.title, 150)
    }, companyId);
    const noteId = note ? await hubspot.addNote(str(note, 20000), at, contactId, companyId) : null;
    const dealId = create_deal ? await hubspot.createDeal(str(create_deal, 200), contactId, companyId) : null;
    res.json({ success: true, company_id: companyId, contact_id: contactId, note_id: noteId, deal_id: dealId });
  } catch (e) {
    res.status(e.status === 401 || e.status === 403 ? 400 : e.status === 429 ? 429 : 502).json({ error: e.message });
  }
}));

// ── Aday havuzu: satın alma potansiyeli skoruyla bulunan kurumsal adaylar ve satış ekibinin kararları ──
// Adaylar firma düzeyindedir (kişi ve e-posta yoktur) ve bu bölümden mail gönderilmez. Skor, segment ve atama
// potential/ modülünden gelir; burada yalnızca saklanır, satış ekibinin "görüşmeye değer / değmez" kararı alınır ve
// PoC ölçütleri hesaplanır. Şimdilik tek veri kaynağı sentetik veridir (gerçek veri değildir; ekranda öyle işaretlenir).
const potential = {
  synthetic: require('./potential/synthetic'), model: require('./potential/model'), discovery: require('./potential/discovery'),
  pipeline: require('./potential/pipeline'), metrics: require('./potential/metrics')
};
const saveState = (key, value) => db.run(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [key, JSON.stringify(value), new Date().toISOString()]);
// ── Kampanya ajanı ── (bkz. agent.js)
agent.install(app, {
  db, llm, hunter, wrap, loadState, saveState, validProfile,
  limits: { aiUsed: aiUsedLast24h, aiLimit, researchLimit,
    researchUsed: async () => Number((await db.all("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'research' AND created_at >= ?", [new Date(Date.now() - 86400000).toISOString()]))[0].n) },
  names: { bareDomain, normalizeCompanyName, companyNamesMatch },
  contacts: { titleVariants: contactTitleVariants, rank: rankContacts },
  suppressed: async (profile) => new Set((await suppressionList(profile)).map((s) => s.email))
});
// ── Asistan ── (bkz. assistant.js) Verilen her şey yalnızca okur: asistanın CRM'e ya da Gmail'e yazan bir bağımlılığı
// yoktur. Fırsatı, kullanıcı ekranda onaylayınca tarayıcı /api/crm/sync ile açar.
assistant.install(app, {
  db, llm, wrap, loadState, validProfile,
  limits: { aiUsed: aiUsedLast24h, aiLimit },
  crmConfigured: () => hubspot.isConfigured(),
  read: {
    leads: async (profile) => (await db.all('SELECT id, campaign_id, data FROM leads WHERE profile_id = ?', [profile]))
      .map((x) => ({ ...db.parseJson(x.data), id: Number(x.id), campaign_id: x.campaign_id == null ? null : Number(x.campaign_id) })),
    sequences: (profile) => db.all('SELECT lead_id, thread_id, step, due_at, status, reason, sent_at FROM scheduled_sends WHERE profile_id = ? ORDER BY lead_id, step, id', [profile]),
    suppressed: suppressionList,
    digest: (profile) => buildDigest(profile),
    crm: (company) => crmSummary(company),
    mailboxes: poolStatus
  }
});

const PROSPECT_LIMIT = 400;
async function prospectRows(profile) {
  const rows = await db.all('SELECT id, data, verdict, reason, seconds, decided_by, decided_at FROM prospects WHERE profile_id = ? ORDER BY id', [profile]);
  return rows.map((r) => ({ ...db.parseJson(r.data), id: Number(r.id),
    feedback: r.verdict ? { verdict: r.verdict, reason: r.reason || null, seconds: r.seconds == null ? null : Number(r.seconds), by: r.decided_by || null, at: r.decided_at } : null }));
}
async function prospectState(profile) {
  const run = ((await loadState('potential_run')) || {})[profile] || null;
  const rows = await prospectRows(profile);
  return { run, rows, reasons: potential.metrics.REASONS,
    metrics: potential.metrics.metrics(rows, { discovery: run && run.discovery, baseline: run && run.baseline }) };
}
const saveRun = async (profile, run) => saveState('potential_run', { ...((await loadState('potential_run')) || {}), [profile]: run });

app.get('/api/potential', wrap(async (req, res) => {
  res.json(await prospectState(validProfile(req.query.profile) ? req.query.profile : 'main'));
}));

// Demo: sentetik pazardan aday üretir (mevcut adayları ve kararları siler). Gerçek veriyle değiştirilecek.
app.post('/api/potential/demo', wrap(async (req, res) => {
  const profile = validProfile(req.body && req.body.profile_id) ? req.body.profile_id : 'main';
  const seed = Math.min(9999, Math.max(1, Math.floor(Number(req.body && req.body.seed)) || 1));
  const { synthetic, model: modelLib, discovery, pipeline } = potential;
  const data = synthetic.generate({ seed, count: 3000 });
  const asOf = '2027-01';
  const model = modelLib.fit({ businesses: data.businesses, orders: data.orders, asOf, labels: synthetic.TYPES });
  const customers = data.businesses.filter((b) => model.isCustomer(b));
  const cities = ['İzmir', 'Manisa', 'Aydın'];
  const found = await discovery.discover({ sources: [discovery.listSource('Sentetik pazar', data.businesses)], customers, limitPerSearch: 2000,
    plan: discovery.planFor(['otel', 'restoran', 'yemek_sirketi', 'hastane', 'okul'], cities) });
  const company = (await loadCompany()) || {};
  const out = pipeline.run({ model, prospects: found.prospects, reps: rules.repsFromText(company.reps), repRule: company.rep_rule || 'region', labels: synthetic.TYPES });
  const keep = out.rows.slice(0, PROSPECT_LIMIT);
  const now = new Date().toISOString();
  await db.run('DELETE FROM prospects WHERE profile_id = ?', [profile]);
  for (const row of keep) {
    const { id, feedback, ...rest } = row; // kimliği veritabanı verir
    await db.run('INSERT INTO prospects (profile_id, data, created_at) VALUES (?, ?, ?)', [profile, JSON.stringify(rest), now]);
  }
  const prev = ((await loadState('potential_run')) || {})[profile] || {};
  await saveRun(profile, { source: 'synthetic', seed, created_at: now, as_of: asOf, trained_on_customers: model.summary.customers, cities,
    discovery: found.stats, scored: out.rows.length, kept: keep.length, baseline: prev.baseline || null });
  res.json(await prospectState(profile));
}));

// Satış temsilcisinin kararı. verdict: 'worth' | 'not_worth' | null (kararı geri al).
app.post('/api/potential/feedback', wrap(async (req, res) => {
  const { id, verdict, reason, seconds, profile_id } = req.body || {};
  const profile = validProfile(profile_id) ? profile_id : 'main';
  if (![null, 'worth', 'not_worth'].includes(verdict == null ? null : verdict)) return res.status(400).json({ error: 'Geçersiz karar' });
  const why = verdict === 'not_worth' && potential.metrics.REASONS.includes(reason) ? reason : null;
  const secs = Number(seconds) > 0 ? Math.min(86400, Math.round(Number(seconds))) : null;
  const n = await db.run('UPDATE prospects SET verdict = ?, reason = ?, seconds = ?, decided_by = ?, decided_at = ? WHERE id = ? AND profile_id = ?',
    [verdict || null, why, verdict ? secs : null, verdict ? (req.user && req.user.email) || null : null, verdict ? new Date().toISOString() : null, Number(id) || 0, profile]);
  if (!n) return res.status(404).json({ error: 'Aday bulunamadı' });
  res.json(await prospectState(profile));
}));

// Karşılaştırma tabanı: bugünkü yöntemin kabul oranı (%) ve aday başına süresi (dakika). Müşteriden alınır.
app.put('/api/potential/baseline', wrap(async (req, res) => {
  const profile = validProfile(req.body && req.body.profile_id) ? req.body.profile_id : 'main';
  const pctIn = req.body && req.body.acceptance_percent, minIn = req.body && req.body.minutes_per_prospect;
  const rate = pctIn === '' || pctIn == null ? null : Number(pctIn) / 100, mins = minIn === '' || minIn == null ? null : Number(minIn);
  if ((rate != null && !(rate >= 0 && rate <= 1)) || (mins != null && !(mins > 0 && mins <= 1440))) return res.status(400).json({ error: 'Kabul oranı 0–100, süre 0–1440 dakika arasında olmalı' });
  const run = ((await loadState('potential_run')) || {})[profile] || {};
  await saveRun(profile, { ...run, baseline: rate == null && mins == null ? null : { acceptance_rate: rate, minutes_per_prospect: mins } });
  res.json(await prospectState(profile));
}));

// Durum tutmayan ölçüt hesabı: demo modunda kararlar tarayıcıda kalır, ölçütler aynı kuralla burada hesaplanır.
app.post('/api/potential/metrics', wrap(async (req, res) => {
  const profile = validProfile(req.body && req.body.profile_id) ? req.body.profile_id : 'main';
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows.slice(0, PROSPECT_LIMIT) : [];
  const slim = rows.filter((r) => r && typeof r === 'object').map((r) => ({ priority: String(r.priority || ''), rep: String(r.rep || ''), segment: String(r.segment || ''),
    expected_annual: Number(r.expected_annual) || 0,
    feedback: r.feedback && ['worth', 'not_worth'].includes(r.feedback.verdict) ? { verdict: r.feedback.verdict, seconds: Number(r.feedback.seconds) || null,
      reason: potential.metrics.REASONS.includes(r.feedback.reason) ? r.feedback.reason : null } : null }));
  const run = ((await loadState('potential_run')) || {})[profile] || null;
  const b = req.body && req.body.baseline;
  const baseline = b && typeof b === 'object' ? { acceptance_rate: b.acceptance_rate == null ? null : Number(b.acceptance_rate), minutes_per_prospect: b.minutes_per_prospect == null ? null : Number(b.minutes_per_prospect) } : run && run.baseline;
  res.json({ metrics: potential.metrics.metrics(slim, { discovery: run && run.discovery, baseline }) });
}));

app.get('/api/potential/export.csv', wrap(async (req, res) => {
  const rows = await prospectRows(validProfile(req.query.profile) ? req.query.profile : 'main');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="adaylar.csv"');
  res.send('\ufeff' + potential.pipeline.toCsv(rows.map((r, i) => ({ ...r, rank: i + 1 }))));
}));

// Express hata yakalayıcı: async route hataları JSON olarak döner.
app.use((err, req, res, next) => {
  if (err.code && /^GMAIL_/.test(err.code)) return res.status(400).json({ error: err.message, code: err.code });
  console.error(err);
  res.status(err.status && err.status < 600 ? (err.status >= 500 ? 502 : err.status) : 500).json({ error: err.message || 'Sunucu hatası' });
});

// Cloud Run K_SERVICE tanımlar ve 0.0.0.0'dan dinlemeyi ister; yerelde yalnızca bu makineden erişilir.
const HOST = process.env.HOST || (process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1');
// Canlı ortamda giriş ayarları eksikse açılmaz (yanlışlıkla herkese açık kalmasın). Bilerek açık çalıştırmak için ALLOW_OPEN=1.
// Demo modu bilerek girişsizdir; bunun yerine hiçbir anahtar, kimlik ya da gerçek veritabanı tanımlı olmamalıdır.
if (demo.enabled()) {
  const problems = demo.problems();
  if (problems.length) {
    console.error(`Demo modu başlatılmadı:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  // Demo her açılışta örnek veriden başlar: DB_FILE verilmediyse geçici, boş bir dosya kullanılır (yereldeki gerçek
  // veritabanına ya da eski bir demo dosyasına dokunulmaz).
  if (!process.env.DB_FILE) process.env.DB_FILE = path.join(require('os').tmpdir(), `alg-demo-${process.pid}-${Date.now()}.db`);
} else if (process.env.K_SERVICE && process.env.ALLOW_OPEN !== '1') {
  const problems = auth.productionProblems();
  if (problems.length) {
    console.error(`Güvenlik: canlı ortam ayarları eksik, sunucu başlatılmadı:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
}

db.init().then(migrateRecords).then(() => (demo.enabled() ? demo.seed(db) : 0)).then(() => {
  app.listen(PORT, HOST, () => {
    console.log(`\n  AI Lead Gen POC Uygulaması çalışıyor (${db.engine()}):`);
    console.log(`  http://localhost:${PORT}\n`);
  });
}).catch((e) => {
  console.error('Veritabanı başlatılamadı:', e);
  process.exit(1);
});
