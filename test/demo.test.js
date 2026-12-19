// Demo modu: girişsiz, salt okunur gösterim. Sunucu örnek veriyi sunar ve hiçbir yazmayı kabul etmez; ziyaretçinin
// değişiklikleri tarayıcıda kalır. Anahtar, kimlik ya da gerçek veritabanı tanımlıysa sunucu açılmaz.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const settle = () => new Promise((r) => setTimeout(r, 150));

describe('demo modu (sunucu)', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { DEMO_MODE: '1' } }); c = s.client(); });
  after(() => s.stop());
  const counts = () => Object.fromEntries(['app_state', 'campaigns', 'leads', 'interaction_history', 'prospects'].map((t) => [t, s.db().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));

  it('açılışta örnek veri yüklenir ve her yanıt demo olduğunu bildirir', async () => {
    const st = await c.get('/api/state');
    assert.equal(st.headers.get('x-demo-mode'), '1');
    assert.equal(st.data.company.name, 'Lojiq');
    const rec = (await c.get('/api/records?profile=main')).data;
    assert.ok(rec.leads.length >= 5 && rec.campaigns.length === 1);
    const pool = (await c.get('/api/potential?profile=main')).data;
    assert.ok(pool.rows.length > 100 && pool.metrics.decided > 20 && pool.run.source === 'synthetic');
    assert.ok((await c.get('/api/history/companies?profile=main')).data.companies.length > 0);
    // Kampanya ajanının örnek çalıştırması: adımları ve sonucu okunur, model konuşması dönmez.
    const [run] = (await c.get('/api/agent/runs?profile=main')).data.runs;
    assert.deepEqual([run.status, run.result.leads.length, run.used.research], ['done', 4, 2]);
    assert.ok(run.steps.some((x) => x.type === 'note') && !('messages' in run));
    const me = (await c.get('/api/me')).data;
    assert.deepEqual([me.auth_enabled, me.email, me.gmail_connected], [false, null, false]);
    assert.equal((await c.get('/api/ai/status')).data.configured, false);
  });

  it('hiçbir yazma isteği kabul edilmez ve veri değişmez', async () => {
    const before = counts();
    const pool = (await c.get('/api/potential?profile=main')).data;
    const attempts = [
      c.put('/api/state/company', { value: { name: 'Ele geçirildi' } }),
      c.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id: 99, data: { id: 99 } }], remove: [] } }),
      c.post('/api/records/reset', { profile_id: 'main' }),
      c.post('/api/admin/reset', { confirm: 'SIFIRLA' }),
      c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', event_type: 'opt_out', contact_email: 'a@x.example', occurred_at: new Date().toISOString() }] }),
      c.post('/api/potential/feedback', { id: pool.rows[0].id, verdict: 'not_worth' }),
      c.post('/api/potential/demo', { seed: 1 }),
      c.post('/api/agent/runs', { profile_id: 'main', goal: 'Demo ziyaretçisinin hedefi burada', target: 3, icp: {} }),
      c.post('/api/gmail/send', { to: 'a@x.example', subject: 'x', body: 'y' }),
      c.post('/api/inbox/sync', { profile_id: 'main' }),
      c.post('/api/cron/tick', {}),
      c.post('/u/herhangi.kod'),
      c.del('/api/state/company')
    ];
    for (const r of await Promise.all(attempts)) assert.deepEqual([r.status, r.data.code], [403, 'DEMO_READONLY']);
    assert.deepEqual(counts(), before);
    assert.equal((await c.get('/api/state')).data.company.name, 'Lojiq');
  });

  it('dışarıya istek atan okuma ucu kapalıdır; durum tutmayan ölçüt hesabı açıktır', async () => {
    assert.equal((await c.get('/api/deliverability/dns?domain=ornek.example')).data.code, 'DEMO_READONLY');
    const r = await c.post('/api/potential/metrics', { profile_id: 'main', rows: [
      { priority: 'A', rep: 'x', segment: 's', expected_annual: 10, feedback: { verdict: 'worth', seconds: 30 } },
      { priority: 'A', rep: 'x', segment: 's', expected_annual: 10, feedback: { verdict: 'not_worth', reason: '<b>uydurma</b>', seconds: 50 } },
      { priority: 'C', rep: 'x', segment: 's', expected_annual: 10, feedback: null }] });
    assert.equal(r.status, 200);
    assert.deepEqual([r.data.metrics.total, r.data.metrics.decided, r.data.metrics.acceptance_rate, r.data.metrics.median_seconds], [3, 2, 0.5, 40]);
    assert.deepEqual(r.data.metrics.not_worth_reasons, { 'Belirtilmedi': 1 });
    assert.ok(r.data.metrics.overlap_rate > 0, 'keşif sayıları örnek veriden gelir');
  });
});

describe('demo modu açılış güvenliği', () => {
  it('anahtar, kimlik ya da gerçek veritabanı tanımlıysa sunucu açılmaz', async () => {
    for (const env of [{ ANTHROPIC_API_KEY: 'x' }, { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' }, { HUNTER_API_KEY: 'x' }, { LLM_PROVIDER: 'gemini' }]) {
      await assert.rejects(startServer({ env: { DEMO_MODE: '1', ...env } }), (e) => /Demo modu başlatılmadı/.test(e.message), JSON.stringify(env));
    }
  });

  it('demo kapalıyken davranış değişmez: başlık yok, yazma açık, örnek veri yüklenmez', async () => {
    const s = await startServer();
    try {
      const c = s.client();
      const st = await c.get('/api/state');
      assert.equal(st.headers.get('x-demo-mode'), null);
      assert.equal(st.data.company, undefined);
      assert.equal((await c.put('/api/state/company', { value: { name: 'Gerçek' } })).status, 200);
    } finally { await s.stop(); }
  });
});

describe('demo modu (tarayıcı)', () => {
  let s, c, ui;
  before(async () => {
    s = await startServer({ env: { DEMO_MODE: '1' } });
    c = s.client();
    ui = loadClient({ request: c, confirm: () => true });
    // Önceki ziyaretten kalmış yerel veri: demo açılışında silinmeli.
    ui.storage.alg_leads = JSON.stringify([{ id: 1, company_name: 'Eski Ziyaret A.Ş.', campaign_id: 1, status: 'candidate' }]);
    ui.storage.alg_company = JSON.stringify({ name: 'Eski Şirket' });
    await ui.store.sync();
    ui.app.init();
    await ui.app.loadAccount();
    await settle();
  });
  after(() => s.stop());
  const serverLeads = async () => (await c.get('/api/records?profile=main')).data.leads;

  it('her açılış örnek veriden başlar; önceki ziyaretin yerel verisi silinir', () => {
    assert.equal(ui.store.demo, true);
    assert.equal(ui.store.getCompany().name, 'Lojiq');
    const names = ui.store.getLeads().map((l) => l.company_name);
    assert.ok(names.length >= 5 && !names.includes('Eski Ziyaret A.Ş.'));
    assert.match(ui.element('persist-status').textContent, /^Demo:/);
  });

  it('ziyaretçinin değişiklikleri tarayıcıda kalır, sunucuya yazılmaz', async () => {
    const before = JSON.stringify(await serverLeads());
    const all = ui.store.getLeads();
    all[0].company_name = 'Ziyaretçi Değiştirdi';
    ui.store.saveLeads(all);
    ui.store.saveCompany({ ...ui.store.getCompany(), name: 'Ziyaretçinin Şirketi' });
    ui.app._addCampaign('Ziyaretçi kampanyası', {});
    await settle();
    assert.equal(ui.store.getLeads()[0].company_name, 'Ziyaretçi Değiştirdi');
    assert.equal(ui.store.getCompany().name, 'Ziyaretçinin Şirketi');
    assert.equal(JSON.stringify(await serverLeads()), before);
    assert.equal((await c.get('/api/state')).data.company.name, 'Lojiq');
    assert.equal((await c.get('/api/records?profile=main')).data.campaigns.length, 1);
    assert.ok(!ui.toasts.some((t) => t.type === 'error'), JSON.stringify(ui.toasts));
  });

  it('Aday Havuzu kararı tarayıcıda işlenir ve ölçütler güncellenir; sunucudaki karar sayısı değişmez', async () => {
    await ui.app.loadProspectsPage();
    const d = ui.app._prospects;
    const decided = d.metrics.decided;
    const open = d.rows.find((r) => !r.feedback);
    ui.app.toggleProspect(open.id);
    await ui.app.decideProspect(open.id, 'worth');
    assert.equal(ui.app._prospects.rows.find((r) => r.id === open.id).feedback.verdict, 'worth');
    assert.equal(ui.app._prospects.metrics.decided, decided + 1);
    assert.equal((await c.get('/api/potential?profile=main')).data.metrics.decided, decided);
    await ui.app.seedProspects();
    assert.ok(ui.toasts.some((t) => /yeniden üretilemez/.test(t.msg)));
  });

  it('kaydedilmiş ajan çalıştırması tarayıcıda içe aktarılır; sunucuya lead yazılmaz', async () => {
    const before = (await serverLeads()).length;
    const local = ui.store.getLeads().length;
    await ui.app.loadAgentPage();
    assert.equal(ui.app._agentRun.status, 'done');
    await ui.app.startAgent();
    assert.ok(ui.toasts.some((t) => /Demo modunda ajan çalıştırılamaz/.test(t.msg)));
    ui.app._agentPicked = new Set(ui.app._agentRun.result.leads.map((l) => l.ref));
    const drafts = () => JSON.stringify(ui.store.getLeads().slice(0, local).map((l) => [l.ai_email_content, l.regen_count || 0]));
    const draftsBefore = drafts();
    await ui.app.importAgentResult();
    assert.equal(drafts(), draftsBefore, 'kampanyada bekleyen diğer taslaklar yeniden üretilmez');
    const added = ui.store.getLeads().slice(local);
    assert.equal(added.length, 4);
    assert.equal(added.filter((l) => l.status === 'email_ready' && !l.human_approved).length, 3, 'kişisi olan üç firmaya şablon mail hazırlanır');
    assert.equal((await serverLeads()).length, before);
  });
});
