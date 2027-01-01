// Dar ekran (telefon) görünümü ve paylaşılan bağlantının önizlemesi. Test paketinde tarayıcı yok; burada yalnızca
// geriye dönüşü kolayca fark edilecek şeyler sınanır: sayfa başlığı ve önizleme etiketleri, favicon, dar ekranda
// dil düğmelerinin ve kayıt durumunun (demo notu) gizlenmemesi, tabloların kayan bir kabın içinde durması.
// Görünümün kendisi (taşma yok, tur sığıyor) tarayıcıda 375 piksel genişlikte elle ölçülür.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('./helpers/server');

const PUBLIC = path.join(__dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
const headOf = (html) => html.slice(0, html.indexOf('</head>'));
const meta = (head, attr, key) => (head.match(new RegExp(`<meta ${attr}="${key}" content="([^"]*)"`)) || [])[1];

describe('sayfa başlığı ve bağlantı önizlemesi', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { DEMO_MODE: '1', UI_LANG: 'en' } }); c = s.client(); });
  after(() => s.stop());

  it('başlıkta "POC" yok; açıklama ve önizleme etiketleri var, dış adres ya da özel ad taşımıyor', async () => {
    const served = (await c.get('/')).data;
    for (const html of [read('index.html'), served]) {
      const head = headOf(html);
      assert.match(head, /<title>AI Lead Gen<\/title>/);
      assert.doesNotMatch(head, /POC/i);
      const desc = meta(head, 'name', 'description');
      assert.ok(desc && desc.length >= 50 && desc.length <= 200, desc);
      assert.equal(meta(head, 'property', 'og:title'), 'AI Lead Gen');
      assert.equal(meta(head, 'property', 'og:description'), desc);
      assert.equal(meta(head, 'property', 'og:type'), 'website');
      assert.match(meta(head, 'name', 'theme-color') || '', /^#[0-9a-f]{6}$/i);
      // Önizleme metni İngilizcedir ve demodaki örnek şirketin adını bile taşımaz; etiketler dışarıya bağlanmaz.
      assert.doesNotMatch(desc, /[çğıöşüÇĞİÖŞÜ]|Lojiq/);
      for (const tag of head.match(/<meta [^>]*>/g)) assert.doesNotMatch(tag, /https?:|\/\//, tag);
      assert.doesNotMatch(head, /og:image|twitter:image/);
    }
    assert.doesNotMatch(headOf(read('login.html')), /POC/i);
  });

  it('favicon sunulur: sayfa ikisine de bağlanır, /favicon.ico 404 dönmez', async () => {
    const head = headOf(read('index.html'));
    assert.match(head, /<link rel="icon" href="favicon\.ico" sizes="32x32">/);
    assert.match(head, /<link rel="icon" href="favicon\.svg" type="image\/svg\+xml">/);
    const svg = await c.get('/favicon.svg');
    assert.equal(svg.status, 200);
    assert.match(svg.headers.get('content-type'), /image\/svg\+xml/);
    assert.doesNotMatch(svg.data, /<script|href=|https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
    const ico = await fetch(`${s.url}/favicon.ico`);
    assert.equal(ico.status, 200);
    const bytes = Buffer.from(await ico.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 6)], [0, 0, 1, 0, 1, 0]); // ICO başlığı, tek resim
    assert.equal(bytes.subarray(22, 30).toString('latin1'), '\x89PNG\r\n\x1a\n');
  });
});

describe('dar ekran kuralları (style.css)', () => {
  const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  // `@media(max-width:768px){ … }` bloğunun içi (iç içe süslü parantezler sayılarak).
  const narrow = (() => {
    const start = css.lastIndexOf('@media(max-width:768px){');
    assert.ok(start >= 0, 'dar ekran bloğu yok');
    let depth = 0;
    for (let i = css.indexOf('{', start); i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) return css.slice(css.indexOf('{', start) + 1, i);
    }
    throw new Error('dar ekran bloğu kapanmıyor');
  })();
  const rules = [...narrow.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
  const bodyOf = (sel) => rules.filter((r) => r.sel.split(',').map((x) => x.trim()).includes(sel)).map((r) => r.body).join(';');

  it('dar ekran bloğu dosyanın sonundadır (bileşen kurallarını ezebilmesi için)', () => {
    const start = css.lastIndexOf('@media(max-width:768px){');
    assert.equal(css.slice(start + narrow.length + '@media(max-width:768px){'.length).trim(), '}');
    assert.equal(css.indexOf('@media(max-width:768px){'), start, 'iki ayrı dar ekran bloğu var');
  });

  it('dil düğmeleri, kayıt durumu (demo notu) ve demo uyarısı dar ekranda gizlenmez', () => {
    for (const r of rules) {
      if (/display\s*:\s*none/.test(r.body)) assert.doesNotMatch(r.sel, /sidebar-footer|lang-switch|persist-status|demo-banner|nav-item|tour/, r.sel);
    }
    // Eski kural kenar çubuğunu simge sütununa indirip alt bilgiyi (dil düğmeleri, demo notu) gizliyordu.
    assert.doesNotMatch(bodyOf('.sidebar'), /width\s*:/);
    assert.match(bodyOf('.main'), /margin-left\s*:\s*0/);
    assert.match(bodyOf('.sidebar-nav'), /overflow-x\s*:\s*auto/);
    assert.match(bodyOf('.sidebar-nav'), /position\s*:\s*sticky/);
  });

  it('tur paneli dar ekranda iki kenara yaslanır ve boyu sınırlıdır', () => {
    const tour = bodyOf('.tour-panel');
    assert.match(tour, /left\s*:\s*\d+px/);
    assert.match(tour, /right\s*:\s*\d+px/);
    assert.match(tour, /width\s*:\s*auto/);
    assert.match(tour, /max-height\s*:/);
    assert.match(tour, /overflow-y\s*:\s*auto/);
  });

  it('sayfayı yana taşıran sabit genişlikler dar ekranda tek sütuna iner', () => {
    assert.match(bodyOf('.form-grid'), /grid-template-columns\s*:\s*minmax\(0,1fr\)/);
    assert.match(bodyOf('.calc-grid'), /grid-template-columns\s*:\s*minmax\(0,1fr\)/);
    assert.match(bodyOf('.topbar'), /flex-wrap\s*:\s*wrap/);
    assert.match(bodyOf('.topbar select'), /max-width\s*:\s*100%/);
  });

  it('tablolar yatay kayan bir kabın içindedir', () => {
    assert.match(css, /\.table-container,\.table-wrap\{overflow-x:auto\}/);
    const html = read('index.html');
    const tables = [...html.matchAll(/<table\b/g)];
    assert.ok(tables.length > 0);
    for (const t of tables) {
      const before = html.slice(0, t.index).trimEnd();
      assert.match(before.slice(before.lastIndexOf('<')), /^<div class="table-container"/, `kapsız tablo: ${html.slice(t.index, t.index + 80)}`);
    }
    // app.js'in ürettiği tablolardan geniş olanlar da bu iki kaptan birini kullanır.
    const wraps = new Set([...read('app.js').matchAll(/<div class="(table-[a-z]+)"/g)].map((m) => m[1]));
    for (const w of wraps) assert.ok(['table-container', 'table-wrap'].includes(w), w);
  });
});
