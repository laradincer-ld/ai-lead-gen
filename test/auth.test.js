// Google ile giriş, izinli hesap listesi, oturum çerezi ve Gmail bağlantısı (sahte Google'a karşı gerçek akış).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers/server');

describe('giriş', () => {
  let s;
  before(async () => { s = await startServer({ auth: true }); });
  after(() => s.stop());

  it('giriş yapmadan API 401, sayfalar giriş ekranına gider', async () => {
    const c = s.client();
    const api = await c.get('/api/state');
    assert.deepEqual([api.status, api.data.code], [401, 'AUTH_REQUIRED']);
    const page = await c.get('/');
    assert.deepEqual([page.status, page.location], [302, '/login.html']);
    assert.equal((await c.get('/login.html')).status, 200);
    assert.equal((await c.post('/api/gmail/send', { to: 'a@b.example' })).status, 401);
  });

  it('cron ucu oturumsuz erişilir ama gizli anahtarsız çalışmaz', async () => {
    assert.equal((await s.client().post('/api/cron/tick')).status, 403);
    assert.equal((await s.cron('yanlis')).status, 403);
    assert.equal((await s.cron()).status, 200);
  });

  it('giriş oturum açar; çıkış kapatır', async () => {
    const c = s.client();
    const r = await c.login('Kisi@Test.example');
    assert.deepEqual([r.status, r.location], [302, '/']);
    const me = (await c.get('/api/me')).data;
    assert.deepEqual([me.auth_enabled, me.email, me.gmail_connected], [true, 'kisi@test.example', false]);
    await c.get('/auth/logout');
    assert.equal((await c.get('/api/me')).status, 401);
  });

  it('state uyuşmazlığı, başka uygulamanın token\'ı ve doğrulanmamış e-posta reddedilir', async () => {
    const c = s.client();
    await c.get('/auth/login');
    assert.equal((await c.get('/auth/callback?state=uydurma&code=x@test.example')).status, 400);
    assert.equal((await s.client().oauth('/auth/login', 'x@test.example|wrongaud')).status, 400);
    assert.equal((await s.client().oauth('/auth/login', 'x@test.example|unverified')).status, 400);
    assert.equal((await s.client().oauth('/auth/login', 'x@test.example|badcode')).status, 400);
    assert.equal((await c.get('/api/me')).status, 401);
  });

  it('oynanmış oturum çerezi kabul edilmez', async () => {
    const c = s.client();
    await c.login('kisi@test.example');
    const [payload, sig] = decodeURIComponent(c.jar.alg_session).split('.');
    const forged = Buffer.from(JSON.stringify({ email: 'baskasi@test.example', exp: Date.now() + 1e9 })).toString('base64url');
    c.jar.alg_session = encodeURIComponent(`${forged}.${sig}`);
    assert.equal((await c.get('/api/me')).status, 401);
    c.jar.alg_session = encodeURIComponent(`${payload}.${sig}`);
    assert.equal((await c.get('/api/me')).status, 200);
  });
});

describe('izinli hesaplar', () => {
  let s;
  before(async () => { s = await startServer({ auth: true, env: { ALLOWED_EMAILS: 'izinli@test.example, ikinci@test.example' } }); });
  after(() => s.stop());

  it('listede olmayan hesap giremez', async () => {
    const c = s.client();
    const r = await c.login('yabanci@test.example');
    assert.equal(r.status, 403);
    assert.equal((await c.get('/api/me')).status, 401);
    assert.equal((await s.client().login('IKINCI@test.example')).status, 302);
  });
});

describe('Gmail bağlantısı', () => {
  let s;
  before(async () => { s = await startServer({ auth: true }); });
  after(() => s.stop());

  it('giriş yapmadan bağlanılamaz', async () => {
    const r = await s.client().get('/auth/gmail/connect');
    assert.deepEqual([r.status, r.location], [302, '/login.html']);
  });

  it('kalıcı izin ya da Gmail kapsamları eksikse bağlanmaz', async () => {
    const c = s.client();
    await c.login('g@test.example');
    assert.equal((await c.connectGmail('g@test.example|norefresh')).status, 400);
    assert.equal((await c.connectGmail('g@test.example|noscope')).status, 400);
    assert.equal((await c.get('/api/me')).data.gmail_connected, false);
  });

  it('giriş yapılan hesaptan farklı bir Gmail, ek gönderim kutusu olarak bağlanır; oturum değişmez', async () => {
    const c = s.client();
    await c.login('g@test.example');
    const r = await c.connectGmail('baska@test.example');
    assert.equal(r.status, 302);
    assert.equal(s.db().prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE email = 'baska@test.example'").get().n, 1);
    assert.equal((await c.get('/api/me')).data.email, 'g@test.example');
    assert.equal((await c.post('/api/mailboxes/disconnect', { email: 'baska@test.example' })).status, 200);
    assert.equal((await c.get('/api/me')).data.gmail_connected, false);
  });

  it('bağlanınca token şifreli saklanır; bağlantı kesilince silinir', async () => {
    const c = s.client();
    await c.login('g@test.example');
    const r = await c.connectGmail('g@test.example');
    assert.deepEqual([r.status, r.location], [302, '/?gmail=connected']);
    assert.equal((await c.get('/api/me')).data.gmail_connected, true);
    const row = s.db().prepare("SELECT refresh_token_enc FROM oauth_tokens WHERE email = 'g@test.example'").get();
    assert.ok(row && !row.refresh_token_enc.includes('rt:') && !row.refresh_token_enc.includes('g@test.example'));
    assert.equal((await c.post('/auth/gmail/disconnect')).status, 200);
    assert.equal((await c.get('/api/me')).data.gmail_connected, false);
  });
});
