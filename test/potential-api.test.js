// Aday havuzu uçları: sentetik adayların üretilmesi, satış ekibinin kararı, karşılaştırma tabanı, ölçütler ve CSV.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, COMPANY } = require('./helpers/server');
const { metrics } = require('../potential/metrics');

describe('PoC ölçütleri (hesap)', () => {
  const row = (priority, verdict, over = {}) => ({ priority, rep: 'A', segment: 'Otel · büyük', expected_annual: 100, feedback: verdict ? { verdict, seconds: 60, ...over } : null });
  it('kabul oranı karar verilenler üzerinden hesaplanır; karar yokken oran uydurulmaz', () => {
    const empty = metrics([row('A'), row('B')]);
    assert.deepEqual([empty.decided, empty.acceptance_rate, empty.median_seconds, empty.score_separates, empty.overlap_rate, empty.comparison], [0, null, null, null, null, null]);
    const m = metrics([row('A', 'worth'), row('A', 'worth'), row('A', 'not_worth', { reason: 'Çok küçük' }), row('C')]);
    assert.deepEqual([m.total, m.decided, m.worth, m.coverage], [4, 3, 2, 0.75]);
    assert.ok(Math.abs(m.acceptance_rate - 2 / 3) < 1e-9);
    assert.deepEqual(m.not_worth_reasons, { 'Çok küçük': 1 });
    assert.equal(m.expected_annual_worth, 200);
  });
  it('çakışma oranı keşif sayılarından, süre ortancadan gelir; bir saati aşan süre sayılmaz', () => {
    const m = metrics([row('A', 'worth', { seconds: 30 }), row('A', 'worth', { seconds: 90 }), row('A', 'worth', { seconds: 7200 })], { discovery: { searches: 2, found: 200, existing_customers: 50, duplicates: 0, new: 150 } });
    assert.deepEqual([m.overlap_rate, m.median_seconds, m.timed], [0.25, 60, 2]);
  });
  it('skorun ayırt edip etmediği ancak her iki uçta en az 10 karar varken söylenir', () => {
    const few = metrics([row('A', 'worth'), row('C', 'not_worth')]);
    assert.equal(few.score_separates, null);
    const many = metrics([...Array(10).fill(0).map((_, i) => row('A', i < 8 ? 'worth' : 'not_worth')), ...Array(10).fill(0).map((_, i) => row('C', i < 3 ? 'worth' : 'not_worth'))]);
    assert.equal(many.score_separates, true);
  });
  it('karşılaştırma yalnızca taban verilmişse üretilir', () => {
    const m = metrics([row('A', 'worth', { seconds: 120 }), row('A', 'not_worth', { seconds: 120 })], { baseline: { acceptance_rate: 0.2, minutes_per_prospect: 15 } });
    assert.ok(Math.abs(m.comparison.acceptance_change - 0.3) < 1e-9);
    assert.equal(m.comparison.minutes_saved_per_prospect, 13);
  });
});

describe('aday havuzu (sunucu)', () => {
  let s, c, state;
  before(async () => {
    s = await startServer();
    c = s.client();
    await c.put('/api/state/company', { value: { ...COMPANY, reps: 'Ayşe Demir, , İzmir\nCan Öz, , Manisa, Aydın', rep_rule: 'region' } });
  });
  after(() => s.stop());

  it('başlangıçta boştur ve ölçüt uydurmaz', async () => {
    const r = (await c.get('/api/potential?profile=main')).data;
    assert.deepEqual([r.run, r.rows, r.metrics.total, r.metrics.acceptance_rate], [null, [], 0, null]);
  });

  it('sentetik adaylar üretilir: skora göre sıralı, firma düzeyinde, bölgeye göre atanmış ve sentetik olarak işaretli', async () => {
    const r = await c.post('/api/potential/demo', { seed: 3 });
    assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
    state = r.data;
    assert.deepEqual([state.run.source, state.run.seed], ['synthetic', 3]);
    assert.ok(state.rows.length > 50 && state.rows.length <= 400);
    assert.ok(state.run.discovery.existing_customers > 0);
    for (let i = 1; i < state.rows.length; i++) assert.ok(state.rows[i - 1].score >= state.rows[i].score);
    const first = state.rows[0];
    assert.ok(first.reasons.length >= 3 && first.feedback === null && Number.isInteger(first.id));
    assert.ok(!('email' in first) && !('contact_name' in first));
    assert.ok(state.rows.every((x) => x.rep === (x.city === 'İzmir' ? 'Ayşe Demir' : 'Can Öz')));
    assert.ok(state.metrics.overlap_rate > 0 && state.metrics.decided === 0);
  });

  it('karar kaydedilir, ölçütler güncellenir; geçersiz karar ve bilinmeyen aday reddedilir', async () => {
    const [a, b, d] = state.rows;
    assert.equal((await c.post('/api/potential/feedback', { id: a.id, verdict: 'belki' })).status, 400);
    assert.equal((await c.post('/api/potential/feedback', { id: 999999, verdict: 'worth' })).status, 404);
    await c.post('/api/potential/feedback', { id: a.id, verdict: 'worth', seconds: 40 });
    await c.post('/api/potential/feedback', { id: b.id, verdict: 'not_worth', reason: 'Çok küçük', seconds: 80 });
    const r = (await c.post('/api/potential/feedback', { id: d.id, verdict: 'not_worth', reason: '<script>uydurma</script>', seconds: 20 })).data;
    const byId = Object.fromEntries(r.rows.map((x) => [x.id, x]));
    assert.deepEqual([byId[a.id].feedback.verdict, byId[b.id].feedback.reason, byId[d.id].feedback.reason], ['worth', 'Çok küçük', null], 'listede olmayan gerekçe saklanmaz');
    assert.deepEqual([r.metrics.decided, r.metrics.worth, r.metrics.median_seconds], [3, 1, 40]);
    assert.deepEqual(r.metrics.not_worth_reasons, { 'Çok küçük': 1, 'Belirtilmedi': 1 });
    const undone = (await c.post('/api/potential/feedback', { id: d.id, verdict: null })).data;
    assert.deepEqual([undone.metrics.decided, undone.rows.find((x) => x.id === d.id).feedback], [2, null]);
  });

  it('karşılaştırma tabanı kaydedilir, doğrulanır ve yeni demo üretiminde korunur', async () => {
    assert.equal((await c.put('/api/potential/baseline', { acceptance_percent: 140 })).status, 400);
    const r = (await c.put('/api/potential/baseline', { acceptance_percent: 25, minutes_per_prospect: 20 })).data;
    assert.deepEqual(r.run.baseline, { acceptance_rate: 0.25, minutes_per_prospect: 20 });
    assert.ok(Math.abs(r.metrics.comparison.acceptance_change - 0.25) < 1e-9);
    const again = (await c.post('/api/potential/demo', { seed: 4 })).data;
    assert.deepEqual([again.run.baseline.minutes_per_prospect, again.metrics.decided], [20, 0], 'taban kalır, eski kararlar silinir');
  });

  it('CSV çıktısı başlık ve aday satırlarını taşır', async () => {
    const r = await c.get('/api/potential/export.csv?profile=main');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/csv/);
    const lines = String(r.data).replace(/^﻿/, '').split('\n');
    assert.match(lines[0], /^Sıra;İşletme;Tür;İl;/);
    assert.ok(lines.length > 50);
  });

  it('veriler sıfırlanınca aday havuzu da silinir', async () => {
    await c.post('/api/records/reset', { profile_id: 'main' });
    assert.deepEqual((await c.get('/api/potential?profile=main')).data.rows, []);
  });
});
