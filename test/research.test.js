// Lead kaynağını genişletme: Claude'un web aramasıyla firma araştırması, Hunter ile firmadan kişiye geçiş,
// başlıkları tanınmayan CSV'nin Claude ile eşleştirilmesi.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
// Arayüz betiği ayrı bir bağlamda çalışır; döndürdüğü diziler düz veriye çevrilerek karşılaştırılır.
const plain = (v) => JSON.parse(JSON.stringify(v));
const PROFILE = { ...COMPANY, sender_name: 'Çağrı Öztürk', description: 'Depo ve sevkiyat süreçlerini tek ekrana taşıyoruz' };
const ICP = { sector: 'lojistik', location: 'İstanbul', target_titles: 'Operasyon Müdürü', employee_min: 50, employee_max: 500, excluded_sectors: 'gıda' };
const found = (over) => ({ name: '', domain: '', sector: 'Lojistik', city: 'İstanbul', employee_estimate: '', why_fit: 'Depo operasyonu büyük.', signal: '', source_url: '', ...over });
const RESEARCH = {
  pauseFirst: false,
  results: [{ url: 'https://dernek.example/uyeler', title: 'Üyeler' }, { url: 'https://www.alfa.example/hakkimizda', title: 'Alfa' }],
  text: 'Araştırma sonucu: Alfa Lojistik A.Ş. (alfa.example), Beta Depo (beta.example) …',
  companies: [
    found({ name: 'Alfa Lojistik A.Ş.', domain: 'https://www.Alfa.example/tr', employee_estimate: '250', signal: 'Bu yıl Gebze\'de ikinci deposunu açtı.', source_url: 'https://www.alfa.example/hakkimizda/' }),
    found({ name: 'Beta Depo', domain: 'beta.example', source_url: 'https://uydurma.example/haber' }),
    found({ name: 'Mevcut Müşteri Lojistik A.Ş.', domain: 'mevcut.example', source_url: 'https://dernek.example/uyeler' }),
    found({ name: 'Pipeline Firması', domain: 'zatenvar.example', source_url: 'https://dernek.example/uyeler' }),
    found({ name: 'Alfa Lojistik', domain: 'alfa.example' }),
    found({ name: 'Alan Adsız Nakliyat', domain: 'bilinmiyor', source_url: 'javascript:alert(1)' }),
    found({ name: '', domain: 'isimsiz.example' })
  ]
};

describe('Claude ile firma araştırması (sunucu)', () => {
  let s, c;
  before(async () => {
    s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar', DAILY_RESEARCH_LIMIT: '3' } });
    c = s.client();
    await c.put('/api/state/company', { value: PROFILE });
    await s.world('set', 'ai.research', RESEARCH);
  });
  after(() => s.stop());
  const research = (over = {}) => c.post('/api/leads/research', { icp: ICP, count: 8, exclude: { names: ['Mevcut Müşteri Lojistik'], domains: ['https://zatenvar.example/'] }, ...over });

  it('bulunan firmalar temizlenir: bilinenler, tekrarlar ve adsızlar elenir; kaynak doğrulanır', async () => {
    const r = await research();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.companies.map((x) => [x.name, x.domain, x.source_verified]), [
      ['Alfa Lojistik A.Ş.', 'alfa.example', true],   // kaynak arama sonuçlarında var (sondaki / farkı önemsiz)
      ['Beta Depo', 'beta.example', false],            // kaynak aramada hiç görülmedi: uydurulmuş olabilir
      ['Alan Adsız Nakliyat', '', false]               // alan adı geçersiz, bağlantı http değil
    ]);
    assert.deepEqual([r.data.skipped, r.data.searches], [3, 2]);
    assert.equal(r.data.companies[2].source_url, '', 'http olmayan adres atılır');
    assert.equal(r.data.companies[0].signal, 'Bu yıl Gebze\'de ikinci deposunu açtı.');
  });

  it('Claude\'a web arama aracı, ICP ve bilinen firmalar gider; kişisel veri toplamaması söylenir', async () => {
    const calls = await s.world('get', 'ai.calls');
    const [search, extract] = calls;
    assert.deepEqual([search.kind, extract.kind], ['research', 'research_extract']);
    assert.deepEqual(search.tools, [{ type: 'web_search_20260209', name: 'web_search', max_uses: 6 }]);
    assert.match(search.system, /Kişi adı, kişisel e-posta, telefon gibi kişisel veri arama ve yazma/);
    assert.match(search.system, /Depo ve sevkiyat süreçlerini/);
    assert.match(search.user, /Sektör: lojistik[\s\S]*Çalışan sayısı: 50–500[\s\S]*yaklaşık 8 şirket[\s\S]*Zaten bilinenler \(önerme\): Mevcut Müşteri Lojistik/);
    assert.equal(extract.user, RESEARCH.text, 'listeye çevirme adımı yalnızca araştırma metnini görür');
    assert.equal(extract.tools, null);
  });

  it('uzun arama "pause_turn" ile yarım kalırsa kaldığı yerden sürdürülür', async () => {
    await s.world('set', 'ai.research', { ...RESEARCH, pauseFirst: true });
    const before = (await s.world('get', 'ai.calls')).length;
    const r = await research();
    assert.equal(r.data.companies.length, 3);
    const calls = (await s.world('get', 'ai.calls')).slice(before);
    assert.deepEqual(calls.map((x) => [x.kind, x.turns]), [['research', 1], ['research', 2], ['research_extract', 1]]);
    assert.equal(r.data.searches, 2);
    assert.equal(r.data.companies[0].source_verified, true, 'ilk turda görülen kaynak da sayılır');
    await s.world('set', 'ai.research', RESEARCH);
  });

  it('günlük araştırma sınırı ve eksik ICP', async () => {
    assert.equal((await research({ icp: { location: 'İstanbul' } })).status, 400);
    assert.equal((await research()).status, 200);
    const over = await research();
    assert.deepEqual([over.status, over.data.code], [429, 'AI_DAILY_LIMIT']);
    assert.equal(s.db().prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'research'").get().n, 3);
  });

  it('Claude kapalıyken araştırma yapılmaz', async () => {
    const off = await startServer();
    try { assert.equal((await off.client().post('/api/leads/research', { icp: ICP })).data.code, 'AI_NOT_CONFIGURED'); } finally { await off.stop(); }
  });
});

describe('firmadan kişiye: Hunter alan adı araması', () => {
  let s, c;
  const person = (email, position, status, first = 'Ad', last = 'Soyad') => ({ value: email, first_name: first, last_name: last, position, verification: { status }, linkedin: null });
  before(async () => {
    s = await startServer({ env: { HUNTER_API_KEY: 'sahte' } });
    c = s.client();
    await s.world('set', 'hunter.domains', {
      'alfa.example': { emails: [
        person('stajyer@alfa.example', 'Intern', 'valid'),
        person('elif.kaya@alfa.example', 'Operations Manager', 'accept_all', 'Elif', 'Kaya'),
        person('gecersiz@alfa.example', 'Operations Manager', 'invalid'),
        person('cikan@alfa.example', 'Operasyon Müdürü', 'valid')
      ] },
      'beta.example': { emails: [person('satis@beta.example', 'Sales Intern', 'valid', 'Can', 'Demir')] },
      'bos.example': { emails: [] },
      'gama.example': { emails: [person('muhasebe@gama.example', 'Accounting Manager', 'valid'), person('satinalma@gama.example', 'Buying and Production Planning Manager', 'valid')] },
      'delta.example': { emails: [person('depo@delta.example', 'Warehouse Supervisor', 'accept_all')] }
    });
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:alfa.example', contact_email: 'cikan@alfa.example', event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: 'opt:1' }] });
  });
  after(() => s.stop());

  it('hedef unvana en uygun, geçerli ve ret listesinde olmayan kişi seçilir', async () => {
    const r = await c.post('/api/leads/find-contacts', { titles: 'Operasyon Müdürü', leads: [
      { id: 1, company_domain: 'https://www.alfa.example/' }, { id: 2, company_domain: 'beta.example' }, { id: 3, company_domain: 'bos.example' }, { id: 4, company_domain: '' }
    ] });
    const [alfa, beta, bos, yok] = r.data.results;
    assert.deepEqual([alfa.found, alfa.title_match, alfa.contact.email, alfa.contact.contact_name, alfa.contact.title, alfa.contact.email_verified],
      [true, true, 'elif.kaya@alfa.example', 'Elif', 'Operations Manager', 'pending'], 'Türkçe hedef unvan İngilizce karşılığıyla eşleşir; ret listesindeki ve geçersiz adres elenir');
    assert.deepEqual([beta.found, beta.title_match, beta.contact.email], [true, false, 'satis@beta.example'], 'uygun unvan yoksa bulunan kişi işaretlenerek döner');
    assert.deepEqual([bos.found, yok.found], [false, false]);
    const asked = (await s.world('get', 'hunter.calls')).map((x) => `${x.query.domain}${x.query.department ? `:${x.query.department}` : ''}`);
    assert.deepEqual(asked, ['alfa.example', 'beta.example', 'beta.example:operations', 'bos.example'],
      'alan adı olmayan lead için kredi harcanmaz; unvanı tutan çıkmayan alan adı bölümle bir kez daha aranır, boş dönen aranmaz');
  });

  // Gerçek denemede görüldü: "Accounting Manager" yalnızca "Manager" kelimesi ve doğrulanmış adresi yüzünden uyumlu sayılıyordu.
  it('unvan uyumu alan kelimesine bakar: yalnızca "müdür/manager" ortaklığı ya da doğrulanmış adres uyum saymaz', async () => {
    const r = await c.post('/api/leads/find-contacts', { titles: 'Operasyon Müdürü, Lojistik Müdürü, Depo Müdürü', leads: [
      { id: 1, company_domain: 'gama.example' }, { id: 2, company_domain: 'delta.example' }, { id: 3, company_domain: 'alfa.example' }] });
    const [gama, delta, alfa] = r.data.results;
    assert.deepEqual([gama.found, gama.title_match], [true, false], 'başka alandaki müdür uyumlu sayılmaz');
    assert.deepEqual([delta.found, delta.title_match], [true, true], 'aynı alandaki (depo) kişi, seviyesi farklı olsa da uyumludur');
    assert.equal(alfa.title_match, true);
  });

  // Gerçek denemede görüldü (üniversiteler): süzgeçsiz ilk on kişi başka bölümlerdendi, bilgi işlem yöneticisi listede yoktu.
  it('ilk aramada hedef unvan yoksa aynı alan adı unvanın bölümüyle bir kez daha aranır', async () => {
    const other = Array.from({ length: 10 }, (_, i) => ({ ...person(`kisi${i}@buyuk.example`, 'Library Director', 'valid'), department: 'management' }));
    await s.world('set', 'hunter.domains', {
      'buyuk.example': { emails: [...other, { ...person('bt@buyuk.example', 'IT Director', 'valid', 'Ada', 'Tan'), department: 'it' }] },
      'kucuk.example': { emails: [{ ...person('genel@kucuk.example', 'Library Director', 'valid'), department: 'management' }] },
      'alfa.example': { emails: [{ ...person('bt@alfa.example', 'IT Director', 'valid'), department: 'it' }] }
    });
    await s.world('set', 'hunter.calls', []);
    const r = await c.post('/api/leads/find-contacts', { titles: 'Bilgi İşlem Müdürü, IT Director', leads: [
      { id: 1, company_domain: 'buyuk.example' }, { id: 2, company_domain: 'kucuk.example' }, { id: 3, company_domain: 'alfa.example' }] });
    const [buyuk, kucuk, alfa] = r.data.results;
    assert.deepEqual([buyuk.title_match, buyuk.contact.email], [true, 'bt@buyuk.example'], 'bölüm süzgeciyle doğru kişi bulunur');
    assert.deepEqual([kucuk.found, kucuk.title_match], [true, false], 'bölümde kimse yoksa ilk aramanın kişisi işaretlenerek kalır');
    assert.equal(alfa.title_match, true);
    const calls = (await s.world('get', 'hunter.calls')).map((x) => `${x.query.domain}:${x.query.department || '-'}`);
    assert.deepEqual(calls, ['buyuk.example:-', 'buyuk.example:it', 'kucuk.example:-', 'kucuk.example:it', 'alfa.example:-'], 'ilk aramada bulunduysa ikinci istek atılmaz');
    const mixed = await c.post('/api/leads/find-contacts', { titles: 'Bilgi İşlem Müdürü, Finans Müdürü', leads: [{ id: 1, company_domain: 'kucuk.example' }] });
    assert.equal(mixed.data.results[0].title_match, false);
    assert.equal((await s.world('get', 'hunter.calls')).length, 6, 'unvanlar tek bölümü göstermiyorsa süzgeçli arama yapılmaz');
  });

  it('anahtar geçersizse o ana kadarki sonuçlarla durur', async () => {
    await s.world('set', 'hunter.fail', { status: 401 });
    const r = await c.post('/api/leads/find-contacts', { leads: [{ id: 1, company_domain: 'alfa.example' }] });
    assert.deepEqual([r.status, r.data.results], [400, []]);
  });
});

describe('uçtan uca: araştır → ekle → kişi bul → kanca → mail', () => {
  let s, c, ui, app, answer;
  const leads = () => ui.store.getLeads();
  before(async () => {
    s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar', HUNTER_API_KEY: 'sahte' } });
    c = s.client();
    await c.put('/api/state/company', { value: PROFILE });
    await s.world('set', 'ai.research', RESEARCH);
    await s.world('set', 'hunter.domains', { 'alfa.example': { emails: [{ value: 'elif.kaya@alfa.example', first_name: 'Elif', last_name: 'Kaya', position: 'Operasyon Müdürü', verification: { status: 'valid' } }] } });
    ui = loadClient({ request: c, prompt: () => answer });
    await ui.store.sync();
    ui.app.init();
    await ui.app.checkAiStatus();
    await ui.app.checkApolloStatus();
    app = ui.app;
    app._addCampaign('Araştırma kampanyası', ICP);
  });
  after(() => s.stop());

  it('sonuçlar pencerede gösterilir; yalnızca kaynağı doğrulanmış firmalar önceden seçili gelir', async () => {
    await app.researchCompanies();
    assert.deepEqual(plain(app._research.map((x) => x.name)), ['Alfa Lojistik A.Ş.', 'Beta Depo', 'Mevcut Müşteri Lojistik A.Ş.', 'Pipeline Firması', 'Alan Adsız Nakliyat']);
    assert.deepEqual([...app._researchPicked], [0, 2, 3], 'doğrulanmamış kaynak ve alan adsız firma seçili gelmez');
    const html = ui.element('research-modal-body').innerHTML;
    assert.ok(html.includes('✓ aramada görüldü') && html.includes('⚠ kaynak doğrulanamadı'));
    assert.ok(html.includes('href="https://www.alfa.example/hakkimizda/"') && !html.includes('javascript:'));
  });

  it('seçilen firmalar kişisiz lead olarak eklenir; Hunter karar vericiyi bulur', async () => {
    app._researchPicked = new Set([0, 1]);
    app.addResearchLeads();
    assert.deepEqual(plain(leads().map((l) => [l.company_name, l.company_domain, l.email, l.data_source, l.employee_count])),
      [['Alfa Lojistik A.Ş.', 'alfa.example', null, 'research', 250], ['Beta Depo', 'beta.example', null, 'research', null]]);
    await app.findContacts();
    const [alfa, beta] = leads();
    assert.deepEqual([alfa.contact_name, alfa.contact_surname, alfa.title, alfa.email, alfa.email_verified, alfa.email_source], ['Elif', 'Kaya', 'Operasyon Müdürü', 'elif.kaya@alfa.example', 'valid', 'hunter']);
    assert.deepEqual([beta.email, beta.contact_checked, Boolean(beta.contact_note)], [null, true, true]);
    const calls = (await s.world('get', 'hunter.calls')).length;
    await app.findContacts();
    assert.equal((await s.world('get', 'hunter.calls')).length, calls, 'aranmış firmalar tekrar aranmaz');
  });

  it('araştırmadaki gelişme, kullanıcı onaylayınca kaynağıyla birlikte kanca olur ve maile girer', async () => {
    const alfa = leads()[0];
    app.openLeadModal(alfa.id);
    const modal = ui.element('lead-modal-body').innerHTML;
    assert.ok(modal.includes('Web araştırması') && modal.includes('Bu gelişmeyi kanca yap') && modal.includes('kaynak aramada görüldü'));
    answer = null;
    app.useResearchSignal(alfa.id);
    assert.equal(leads()[0].hook, null, 'onaylanmadan kanca olmaz');
    answer = 'Bu yıl Gebze\'de ikinci deponuzu açtığınızı okudum.';
    app.useResearchSignal(alfa.id);
    const hook = leads()[0].hook;
    assert.deepEqual([hook.type, hook.text, hook.evidence, hook.source], ['custom', answer, 'https://www.alfa.example/hakkimizda/', 'Web araştırması (sizin onayınızla)']);
    app.runDomainCheck();
    await app.generateEmails();
    const call = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'email').pop();
    assert.match(call.user, /Kanca \(satış ekibinin bu alıcı hakkındaki kendi notu[^)]*\): Bu yıl Gebze'de ikinci deponuzu açtığınızı okudum\./);
    assert.equal(leads()[0].status, 'email_ready');
    assert.equal(leads()[1].ai_email_content, null, 'kişisi bulunamayan firmaya mail üretilmez');
  });
});

describe('başlıkları tanınmayan CSV', () => {
  let s, c;
  before(async () => {
    s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    c = s.client();
    await c.put('/api/state/company', { value: PROFILE });
    await s.world('set', 'ai.csvMapping', { company: 0, domain: -1, first_name: -1, last_name: -1, full_name: 1, title: 3, email: 2, sector: -1, city: -1, linkedin: 9, phone: -1, hook: -1 });
  });
  after(() => s.stop());

  it('sütunları Claude eşleştirir; örnek satırlar maskelenir, kişisel veri gitmez', async () => {
    const ui = loadClient({ request: c });
    await ui.store.sync();
    ui.app.init();
    await ui.app.checkAiStatus();
    ui.app._addCampaign('CSV', {});
    ui.app.importLeadsCsv({ value: '', files: [{ text: 'Organizasyon;Yetkili;Kurumsal Posta;Görev\nAlfa Lojistik A.Ş.;Ayşe Yılmaz;ayse.yilmaz@alfa.example;Operasyon Müdürü\nBeta Depo;Mehmet Öz;mehmet@beta.example;Genel Müdür' }] });
    await settle(300);
    assert.deepEqual(plain(ui.store.getLeads().map((l) => [l.company_name, l.contact_name, l.contact_surname, l.email, l.title])),
      [['Alfa Lojistik A.Ş.', 'Ayşe', 'Yılmaz', 'ayse.yilmaz@alfa.example', 'Operasyon Müdürü'], ['Beta Depo', 'Mehmet', 'Öz', 'mehmet@beta.example', 'Genel Müdür']]);
    const call = (await s.world('get', 'ai.calls')).find((x) => x.kind === 'csv');
    assert.match(call.user, /Başlıklar: \[0\] Organizasyon \| \[1\] Yetkili \| \[2\] Kurumsal Posta \| \[3\] Görev/);
    assert.match(call.user, /Örnek 1: \[0\] aaaa aaaaaaaa a\.a\. \| \[1\] aaaa aaaaaa \| \[2\] aaaa\.aaaaaa@aaaa\.aaaaaaa/);
    assert.ok(!/Ayşe|Yılmaz|ayse|alfa|Mehmet/i.test(call.user), 'adlar, adresler ve firma adları maskeli');
    assert.ok(ui.toasts.some((t) => /firma → "Organizasyon", e-posta → "Kurumsal Posta"/.test(t.msg)), 'kullanıcıya hangi sütunun ne sayıldığı söylenir');
  });

  it('sunucu, tarayıcı maskelemese de örnekleri maskeler ve geçersiz sütun numarasını kabul etmez', async () => {
    const r = await c.post('/api/leads/map-columns', { headers: ['A', 'B', 'C', 'D'], samples: [['Gizli Firma', 'Gizli Kişi', 'gizli@firma.example', '0532 111 22 33']] });
    assert.equal(r.status, 200);
    assert.equal(r.data.mapping.linkedin, -1, 'olmayan sütun numarası (9) -1 yapılır');
    assert.deepEqual([r.data.mapping.company, r.data.mapping.email], [0, 2]);
    const call = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'csv').pop();
    assert.ok(!/Gizli|gizli|0532/.test(call.user));
    assert.match(call.user, /9999 999 99 99/);
    assert.equal((await c.post('/api/leads/map-columns', { headers: ['tek'] })).status, 400);
  });

  it('Claude kapalıyken eski açıklayıcı hata gösterilir', async () => {
    const off = await startServer();
    try {
      const oc = off.client();
      await oc.put('/api/state/company', { value: PROFILE });
      const ui = loadClient({ request: oc });
      await ui.store.sync();
      ui.app.init();
      await ui.app.checkAiStatus();
      ui.app._addCampaign('CSV', {});
      ui.app.importLeadsCsv({ value: '', files: [{ text: 'Organizasyon;Yetkili\nAlfa;Ayşe' }] });
      await settle();
      assert.ok(ui.toasts.some((t) => /en az "firma" ve "e-posta"/.test(t.msg)));
      assert.equal(ui.store.getLeads().length, 0);
    } finally { await off.stop(); }
  });
});
