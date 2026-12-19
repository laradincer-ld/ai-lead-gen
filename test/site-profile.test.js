// Şirket Profili'ni web sitesinden öneriyle doldurma: Claude yalnızca verilen alan adında arar, sonuç öneridir;
// hiçbir şey kendiliğinden kaydedilmez ve "kanıtlanmış bilgi" adayları önceden seçili gelmez.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const plain = (v) => JSON.parse(JSON.stringify(v));
const SITE = {
  results: [{ url: 'https://www.acme.example/hakkimizda', title: 'Hakkımızda' }, { url: 'https://acme.example/referanslar/', title: 'Referanslar' }, { url: 'https://haber.example/acme', title: 'Haber' }],
  text: 'İnceleme: Acme Yazılım, KOBİ\'lere stok yönetimi yazılımı sunuyor …',
  profile: {
    name: '  Acme   Yazılım A.Ş. ', sector: 'Yazılım', offering: 'KOBİ\'lere bulut tabanlı stok ve sipariş yönetimi yazılımı',
    description: 'Üretim ve dağıtım firmalarının Excel ile yürüttüğü stok takibini tek ekrana taşır.',
    value_props: ['Kurulum bir haftada tamamlanır', 'Muhasebe programlarıyla entegre', '', 'a', 'b', 'c', 'd', 'e'],
    proof_points: [
      { text: '2015\'ten beri 400+ müşteri', source_url: 'https://acme.example/referanslar' },
      { text: 'Sektörün lideri', source_url: 'https://acme.example/uydurma-sayfa' },
      { text: 'Yılın girişimi ödülü', source_url: 'https://haber.example/acme' },
      { text: 'ISO 27001 sertifikalı', source_url: 'javascript:alert(1)' },
      { text: '', source_url: 'https://acme.example/referanslar' },
      { text: 'SEKTÖRÜN LİDERİ', source_url: 'https://acme.example/referanslar' },   // aynı bilgi, bu kez doğrulanmış kaynakla
      { text: '2015\'ten beri 400+ müşteri', source_url: 'https://www.acme.example/hakkimizda' }
    ]
  }
};

describe('web sitesinden Şirket Profili önerisi (sunucu)', () => {
  let s, c;
  before(async () => {
    s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar', DAILY_RESEARCH_LIMIT: '2' } });
    c = s.client();
    await s.world('set', 'ai.site', SITE);
  });
  after(() => s.stop());

  it('öneri temizlenir; kanıt adayının kaynağı şirketin kendi sitesinde ve aramada görülmüşse doğrulanmış sayılır', async () => {
    const r = await c.post('/api/company/from-website', { url: 'https://www.Acme.example/tr/anasayfa?x=1' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.domain, 'acme.example');
    assert.deepEqual(r.data.suggestion, { name: 'Acme Yazılım A.Ş.', sector: 'Yazılım', offering: SITE.profile.offering, description: SITE.profile.description,
      value_props: ['Kurulum bir haftada tamamlanır', 'Muhasebe programlarıyla entegre', 'a', 'b', 'c', 'd'] });
    assert.deepEqual(r.data.proof_candidates.map((p) => [p.text, p.source_url, p.source_verified]), [
      ['2015\'ten beri 400+ müşteri', 'https://acme.example/referanslar', true],
      ['SEKTÖRÜN LİDERİ', 'https://acme.example/referanslar', true],      // ilk kaynağı aramada görülmedi; aynı bilginin doğrulanmış kaynağı tercih edilir
      ['Yılın girişimi ödülü', 'https://haber.example/acme', false],      // görüldü ama şirketin sitesi değil
      ['ISO 27001 sertifikalı', '', false]                                 // http olmayan adres atılır
    ]);
    assert.equal(r.data.searches, 2);
  });

  it('hiçbir şey kaydedilmez: profil kullanıcının onayına kalır', async () => {
    assert.equal((await c.get('/api/state')).data.company, undefined);
  });

  it('arama yalnızca verilen alan adıyla sınırlanır; kişisel veri toplamaması söylenir', async () => {
    const [search, extract] = await s.world('get', 'ai.calls');
    assert.deepEqual([search.kind, extract.kind], ['site', 'site_extract']);
    assert.deepEqual(search.tools, [{ type: 'web_search_20260209', name: 'web_search', max_uses: 4, allowed_domains: ['acme.example'] }]);
    assert.match(search.system, /Kişi adı, kişisel e-posta, telefon gibi kişisel veri arama ve yazma/);
    assert.match(search.system, /yalnızca sitede açıkça yazan/i);
    assert.match(search.system, /Kendi yorumunu, parantez içi notu[\s\S]*emin olamadığın bilgiyi/);
    assert.match(search.user, /acme\.example/);
    assert.equal(extract.user, SITE.text);
    assert.equal(extract.tools, null);
  });

  it('geçersiz adres reddedilir; günlük araştırma sınırına dahildir', async () => {
    for (const url of ['', 'localhost', 'http://127.0.0.1/', 'acme', 'javascript:alert(1)']) {
      assert.equal((await c.post('/api/company/from-website', { url })).status, 400, url);
    }
    assert.equal((await c.post('/api/company/from-website', { url: 'acme.example' })).status, 200);
    const r = await c.post('/api/company/from-website', { url: 'acme.example' });
    assert.deepEqual([r.status, r.data.code], [429, 'AI_DAILY_LIMIT']);
  });
});

describe('web sitesinden Şirket Profili önerisi (Claude kapalı)', () => {
  it('anahtar yokken çalışmaz', async () => {
    const s = await startServer();
    const r = await s.client().post('/api/company/from-website', { url: 'acme.example' });
    assert.deepEqual([r.status, r.data.code], [400, 'AI_NOT_CONFIGURED']);
    await s.stop();
  });
});

describe('web sitesinden Şirket Profili önerisi (arayüz)', () => {
  let s, c, ui, app;
  before(async () => {
    s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    c = s.client();
    await s.world('set', 'ai.site', SITE);
    ui = loadClient({ request: c });
    await ui.store.sync();
    ui.app.init();
    app = ui.app;
    ui.element('co-website').value = 'acme.example';
    ui.element('co-name').value = 'Benim yazdığım ad';
  });
  after(() => s.stop());

  it('boş alanların önerisi seçili gelir; dolu alan ve kanıt adayları seçili gelmez', async () => {
    await app.fillFromWebsite();
    assert.deepEqual(plain([...app._sitePicked].sort()), ['description', 'offering', 'value_props']);
    const html = ui.element('site-suggest').innerHTML;
    assert.ok(html.includes('✓ sitede görüldü') && html.includes('⚠ kaynak doğrulanamadı'));
    assert.ok(html.includes('href="https://acme.example/referanslar"') && !html.includes('javascript:'));
  });

  it('seçilenler forma yazılır, kanıt mevcut satırların altına eklenir; kaydetmeden profil değişmez', async () => {
    ui.element('co-proof_points').value = 'ISO 9001 sertifikalı';
    app.toggleSitePick('proof:0', true);
    app.applySiteSuggestion();
    assert.equal(ui.element('co-name').value, 'Benim yazdığım ad', 'seçilmeyen alanın üzerine yazılmaz');
    assert.equal(ui.element('co-offering').value, SITE.profile.offering);
    assert.equal(ui.element('co-value_props').value, 'Kurulum bir haftada tamamlanır\nMuhasebe programlarıyla entegre\na\nb\nc\nd');
    assert.equal(ui.element('co-proof_points').value, 'ISO 9001 sertifikalı\n2015\'ten beri 400+ müşteri');
    assert.equal(ui.element('site-suggest').innerHTML, '');
    assert.equal((await c.get('/api/state')).data.company, undefined);
  });
});
