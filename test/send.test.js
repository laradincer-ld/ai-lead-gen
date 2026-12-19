// Gerçek gönderim kuralları: ret satırı, ret listesi, günlük limit, test yönlendirmesi ve giden mailin biçimi.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT, COMPANY } = require('./helpers/server');

const SENDER = 'gonderen@test.example';
const mail = (over = {}) => ({ to: 'ayse@firma.example', subject: 'Örnek Lojistik için kısa bir öneri', body: `Sayın Ayşe Hanım,\n\nMetin.\n\n—\n${OPTOUT}`, sender_name: 'Çağrı Öztürk', lead_id: 1, ...over });
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;

describe('gönderim kuralları', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true }); c = await signedIn(s); });
  after(() => s.stop());
  const sentCount = async () => (await s.world('get', 'gmail.messages')).length;

  it('hiçbir kutu bağlı değilse gönderilmez', async () => {
    const t = await startServer({ auth: true });
    try {
      const other = t.client();
      await other.login('bagsiz@test.example');
      const r = await other.post('/api/gmail/send', mail());
      assert.deepEqual([r.status, r.data.code], [400, 'GMAIL_NOT_CONNECTED']);
    } finally { await t.stop(); }
  });

  it('geçersiz alıcı, boş konu ve boş içerik reddedilir', async () => {
    assert.equal((await c.post('/api/gmail/send', mail({ to: 'adres degil' }))).status, 400);
    assert.equal((await c.post('/api/gmail/send', mail({ to: 'a@b.example, c@d.example' }))).status, 400);
    assert.equal((await c.post('/api/gmail/send', mail({ subject: '  ' }))).status, 400);
    assert.equal((await c.post('/api/gmail/send', mail({ body: '' }))).status, 400);
    assert.equal(await sentCount(), 0);
  });

  it('ret satırı olmayan mail gönderilmez', async () => {
    const r = await c.post('/api/gmail/send', mail({ body: 'Ret satırı olmayan metin' }));
    assert.deepEqual([r.status, r.data.code], [400, 'OPTOUT_MISSING']);
    assert.equal(await sentCount(), 0);
  });

  it('ret listesindeki adrese gönderilmez', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', contact_email: 'cikan@x.example', event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: 'opt:1' }] });
    const r = await c.post('/api/gmail/send', mail({ to: 'Cikan@X.example' }));
    assert.deepEqual([r.status, r.data.code], [409, 'SUPPRESSED']);
    assert.equal(await sentCount(), 0);
  });

  it('gönderilen mail doğru başlıklarla gider ve kaydedilir', async () => {
    const r = await c.post('/api/gmail/send', mail());
    assert.equal(r.status, 200);
    assert.equal(r.data.redirected_to, null);
    const [m] = await s.world('get', 'gmail.messages');
    assert.equal(header(m, 'To'), 'ayse@firma.example');
    assert.equal(header(m, 'Subject'), 'Örnek Lojistik için kısa bir öneri', 'Türkçe konu bozulmadan');
    assert.equal(header(m, 'From'), `Çağrı Öztürk <${SENDER}>`);
    const link = m.text.split('Listeden çık: ')[1];
    assert.equal(header(m, 'List-Unsubscribe').startsWith(`<${link}>, <mailto:${SENDER}?subject=`), true, 'posta istemcisinin kendi çıkış düğmesi için');
    assert.equal(header(m, 'List-Unsubscribe-Post'), 'List-Unsubscribe=One-Click');
    assert.equal(header(m, 'In-Reply-To'), undefined);
    assert.ok(m.text.startsWith(`${mail().body}\nListeden çık: `), 'gövde (Türkçe karakterler dahil) aynen, sonuna çıkış bağlantısı eklenir');
    const log = s.db().prepare('SELECT * FROM send_log').all();
    assert.equal(log.length, 1);
    assert.deepEqual([log[0].sender, log[0].recipient, log[0].original_recipient, log[0].gmail_message_id, log[0].lead_id], [SENDER, 'ayse@firma.example', null, m.id, 1]);
  });

  it('konu ve gönderen adındaki satır sonları başlığa sızamaz', async () => {
    const before = await sentCount();
    await c.post('/api/gmail/send', mail({ subject: 'Konu\r\nBcc: gizli@kotu.example', sender_name: 'Ad\r\nBcc: gizli@kotu.example' }));
    const m = (await s.world('get', 'gmail.messages'))[before];
    assert.equal(header(m, 'Bcc'), undefined);
    assert.equal(header(m, 'Subject'), 'Konu Bcc: gizli@kotu.example');
  });

  it('Şirket Profili\'nde adres ya da ret metni yoksa gönderilmez', async () => {
    await c.put('/api/state/company', { value: { ...COMPANY, address: '' } });
    const r = await c.post('/api/gmail/send', mail());
    assert.deepEqual([r.status, r.data.code], [400, 'COMPANY_INCOMPLETE']);
    await c.put('/api/state/company', { value: COMPANY });
  });

  it('kendime test gönderimi alıcıyı istemciden almaz', async () => {
    const before = await sentCount();
    const r = await c.post('/api/emails/test-send', { subject: 'Deneme', body: 'Metin', to: 'kurban@firma.example', original_to: 'kurban@firma.example' });
    assert.equal(r.status, 200);
    const m = (await s.world('get', 'gmail.messages'))[before];
    assert.equal(header(m, 'To'), SENDER);
    assert.equal(header(m, 'Subject'), '[TEST] Deneme');
  });
});

describe('test modu (MAIL_REDIRECT_TO)', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { MAIL_REDIRECT_TO: 'test@kutu.example' } }); c = await signedIn(s); });
  after(() => s.stop());

  it('mail alıcıya değil test adresine gider; asıl alıcı konuda ve kayıtta görünür', async () => {
    const r = await c.post('/api/gmail/send', mail());
    assert.equal(r.data.redirected_to, 'test@kutu.example');
    const [m] = await s.world('get', 'gmail.messages');
    assert.equal(header(m, 'To'), 'test@kutu.example');
    assert.equal(header(m, 'Subject'), '[TEST → ayse@firma.example] Örnek Lojistik için kısa bir öneri');
    assert.match(m.text, /ayse@firma\.example adresine gidecekti/);
    const log = s.db().prepare('SELECT recipient, original_recipient FROM send_log').get();
    assert.deepEqual([log.recipient, log.original_recipient], ['test@kutu.example', 'ayse@firma.example']);
  });

  it('ret listesi test modunda da asıl alıcıya göre uygulanır', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', contact_email: 'cikan@x.example', event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: 'opt:1' }] });
    assert.equal((await c.post('/api/gmail/send', mail({ to: 'cikan@x.example' }))).status, 409);
  });
});

describe('günlük gönderim limiti', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { DAILY_SEND_LIMIT: '2' } }); c = await signedIn(s); });
  after(() => s.stop());

  it('son 24 saatte limit dolunca gönderilmez; eski gönderimler sayılmaz', async () => {
    assert.equal((await c.post('/api/gmail/send', mail({ lead_id: 1 }))).status, 200);
    assert.equal((await c.post('/api/gmail/send', mail({ lead_id: 2 }))).data.sent_count, 2);
    const r = await c.post('/api/gmail/send', mail({ lead_id: 3 }));
    assert.deepEqual([r.status, r.data.code], [429, 'DAILY_LIMIT']);
    assert.equal((await s.world('get', 'gmail.messages')).length, 2);
    // Gönderimlerden biri 25 saat önceye alınırsa yer açılır.
    s.db().prepare('UPDATE send_log SET sent_at = ? WHERE lead_id = 1').run(new Date(Date.now() - 25 * 3600e3).toISOString());
    assert.equal((await c.post('/api/gmail/send', mail({ lead_id: 3 }))).status, 200);
  });
});

describe('Gmail izni geri alınmışsa', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true }); c = await signedIn(s); });
  after(() => s.stop());

  it('önceden başarılı gönderim olsa bile "yeniden bağlayın" hatası döner ve bağlantı silinir', async () => {
    assert.equal((await c.post('/api/gmail/send', mail())).status, 200);
    await s.world('push', 'gmail.revoked', SENDER);
    const r = await c.post('/api/gmail/send', mail({ lead_id: 2 }));
    assert.deepEqual([r.status, r.data.code], [400, 'GMAIL_RECONNECT']);
    assert.equal((await c.get('/api/me')).data.gmail_connected, false);
    assert.equal(s.db().prepare('SELECT COUNT(*) AS n FROM send_log').get().n, 1, 'gitmeyen mail kaydedilmez');
  });
});
