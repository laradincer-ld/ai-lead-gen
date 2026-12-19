// Uygulama durumu, silinmez etkileşim geçmişi, ret listesi ve sıfırlama kuralları.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn } = require('./helpers/server');

const ev = (over = {}) => ({
  profile_id: 'main', company_key: 'd:firma.example', company_name: 'Firma A.Ş.', company_domain: 'firma.example',
  contact_key: 'e:ali@firma.example', contact_name: 'Ali Veli', contact_email: 'ali@firma.example',
  event_type: 'email_sent', direction: 'out', subject: 'Merhaba', body: 'Metin', occurred_at: '2026-01-05T09:00:00.000Z',
  dedupe_key: `k:${Math.random()}`, ...over
});

describe('uygulama durumu', () => {
  let s, c;
  before(async () => { s = await startServer(); c = s.client(); });
  after(() => s.stop());

  it('anahtar yazılır, okunur ve silinir', async () => {
    assert.equal((await c.put('/api/state/icp', { value: { sector: 'Örnek Şti.', employee_min: 10 } })).status, 200);
    assert.deepEqual((await c.get('/api/state')).data.icp, { sector: 'Örnek Şti.', employee_min: 10 });
    await c.del('/api/state/icp');
    assert.equal((await c.get('/api/state')).data.icp, undefined);
  });

  it('geçersiz anahtar ve eksik değer reddedilir', async () => {
    assert.equal((await c.put('/api/state/Bad-Key', { value: 1 })).status, 400);
    assert.equal((await c.put('/api/state/icp', {})).status, 400);
  });
});

describe('etkileşim geçmişi', () => {
  let s, c;
  before(async () => { s = await startServer(); c = s.client(); });
  after(() => s.stop());

  it('aynı dedupe anahtarı ikinci kez yazılmaz', async () => {
    const e = ev({ dedupe_key: 'main:email_sent:1:x' });
    assert.deepEqual((await c.post('/api/history', { events: [e, ev()] })).data, { success: true, inserted: 2, ignored: 0 });
    assert.deepEqual((await c.post('/api/history', { events: [e] })).data, { success: true, inserted: 0, ignored: 1 });
  });

  it('bilinmeyen olay türü, geçersiz profil ve boş liste reddedilir', async () => {
    assert.equal((await c.post('/api/history', { events: [ev({ event_type: 'hacked' })] })).status, 400);
    assert.equal((await c.post('/api/history', { events: [ev({ profile_id: 'A B' })] })).status, 400);
    assert.equal((await c.post('/api/history', { events: [ev({ company_key: '' })] })).status, 400);
    assert.equal((await c.post('/api/history', { events: [] })).status, 400);
  });

  it('kayıt veritabanı seviyesinde değiştirilemez ve silinemez', () => {
    const db = s.db();
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM interaction_history').get().n > 0);
    assert.throws(() => db.prepare("UPDATE interaction_history SET body = 'x'").run(), /silinmez/);
    assert.throws(() => db.prepare('DELETE FROM interaction_history').run(), /silinmez/);
  });

  it('firma özeti ve firma detayı kişi bazında döner', async () => {
    await c.post('/api/history', { events: [
      ev({ company_key: 'd:ozet.example', company_name: 'Özet Ltd.', event_type: 'email_sent', occurred_at: '2026-02-01T09:00:00.000Z' }),
      ev({ company_key: 'd:ozet.example', company_name: 'Özet Ltd.', event_type: 'reply_received', direction: 'in', occurred_at: '2026-02-02T09:00:00.000Z' }),
      ev({ company_key: 'd:ozet.example', company_name: 'Özet Ltd.', event_type: 'contact_left', direction: 'internal', occurred_at: '2026-02-03T09:00:00.000Z' })
    ] });
    const co = (await c.get('/api/history/companies?profile=main')).data.companies.find((x) => x.company_key === 'd:ozet.example');
    assert.deepEqual([co.events, co.sent, co.replies, co.contacts, co.contacts_left], [3, 1, 1, 1, 1]);
    const detail = (await c.get('/api/history/company?profile=main&key=d:ozet.example')).data;
    assert.equal(detail.events[0].event_type, 'contact_left', 'en yeni olay başta');
    assert.equal(detail.contacts[0].left, true);
    // "Ayrıldı" işareti geri alınınca kişi yeniden aktif görünür; eski kayıt silinmez.
    await c.post('/api/history', { events: [ev({ company_key: 'd:ozet.example', event_type: 'contact_active', direction: 'internal', occurred_at: '2026-02-04T09:00:00.000Z' })] });
    const again = (await c.get('/api/history/company?profile=main&key=d:ozet.example')).data;
    assert.equal(again.contacts[0].left, false);
    assert.equal(again.events.length, 4);
  });

  it('CSV dışa aktarım Excel için BOM ve Türkçe başlıklarla gelir', async () => {
    const r = await c.get('/api/history/export.csv?profile=main&key=d:ozet.example');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/csv/);
    const bytes = Buffer.from(await (await fetch(`${s.url}/api/history/export.csv?profile=main&key=d:ozet.example`)).arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.match(r.data, /"Zaman","Firma"/);
    assert.match(r.data, /"Yanıt geldi"/);
    assert.match(r.data, /"Gelen"/);
  });
});

describe('ret listesi', () => {
  let s, c;
  before(async () => { s = await startServer(); c = s.client(); });
  after(() => s.stop());
  const list = async () => (await c.get('/api/suppression?profile=main')).data.entries.map((e) => e.email);
  const opt = (type, at, email = 'Ali@Firma.example ') => c.post('/api/history', { events: [ev({ event_type: type, contact_email: email, occurred_at: at })] });

  it('adres başına son olay geçerlidir, büyük/küçük harf fark etmez', async () => {
    await opt('opt_out', '2026-03-01T10:00:00.000Z');
    assert.deepEqual(await list(), ['ali@firma.example']);
    await opt('opt_out_revoked', '2026-03-02T10:00:00.000Z', 'ali@firma.example');
    assert.deepEqual(await list(), []);
    await opt('opt_out', '2026-03-03T10:00:00.000Z', 'ALI@FIRMA.EXAMPLE');
    assert.deepEqual(await list(), ['ali@firma.example']);
  });

  it('profil verilmezse reddedilir', async () => {
    assert.equal((await c.get('/api/suppression')).status, 400);
  });
});

describe('sıfırlama', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true }); c = await signedIn(s); });
  after(() => s.stop());

  it('durum silinince geçmiş ve ret listesi kalır', async () => {
    await c.post('/api/history', { events: [ev({ event_type: 'opt_out', contact_email: 'kal@firma.example' })] });
    await c.put('/api/state/icp', { value: { sector: 'x' } });
    await c.del('/api/state');
    assert.deepEqual((await c.get('/api/state')).data, {});
    assert.equal((await c.get('/api/suppression?profile=main')).data.entries[0].email, 'kal@firma.example');
  });

  it('tam sıfırlama onay metni ister; Gmail bağlantısını ve oturumu kaldırır, geçmişi korur', async () => {
    assert.equal((await c.post('/api/admin/reset', { confirm: 'evet' })).status, 400);
    assert.equal((await c.get('/api/me')).data.gmail_connected, true);
    const r = await c.post('/api/admin/reset', { confirm: 'SIFIRLA' });
    assert.equal(r.status, 200);
    assert.equal(r.data.gmail_disconnected, 1);
    assert.equal((await c.get('/api/me')).status, 401, 'oturum kapandı');
    const db = s.db();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens').get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM interaction_history WHERE event_type = 'opt_out'").get().n, 1);
    assert.deepEqual(db.prepare('SELECT key FROM app_state').all().map((x) => x.key), ['reset_at']);
  });
});
