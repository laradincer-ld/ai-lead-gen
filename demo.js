// Demo modu (DEMO_MODE=1): giriş istemeyen, herkese açılabilen, salt okunur bir gösterim.
// - Sunucu hazır örnek veriyi (demo/seed.json) sunar ve hiçbir yazma isteğini kabul etmez; ziyaretçinin yaptıkları
//   yalnızca kendi tarayıcısında kalır, sayfa yenilenince örnek veriye döner (bkz. public/app.js → store.demo).
// - Dış servis yoktur: anahtar, Gmail bağlantısı ya da gerçek veritabanı tanımlıysa sunucu açılmaz. Böylece demo
//   yanlışlıkla gerçek veriye, gerçek gönderime ya da ücretli bir servise bağlanamaz.
const fs = require('fs');
const path = require('path');

const enabled = () => process.env.DEMO_MODE === '1';
// Örnek veri iki dildedir: UI_LANG=en ile açılan demo İngilizce veriyi (demo/seed.en.json) yükler.
const uiLang = () => (String(process.env.UI_LANG || '').trim().toLowerCase() === 'en' ? 'en' : 'tr');
const seedFile = (lang = uiLang()) => path.join(__dirname, 'demo', lang === 'en' ? 'seed.en.json' : 'seed.json');

// Demo ile birlikte tanımlı olmaması gereken ayarlar (kimlik, anahtar, gerçek veritabanı).
const FORBIDDEN = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ANTHROPIC_API_KEY', 'APOLLO_API_KEY', 'LUSHA_API_KEY', 'HUNTER_API_KEY',
  'HUBSPOT_ACCESS_TOKEN', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'GOOGLE_ACCESS_TOKEN', 'DATABASE_URL', 'PGHOST'];
function problems() {
  const out = FORBIDDEN.filter((k) => process.env[k]).map((k) => `${k} tanımlı (demo modunda anahtar, kimlik ve gerçek veritabanı olmamalı)`);
  const p = String(process.env.LLM_PROVIDER || '').trim().toLowerCase();
  if (p && p !== 'anthropic') out.push(`LLM_PROVIDER=${p} (demo modunda model çağrısı yapılmaz)`);
  if (!fs.existsSync(seedFile())) out.push(`demo/${path.basename(seedFile())} bulunamadı (npm run demo:seed ile üretin)`);
  return out;
}

// Yazma istekleri reddedilir; yalnızca durum tutmayan hesaplama uçlarına izin verilir.
const COMPUTE_ONLY = new Set(['/api/potential/metrics']);
// Dışarıya istek atan okuma uçları da kapalıdır (ör. keyfi alan adı için DNS sorgusu).
const BLOCKED_READS = [/^\/api\/deliverability\/dns$/];
const MESSAGE = 'Demo modunda değişiklikler kaydedilmez; yaptıklarınız yalnızca bu tarayıcıda kalır.';

function middleware(req, res, next) {
  res.setHeader('X-Demo-Mode', '1');
  const read = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (read && !BLOCKED_READS.some((r) => r.test(req.path))) return next();
  if (!read && COMPUTE_ONLY.has(req.path)) return next();
  res.status(403).json({ error: MESSAGE, code: 'DEMO_READONLY' });
}

// Veritabanı boşsa örnek veriyi yükler. Dosya depodadır ve yalnızca scripts/build-demo-seed.js üretir.
const TABLES = ['app_state', 'campaigns', 'leads', 'interaction_history', 'prospects', 'agent_runs', 'assistant_chats'];
async function seed(db) {
  const existing = await db.all("SELECT key FROM app_state WHERE key = 'company'");
  if (existing.length) return 0;
  const data = JSON.parse(fs.readFileSync(seedFile(), 'utf8'));
  let n = 0;
  for (const table of TABLES) {
    for (const row of data[table] || []) {
      const cols = Object.keys(row).filter((c) => /^[a-z_]+$/.test(c));
      await db.run(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => row[c]));
      n++;
    }
  }
  return n;
}

module.exports = { enabled, problems, middleware, seed, TABLES, seedFile, uiLang };
