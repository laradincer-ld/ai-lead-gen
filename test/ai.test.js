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
