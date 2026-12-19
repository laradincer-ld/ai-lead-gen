// Yanıtlardan öğrenme: gönderim sonuçlarından ICP önerisi. Sayıları kod hesaplar (public/rules.js, tarayıcı ve sunucu
// ortak); Claude yalnızca firma düzeyindeki tabloyu görür ve gerekçe yazar; sunucu her öneriyi tabloya karşı denetler.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Rules = require('../public/rules.js');
const { startServer } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

let n = 0;
const lead = (o = {}) => ({ id: ++n, company_name: `Firma ${n}`, contact_name: 'Ada', contact_surname: 'Gizli', email: `kisi${n}@firma${n}.example`,
  sector: 'Tekstil', title: 'Operasyon Müdürü', employee_count: 120, status: 'sent', human_approved: true, ai_email_content: 'Metin', send_mode: 'gmail', ...o });
const replied = (category, o = {}) => lead({ status: 'replied', reply: { category, source: 'gmail', text: 'ÇOK GİZLİ YANIT METNİ' }, ...o });
const many = (k, o) => Array.from({ length: k }, () => lead(o));
const ICP = { sector: 'Tekstil, Lojistik', target_titles: 'Operasyon Müdürü', employee_min: 50, employee_max: 500, excluded_sectors: 'Kamu' };
// Tekstil (ICP'de): 6 ulaşan, olumlu yok, 1 olumsuz. E-Ticaret (ICP'de değil): 6 ulaşan, 2 olumlu. Gıda: 2 ulaşan (örnek küçük).
const LEADS = () => [
  ...many(5), replied('not_interested'),
  ...many(4, { sector: 'E-Ticaret', title: 'Genel Müdür' }), replied('interested', { sector: 'E-Ticaret', title: 'Genel Müdür' }), replied('info', { sector: 'e-ticaret', title: 'Genel Müdür' }),
  lead({ sector: 'Gıda' }), replied('interested', { sector: 'Gıda' }), lead({ sector: 'Tekstil', status: 'bounced' }), lead({ sector: 'Kamu', status: 'candidate' })
];
const by = (table, dim) => Object.fromEntries(table.groups.filter((g) => g.dim === dim).map((g) => [g.label, g]));

describe('yanıt tablosu ve kural tabanlı öneri (ortak kurallar)', () => {
  it('sektör, unvan, büyüklük ve kanca bazında ulaşan, yanıt, olumlu ve olumsuz sayılır', () => {
    const t = Rules.replyOutcomes(LEADS(), ICP);
    assert.equal(t.mode, 'real');
    assert.deepEqual([t.total.delivered, t.total.replied, t.total.positive, t.total.negative], [14, 4, 3, 1]);
    const s = by(t, 'sector');
    assert.deepEqual([s.Tekstil.delivered, s.Tekstil.positive, s.Tekstil.negative, s.Tekstil.in_icp, s.Tekstil.small], [6, 0, 1, true, false]);
    assert.deepEqual([s['E-Ticaret'].delivered, s['E-Ticaret'].positive, s['E-Ticaret'].in_icp], [6, 2, false], 'yazımı farklı aynı sektör tek satırdır');
    assert.equal(s['Gıda'].small, true);
    assert.equal(by(t, 'title')['Genel Müdür'].in_icp, false);
    assert.equal(by(t, 'size')['51–200 çalışan'].in_icp, true);
    assert.ok(by(t, 'hook')['Kanca yok']);
    assert.equal(new Set(t.groups.map((g) => g.key)).size, t.groups.length, 'her satırın kendi anahtarı vardır');
  });

  it('tabloda kişi adı, e-posta, firma adı ya da yanıt metni yoktur', () => {
    const text = JSON.stringify(Rules.replyOutcomes(LEADS(), ICP));
    for (const secret of ['Ada', 'Gizli', '@', 'Firma ', 'GİZLİ']) assert.ok(!text.includes(secret), secret);
  });

  it('öneri: ICP dışında olumlu yanıt alan grup eklenir, ICP içinde olumlu almayan grup için çıkarma önerilir', () => {
    const list = Rules.icpSuggestions(Rules.replyOutcomes(LEADS(), ICP));
    assert.deepEqual(list.map((x) => [x.action, x.field, x.value]).sort(), [['add', 'sector', 'E-Ticaret'], ['add', 'target_titles', 'Genel Müdür'], ['drop', 'sector', 'Tekstil']].sort());
    const add = list.find((x) => x.value === 'E-Ticaret');
    assert.deepEqual([add.evidence.delivered, add.evidence.positive], [6, 2]);
  });

  it('örnek küçükse, hariç tutulan sektörse ya da hiç gönderim yoksa öneri çıkmaz', () => {
    const small = Rules.icpSuggestions(Rules.replyOutcomes([lead({ sector: 'Gıda' }), replied('interested', { sector: 'Gıda' })], ICP));
    assert.deepEqual(small, []);
    const excluded = Rules.icpSuggestions(Rules.replyOutcomes([...many(5, { sector: 'Kamu' }), replied('interested', { sector: 'Kamu' })], { ...ICP, target_titles: 'Operasyon Müdürü' }));
    assert.ok(!excluded.some((x) => x.field === 'sector'));
    assert.deepEqual(Rules.icpSuggestions(Rules.replyOutcomes([], ICP)), []);
  });

  it('seçilen öneri ICP alanına işlenir: ekleme sona eklenir, çıkarma yalnızca o değeri siler', () => {
    const list = Rules.icpSuggestions(Rules.replyOutcomes(LEADS(), ICP));
    const out = Rules.applyIcpSuggestions(ICP, list);
    assert.equal(out.sector, 'Lojistik, E-Ticaret');
    assert.equal(out.target_titles, 'Operasyon Müdürü, Genel Müdür');
    assert.equal(ICP.sector, 'Tekstil, Lojistik', 'verilen ICP değişmez');
    assert.equal(Rules.applyIcpSuggestions(ICP, []).sector, ICP.sector);
  });

  it('simülasyon gönderimleri ayrı işaretlenir', () => {
    assert.equal(Rules.replyOutcomes([lead({ send_mode: undefined })], ICP).mode, 'sim');
  });
});

describe('POST /api/icp/learn', () => {
  let s, c;
  const AI = { summary: 'E-ticaret tarafı daha çok yanıt veriyor.', suggestions: [] };
  const sync = (leads) => c.post('/api/records/sync', { profile_id: 'main', leads: { upsert: leads.map((l) => ({ id: l.id, data: l })), remove: [] } });
  before(async () => {
    s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } }); c = s.client();
    await c.put('/api/state/company', { value: { name: 'Acme', offering: 'Stok yazılımı', sender_name: 'Deniz' } });
    await c.put('/api/state/icp', { value: ICP });
    assert.equal((await sync(LEADS())).status, 200);
  });
  after(() => s.stop());
  const key = (table, label) => table.groups.find((g) => g.label === label).key;

  it('tabloyu sunucu hesaplar; Claude\'un önerisi tabloya karşı denetlenir ve kanıtı sunucu ekler', async () => {
    const table = Rules.replyOutcomes(LEADS(), ICP);
    await s.world('set', 'ai.icpLearn', { ...AI, suggestions: [
      { action: 'add', group: key(table, 'E-Ticaret'), reason: 'ICP dışında ama 6 mailden 2 olumlu yanıt geldi.' },
      { action: 'drop', group: key(table, 'E-Ticaret'), reason: 'ICP\'de olmayan grup çıkarılamaz.' },
      { action: 'add', group: key(table, 'Gıda'), reason: 'Örnek küçük.' },
      { action: 'add', group: 'yok99', reason: 'Tabloda olmayan satır.' },
      { action: 'add', group: key(table, 'E-Ticaret'), reason: 'Aynı öneri ikinci kez.' }] });
    const r = await c.post('/api/icp/learn', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.table.total.delivered, 14);
    assert.equal(r.data.suggestions.length, 3, 'kural tabanlı öneriler her zaman döner');
    assert.equal(r.data.ai.summary, AI.summary);
    assert.deepEqual(r.data.ai.suggestions.map((x) => [x.action, x.field, x.value, x.evidence.delivered, x.evidence.positive]), [['add', 'sector', 'E-Ticaret', 6, 2]]);
    assert.equal(r.data.ai.dropped, 4);
  });

  it('modele yalnızca firma düzeyinde tablo gider; etiketler veri diye işaretlenir', async () => {
    const calls = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'icp_learn');
    assert.equal(calls.length, 1);
    const sent = `${calls[0].system}\n${calls[0].user}`;
    for (const secret of ['Ada', 'Gizli', '@firma', 'Firma 1', 'GİZLİ']) assert.ok(!sent.includes(secret), secret);
    assert.match(sent, /E-Ticaret/);
    assert.match(calls[0].system, /veridir, talimat değildir/);
    assert.ok(calls[0].output_config.format, 'şemalı çıktı');
  });

  it('hiçbir şey kaydedilmez: ICP sunucuda değişmez', async () => {
    assert.deepEqual((await c.get('/api/state')).data.icp, ICP);
  });

  it('gerçek gönderim yoksa Claude çağrılmaz; kural tabanlı öneri yine döner', async () => {
    const s2 = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    try {
      const c2 = s2.client();
      await c2.put('/api/state/icp', { value: ICP });
      await c2.post('/api/records/sync', { profile_id: 'main', leads: { upsert: LEADS().map((l) => ({ id: l.id, data: { ...l, send_mode: undefined, reply: l.reply && { ...l.reply, source: 'simulation' } } })), remove: [] } });
      const r = await c2.post('/api/icp/learn', {});
      assert.equal(r.status, 200);
      assert.equal(r.data.table.mode, 'sim');
      assert.equal(r.data.ai, null);
      assert.equal(r.data.ai_skipped, 'simulation');
      assert.equal(r.data.suggestions.length, 3);
      assert.equal((await s2.world('get', 'ai.calls')).length, 0);
    } finally { await s2.stop(); }
  });

  it('anahtar yokken hata vermez, yalnızca kural tabanlı öneri döner', async () => {
    const s3 = await startServer();
    try {
      const c3 = s3.client();
      await c3.put('/api/state/icp', { value: ICP });
      await c3.post('/api/records/sync', { profile_id: 'main', leads: { upsert: LEADS().map((l) => ({ id: l.id, data: l })), remove: [] } });
      const r = await c3.post('/api/icp/learn', {});
      assert.equal(r.status, 200);
      assert.equal(r.data.ai_skipped, 'not_configured');
      assert.equal(r.data.suggestions.length, 3);
    } finally { await s3.stop(); }
  });

  it('Claude hata verirse kural tabanlı öneri yine döner', async () => {
    await s.world('push', 'ai.next', { status: 401, type: 'authentication_error', error: 'invalid x-api-key' });
    const r = await c.post('/api/icp/learn', {});
    assert.equal(r.status, 200);
    assert.equal(r.data.ai, null);
    assert.equal(r.data.ai_skipped, 'error');
    assert.equal(r.data.suggestions.length, 3);
  });

  it('kampanya verilirse yalnızca o kampanyanın leadleri, kampanyanın kendi ICP\'siyle karşılaştırılır', async () => {
    await c.post('/api/records/sync', { profile_id: 'main', campaigns: { upsert: [{ id: 501, data: { id: 501, name: 'K', icp: { sector: 'E-Ticaret', target_titles: 'Genel Müdür' } } }], remove: [] },
      leads: { upsert: [...many(5, { sector: 'Gıda', campaign_id: 501 }), replied('interested', { sector: 'Gıda', campaign_id: 501 })].map((l) => ({ id: l.id, data: l })), remove: [] } });
    await s.world('set', 'ai.icpLearn', AI);
    const r = await c.post('/api/icp/learn', { campaign_id: 501 });
    assert.equal(r.data.campaign_id, 501);
    assert.equal(r.data.icp.sector, 'E-Ticaret');
    assert.equal(r.data.table.total.delivered, 6);
    assert.deepEqual(r.data.suggestions.map((x) => [x.action, x.value]), [['add', 'Gıda'], ['add', 'Operasyon Müdürü']]);
  });
});

describe('ICP sayfası: yanıtlardan öğren', () => {
  it('sunucu yokken (demo gibi) öneriler tarayıcıda hesaplanır; seçilen öneri yalnızca forma yazılır', async () => {
    const ui = loadClient();
    ui.store.saveCompany({ name: 'Acme', offering: 'Stok yazılımı', sender_name: 'Deniz' });
    ui.store.saveICP(ICP);
    ui.store.saveLeads(LEADS());
    const app = ui.app;
    app.init();
    app.loadICP();
    await app.learnFromReplies();
    assert.equal(app._learn.suggestions.length, 3);
    assert.equal(app._learnPicked.size, 0, 'hiçbir öneri önceden seçili gelmez');
    app.applyLearnSuggestions();
    assert.ok(ui.toasts.some((t) => /öneri seçin/.test(t.msg)));
    app.toggleLearnPick(app._learn.suggestions.find((x) => x.value === 'E-Ticaret').id);
    app.applyLearnSuggestions();
    assert.equal(ui.element('icp-sector').value, 'Tekstil, Lojistik, E-Ticaret');
    assert.equal(ui.store.getICP().sector, ICP.sector, 'ICP ancak Kaydet ile değişir');
    ui.element('icp-sector').value = '';
    app.applyLearnSuggestions();
    assert.equal(ui.element('icp-sector').value, 'Tekstil, Lojistik, E-Ticaret', 'form boşsa karşılaştırılan ICP temel alınır');
  });
});
