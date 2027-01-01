// Dil modeli sağlayıcıları: aynı istem ve şema Claude API'de, Vertex AI üzerindeki Claude'da ve Gemini'de çalışır.
// Vertex çağrıları sahte servise gider (fake-world.js); kimlik için GOOGLE_ACCESS_TOKEN kullanılır.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, COMPANY } = require('./helpers/server');

const LEAD = { company_name: 'Örnek Lojistik A.Ş.', sector: 'Lojistik', title: 'Operasyon Müdürü', city: 'İstanbul', contact_name: 'Zeynep', contact_surname: 'Karadeniz', email: 'zeynep.karadeniz@ornek.example' };
const GCP = { GOOGLE_CLOUD_PROJECT: 'musteri-projesi', GOOGLE_ACCESS_TOKEN: 'sahte-google-token' };
const calls = (s) => s.world('get', 'ai.calls');
const noAdditional = (node) => !JSON.stringify(node).includes('additionalProperties');

describe('sağlayıcı yapılandırması', () => {
  it('geçersiz sağlayıcı ya da eksik proje açıkça söylenir; model çağrılmaz', async () => {
    const bad = await startServer({ env: { LLM_PROVIDER: 'chatgpt', ANTHROPIC_API_KEY: 'x' } });
    try {
      const st = (await bad.client().get('/api/ai/status')).data;
      assert.deepEqual([st.configured, st.provider], [false, null]);
      const r = await bad.client().post('/api/emails/generate', { lead: LEAD });
      assert.equal(r.data.code, 'AI_NOT_CONFIGURED');
      assert.match(r.data.error, /LLM_PROVIDER geçersiz \("chatgpt"\)/);
    } finally { await bad.stop(); }
    const noProject = await startServer({ env: { LLM_PROVIDER: 'gemini' } });
    try {
      const r = await noProject.client().post('/api/emails/generate', { lead: LEAD });
      assert.match(r.data.error, /GOOGLE_CLOUD_PROJECT tanımlı değil/);
      assert.equal((await calls(noProject)).length, 0);
    } finally { await noProject.stop(); }
  });
});

describe('Claude API (varsayılan sağlayıcı)', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } }); c = s.client(); await c.put('/api/state/company', { value: COMPANY }); });
  after(() => s.stop());

  it('sunucu taraflı fallback ve şemalı çıktıyla çağırır', async () => {
    const st = (await c.get('/api/ai/status')).data;
    assert.deepEqual([st.configured, st.provider, st.model], [true, 'anthropic', 'claude-opus-5-5']);
    const r = await c.post('/api/emails/generate', { lead: LEAD });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const call = (await calls(s)).pop();
    assert.deepEqual([call.via, call.fallbacks, call.betas], ['anthropic', 'default', 'server-side-fallback-2026-07-01']);
    assert.equal(call.output_config.format.type, 'json_schema');
  });
});

describe('Vertex AI üzerinde Claude', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { LLM_PROVIDER: 'vertex_claude', ...GCP, GOOGLE_CLOUD_LOCATION: 'europe-west1' } }); c = s.client(); await c.put('/api/state/company', { value: COMPANY }); });
  after(() => s.stop());

  it('mail aynı istem ve şemayla, Google kimliğiyle müşterinin projesinde üretilir; Anthropic anahtarı gerekmez', async () => {
    const st = (await c.get('/api/ai/status')).data;
    assert.deepEqual([st.configured, st.provider, st.model], [true, 'vertex_claude', 'claude-opus-5-5']);
    const r = await c.post('/api/emails/generate', { lead: LEAD });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.subject, r.data.paragraphs.length], ['Sahte konu', 2]);
    const call = (await calls(s)).pop();
    assert.deepEqual([call.via, call.project, call.location, call.host, call.auth], ['vertex_claude', 'musteri-projesi', 'europe-west1', 'europe-west1-aiplatform.googleapis.com', 'Bearer sahte-google-token']);
    assert.deepEqual([call.model, call.sent_model_in_body, call.fallbacks], ['claude-opus-5-5', false, null], 'model adreste gider; sunucu taraflı fallback gönderilmez');
    assert.ok(call.anthropic_version, 'API sürümünü SDK gövdeye koyar');
    assert.equal(call.output_config.format.type, 'json_schema');
    assert.ok(!call.user.includes('Zeynep') && !call.user.includes('zeynep.karadeniz'), 'kişi adı ve e-postası modele gitmez');
  });

  it('yanıt sınıflandırma ve CSV eşleştirme de bu sağlayıcıdan geçer', async () => {
    const r = await c.post('/api/replies/classify', { reply_text: 'Fiyat teklifi alabilir miyiz?', lead: { company_name: 'Örnek' } });
    assert.deepEqual([r.status, r.data.category], [200, 'info']);
    await s.world('set', 'ai.csvMapping', { company: 0, email: 1 });
    const m = await c.post('/api/leads/map-columns', { headers: ['Kurum', 'Posta'], samples: [['Aaa', 'aaa@aaa.aa']] });
    assert.equal(m.status, 200, JSON.stringify(m.data));
    assert.deepEqual([m.data.mapping.company, m.data.mapping.email, m.data.mapping.title], [0, 1, -1]);
    assert.ok((await calls(s)).slice(-2).every((x) => x.via === 'vertex_claude'));
  });

  it('web aramalı araştırma Vertex\'te temel arama aracıyla çalışır', async () => {
    await s.world('set', 'ai.research', { pauseFirst: false, results: [{ url: 'https://ornek.example/haber' }], text: 'Örnek A.Ş. İzmir.',
      companies: [{ name: 'Örnek A.Ş.', domain: 'ornek.example', sector: 'Gıda', city: 'İzmir', employee_estimate: '', why_fit: 'Uygun', signal: '', source_url: 'https://ornek.example/haber' }] });
    const r = await c.post('/api/leads/research', { icp: { sector: 'gıda', location: 'İzmir' }, count: 3 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.companies.length, r.data.companies[0].source_verified], [1, true]);
    const search = (await calls(s)).find((x) => x.kind === 'research');
    assert.deepEqual([search.via, search.tools[0].type, search.fallbacks], ['vertex_claude', 'web_search_20250305', null]);
  });

  it('projede Claude kotası yoksa hız sınırı değil kota hatası olarak anlatılır', async () => {
    const quota = { status: 429, type: 'rate_limit_error', error: 'Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model with base model: anthropic-claude-opus.' };
    for (let i = 0; i < 4; i++) await s.world('push', 'ai.next', quota); // SDK yeniden denemelerini de karşılar
    const r = await c.post('/api/emails/generate', { lead: LEAD });
    await s.world('set', 'ai.next', []);
    assert.equal(r.status, 429);
    assert.match(r.data.error, /kota yok ya da doldu/);
  });

  it('Google kimliği geçersizse anlaşılır bir hata döner', async () => {
    const t = await startServer({ env: { LLM_PROVIDER: 'vertex_claude', GOOGLE_CLOUD_PROJECT: 'p', GOOGLE_ACCESS_TOKEN: 'yanlis' } });
    try {
      await t.client().put('/api/state/company', { value: COMPANY });
      const r = await t.client().post('/api/emails/generate', { lead: LEAD });
      assert.equal(r.status, 400);
      assert.match(r.data.error, /Google Cloud kimliği/);
    } finally { await t.stop(); }
  });
});

describe('Vertex AI üzerinde Gemini', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { LLM_PROVIDER: 'gemini', ...GCP, GEMINI_MODEL: 'gemini-test' } }); c = s.client(); await c.put('/api/state/company', { value: COMPANY }); });
  after(() => s.stop());

  it('mail aynı istemle üretilir; şema Gemini biçimine çevrilir ve JSON çıktı istenir', async () => {
    const st = (await c.get('/api/ai/status')).data;
    assert.deepEqual([st.configured, st.provider, st.model], [true, 'gemini', 'gemini-test']);
    const r = await c.post('/api/emails/generate', { lead: LEAD });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.subject, r.data.model], ['Sahte konu', 'gemini-test']);
    const call = (await calls(s)).pop();
    assert.deepEqual([call.via, call.model, call.project, call.location, call.host], ['gemini', 'gemini-test', 'musteri-projesi', 'global', 'aiplatform.googleapis.com']);
    assert.equal(call.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(call.generationConfig.responseSchema.required, ['subject', 'paragraphs', 'followups']);
    assert.ok(noAdditional(call.generationConfig.responseSchema), 'Gemini\'nin tanımadığı additionalProperties gönderilmez');
    assert.ok(call.generationConfig.maxOutputTokens >= 8000);
    assert.match(call.system, /B2B ilk temas/);
    assert.ok(!call.user.includes('Zeynep'));
  });

  it('yanıt sınıflandırma çalışır; kesilen ve engellenen yanıt anlaşılır hataya çevrilir', async () => {
    const ok = await c.post('/api/replies/classify', { reply_text: 'Perşembe toplantı yapalım.', lead: { company_name: 'Örnek' } });
    assert.deepEqual([ok.status, ok.data.category], [200, 'interested']);
    await s.world('push', 'ai.next', { stop_reason: 'max_tokens' });
    const cut = await c.post('/api/emails/generate', { lead: LEAD });
    assert.deepEqual([cut.status, cut.data.error], [502, 'Model yanıtı yarıda kesildi']);
    await s.world('push', 'ai.next', { stop_reason: 'refusal' });
    const blocked = await c.post('/api/emails/generate', { lead: LEAD });
    assert.deepEqual([blocked.status, blocked.data.error], [422, 'Model bu maili yazmayı reddetti']);
    await s.world('push', 'ai.next', { status: 429, error: 'Quota exceeded' });
    const limited = await c.post('/api/emails/generate', { lead: LEAD });
    assert.equal(limited.status, 429);
    assert.match(limited.data.error, /Gemini kota/);
  });

  it('web aramalı araştırma bu sağlayıcıda desteklenmediğini söyler, model çağırmaz', async () => {
    const before = (await calls(s)).length;
    const r = await c.post('/api/leads/research', { icp: { sector: 'gıda' }, count: 3 });
    assert.equal(r.status, 501);
    assert.match(r.data.error, /Gemini sağlayıcısında henüz desteklenmiyor/);
    assert.equal((await calls(s)).length, before);
  });
});

// SDK hatasının ekrana çıkan metni: sunucuya gitmeden, hata nesnesiyle doğrudan denenir (yeniden deneme beklemez).
describe('hata iletileri (llm.describeError)', () => {
  const Anthropic = require('@anthropic-ai/sdk');
  const llm = require('../llm');
  const body = (type, message) => ({ type: 'error', error: { type, message } });

  it('akış ortasında gelen yoğunluk hatası (durum kodu yok) ve gövdesiz 529 da yoğunluk olarak anlatılır', () => {
    const busy = { status: 502, error: 'Claude API şu an yoğun; biraz sonra yeniden deneyin' };
    assert.deepEqual(llm.describeError(new Anthropic.APIError(undefined, body('overloaded_error', 'Overloaded'), undefined, undefined)), busy);
    assert.deepEqual(llm.describeError(Anthropic.APIError.generate(529, undefined, 'Service overloaded', new Headers())), busy);
  });

  it('gövde çözülememişse SDK\'nın metni kullanılır; uygulamanın kendi hataları olduğu gibi kalır', () => {
    assert.deepEqual(llm.describeError(new Anthropic.APIConnectionError({ message: 'Connection error.' })), { status: 502, error: 'Claude API hatası (bağlantı): Connection error.' });
    assert.deepEqual(llm.describeError(Object.assign(new Error('Model boş mail döndürdü'), { status: 502 })), { status: 502, error: 'Model boş mail döndürdü' });
  });

  it('Google biçimli gövdede de (error.message) okunur ileti alınır', () => {
    const e = Anthropic.APIError.generate(400, { error: { code: 400, message: 'Invalid argument: max_tokens', status: 'INVALID_ARGUMENT' } }, undefined, new Headers());
    assert.deepEqual(llm.describeError(e), { status: 400, error: 'Claude API isteği reddetti: Invalid argument: max_tokens' });
  });
});
