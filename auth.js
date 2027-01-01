// Google ile giriş ve Gmail bağlantısı (OAuth 2.0, ek kütüphane olmadan).
// GOOGLE_CLIENT_ID tanımlı değilse giriş kapalıdır ve uygulama yerelde eskisi gibi açık çalışır.
// İki ayrı akış var: /auth/login yalnızca kimlik ister; /auth/gmail/connect Gmail izinlerini
// ister ve kalıcı (refresh) token'ı şifreli olarak veritabanına yazar.
const crypto = require('crypto');
const db = require('./db');

const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly'
];
const SESSION_COOKIE = 'alg_session';
const STATE_COOKIE = 'alg_oauth_state';
const SESSION_DAYS = 7;

const enabled = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const baseUrl = () => (process.env.APP_BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const redirectUri = () => `${baseUrl()}/auth/callback`;
const allowedEmails = () => (process.env.ALLOWED_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
const secureCookies = () => baseUrl().startsWith('https://');

function sessionSecret() {
  const s = process.env.SESSION_SECRET || '';
  if (s.length < 32) throw new Error('SESSION_SECRET en az 32 karakter olmalı');
  return s;
}

// ── İmzalı oturum çerezi ──
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sign = (data) => crypto.createHmac('sha256', sessionSecret()).update(data).digest('base64url');

function makeSession(email) {
  const payload = b64u(JSON.stringify({ email, exp: Date.now() + SESSION_DAYS * 86400000 }));
  return `${payload}.${sign(payload)}`;
}

function readSession(req) {
  const raw = parseCookies(req)[SESSION_COOKIE];
  if (!raw) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  // Oturum anahtarı yoksa (giriş kapalı kurulum, demo) imza üretilemez: çerez geçersiz sayılır, istek düşmez.
  let expected;
  try { expected = sign(payload); } catch { return null; }
  // Uzunluk bayt olarak karşılaştırılır: ASCII olmayan imzada karakter sayısı tutsa da timingSafeEqual hata fırlatır.
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return s.exp > Date.now() ? s : null;
  } catch { return null; }
}

function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    // Çözülemeyen değer (tek başına "%") atlanır: bozuk çerez isteği düşürmez.
    if (i > 0) { try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch { /* geçersiz çerez */ } }
  });
  return out;
}

function setCookie(res, name, value, maxAgeSec) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (secureCookies()) parts.push('Secure');
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [prev] : []), parts.join('; ')]);
}

// ── Refresh token şifreleme (AES-256-GCM, anahtar SESSION_SECRET'tan türetilir) ──
const encKey = () => crypto.createHash('sha256').update('alg-token-key:' + sessionSecret()).digest();

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b64u).join('.');
}

function decrypt(blob) {
  const [iv, tag, enc] = blob.split('.').map((x) => Buffer.from(x, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

async function saveRefreshToken(email, refreshToken, scope) {
  await db.run(`INSERT INTO oauth_tokens (email, refresh_token_enc, scope, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (email) DO UPDATE SET refresh_token_enc = excluded.refresh_token_enc, scope = excluded.scope, updated_at = excluded.updated_at`,
    [email, encrypt(refreshToken), scope || '', new Date().toISOString()]);
}

async function loadRefreshToken(email) {
  const [row] = await db.all('SELECT refresh_token_enc FROM oauth_tokens WHERE email = ?', [email]);
  if (!row) return null;
  try { return decrypt(row.refresh_token_enc); } catch { return null; }
}

// Bağlı gönderim kutuları (bağlanma sırasıyla). Giriş yapan hesap bunlardan biri olmak zorunda değildir.
async function listMailboxes() {
  return (await db.all('SELECT email FROM oauth_tokens ORDER BY updated_at, email')).map((r) => r.email);
}

async function deleteRefreshToken(email) {
  await db.run('DELETE FROM oauth_tokens WHERE email = ?', [email]);
}

// ── Google OAuth uç noktaları ──
async function exchangeCode(code) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(), grant_type: 'authorization_code'
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.error || 'Google token alınamadı');
  return data;
}

// id_token doğrudan Google'ın token uç noktasından TLS ile alındığı için imza doğrulaması
// gerekmez (OpenID Connect, kod akışı); yine de alıcı ve süre kontrol edilir.
function decodeIdToken(idToken) {
  const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1] || '', 'base64url').toString());
  if (payload.aud !== process.env.GOOGLE_CLIENT_ID) throw new Error('id_token başka bir uygulamaya ait');
  if (payload.exp * 1000 < Date.now()) throw new Error('id_token süresi dolmuş');
  if (!payload.email || payload.email_verified === false) throw new Error('E-posta doğrulanmamış');
  return { email: String(payload.email).toLowerCase(), name: payload.name || '' };
}

function authUrl(mode, state) {
  const scopes = ['openid', 'email', 'profile', ...(mode === 'gmail' ? GMAIL_SCOPES : [])];
  const params = {
    client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(), response_type: 'code',
    scope: scopes.join(' '), state, include_granted_scopes: 'true'
  };
  // Gmail bağlantısında refresh token'ın her seferinde gelmesi için açık onay istenir.
  // Hesap seçici de gösterilir: giriş yapılan hesaptan farklı bir kutu (havuzun ikinci, üçüncü hesabı) bağlanabilsin.
  if (mode === 'gmail') Object.assign(params, { access_type: 'offline', prompt: 'consent select_account' });
  else params.prompt = 'select_account';
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams(params)}`;
}

// Giriş gerektirmeyen yollar: OAuth akışı ve giriş sayfası.
// /api/cron/* kendi gizli başlığıyla korunur (Cloud Scheduler oturum çerezi taşımaz).
// /u/<imzalı kod>: maildeki "listeden çık" bağlantısı; alıcının oturumu olmaz, kod imzayla doğrulanır.
const PUBLIC_PATHS = [/^\/auth\//, /^\/login\.html$/, /^\/favicon\.ico$/, /^\/api\/cron\//, /^\/u\//];

function install(app) {
  app.get('/auth/login', (req, res) => startFlow(res, 'login'));
  app.get('/auth/gmail/connect', (req, res) => {
    if (enabled() && !readSession(req)) return res.redirect('/login.html');
    startFlow(res, 'gmail');
  });

  app.get('/auth/callback', async (req, res) => {
    try {
      const [stateMode, stateNonce] = String(parseCookies(req)[STATE_COOKIE] || '').split(':');
      if (!req.query.state || req.query.state !== stateNonce) throw new Error('Oturum doğrulanamadı (state). Tekrar deneyin.');
      setCookie(res, STATE_COOKIE, '', 0);
      if (req.query.error) throw new Error(`Google: ${req.query.error}`);
      const tokens = await exchangeCode(String(req.query.code || ''));
      const user = decodeIdToken(tokens.id_token);
      // Gönderim kutusu bağlarken oturum giriş yapan hesapta kalır; kutunun izinli giriş listesinde olması gerekmez
      // (kutu olarak bağlanan hesap uygulamaya giremez). Oturum yoksa bu bir giriştir ve liste uygulanır.
      const allowed = allowedEmails();
      const current = readSession(req);
      const addingMailbox = stateMode === 'gmail' && current && (!allowed.length || allowed.includes(String(current.email).toLowerCase()));
      if (!addingMailbox && allowed.length && !allowed.includes(user.email)) {
        return res.status(403).send(page('Erişim yok', `${escapeHtml(user.email)} bu uygulamayı kullanma yetkisine sahip değil.`));
      }
      if (stateMode === 'gmail') {
        if (!tokens.refresh_token) throw new Error('Google kalıcı erişim izni vermedi. Google hesabınızdaki uygulama erişimini kaldırıp tekrar bağlayın.');
        const granted = String(tokens.scope || '').split(' ');
        const missing = GMAIL_SCOPES.filter((s) => !granted.includes(s));
        if (missing.length) throw new Error('Gmail izinlerinin hepsi verilmedi. Onay ekranında tüm kutuları işaretleyip tekrar deneyin.');
        await saveRefreshToken(user.email, tokens.refresh_token, tokens.scope);
      }
      if (!addingMailbox) setCookie(res, SESSION_COOKIE, makeSession(user.email), SESSION_DAYS * 86400);
      res.redirect(stateMode === 'gmail' ? '/?gmail=connected' : '/');
    } catch (e) {
      res.status(400).send(page('Giriş başarısız', escapeHtml(e.message)));
    }
  });

  app.get('/auth/logout', (req, res) => {
    setCookie(res, SESSION_COOKIE, '', 0);
    res.redirect(enabled() ? '/login.html' : '/');
  });

  app.post('/auth/gmail/disconnect', async (req, res) => {
    // Express 4 async işleyicideki hatayı yakalamaz; yakalanmamış hata süreci düşürür. Gövdenin tamamı sarılıdır.
    try {
      const s = readSession(req);
      if (!s) return res.status(401).json({ error: 'Giriş gerekli' });
      await deleteRefreshToken(s.email);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Bundan sonraki her şey (sayfalar ve /api) giriş ister — giriş etkinse.
  app.use((req, res, next) => {
    if (!enabled() || PUBLIC_PATHS.some((r) => r.test(req.path))) return next();
    const s = readSession(req);
    // İzinli hesap listesi her istekte yeniden kontrol edilir: listeden çıkarılan kişinin açık oturumu da biter.
    const allowed = allowedEmails();
    if (s && (!allowed.length || allowed.includes(String(s.email).toLowerCase()))) { req.user = s; return next(); }
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Giriş gerekli', code: 'AUTH_REQUIRED' });
    res.redirect('/login.html');
  });

  app.get('/api/me', async (req, res, next) => {
    try {
      const email = req.user && req.user.email;
      const mailboxes = enabled() ? await listMailboxes() : [];
      res.json({
        auth_enabled: enabled(), email: email || null,
        gmail_connected: mailboxes.length > 0, mailboxes,
        mail_redirect_to: process.env.MAIL_REDIRECT_TO || null,
        daily_send_limit: Number(process.env.DAILY_SEND_LIMIT) || 30,
        // Maillere tek tıkla çıkış bağlantısı eklenebiliyor mu (ret metni buna göre seçilir).
        unsubscribe_link: require('./optout').linkAvailable()
      });
    } catch (e) { next(e); }
  });
}

function startFlow(res, mode) {
  if (!enabled()) return res.status(400).send(page('Google girişi kapalı', 'GOOGLE_CLIENT_ID ve GOOGLE_CLIENT_SECRET tanımlı değil.'));
  const nonce = crypto.randomBytes(16).toString('hex');
  setCookie(res, STATE_COOKIE, `${mode}:${nonce}`, 600);
  res.redirect(authUrl(mode, nonce));
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (title, msg) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><body style="font-family:system-ui,sans-serif;max-width:520px;margin:80px auto;padding:0 16px;line-height:1.6">
<h2>${escapeHtml(title)}</h2><p>${msg}</p><p><a href="/">Uygulamaya dön</a></p></body>`;

const clearSession = (res) => setCookie(res, SESSION_COOKIE, '', 0);

// Canlı ortamda (Cloud Run) giriş ayarları eksikse uygulama herkese açık kalırdı; açılışta bunu engeller.
// Eksik olanların listesini döndürür (boşsa sorun yok).
function productionProblems() {
  const out = [];
  if (!enabled()) out.push('GOOGLE_CLIENT_ID ve GOOGLE_CLIENT_SECRET tanımlı değil (giriş kapalı olurdu)');
  if (!allowedEmails().length) out.push('ALLOWED_EMAILS boş (her Google hesabı girebilirdi)');
  if (String(process.env.SESSION_SECRET || '').length < 32) out.push('SESSION_SECRET en az 32 karakter olmalı');
  return out;
}

module.exports = { install, enabled, loadRefreshToken, deleteRefreshToken, listMailboxes, clearSession, productionProblems, isPublicPath: (p) => PUBLIC_PATHS.some((r) => r.test(p)) };
