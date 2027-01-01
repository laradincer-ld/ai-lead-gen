// Her test dosyası kendi sunucusunu ayrı bir süreçte, geçici bir SQLite dosyasıyla ve sahte dış dünyayla başlatır.
// Gerçek .env okunmaz; ortam değişkenleri yalnızca burada verilenlerdir.
const { fork } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SESSION_SECRET = 's'.repeat(40);
const CRON_SECRET = 'c'.repeat(40);
const OPTOUT = 'Bundan sonra e-posta almak istemiyorsanız "Listeden çıkar" yazmanız yeterli.';
const COMPANY = { name: 'Acme Yazılım', offering: 'Stok yönetimi yazılımı', address: 'Örnek Mah. 1, İstanbul', optout_text: OPTOUT, cta: '15 dakikalık görüşme' };

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// Çerez tutan küçük istemci. Yönlendirmeler izlenmez; durum ve Location başlığı teste döner.
function makeClient(base) {
  const jar = {};
  const client = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(Object.keys(jar).length ? { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const [k, v] = [pair.slice(0, i), pair.slice(i + 1)];
      if (v === '' || /Max-Age=0/.test(c)) delete jar[k]; else jar[k] = v;
    }
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* HTML ya da CSV */ }
    return { status: res.status, data, location: res.headers.get('location'), headers: res.headers };
  };
  client.get = (url, headers) => client('GET', url, undefined, headers);
  // Sunucu yalnızca onaylı lead kaydındaki metni gönderir. Testlerin çoğu gönderimin sonrasını dener; onlar için
  // gönderimden önce aynı metinle onaylı bir lead kaydı yazılır (uygulamanın kendi kayıt ucuyla). Onay kuralının
  // kendisini deneyen testler `client.autoApprove = false` ile bunu kapatır.
  client.autoApprove = process.env.TEST_AUTO_APPROVE !== 'off'; // 'off': tarayıcı akışının onayı kendisinin yazdığını denemek için
  const approve = async (b) => {
    if (!b || !Number.isSafeInteger(Number(b.lead_id)) || Number(b.lead_id) <= 0) return;
    const fresh = { human_approved: true, ai_email_subject: b.subject, ai_email_content: b.body, followups_enabled: true,
      followups: (Array.isArray(b.followups) ? b.followups : []).map((f) => ({ step: f.step, day: f.day, subject: f.subject, body: f.body })) };
    const put = (base, data) => client('POST', '/api/records/sync', { profile_id: b.profile_id || 'main', leads: { upsert: [{ id: Number(b.lead_id), base, data }], remove: [] } });
    const r = await put(null, { email: b.to, status: 'email_ready', ...fresh });
    // Kayıt zaten varsa ve test onu kendisi hazırladıysa (adı, kampanyası olan lead) dokunulmaz: o test onayı kendi kaydında taşır.
    // Yalnızca bu yardımcının daha önce yazdığı çıplak kayıt yeni metinle güncellenir (aynı lead numarasıyla ikinci gönderim).
    const cur = r.status === 200 && r.data.leads && (r.data.leads.conflicts || [])[0];
    if (cur && !cur.deleted && !cur.data.company_name && !cur.data.first_name) await put(cur.version, { ...cur.data, email: b.to, ...fresh });
  };
  client.post = async (url, body = {}, headers) => {
    if (url === '/api/gmail/send' && client.autoApprove) await approve(body);
    return client('POST', url, body, headers);
  };
  client.put = (url, body = {}, headers) => client('PUT', url, body, headers);
  client.del = (url, headers) => client('DELETE', url, undefined, headers);
  client.jar = jar;
  // Google OAuth akışını sahte Google ile baştan sona yürütür. `code` sahte yetki kodudur (bkz. fake-world.js).
  client.oauth = async (start, code) => {
    const r1 = await client.get(start);
    if (r1.status !== 302 || !/accounts\.google\.com/.test(r1.location || '')) return r1;
    const state = new URL(r1.location).searchParams.get('state');
    return client.get(`/auth/callback?state=${state}&code=${encodeURIComponent(code)}`);
  };
  client.login = (email) => client.oauth('/auth/login', email);
  client.connectGmail = (email) => client.oauth('/auth/gmail/connect', email);
  return client;
}

// opts.auth: Google girişi açık (varsayılan kapalı). opts.env: ek ortam değişkenleri.
async function startServer(opts = {}) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alg-test-'));
  const dbFile = path.join(dir, 'test.db');
  // opts.seed(dbFile): sunucu açılmadan önce veritabanını hazırlamak için (ör. eski yapıdaki veriyle taşıma testi).
  if (opts.seed) opts.seed(dbFile);
  const env = {
    // Isınma limiti ve "yakın zamanda yazıldı" kuralı varsayılan olarak kapalıdır (testler aynı adresleri tekrar kullanır);
    // bu kuralları deneyen testler kendi sunucusunda açar.
    PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), DB_FILE: dbFile, SEND_WINDOW: 'off', WARMUP: 'off', CONTACT_COOLDOWN_DAYS: '0',
    APP_BASE_URL: `http://127.0.0.1:${port}`, SESSION_SECRET, CRON_SECRET,
    ...(opts.auth ? { GOOGLE_CLIENT_ID: 'test-client-id', GOOGLE_CLIENT_SECRET: 'test-client-secret' } : {}),
    ...(opts.env || {})
  };
  const child = fork(path.join(ROOT, 'server.js'), [], { cwd: ROOT, env, execArgv: ['-r', path.join(__dirname, 'fake-world.js')], silent: true });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  const pending = new Map();
  let seq = 0;
  child.on('message', (m) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error)); else p.resolve(m.result);
  });
  const world = (op, ...args) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); child.send({ id, op, args }); });

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Test sunucusu başlamadan kapandı:\n${log}`);
    try { if ((await fetch(`${url}/api/apollo/status`)).status < 500) break; } catch { /* henüz dinlemiyor */ }
    if (Date.now() > deadline) { child.kill(); throw new Error(`Test sunucusu 10 sn içinde açılmadı:\n${log}`); }
    await new Promise((r) => setTimeout(r, 50));
  }

  let sqlite = null;
  return {
    url, world, client: () => makeClient(url), log: () => log,
    // Zamanı ilerletmek (due_at) ve silinmezlik kurallarını doğrudan denemek için veritabanına ham erişim.
    db() { return sqlite || (sqlite = new (require('better-sqlite3'))(dbFile)); },
    cron: (secret = CRON_SECRET) => makeClient(url).post('/api/cron/tick', {}, { 'X-Cron-Secret': secret }),
    async stop() {
      if (sqlite) sqlite.close();
      await new Promise((r) => { child.once('exit', r); child.kill(); });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

// Giriş açık bir sunucuda oturum açıp Gmail bağlar ve Şirket Profili'ni kaydeder.
async function signedIn(server, email = 'gonderen@test.example', company = COMPANY) {
  const c = server.client();
  await c.login(email);
  await c.connectGmail(email);
  if (company) await c.put('/api/state/company', { value: company });
  return c;
}

module.exports = { startServer, signedIn, makeClient, ROOT, OPTOUT, COMPANY, CRON_SECRET };
