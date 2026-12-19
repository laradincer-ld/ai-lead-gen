// Maildeki tek tıkla "listeden çık" bağlantısı ve HubSpot'tan mevcut müşterileri çekme.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;
const mail = (id, over = {}) => ({ to: `kisi${id}@firma${id}.example`, subject: `Konu ${id}`, body: `Metin.\n\n—\n${OPTOUT}`, lead_id: id,
  followups: [{ step: 1, day: 3, subject: `Re: Konu ${id}`, body: `Takip.\n\n—\n${OPTOUT}` }],
  meta: { company_key: `d:firma${id}.example`, company_name: `Firma ${id}`, contact_email: `kisi${id}@firma${id}.example`, contact_key: `e:kisi${id}@firma${id}.example` }, ...over });
const linkOf = (m) => new URL(m.text.match(/Listeden çık: (\S+)/)[1]);

describe('tek tıkla listeden çıkış', () => {
  let s, c, anon, link, thread;
  before(async () => {
    s = await startServer({ auth: true });
    c = await signedIn(s);
    anon = s.client(); // alıcı: oturumu yok
    thread = (await c.post('/api/gmail/send', mail(1))).data.thread_id;
    await c.post('/api/gmail/send', mail(2));
    link = linkOf((await s.world('get', 'gmail.messages'))[0]);
  });
  after(() => s.stop());
  const suppressed = async () => (await c.get('/api/suppression?profile=main')).data.entries.map((e) => `${e.email}|${e.source}`);

  it('bağlantı alıcıya özeldir ve giriş istemez; sayfayı açmak tek başına kayıt yapmaz', async () => {
    const page = await anon.get(link.pathname);
    assert.equal(page.status, 200);
    assert.match(page.data, /kisi1@firma1\.example/);
    assert.match(page.data, /<form method="post">/);
    assert.deepEqual(await suppressed(), [], 'bağlantıyı açan bir güvenlik tarayıcısı kimseyi listeden çıkaramaz');
  });

  it('onay düğmesi adresi ret listesine yazar ve bekleyen takibi iptal eder', async () => {
    // Referrer kapalı olduğu için tarayıcılar onay formunu "Origin: null" ile gönderir; imzalı kod yetkidir, istek reddedilmez.
    const done = await anon.post(link.pathname, {}, { Origin: 'null' });
    assert.equal(done.status, 200);
    assert.match(done.data, /Listeden çıkarıldınız/);
    assert.deepEqual(await suppressed(), ['kisi1@firma1.example|link']);
    assert.deepEqual(s.db().prepare('SELECT status, reason FROM scheduled_sends WHERE thread_id = ?').all(thread), [{ status: 'cancelled', reason: 'opt_out' }]);
    const h = s.db().prepare("SELECT company_key, event_type, source FROM interaction_history WHERE event_type = 'opt_out'").all();
    assert.deepEqual(h, [{ company_key: 'd:firma1.example', event_type: 'opt_out', source: 'link' }], 'olay firmanın geçmişine yazılır');
    assert.equal((await c.post('/api/gmail/send', mail(1))).status, 409);
    await anon.post(link.pathname);
    assert.equal((await suppressed()).length, 1, 'ikinci tıklama yeni kayıt açmaz');
  });

  it('posta istemcisinin tek tık isteği (List-Unsubscribe-Post) de aynı adrese gelir', async () => {
    const m = (await s.world('get', 'gmail.messages'))[1];
    const url = header(m, 'List-Unsubscribe').match(/^<([^>]+)>/)[1];
    assert.equal(url, String(linkOf(m)));
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    assert.equal(res.status, 200);
    assert.ok((await suppressed()).includes('kisi2@firma2.example|link'));
  });

  it('oynanmış ya da başka adrese çevrilmiş bağlantı kabul edilmez', async () => {
    const [payload, sig] = link.pathname.replace('/u/', '').split('.');
    const forged = Buffer.from(JSON.stringify({ e: 'kurban@baska.example', p: 'main' })).toString('base64url');
    assert.equal((await anon.post(`/u/${forged}.${sig}`)).status, 400);
    assert.equal((await anon.post(`/u/${payload}.yanlisimza`)).status, 400);
    assert.equal((await anon.get('/u/anlamsiz')).status, 400);
    assert.ok(!(await suppressed()).some((x) => x.startsWith('kurban@')));
  });

  it('temsilcinin birebir cevabına bağlantı eklenmez; takip mailine eklenir', async () => {
    const t3 = (await c.post('/api/gmail/send', mail(3))).data.thread_id;
    await s.world('gmailIncoming', { account: 'gonderen@test.example', threadId: t3, from: 'kisi3@firma3.example', text: 'Merhaba' });
    await s.cron();
    await c.post('/api/gmail/reply', { thread_id: t3, body: 'Cevap.' });
    const t4 = (await c.post('/api/gmail/send', mail(4))).data.thread_id;
    s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ?").run(t4);
    await s.cron();
    const msgs = await s.world('get', 'gmail.messages');
    const answer = msgs.filter((m) => m.threadId === t3).pop();
    const followup = msgs.filter((m) => m.threadId === t4).pop();
    assert.equal(answer.text, 'Cevap.');
    assert.equal(header(answer, 'List-Unsubscribe-Post'), undefined);
    assert.match(followup.text, /^Takip\.[\s\S]*Listeden çık: http/);
    assert.equal(linkOf(followup).pathname, linkOf(msgs.find((m) => m.threadId === t4)).pathname, 'aynı kişiye aynı bağlantı');
  });

  it('test modunda bağlantı asıl alıcıya aittir', async () => {
    const t = await startServer({ auth: true, env: { MAIL_REDIRECT_TO: 'test@kutu.example' } });
    try {
      const tc = await signedIn(t);
      await tc.post('/api/gmail/send', mail(1));
      const [m] = await t.world('get', 'gmail.messages');
      assert.match((await t.client().get(linkOf(m).pathname)).data, /kisi1@firma1\.example/);
      assert.ok(m.text.indexOf('Listeden çık: ') < m.text.indexOf('Test modu:'), 'bağlantı alt bilgide, test notundan önce');
    } finally { await t.stop(); }
  });

  it('APP_BASE_URL tanımlı değilse bağlantı eklenmez (yerelde çalışmayan adres maile girmez)', async () => {
    const t = await startServer({ auth: true, env: { APP_BASE_URL: '' } });
    try {
      // Giriş akışı APP_BASE_URL olmadan localhost:PORT kullanır; oturum yine açılır.
      const tc = await signedIn(t);
      const r = await tc.post('/api/gmail/send', mail(1));
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const [m] = await t.world('get', 'gmail.messages');
      assert.equal(m.text, mail(1).body);
      assert.equal(header(m, 'List-Unsubscribe-Post'), undefined);
    } finally { await t.stop(); }
  });
});

describe('HubSpot\'tan mevcut müşterileri çekme', () => {
  let s, c;
  before(async () => {
    s = await startServer({ env: { HUBSPOT_ACCESS_TOKEN: 'sahte' } });
    c = s.client();
    await c.put('/api/state/company', { value: { ...COMPANY, sender_name: 'Çağrı Öztürk' } });
    const company = (id, name, domain, stage) => ({ id: String(id), properties: { name, domain, lifecyclestage: stage, industry: 'RETAIL', city: 'İzmir' } });
    const many = Array.from({ length: 120 }, (_, i) => company(1000 + i, `Müşteri ${i}`, `musteri${i}.example`, 'customer'));
    await s.world('set', 'hubspot.companies', [company(1, 'Modazen Tekstil', 'modazen.example', 'customer'), company(2, 'Aday Firma', 'aday.example', 'lead'), company(3, 'Domainsiz Müşteri A.Ş.', '', 'customer'), ...many]);
  });
  after(() => s.stop());

  it('yalnızca "müşteri" aşamasındaki firmalar gelir; sayfalar birleştirilir', async () => {
    const r = await c.get('/api/crm/customers');
    assert.equal(r.status, 200);
    assert.equal(r.data.customers.length, 122);
    assert.ok(!r.data.customers.some((x) => x.company_name === 'Aday Firma'));
    assert.deepEqual(r.data.customers[0], { company_name: 'Modazen Tekstil', domain: 'modazen.example', sector: 'RETAIL', city: 'İzmir' });
    const searches = (await s.world('get', 'hubspot.calls')).filter((x) => x.path.endsWith('/companies/search'));
    assert.equal(searches.length, 2, '100\'lük iki sayfa');
  });

  it('arayüzde listeye eklenir, tekrar çekince çoğalmaz, çakışma kontrolü müşteriyi eler', async () => {
    const ui = loadClient({ request: c });
    await ui.store.sync();
    ui.app.init();
    await ui.app.importCrmCustomers();
    assert.equal(ui.store.getExistingCustomers().length, 122);
    await ui.app.importCrmCustomers();
    assert.equal(ui.store.getExistingCustomers().length, 122);
    ui.app._addCampaign('Kampanya', {});
    ui.app.generateSampleLeads();
    ui.app.runDomainCheck();
    const leads = ui.store.getLeads();
    assert.equal(leads.find((l) => l.company_name.startsWith('Modazen')).domain_conflict, true);
    assert.equal(leads.find((l) => l.company_name.startsWith('DigiTrend')).domain_conflict, false);
  });

  it('HubSpot yetki hatası anlaşılır mesajla döner', async () => {
    await s.world('set', 'hubspot.fail', { status: 403 });
    const r = await c.get('/api/crm/customers');
    assert.deepEqual([r.status, r.data.error], [400, 'HubSpot özel uygulamasında gerekli izin (scope) yok.']);
  });
});
