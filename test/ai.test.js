// Claude ile mail üretimi ve yanıt sınıflandırma: günlük sınır, hata çevirisi, kişisel verinin modele gitmemesi.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, COMPANY } = require('./helpers/server');

const LEAD = { company_name: 'Örnek Lojistik A.Ş.', sector: 'Lojistik', title: 'Operasyon Müdürü', city: 'İstanbul', employee_count: 120,
  hook: 'Son 12 ayda çalışan sayısı %20 arttı.', contact_name: 'Zeynep', contact_surname: 'Karadeniz', email: 'zeynep.karadeniz@ornek.example' };

describe('Claude kapalıyken', () => {
  let s, c;
  before(async () => { s = await startServer(); c = s.client(); });
  after(() => s.stop());

  it('durum "yapılandırılmamış" döner, üretim ve sınıflandırma reddedilir', async () => {
    assert.deepEqual((await c.get('/api/ai/status')).data, { configured: false, provider: 'anthropic', model: null, used_24h: 0, daily_limit: 100 });
    assert.equal((await c.post('/api/emails/generate', { lead: LEAD })).data.code, 'AI_NOT_CONFIGURED');
    assert.equal((await c.post('/api/replies/classify', { reply_text: 'x' })).data.code, 'AI_NOT_CONFIGURED');
    assert.equal((await s.world('get', 'ai.calls')).length, 0);
  });
});

describe('Claude ile mail üretimi', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar', DAILY_AI_LIMIT: '3' } }); c = s.client(); });
  after(() => s.stop());

  it('Şirket Profili olmadan üretmez', async () => {
    const r = await c.post('/api/emails/generate', { lead: LEAD });
    assert.deepEqual([r.status, r.data.code], [400, 'NO_COMPANY']);
    await c.put('/api/state/company', { value: { ...COMPANY, proof_points: '200 müşteri\nISO 27001' } });
  });

  it('mail ve iki takip döner; modele kişi adı ve e-postası gitmez', async () => {
    const r = await c.post('/api/emails/generate', { lead: LEAD, pain: 'stok takibi', competitor: 'Rakip A' });
    assert.equal(r.status, 200);
    assert.deepEqual([r.data.subject, r.data.paragraphs.length, r.data.followups], ['Sahte konu', 2, [['Takip bir.'], ['Takip iki.']]]);
    const [call] = await s.world('get', 'ai.calls');
    const sentText = call.system + call.user;
    assert.ok(!/Zeynep|Karadeniz|zeynep\.karadeniz@/.test(sentText));
    assert.match(call.user, /Örnek Lojistik A\.Ş\./);
    assert.match(call.user, /Operasyon Müdürü/);
    assert.match(call.user, /çalışan sayısı %20 arttı/);
    assert.match(call.user, /Rakip A/);
    assert.match(call.system, /200 müşteri/);
    assert.match(call.system, /uydurma/i, 'uydurmama kuralı sistem mesajında');
    assert.equal((await c.get('/api/ai/status')).data.used_24h, 1);
  });

  it('eksik lead reddedilir', async () => {
    assert.equal((await c.post('/api/emails/generate', { lead: {} })).status, 400);
  });

  it('API hataları anlaşılır mesaja çevrilir ve sayaca yazılmaz', async () => {
    await s.world('push', 'ai.next', { status: 401, type: 'authentication_error', error: 'invalid x-api-key' });
    const bad = await c.post('/api/emails/generate', { lead: LEAD });
    assert.deepEqual([bad.status, bad.data.error], [400, 'ANTHROPIC_API_KEY geçersiz']);
    await s.world('push', 'ai.next', { stop_reason: 'refusal', output: {} });
    assert.equal((await c.post('/api/emails/generate', { lead: LEAD })).status, 422);
    await s.world('push', 'ai.next', { output: { subject: '', paragraphs: [], followups: [] } });
    assert.equal((await c.post('/api/emails/generate', { lead: LEAD })).status, 502);
    assert.equal((await c.get('/api/ai/status')).data.used_24h, 1);
  });

  it('ekrana API\'nin ham gövdesi (durum kodu ve JSON) değil, içindeki okunur ileti çıkar', async () => {
    const failWith = async (...steps) => {
      for (const step of steps) await s.world('push', 'ai.next', step);
      const r = await c.post('/api/emails/generate', { lead: LEAD });
      await s.world('set', 'ai.next', []);
      assert.doesNotMatch(String(r.data.error), /[{}]|"type"|request_id/, 'ham gövde ekrana çıkmaz');
      return [r.status, r.data.error];
    };
    assert.deepEqual(await failWith({ status: 400, type: 'invalid_request_error', error: 'messages: text content blocks must be non-empty' }),
      [400, 'Claude API isteği reddetti: messages: text content blocks must be non-empty']);
    // SDK'nın yeniden denemediği bir durum kodu: genel hata dalı.
    assert.deepEqual(await failWith({ status: 413, type: 'request_too_large', error: 'Request exceeds the maximum allowed number of bytes.' }),
      [502, 'Claude API hatası (413): Request exceeds the maximum allowed number of bytes.']);
    // Sık görülen iki durum kullanıcının diliyle anlatılır: kredinin bitmesi ve API'nin yoğunluğu (SDK iki kez yeniden dener).
    assert.deepEqual(await failWith({ status: 400, type: 'invalid_request_error', error: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' }),
      [400, 'Claude API kredisi yetersiz; Anthropic Console\'dan kredi yükleyin']);
    const overloaded = { status: 529, type: 'overloaded_error', error: 'Overloaded' };
    assert.deepEqual(await failWith(overloaded, overloaded, overloaded), [502, 'Claude API şu an yoğun; biraz sonra yeniden deneyin']);
    // Uzun ya da çok satırlı ileti tek satıra iner ve kısaltılır.
    const [, long] = await failWith({ status: 400, type: 'invalid_request_error', error: `ilk satır\n   ikinci satır ${'x'.repeat(400)}` });
    assert.match(long, /^Claude API isteği reddetti: ilk satır ikinci satır x+$/);
    assert.equal(long.length, 'Claude API isteği reddetti: '.length + 300);
    // İki ileti İngilizce arayüzde de çevrilir (sözlükte karşılıkları var); hatalar sayaca yazılmaz.
    const dict = require('../public/i18n-en.js');
    for (const text of ['Claude API kredisi yetersiz; Anthropic Console\'dan kredi yükleyin', 'Claude API şu an yoğun; biraz sonra yeniden deneyin',
      'Claude API isteği reddetti: {0}', 'Claude API hatası ({0}): {1}']) assert.ok(text in dict, `"${text}" sözlükte yok`);
    assert.equal((await c.get('/api/ai/status')).data.used_24h, 1);
  });

  it('günlük sınır mail üretimi ve sınıflandırmayı birlikte sayar; dolunca 429', async () => {
    assert.equal((await c.post('/api/replies/classify', { reply_text: 'Fiyat alabilir miyim?', lead: LEAD })).data.category, 'info');
    assert.equal((await c.post('/api/emails/generate', { lead: LEAD })).status, 200);
    const calls = (await s.world('get', 'ai.calls')).length;
    const over = await c.post('/api/emails/generate', { lead: LEAD });
    assert.deepEqual([over.status, over.data.code], [429, 'AI_DAILY_LIMIT']);
    assert.equal((await c.post('/api/replies/classify', { reply_text: 'x' })).data.code, 'AI_DAILY_LIMIT');
    assert.equal((await s.world('get', 'ai.calls')).length, calls, 'sınır dolunca Claude çağrılmaz');
    // 24 saatten eski kullanım sayılmaz.
    s.db().prepare('UPDATE ai_usage SET created_at = ?').run(new Date(Date.now() - 25 * 3600e3).toISOString());
    assert.equal((await c.get('/api/ai/status')).data.used_24h, 0);
  });
});

describe('Claude ile yanıt sınıflandırma', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } }); c = s.client(); });
  after(() => s.stop());

  it('sınıf, gerekçe ve taslak döner; boş yanıt reddedilir', async () => {
    const r = await c.post('/api/replies/classify', { reply_text: 'Perşembe görüşelim.', lead: LEAD, sent_subject: 'Konu' });
    assert.deepEqual([r.data.category, r.data.reason, r.data.draft_paragraphs.length], ['interested', 'Görüşme istiyor.', 1]);
    assert.equal((await c.post('/api/replies/classify', { reply_text: '   ' })).status, 400);
    const call = (await s.world('get', 'ai.calls')).pop();
    assert.ok(!/Zeynep|zeynep\.karadeniz@/.test(call.system + call.user));
  });

  it('model tanımsız bir sınıf dönerse kabul edilmez', async () => {
    await s.world('push', 'ai.next', { output: { category: 'super_hot', reason: 'x', draft_paragraphs: [] } });
    assert.equal((await c.post('/api/replies/classify', { reply_text: 'Merhaba' })).status, 502);
  });
});
