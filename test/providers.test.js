// Lead kaynakları (Apollo, Lusha), e-posta doğrulama (Hunter) ve CRM (HubSpot): sahte API yanıtlarıyla.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers/server');

// Ayın 15'i: ayın 31'inde çalışınca "3 ay önce" bir sonraki aya taşmasın (30 çeken aylar).
const monthsAgo = (n) => { const d = new Date(); d.setDate(15); d.setMonth(d.getMonth() - n); return d.toISOString().slice(0, 10); };
const person = (id, org, title = 'Operasyon Müdürü') => ({ id, first_name: `Ad${id}`, title, organization: { name: org } });
const match = (id, org, over = {}) => ({
  id, first_name: `Ad${id}`, last_name: `Soyad${id}`, title: 'Operasyon Müdürü', email: `ad${id}@${org.primary_domain}`, email_status: 'verified',
  linkedin_url: `https://linkedin.com/in/ad${id}`, city: 'İstanbul', organization: { industry: 'logistics', estimated_num_employees: 150, ...org }, ...over
});

describe('Apollo araması', () => {
  let s, c;
  before(async () => {
    s = await startServer({ env: { APOLLO_API_KEY: 'sahte', LUSHA_API_KEY: 'sahte' } });
    c = s.client();
    await s.world('set', 'apollo.people', [
      person('p1', 'Firma Bir Lojistik'), person('p2', 'Firma Bir Lojistik'), person('p3', 'Mevcut Müşteri A.Ş.'),
      person('p4', 'Lezzet Gıda Sanayi'), person('p5', 'Pipeline Kişisi Ltd.'), person('p6', 'Firma İki'), person('p7', 'Firma Üç'), person('p8', 'Firma Dört')
    ]);
    await s.world('set', 'apollo.matches', {
      p1: match('p1', { name: 'Firma Bir Lojistik', primary_domain: 'firmabir.example' }, { employment_history: [{ current: true, start_date: monthsAgo(3) }] }),
      p6: match('p6', { name: 'Firma İki', primary_domain: 'firmaiki.example', organization_headcount_twelve_month_growth: 0.25 }, { email_status: 'guessed' }),
      p7: match('p7', { name: 'Firma Üç', primary_domain: 'firmauc.example' }, { email: null, email_status: null }),
      p8: match('p8', { name: 'Firma Dört', primary_domain: 'zatenvar.example' })
    });
    await s.world('set', 'lusha.responses', { '/contacts/search-and-enrich': {
      results: [{ clientReferenceId: '0', id: 'L7', emails: [{ email: 'kisisel@gmail.example', type: 'personal', confidence: 'A+' }, { email: 'ad7@firmauc.example', type: 'work', confidence: 'A' }] }],
      billing: { creditsCharged: 2 } } });
  });
  after(() => s.stop());

  const search = (over = {}) => c.post('/api/leads/apollo-search', {
    sector: 'lojistik', location: 'İstanbul', titles: 'Operasyon Müdürü', per_page: 10, employee_min: 50, employee_max: 500, excluded_sectors: 'gıda',
    exclude: { names: ['Mevcut Müşteri'], domains: ['zatenvar.example'], person_ids: ['p5'] }, ...over
  });

  it('firma başına bir kişi alır; mevcut kayıtları ve dışlanan sektörü kredi harcamadan eler', async () => {
    const r = await search();
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.leads.map((l) => l.company_name), ['Firma Bir Lojistik', 'Firma İki', 'Firma Üç']);
    assert.equal(r.data.skipped_existing, 3, 'mevcut müşteri + pipeline\'daki kişi + zaten kayıtlı domain');
    assert.equal(r.data.skipped_by_sector, 1);
    const calls = await s.world('get', 'apollo.calls');
    const enriched = calls.filter((x) => x.path === '/people/bulk_match').flatMap((x) => x.body.details.map((d) => d.id));
    assert.deepEqual(enriched, ['p1', 'p6', 'p7', 'p8'], 'elenenler ve aynı firmanın ikinci kişisi zenginleştirilmez');
    const q = calls[0].body;
    assert.deepEqual(q.organization_locations, ['Istanbul, Turkey']);
    assert.ok(q.person_titles.includes('operations manager') && q.person_titles.includes('Operasyon Müdürü'));
    assert.ok(q.q_organization_keyword_tags.includes('logistics'));
    assert.deepEqual(q.organization_num_employees_ranges, ['50,500']);
    assert.ok(q.not_organization_naics_codes.includes('311'));
  });

  it('e-posta durumu ve kanca yalnızca gelen veriden üretilir', async () => {
    const leads = (await search()).data.leads;
    const [bir, iki, uc] = leads;
    assert.deepEqual([bir.email, bir.email_verified, bir.contact_surname], ['adp1@firmabir.example', 'valid', 'Soyadp1']);
    assert.equal(bir.hook.type, 'new_role');
    assert.equal(bir.hook.facts.months, 3);
    assert.deepEqual([iki.email_verified, iki.hook.type, iki.hook.facts.growth12], ['pending', 'growth', 0.25]);
    assert.match(iki.hook.evidence, /%25/);
    assert.equal(uc.hook, null, 'veri yoksa kanca uydurulmaz');
  });

  it('Apollo e-posta bulamazsa Lusha\'ya sorar ve iş adresini seçer', async () => {
    const r = await search();
    const uc = r.data.leads[2];
    assert.deepEqual([uc.email, uc.email_verified, uc.email_source, uc.source_channel], ['ad7@firmauc.example', 'valid', 'lusha', 'Apollo + Lusha']);
    const call = (await s.world('get', 'lusha.calls')).pop();
    assert.deepEqual(call.body.contacts.map((x) => [x.firstName, x.lastName, x.companyDomain]), [['Adp7', 'Soyadp7', 'firmauc.example']]);
    assert.match(r.data.credits_note, /Lusha yedeği: 1 kişiden 1 e-posta/);
    const off = (await search({ lusha_fallback: false })).data.leads[2];
    assert.equal(off.email, null);
  });

  it('canlı ilerleme satır satır gelir, son satır sonuçtur', async () => {
    const r = await search({ stream: true });
    const lines = r.data.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.type === 'progress' && l.stage === 'enrich'));
    const last = lines[lines.length - 1];
    assert.deepEqual([last.type, last.count], ['result', 3]);
  });

  it('Apollo hatası durum koduyla iletilir', async () => {
    await s.world('set', 'apollo.fail', { status: 401, error: 'Invalid access credentials.' });
    const r = await search();
    assert.deepEqual([r.status, r.data.error], [401, 'Invalid access credentials.']);
    await s.world('set', 'apollo.fail', { status: 500 });
    assert.equal((await search()).status, 502);
    await s.world('set', 'apollo.fail', null);
  });
});

describe('anahtar yokken sağlayıcılar', () => {
  let s, c;
  before(async () => { s = await startServer(); c = s.client(); });
  after(() => s.stop());

  it('hiçbiri dış istek yapmadan reddeder', async () => {
    assert.deepEqual((await c.get('/api/apollo/status')).data, { configured: false, lusha_configured: false, hunter_configured: false, hubspot_configured: false });
    assert.equal((await c.post('/api/leads/apollo-search', {})).data.code, 'APOLLO_NOT_CONFIGURED');
    assert.equal((await c.post('/api/leads/lusha-search', { titles: 'CEO' })).data.code, 'LUSHA_NOT_CONFIGURED');
    assert.equal((await c.post('/api/hunter/enrich', { leads: [{ id: 1, email: 'a@b.example' }] })).data.code, 'HUNTER_NOT_CONFIGURED');
    assert.equal((await c.post('/api/crm/sync', { lead: { email: 'a@b.example' } })).data.code, 'HUBSPOT_NOT_CONFIGURED');
    for (const k of ['apollo', 'lusha', 'hunter', 'hubspot']) assert.equal((await s.world('get', `${k}.calls`)).length, 0);
  });
});

describe('Lusha kişi araması', () => {
  let s, c;
  before(async () => {
    s = await startServer({ env: { LUSHA_API_KEY: 'sahte' } });
    c = s.client();
    const contact = (id, company, has = ['emails']) => ({ id, firstName: `Ad${id}`, lastName: `Soyad${id}`, jobTitle: { title: 'CFO' }, has,
      company: { name: company, domain: `${company.toLowerCase().replace(/\W+/g, '')}.example`, industry: 'Finance' }, location: { city: 'Ankara', country: 'Turkey' } });
    await s.world('set', 'lusha.responses', {
      '/contacts/prospecting': { results: [contact(1, 'Alfa'), contact(2, 'Mevcut'), contact(3, 'Beta', []), contact(4, 'Gama')], billing: { creditsCharged: 1 }, pagination: { total: 40 } },
      '/contacts/enrich': { results: [{ id: 1, emails: [{ email: 'ad1@alfa.example', type: 'work', confidence: 'B' }] }], billing: { creditsCharged: 1 } }
    });
  });
  after(() => s.stop());

  it('ICP\'yi filtreye çevirir, mevcut firmaları atlar, yalnızca e-postası olanları açar', async () => {
    const r = await c.post('/api/leads/lusha-search', { titles: 'Finans Direktörü, CFO', location: 'Ankara, Türkiye', per_page: 2, employee_min: 100, exclude: { names: ['Mevcut'] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.leads.map((l) => [l.company_name, l.email, l.email_verified, l.data_source]), [['Alfa', 'ad1@alfa.example', 'pending', 'lusha'], ['Beta', null, 'pending', 'lusha']]);
    assert.deepEqual([r.data.skipped_existing, r.data.next_page, r.data.total], [1, 1, 40]);
    assert.ok(r.data.leads.every((l) => l.hook === null), 'Lusha leadlerinde kanca uydurulmaz');
    const [prospect, enrich] = await s.world('get', 'lusha.calls');
    assert.deepEqual(prospect.body.filters.companies.include.locations, [{ country: 'Turkey', city: 'Ankara' }]);
    assert.deepEqual(prospect.body.filters.companies.include.sizes, [{ min: 100, max: 1000000 }]);
    assert.deepEqual(enrich.body.ids, ['1']);
    assert.match(r.data.credits_note, /arama 1 \+ e-posta açma 1/);
  });

  it('hedef unvan yoksa arama yapılmaz', async () => {
    assert.equal((await c.post('/api/leads/lusha-search', { titles: ' ' })).status, 400);
  });
});

describe('Hunter', () => {
  let s, c;
  before(async () => {
    s = await startServer({ env: { HUNTER_API_KEY: 'sahte' } });
    c = s.client();
    await s.world('set', 'hunter.finder', { 'Ali Veli@firma.example': { email: 'ali.veli@firma.example', score: 92, verification: { status: 'valid' } } });
    await s.world('set', 'hunter.verifier', { 'var@firma.example': { status: 'accept_all', score: 60 }, 'kotu@firma.example': { status: 'invalid', score: 5 } });
  });
  after(() => s.stop());

  it('eksik e-postayı bulur, var olanı doğrular, bilgisi eksik olanı atlar', async () => {
    const r = await c.post('/api/hunter/enrich', { leads: [
      { id: 1, company_domain: 'firma.example', contact_name: 'Ali', contact_surname: 'Veli' },
      { id: 2, email: 'var@firma.example' }, { id: 3, email: 'kotu@firma.example' },
      { id: 4, company_domain: 'firma.example', contact_name: 'Yok', contact_surname: 'Kişi' }, { id: 5, contact_name: 'Soyadsız' }
    ] });
    assert.deepEqual(r.data.results.map((x) => [x.id, x.action, x.email_verified || null]),
      [[1, 'found', 'valid'], [2, 'verified', 'pending'], [3, 'verified', 'invalid'], [4, 'not_found', null], [5, 'skipped', null]]);
    assert.equal(r.data.results[0].email, 'ali.veli@firma.example');
  });

  it('geçersiz anahtar 400 olarak ve o ana kadarki sonuçlarla döner', async () => {
    await s.world('set', 'hunter.fail', { status: 401 });
    const r = await c.post('/api/hunter/enrich', { leads: [{ id: 1, email: 'var@firma.example' }] });
    assert.deepEqual([r.status, r.data.error, r.data.results], [400, 'Hunter API anahtarı geçersiz.', []]);
  });
});

describe('HubSpot CRM', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { HUBSPOT_ACCESS_TOKEN: 'sahte' } }); c = s.client(); });
  after(() => s.stop());
  const LEAD = { company_name: 'Örnek A.Ş.', company_domain: 'Ornek.example', email: 'Ayse@Ornek.example', contact_name: 'Ayşe', contact_surname: 'Yılmaz', title: 'Müdür' };

  it('firma, kişi, not ve fırsat oluşturur; ikinci aktarımda aynı kayıtları kullanır', async () => {
    const a = await c.post('/api/crm/sync', { lead: LEAD, note: 'Giden e-posta: Konu', create_deal: 'Örnek A.Ş. — Acme' });
    assert.equal(a.status, 200);
    assert.ok(a.data.company_id && a.data.contact_id && a.data.note_id && a.data.deal_id);
    const b = await c.post('/api/crm/sync', { lead: LEAD, note: 'Gelen yanıt' });
    assert.deepEqual([b.data.company_id, b.data.contact_id, b.data.deal_id], [a.data.company_id, a.data.contact_id, null]);
    const hs = await s.world('get', 'hubspot');
    assert.deepEqual([hs.companies.length, hs.contacts.length, hs.notes.length, hs.deals.length], [1, 1, 2, 1]);
    assert.deepEqual([hs.companies[0].properties.domain, hs.contacts[0].properties.email, hs.contacts[0].properties.lastname], ['ornek.example', 'ayse@ornek.example', 'Yılmaz']);
    assert.equal(hs.notes[0].associations.length, 2, 'not hem kişiye hem firmaya bağlanır');
  });

  it('arama yeni firmayı henüz görmüyorsa aynı firma ikinci kez açılmaz', async () => {
    await s.world('set', 'hubspot.searchLag', true);
    const lead = { ...LEAD, company_name: 'Gecikme A.Ş.', company_domain: 'gecikme.example', email: 'a@gecikme.example' };
    const a = await c.post('/api/crm/sync', { lead });
    const b = await c.post('/api/crm/sync', { lead });
    await s.world('set', 'hubspot.searchLag', false);
    assert.equal(a.data.company_id, b.data.company_id);
    const hs = await s.world('get', 'hubspot');
    assert.equal(hs.companies.filter((x) => x.properties.domain === 'gecikme.example').length, 1);
  });

  it('satış hattı özelleştirilmişse fırsat hattın ilk açık aşamasında açılır', async () => {
    const custom = [{ id: 'default', label: 'Özel hat', stages: [['9001', 'Discovery', '0.1'], ['9002', 'Proposal', '0.5'], ['closedwon', 'Closed Won', '1.0'], ['closedlost', 'Closed Lost', '0.0']]
      .map(([id, label, probability], i) => ({ id, label, displayOrder: i, metadata: { isClosed: String(i > 1), probability } })) }];
    const t = await startServer({ env: { HUBSPOT_ACCESS_TOKEN: 'sahte' } });
    try {
      await t.world('set', 'hubspot.pipelines', custom);
      const lead = { ...LEAD, email: 'b@ornek.example' };
      const r = await t.client().post('/api/crm/sync', { lead, create_deal: 'Özel hat fırsatı' });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const r2 = await t.client().post('/api/crm/sync', { lead, create_deal: 'İkinci fırsat' });
      assert.equal(r2.status, 200);
      const hs = await t.world('get', 'hubspot');
      assert.deepEqual(hs.deals.map((d) => d.properties.dealstage), ['9001', '9001']);
      const posts = hs.calls.filter((x) => x.method === 'POST' && x.path === '/crm/v3/objects/deals').length;
      assert.equal(posts, 3, 'yalnızca ilk fırsatta standart aşama denenir, sonra bulunan aşama hatırlanır');
    } finally { await t.stop(); }
  });

  it('elle yazılan aşama hatta yoksa hata olduğu gibi döner, başka aşama seçilmez', async () => {
    const t = await startServer({ env: { HUBSPOT_ACCESS_TOKEN: 'sahte', HUBSPOT_DEAL_STAGE: 'olmayan' } });
    try {
      const r = await t.client().post('/api/crm/sync', { lead: LEAD, create_deal: 'Fırsat' });
      assert.equal(r.status, 502);
      assert.match(r.data.error, /not a valid pipeline stage/);
      assert.equal((await t.world('get', 'hubspot')).deals.length, 0);
    } finally { await t.stop(); }
  });

  it('e-postasız lead aktarılmaz; yetki hatası 400 döner', async () => {
    assert.equal((await c.post('/api/crm/sync', { lead: { ...LEAD, email: '' } })).status, 400);
    await s.world('set', 'hubspot.fail', { status: 403 });
    const r = await c.post('/api/crm/sync', { lead: LEAD });
    assert.deepEqual([r.status, r.data.error], [400, 'HubSpot özel uygulamasında gerekli izin (scope) yok.']);
  });
});

describe('Apollo dışı leadler için sinyal ve kanca', () => {
  let s, c;
  const person = (over) => ({ id: 'ap1', first_name: 'Ali', last_name: 'Veli', title: 'Operasyon Müdürü', email: 'ali@firma.example',
    organization: { name: 'Firma', primary_domain: 'firma.example', industry: 'logistics', estimated_num_employees: 80 }, ...over });
  before(async () => {
    s = await startServer({ env: { APOLLO_API_KEY: 'sahte' } });
    c = s.client();
    await s.world('set', 'apollo.matches', {
      'ali@firma.example': person({ employment_history: [{ current: true, start_date: monthsAgo(2) }] }),
      'Çağrı Öztürk': person({ id: 'ap2', first_name: 'Cagri', last_name: 'Ozturk', email: null,
        organization: { name: 'Büyüyen A.Ş.', primary_domain: 'buyuyen.example', organization_headcount_twelve_month_growth: 0.4, estimated_num_employees: 300 } }),
      'yanlis@firma.example': person({ id: 'ap3', first_name: 'Başka', last_name: 'Biri', email: 'baska.biri@firma.example' }),
      'https://www.linkedin.com/in/tasinan/': person({ id: 'ap4', first_name: 'Taşınan', last_name: 'Kişi', email: null, linkedin_url: 'http://linkedin.com/in/tasinan',
        organization: { name: 'Yeni İşyeri', primary_domain: 'yeniisyeri.example' }, employment_history: [{ current: true, start_date: monthsAgo(1) }] })
    });
  });
  after(() => s.stop());

  it('kişi doğrulanırsa kanca üretilir; doğrulanamayan ya da işyeri değişmiş kayıttan üretilmez', async () => {
    const r = await c.post('/api/leads/enrich-signals', { leads: [
      { id: 1, email: 'Ali@Firma.example', company_name: 'Firma', company_domain: 'firma.example' },
      { id: 2, contact_name: 'Çağrı', contact_surname: 'Öztürk', company_name: 'Büyüyen A.Ş.', company_domain: 'https://www.buyuyen.example/tr' },
      { id: 3, email: 'yanlis@firma.example', contact_name: 'Doğru', contact_surname: 'Kişi', company_name: 'Firma' },
      { id: 4, linkedin_url: 'https://www.linkedin.com/in/tasinan/', company_name: 'Eski İşyeri', company_domain: 'eskiisyeri.example' },
      { id: 5, company_name: 'Kimliksiz' },
      { id: 6, email: 'yok@firma.example' }
    ] });
    assert.equal(r.status, 200);
    const [ali, cagri, yanlis, tasinan, kimliksiz, yok] = r.data.results.sort((a, b) => a.id - b.id);
    assert.deepEqual([ali.matched, ali.hook.type, ali.hook.facts.months, ali.apollo_person_id, ali.employee_count], [true, 'new_role', 2, 'ap1', 80]);
    assert.deepEqual([cagri.matched, cagri.hook.type, cagri.signals.headcount_growth_12m], [true, 'growth', 0.4], 'Türkçe karakter farkı eşleşmeyi bozmaz');
    assert.match(cagri.hook.text, /^Son 12 ayda Büyüyen A\.Ş\./);
    assert.equal(yanlis.matched, false, 'Apollo başka birini döndürdüyse kullanılmaz');
    assert.deepEqual([tasinan.matched, tasinan.company_mismatch, tasinan.hook, tasinan.signals], [true, 'Yeni İşyeri', null, null]);
    assert.deepEqual([kimliksiz.matched, Boolean(kimliksiz.reason)], [false, true]);
    assert.equal(yok.matched, false);
    const asked = (await s.world('get', 'apollo.calls')).flatMap((x) => x.body.details);
    assert.equal(asked.length, 5, 'kimliği olmayan lead Apollo\'ya sorulmaz');
    assert.deepEqual(asked[1], { first_name: 'Çağrı', last_name: 'Öztürk', domain: 'buyuyen.example' });
  });

  it('en fazla 25 lead sorulur; Apollo hatası o ana kadarki sonuçlarla döner', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, email: `k${i}@firma.example` }));
    const before = (await s.world('get', 'apollo.calls')).length;
    const r = await c.post('/api/leads/enrich-signals', { leads: many });
    assert.equal(r.data.results.length, 25);
    assert.equal((await s.world('get', 'apollo.calls')).length - before, 3, '10\'arlı üç istek');
    await s.world('set', 'apollo.fail', { status: 422, error: 'Insufficient credits' });
    const bad = await c.post('/api/leads/enrich-signals', { leads: many.slice(0, 2) });
    assert.deepEqual([bad.status, bad.data.error], [422, 'Insufficient credits']);
  });
});
