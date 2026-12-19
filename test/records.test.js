// Leadler ve kampanyalar: satır bazında saklama, sürümle çakışma kontrolü, eski yapıdan taşıma, iki tarayıcı.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const lead = (id, over = {}) => ({ id, campaign_id: 7, company_name: `Firma ${id}`, email: `Kisi${id}@Firma.example`, status: 'candidate', ...over });

describe('kayıt eşitleme (sunucu)', () => {
  let s, c;
  before(async () => { s = await startServer(); c = s.client(); });
  after(() => s.stop());
  const sync = (leads, campaigns) => c.post('/api/records/sync', { profile_id: 'main', leads, campaigns });
  const rows = async () => (await c.get('/api/records?profile=main')).data;

  it('yeni kayıt 1. sürümle eklenir; arama sütunları içerikten çıkarılır', async () => {
    const r = await sync({ upsert: [{ id: 101, base: null, data: lead(101) }, { id: 102, base: null, data: lead(102) }] }, { upsert: [{ id: 7, base: null, data: { id: 7, name: 'Kampanya' } }] });
    assert.deepEqual(r.data.leads.applied, [{ id: 101, version: 1 }, { id: 102, version: 1 }]);
    assert.deepEqual(r.data.campaigns.applied, [{ id: 7, version: 1 }]);
    const row = s.db().prepare('SELECT campaign_id, email, status, version FROM leads WHERE id = 101').get();
    assert.deepEqual(row, { campaign_id: 7, email: 'kisi101@firma.example', status: 'candidate', version: 1 });
    const all = await rows();
    assert.deepEqual(all.leads.map((x) => [x.id, x.version, x.data.company_name]), [[101, 1, 'Firma 101'], [102, 1, 'Firma 102']]);
  });

  it('doğru sürümle gelen güncelleme yazılır; eski sürümle gelen yazılmaz ve güncel hâli döner', async () => {
    const ok = await sync({ upsert: [{ id: 101, base: 1, data: lead(101, { status: 'email_ready' }) }] });
    assert.deepEqual(ok.data.leads.applied, [{ id: 101, version: 2 }]);
    const stale = await sync({ upsert: [{ id: 101, base: 1, data: lead(101, { status: 'sent', company_name: 'Ezildi' }) }, { id: 102, base: 1, data: lead(102, { status: 'sent' }) }] });
    assert.deepEqual(stale.data.leads.applied, [{ id: 102, version: 2 }], 'çakışmayan kayıt yine yazılır');
    assert.deepEqual(stale.data.leads.conflicts.map((x) => [x.id, x.version, x.data.status, x.data.company_name]), [[101, 2, 'email_ready', 'Firma 101']]);
    assert.equal(s.db().prepare('SELECT status FROM leads WHERE id = 101').get().status, 'email_ready');
  });

  it('silinmiş kayda güncelleme ve var olan kimliğe yeniden ekleme çakışma sayılır', async () => {
    await sync({ remove: [102] });
    const r = await sync({ upsert: [{ id: 102, base: 2, data: lead(102) }, { id: 101, base: null, data: lead(101, { company_name: 'Kopya' }) }] });
    assert.deepEqual(r.data.leads.applied, []);
    assert.deepEqual(r.data.leads.conflicts.map((x) => [x.id, Boolean(x.deleted), x.data && x.data.company_name]), [[102, true, undefined], [101, false, 'Firma 101']]);
  });

  it('geçersiz kimlik ve içerik reddedilir; eski tek parça yazma yolu kapalıdır', async () => {
    assert.equal((await sync({ upsert: [{ id: 'x', base: null, data: {} }] })).status, 400);
    assert.equal((await sync({ upsert: [{ id: 5, base: null, data: [1, 2] }] })).status, 400);
    assert.equal((await sync({ remove: [-1] })).status, 400);
    const old = await c.put('/api/state/leads', { value: [] });
    assert.deepEqual([old.status, old.data.code], [410, 'RELOAD_REQUIRED']);
    assert.equal((await c.put('/api/state/campaigns', { value: [] })).status, 410);
  });

  it('sıfırlama kayıtları siler, etkileşim geçmişine dokunmaz', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', event_type: 'email_sent', lead_id: 101, occurred_at: new Date().toISOString(), dedupe_key: 'r:1' }] });
    assert.equal((await c.post('/api/records/reset', { profile_id: 'main' })).data.deleted, 2);
    assert.deepEqual(await rows(), { leads: [], campaigns: [] });
    assert.equal(s.db().prepare('SELECT COUNT(*) AS n FROM interaction_history').get().n, 1);
  });
});

describe('eski yapıdan taşıma', () => {
  it('app_state içindeki lead ve kampanya dizileri açılışta satırlara taşınır, kimlikler korunur', async () => {
    const Database = require('better-sqlite3');
    const s = await startServer({ seed: (file) => {
      const db = new Database(file);
      db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)');
      const put = db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)');
      put.run('leads', JSON.stringify([lead(1, { status: 'sent', gmail_thread_id: 't1' }), lead(2), { company_name: 'kimliksiz' }]));
      put.run('campaigns', JSON.stringify([{ id: 1, name: 'Eski kampanya' }]));
      put.run('company', JSON.stringify(COMPANY));
      db.close();
    } });
    try {
      const c = s.client();
      const all = (await c.get('/api/records?profile=main')).data;
      assert.deepEqual(all.leads.map((x) => [x.id, x.version, x.data.status, x.data.gmail_thread_id || null]), [[1, 1, 'sent', 't1'], [2, 1, 'candidate', null]]);
      assert.deepEqual(all.campaigns.map((x) => [x.id, x.data.name]), [[1, 'Eski kampanya']]);
      const state = (await c.get('/api/state')).data;
      assert.deepEqual([state.leads, state.campaigns, state.company.name], [undefined, undefined, COMPANY.name], 'eski anahtarlar kaldırıldı, ayarlar yerinde');
      assert.equal(state.legacy_leads.length, 3, 'eski dizi yedekte durur');
      assert.match(s.log(), /Eski kayıtlar satırlara taşındı: leads 2, campaigns 1/);

      // Eski sürümden kalma yerel kopyası olan tarayıcı açıldığında veri aynen görünür ve çoğalmaz.
      const ui = loadClient({ request: c });
      ui.storage.alg_leads = JSON.stringify([lead(1, { status: 'sent', gmail_thread_id: 't1' }), lead(2)]);
      ui.storage.alg_campaigns = JSON.stringify([{ id: 1, name: 'Eski kampanya' }]);
      await ui.store.sync();
      await settle();
      assert.equal(ui.store.getLeads().length, 2);
      assert.deepEqual((await c.get('/api/records?profile=main')).data.leads.map((x) => x.version), [1, 1], 'gereksiz yeniden yazma yok');
    } finally { await s.stop(); }
  });
});

describe('iki tarayıcı aynı anda', () => {
  let s, c, a, b, toastsB;
  const open = async () => { const ui = loadClient({ request: c }); await ui.store.sync(); ui.app.init(); await settle(); return ui; };
  const find = (ui, name) => ui.store.getLeads().find((l) => l.company_name.startsWith(name));
  const edit = (ui, name, change) => { const all = ui.store.getLeads(); Object.assign(all.find((l) => l.company_name.startsWith(name)), change); ui.store.saveLeads(all); };
  const serverLead = async (name) => (await c.get('/api/records?profile=main')).data.leads.find((x) => x.data.company_name.startsWith(name));

  before(async () => {
    s = await startServer({ auth: true });
    c = await signedIn(s, 'gonderen@test.example', { ...COMPANY, sender_name: 'Çağrı Öztürk' });
    a = await open();
    a.app._addCampaign('Ortak kampanya', {});
    a.app.generateSampleLeads();
    await settle();
    b = await open();
    toastsB = b.toasts;
  });
  after(() => s.stop());

  it('kimlikler tekrar etmez ve sıralıdır', () => {
    const ids = a.store.getLeads().map((l) => l.id);
    assert.equal(new Set(ids).size, 8);
    assert.ok(ids.every((id) => Number.isSafeInteger(id) && id > 1e15), 'zamana dayalı kimlik');
    assert.ok(a.store.nextId(a.store.getLeads()) > Math.max(...ids));
    assert.equal(b.store.getLeads().length, 8);
  });

  it('farklı leadlerde yapılan değişiklikler birbirini ezmez', async () => {
    edit(a, 'Modazen', { notes: 'A yazdı' });
    edit(b, 'DigiTrend', { notes: 'B yazdı' });
    await settle();
    assert.deepEqual([(await serverLead('Modazen')).data.notes, (await serverLead('DigiTrend')).data.notes], ['A yazdı', 'B yazdı']);
    assert.deepEqual([(await serverLead('Modazen')).version, (await serverLead('Bulutsoft')).version], [2, 1], 'yalnızca değişen kayıt gönderilir');
    assert.equal(await a.store.pull(), true);
    assert.equal(find(a, 'DigiTrend').notes, 'B yazdı');
    assert.equal(await a.store.pull(), false, 'değişiklik yoksa ekran yenilenmez');
  });

  it('aynı leadi iki pencere değiştirirse ilki kalır, ikincisi uyarılır ve güncel hâli görür', async () => {
    edit(a, 'Bulutsoft', { status: 'email_ready', notes: 'A önce davrandı' });
    await settle();
    edit(b, 'Bulutsoft', { notes: 'B geç kaldı' });
    await settle();
    const server = await serverLead('Bulutsoft');
    assert.deepEqual([server.data.notes, server.data.status, server.version], ['A önce davrandı', 'email_ready', 2]);
    assert.deepEqual([find(b, 'Bulutsoft').notes, find(b, 'Bulutsoft').status], ['A önce davrandı', 'email_ready']);
    assert.ok(toastsB.some((t) => /1 kayıt başka bir pencerede değiştirilmişti/.test(t.msg)));
    // B güncel hâl üzerinden yeniden değiştirebilir.
    edit(b, 'Bulutsoft', { notes: 'B ikinci deneme' });
    await settle();
    assert.equal((await serverLead('Bulutsoft')).data.notes, 'B ikinci deneme');
  });

  it('aynı içerik iki kez gelirse (yanıtı kaybolmuş istek) uyarı çıkmaz', async () => {
    const before = toastsB.length;
    const row = await serverLead('Mega Ambalaj');
    await c.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id: row.id, base: row.version, data: { ...row.data, notes: 'aynı' } }] } });
    edit(b, 'Mega Ambalaj', { notes: 'aynı' });
    await settle();
    assert.equal(toastsB.length, before);
    assert.equal(find(b, 'Mega Ambalaj').notes, 'aynı');
  });

  it('iki pencere aynı anda lead eklerse ikisi de kalır', async () => {
    const add = (ui, name) => { const all = ui.store.getLeads(); all.push({ id: ui.store.nextId(all), campaign_id: all[0].campaign_id, company_name: name, status: 'candidate' }); ui.store.saveLeads(all); };
    add(a, 'A\'nın eklediği');
    add(b, 'B\'nin eklediği');
    await settle();
    const names = (await c.get('/api/records?profile=main')).data.leads.map((x) => x.data.company_name);
    assert.ok(names.includes('A\'nın eklediği') && names.includes('B\'nin eklediği'));
    assert.equal(names.length, 10);
    await a.store.pull(); await b.store.pull();
    assert.deepEqual([a.store.getLeads().length, b.store.getLeads().length], [10, 10]);
  });

  it('kaydedilmemiş yerel değişiklik, başka pencereden gelen güncellemeyle silinmez', async () => {
    edit(a, 'Kuzey Enerji', { notes: 'A' });
    await settle();
    const all = b.store.getLeads();
    all.find((l) => l.company_name.startsWith('Ege Gıda')).notes = 'B henüz göndermedi';
    b.storage.alg_leads = JSON.stringify(all); // yazıldı ama gönderim zamanlayıcısı henüz çalışmadı
    await b.store.pull();
    assert.equal(find(b, 'Ege Gıda').notes, 'B henüz göndermedi');
    assert.equal(find(b, 'Kuzey Enerji').notes, 'A');
  });

  it('sayfa kapanırken bekleyen değişiklik sunucuya gönderilir', async () => {
    const fast = loadClient({ request: c });
    await fast.store.sync();
    const all = fast.store.getLeads();
    all.find((l) => l.company_name.startsWith('YeniNesil')).notes = 'kapanmadan önce';
    fast.store._timers.records = setTimeout(() => {}, 10000); // gönderim henüz zamanlanmış, çalışmamış
    fast.storage.alg_leads = JSON.stringify(all);
    fast.store.flush();
    await settle();
    assert.equal((await serverLead('YeniNesil')).data.notes, 'kapanmadan önce');
  });

  it('sıfırlamadan sonra yeni kayıtlar eski kimlikleri almaz', async () => {
    const old = new Set(a.store.getLeads().map((l) => l.id));
    await a.store.resetAll();
    assert.equal((await c.get('/api/records?profile=main')).data.leads.length, 0);
    const fresh = await open();
    fresh.app._addCampaign('Yeni', {});
    fresh.app.generateSampleLeads();
    assert.ok(fresh.store.getLeads().every((l) => !old.has(l.id)));
    // Sıfırlamayı görmemiş pencere (B) eski kayıtlarını geri yükleyemez.
    edit(b, 'Modazen', { notes: 'hayalet' });
    await settle();
    await settle();
    const names = (await c.get('/api/records?profile=main')).data.leads.map((x) => x.data.notes).filter(Boolean);
    assert.deepEqual(names, []);
    assert.equal(find(b, 'Modazen'), undefined, 'silinmiş kayıt B\'den de kalkar');
  });
});
