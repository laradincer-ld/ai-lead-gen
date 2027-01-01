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
  const counts = () => Object.fromEntries(['app_state', 'campaigns', 'leads', 'interaction_history', 'prospects', 'agent_runs', 'assistant_chats', 'ai_usage'].map((t) => [t, s.db().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));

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
    // Asistanın örnek sohbeti: üç hazır sorunun kayıtlı yanıtı. Model konuşması dönmez; adlar yalnızca `refs`'te durur.
    const a = (await c.get('/api/assistant/chats?profile=main')).data;
    assert.deepEqual([a.configured, a.chats.length], [false, 1]);
    const [chat] = a.chats;
    assert.equal('messages' in chat, false);
    assert.deepEqual(chat.turns.map((t) => t.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    const answers = chat.turns.filter((t) => t.role === 'assistant');
    for (const t of answers) assert.deepEqual([t.sim, t.error, t.proposals.length], [true, null, 0], t.text);
    assert.deepEqual(answers.map((t) => t.tools.map((x) => x.tool).join()), ['campaign_overview,weekly_digest', 'call_list', 'list_replies,propose_deal']);
    // Simülasyon verisinden fırsat önerisi çıkmaz: denenen öneriyi uygulama reddetmiştir.
    assert.deepEqual(answers[2].rejected.map((r) => r.why), ['simulated']);
    const names = rec.leads.map((l) => `${l.data.contact_name} ${l.data.contact_surname}`);
    const person = chat.refs[answers[2].rejected[0].person];
    assert.ok(names.includes(person.name), person.name);
    for (const t of answers) for (const n of names) assert.equal(t.text.includes(n), false, 'yanıt metninde ad değil kod durur');
    const me = (await c.get('/api/me')).data;
    assert.deepEqual([me.auth_enabled, me.email, me.gmail_connected], [false, null, false]);
    assert.equal((await c.get('/api/ai/status')).data.configured, false);
  });

  it('hiçbir yazma isteği kabul edilmez ve veri değişmez', async () => {
    const before = counts();
    const pool = (await c.get('/api/potential?profile=main')).data;
    const chatId = (await c.get('/api/assistant/chats?profile=main')).data.chats[0].id;
    const attempts = [
      c.put('/api/state/company', { value: { name: 'Ele geçirildi' } }),
      c.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id: 99, data: { id: 99 } }], remove: [] } }),
      c.post('/api/records/reset', { profile_id: 'main' }),
      c.post('/api/admin/reset', { confirm: 'SIFIRLA' }),
      c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', event_type: 'opt_out', contact_email: 'a@x.example', occurred_at: new Date().toISOString() }] }),
      c.post('/api/potential/feedback', { id: pool.rows[0].id, verdict: 'not_worth' }),
      c.post('/api/potential/demo', { seed: 1 }),
      c.post('/api/agent/runs', { profile_id: 'main', goal: 'Demo ziyaretçisinin hedefi burada', target: 3, icp: {} }),
      c.post('/api/assistant/chats', { profile_id: 'main', text: 'Kampanya ne durumda?' }),
      c.post(`/api/assistant/chats/${chatId}/message`, { text: 'Kampanya ne durumda?' }),
      c.post(`/api/assistant/chats/${chatId}/step`),
      c.post(`/api/assistant/chats/${chatId}/proposals/p1`, { outcome: 'confirming' }),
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

  it('ICP formu boş gelmez: turun ICP adımı örnek kampanyanın hedefini gösterir', () => {
    // Örnek veride genel ICP kayıtlı değildi; form varsayılanlarla (sektör ve unvan boş) açılıyordu.
    const icp = ui.store.getICP(), campaign = ui.store.getCampaigns()[0];
    assert.deepEqual([icp.sector, icp.target_titles, icp.location, icp.pain_points], [campaign.icp.sector, campaign.icp.target_titles, campaign.icp.location, campaign.icp.pain_points]);
    ui.app.navigate('icp');
    assert.deepEqual([ui.element('icp-sector').value, ui.element('icp-titles').value], ['tekstil, e-ticaret, lojistik', 'Operasyon Müdürü']);
    assert.match(ui.element('icp-pain').value, /stok sayım farkları/);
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

  it('Asistan sayfası: hazır sorular kayıtlı canlandırmayı açar; soru yazılamaz ve sunucuya istek gitmez', async () => {
    const thread = () => ui.element('assistant-thread').innerHTML;
    const serverChat = async () => JSON.stringify((await c.get('/api/assistant/chats?profile=main')).data.chats);
    const before = await serverChat();
    ui.app.navigate('assistant');
    await ui.app.loadAssistantPage();
    assert.equal(ui.element('assistant-input').disabled, true);
    assert.equal(ui.element('assistant-send').disabled, true);
    assert.match(ui.element('assistant-note').textContent, /^Demo modunda asistana soru yazılamaz \(model çağrısı yapılmaz\)\. Hazır soruların yanıtları bir canlandırmadır/);
    assert.equal(ui.element('assistant-starters').innerHTML.split('<button').length - 1, 3);
    assert.equal(thread().includes('assistant-user'), false, 'ziyaretçi bir soru seçmeden yanıt gösterilmez');
    assert.equal(ui.element('assistant-usage').textContent, '');
    assert.equal(ui.element('assistant-history').innerHTML, '', 'demoda sohbet geçmişi listelenmez');

    ui.app.assistantStarter(1);
    let html = thread();
    assert.equal(html.split('assistant-user').length - 1, 1);
    assert.match(html, /<div data-no-i18n>Bugün kimi aramalıyım\?<\/div>/);
    assert.match(html, /Asistan <span class="badge badge-pending">Canlandırma<\/span> <span class="badge badge-pending">Simülasyon verisi: gerçek gönderim sonucu değildir<\/span>/);
    // Kodlar örnek verideki adlarla değişir: aranacak kişiler mail gönderilmiş, yanıt vermemiş leadlerdir.
    const leads = ui.store.getLeads();
    const linked = [...html.matchAll(/onclick="app\.openLeadModal\((\d+)\);return false">([^<]+)<\/a>/g)].map((m) => ({ lead: leads.find((l) => l.id === Number(m[1])), name: m[2] }));
    assert.ok(new Set(linked.map((x) => x.lead.id)).size >= 5, 'listenin başındaki kişiler adlarıyla görünür');
    for (const x of linked) {
      assert.equal(x.name, `${x.lead.contact_name} ${x.lead.contact_surname}`);
      assert.ok(['sent', 'opened'].includes(x.lead.status) && !x.lead.reply, x.name);
    }
    // Firma adları kayıtlı sohbetle gelir (ziyaretçinin tarayıcıda değiştirdiği ad değil, örnek verideki ad).
    const firms = [...html.matchAll(/<span class="assistant-ref" data-no-i18n>([^<]+)<\/span>/g)].map((m) => m[1]);
    assert.ok(new Set(firms).size >= 5 && !firms.includes('Ziyaretçi Değiştirdi'), firms.join());
    assert.equal(/\[\[[lcr]\d+\]\]/.test(html), false, 'çözülmemiş kod kalmaz');
    assert.match(html, /<h4>Arama listesi <span class="badge badge-pending">Simülasyon<\/span><\/h4>/);

    ui.app.assistantStarter(2);
    html = thread();
    assert.equal(html.split('assistant-user').length - 1, 2, 'seçilen sorular sırayla eklenir');
    assert.match(html, /<span>Asistan bir fırsat önermek istedi, uygulama reddetti:<\/span> <a [^>]+>[^<]+<\/a> — <span>yalnızca simülasyon gönderimi var; gerçek olmayan veriyle CRM'de fırsat açılmaz<\/span>/);
    assert.equal(html.includes('assistantConfirm') || html.includes('Öneri: CRM'), false, 'demoda öneri kartı ve onay düğmesi yoktur');
    // Yanıtın altındaki tabloda olumlu yanıt verenler ve atanan temsilciler adlarıyla durur.
    const positive = leads.filter((l) => l.reply && ['interested', 'info'].includes(l.reply.category));
    assert.equal(positive.length, 4);
    for (const l of positive) {
      assert.ok(html.includes(`onclick="app.openLeadModal(${l.id});return false">${l.contact_name} ${l.contact_surname}</a>`), l.company_name);
      assert.ok(html.includes(`<span class="assistant-ref" data-no-i18n>${l.assigned_rep}</span>`), l.assigned_rep);
    }
    assert.equal(/\[\[[lcr]\d+\]\]/.test(html), false, 'çözülmemiş kod kalmaz');
    assert.match(html, /<h4>Yanıtlar <span class="badge badge-pending">Simülasyon<\/span><\/h4>/);
    ui.app.assistantStarter(1);
    assert.equal(thread().split('assistant-user').length - 1, 2, 'aynı soru ikinci kez eklenmez');

    // Yazılan soru modele de sunucuya da gitmez.
    ui.element('assistant-input').value = 'Kampanya ne durumda?';
    await ui.app.assistantAsk();
    await ui.app.assistantAsk('Kampanya ne durumda?');
    await ui.app.assistantConfirm('p1');
    await ui.app.assistantDismiss('p1');
    await settle();
    assert.deepEqual(ui.toasts[ui.toasts.length - 1], { msg: 'Demo modunda soru yazılamaz; yukarıdaki hazır sorulardan birini seçin', type: 'info' });
    assert.ok(!ui.toasts.some((t) => t.type === 'error'), JSON.stringify(ui.toasts));
    assert.equal(await serverChat(), before);
    ui.app.assistantNew();
    assert.equal(thread().includes('assistant-user'), false);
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
