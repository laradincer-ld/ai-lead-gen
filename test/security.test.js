// Güvenlik: dış kaynaklı metnin ekrana güvenli basılması, girişsiz istek sınırı, oturum ve canlı ortam kontrolleri,
// CSV formülleri, güvenlik başlıkları, siteler arası yazma istekleri.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { startServer, signedIn, makeClient, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

// Saldırganın denediği türden değerler: nitelikten çıkma, JavaScript metninden çıkma, etiket açma.
const EVIL = ['x"/onmouseover="window.__xss=1"/y@evil.example', "a'-alert(1)-'@evil.example", '"><img src=x onerror=alert(1)>', "');alert(1);('", 'https://x.example/"onmouseover="alert(1)'];

// Tarayıcının yaptığını taklit eder: nitelik değerini HTML olarak çözer.
const decode = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[e]));
// Üretilen HTML'deki gerçek etiketlere bakar (etkisizleştirilmiş metin etiket sayılmaz): şablonda olmayan bir etiket
// (img, script…) ya da olay işleyicisi (onmouseover, onerror…) eklenmişse bunları döndürür, yoksa null.
const ALLOWED_TAGS = new Set(['tr', 'td', 'th', 'div', 'span', 'strong', 'button', 'a', 'p', 'h4', 'table', 'tbody', 'br', 'em', 'input', 'code']);
const ALLOWED_HANDLERS = new Set(['onclick', 'onchange']);
function strayMarkup(html) {
  const found = [];
  for (const m of html.matchAll(/<([a-zA-Z][\w-]*)((?:\s+[^\s"'<>=/]+(?:="[^"]*")?|\s*\/)*)\s*>/g)) {
    if (!ALLOWED_TAGS.has(m[1].toLowerCase())) found.push(`<${m[1]}>`);
    for (const a of m[2].matchAll(/\s+([^\s"'<>=/]+)/g)) if (/^on/i.test(a[1]) && !ALLOWED_HANDLERS.has(a[1].toLowerCase())) found.push(a[1]);
  }
  // Düzgün kapanmayan bir etiket de (nitelikten taşma) şüphelidir.
  const leftover = html.replace(/<\/?[a-zA-Z][\w-]*(?:\s+[^\s"'<>=/]+(?:="[^"]*")?|\s*\/)*\s*>/g, '');
  if (/[<>]/.test(leftover)) found.push('bozuk etiket');
  return found.length ? found : null;
}

describe('dış kaynaklı metnin ekrana basılması', () => {
  let ui, esc, jsArg;
  before(() => { ui = loadClient(); ui.store.saveCompany({ ...COMPANY, sender_name: 'Çağrı Öztürk' }); esc = ui.get('esc'); jsArg = ui.get('jsArg'); });

  it('esc metni ve nitelik değerini etkisizleştirir (tırnaklar dahil)', () => {
    for (const v of EVIL) {
      const out = esc(v);
      assert.ok(!/[<>"']/.test(out), out);
      assert.equal(decode(out), v, 'içerik kaybolmaz');
    }
    assert.equal(esc(null), '');
    assert.equal(esc(0), '0');
  });

  it('jsArg ile satır içi işleyiciye geçen değer, tarayıcı çözdükten sonra da tek bir metin olarak kalır', () => {
    for (const v of EVIL) {
      const attr = `app.f(${jsArg(v)})`;
      assert.ok(!attr.includes('"') && !attr.includes("'"), 'nitelikten çıkamaz');
      let got, calls = 0;
      vm.runInNewContext(decode(attr), { app: { f: (x) => { got = x; calls++; } }, alert: () => { throw new Error('enjekte edilen kod çalıştı'); } });
      assert.deepEqual([calls, got], [1, v]);
    }
  });

  it('ret listesi, firma geçmişi ve lead tablosu kötü niyetli değerlerle güvenli HTML üretir', async () => {
    const evilMail = EVIL[0];
    ui.app._suppression = [];
    // Ret listesi tablosu
    ui.store.serverMode = false;
    ui.app._suppression = [{ email: evilMail, company_name: EVIL[2], source: 'gmail', note: EVIL[3], occurred_at: new Date().toISOString() }];
    await ui.app.loadSuppression();
    const sup = ui.element('suppression-table').innerHTML;
    assert.equal(strayMarkup(sup), null, sup);
    const onclick = decode(sup.match(/onclick="([^"]*)"/)[1]);
    let revoked;
    vm.runInNewContext(onclick, { app: { revokeSuppression: (e) => { revoked = e; } } });
    assert.equal(revoked, evilMail, '"Geri al" yine doğru adresle çalışır');

    // Lead tablosu ve lead penceresi: firma adı, domain, kanca kanıtı, LinkedIn adresi
    ui.app._addCampaign('K', {});
    ui.store.saveLeads([{ id: 5, campaign_id: ui.app.currentCampaign, company_name: EVIL[2], company_domain: `evil.example${EVIL[3]}`, contact_name: EVIL[2], title: EVIL[3],
      email: 'a@b.example', status: EVIL[0], email_verified: 'valid', linkedin_url: EVIL[4], email_source: 'lusha', email_confidence: EVIL[0],
      hook: { type: 'custom', text: EVIL[2], evidence: EVIL[0], source: EVIL[3] }, already_contacted: { sent_at: EVIL[0] }, domain_checked: true, domain_conflict: true }]);
    ui.app._historyCompanies = new Set([ui.get('companyKey')(ui.store.getLeads()[0])]);
    ui.app.leads = ui.store.getLeads();
    ui.app.renderLeadsTable();
    assert.equal(strayMarkup(ui.element('leads-table').innerHTML), null, ui.element('leads-table').innerHTML);
    ui.app.openLeadModal(5);
    const modal = ui.element('lead-modal-body').innerHTML;
    assert.equal(strayMarkup(modal), null, modal);
    assert.ok(modal.includes('href="https://x.example/&quot;onmouseover=&quot;alert(1)"'), 'bağlantı adresi nitelik içinde kalır');
  });
});

describe('e-posta adresleri girişte sıkı doğrulanır', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } }); c = await signedIn(s); });
  after(() => s.stop());

  it('özel hazırlanmış gönderen adresiyle gelen "listeden çıkar" maili ret listesine girmez', async () => {
    for (const from of [`Saldirgan <${EVIL[0]}>`, `<${EVIL[1]}>`, 'Normal Kişi <normal.kisi@firma.example>']) {
      await s.world('gmailIncoming', { account: 'gonderen@test.example', from, subject: 'Listeden çıkar', text: '' });
    }
    assert.equal((await s.cron()).data.opt_outs, 1);
    assert.deepEqual((await c.get('/api/suppression?profile=main')).data.entries.map((e) => e.email), ['normal.kisi@firma.example']);
  });

  it('geçmişe bozuk adresli ret kaydı yazılamaz; gönderim ve yönlendirme de aynı desenden geçer', async () => {
    const ev = (email) => ({ profile_id: 'main', company_key: 'd:x.example', contact_email: email, event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: `s:${Math.random()}` });
    for (const bad of [...EVIL.slice(0, 2), '', 'adres degil']) assert.equal((await c.post('/api/history', { events: [ev(bad)] })).status, 400, bad);
    assert.equal((await c.post('/api/history', { events: [ev('gecerli+etiket@alt.firma.example')] })).status, 200);
    assert.equal((await c.post('/api/gmail/send', { to: EVIL[1], subject: 'x', body: 'y' })).status, 400);
    await s.world('push', 'ai.next', { output: { category: 'wrong_person', reason: 'x', draft_paragraphs: [], follow_up_on: '', referral: { name: '', title: '', email: EVIL[1] } } });
    assert.equal((await c.post('/api/replies/classify', { reply_text: 'Başkasına yazın.' })).data.referral, null);
  });
});

describe('girişsiz istekler', () => {
  let s;
  before(async () => { s = await startServer({ auth: true }); });
  after(() => s.stop());

  it('oturumu olmayan birinin gönderdiği büyük gövde ayrıştırılmadan reddedilir', async () => {
    const big = `{"value":"${'a'.repeat(3 * 1024 * 1024)}`; // 3 MB, bilerek bozuk JSON
    const r = await fetch(`${s.url}/api/state/company`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: big });
    assert.equal(r.status, 401, 'ayrıştırılsaydı 400 (bozuk JSON) dönerdi');
    const cron = await fetch(`${s.url}/api/cron/tick`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
    assert.equal(cron.status, 403);
    const unsub = await fetch(`${s.url}/u/x.y`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
    assert.equal(unsub.status, 400);
  });

  it('güvenlik başlıkları her yanıtta bulunur', async () => {
    for (const path of ['/login.html', '/api/me', '/u/x.y']) {
      const r = await fetch(`${s.url}${path}`, { redirect: 'manual' });
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path);
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      assert.match(r.headers.get('content-security-policy'), /connect-src 'self'; frame-ancestors 'none'/);
      assert.equal(r.headers.get('x-powered-by'), null);
    }
  });
});

describe('oturum ve canlı ortam kontrolleri', () => {
  it('oturum anahtarı olmayan sunucu (demo) sahte çerezli istekle düşmez', async () => {
    // Demo servislerinde SESSION_SECRET yoktur; imza denetimi hata fırlatırsa yakalanmamış hata süreci düşürür.
    const s = await startServer({ env: { SESSION_SECRET: '', DEMO_MODE: '1' } });
    try {
      const post = () => fetch(`${s.url}/auth/gmail/disconnect`, { method: 'POST', headers: { Cookie: 'alg_session=a.b' } });
      assert.equal((await post()).status, 401);
      assert.equal((await post()).status, 401, 'sunucu hâlâ ayakta');
      assert.equal((await fetch(`${s.url}/api/state`, { headers: { Cookie: 'alg_session=a.b' } })).status, 200);
    } finally { await s.stop(); }
  });

  it('bozuk çerez (çözülemeyen yüzde dizisi, ASCII olmayan imza) sunucuyu düşürmez', async () => {
    // Çerez çözme ve imza karşılaştırması da hata fırlatabilir; /auth/ yolu giriş istemediği için tek istek yeter.
    const bad = ['x=%', 'alg_session=%', 'alg_session=a.' + '%C3%A9'.repeat(43)];
    for (const opts of [{ env: { SESSION_SECRET: '', DEMO_MODE: '1' } }, { auth: true, env: { ALLOWED_EMAILS: 'kalan@test.example' } }]) {
      const s = await startServer(opts);
      try {
        for (const Cookie of bad) {
          assert.equal((await fetch(`${s.url}/auth/gmail/disconnect`, { method: 'POST', headers: { Cookie } })).status, 401, Cookie);
          assert.ok((await fetch(`${s.url}/login.html`, { headers: { Cookie }, redirect: 'manual' })).status < 500, Cookie);
        }
      } finally { await s.stop(); }
    }
  });

  it('izinli listeden çıkarılan hesabın açık oturumu da geçersiz olur', async () => {
    const open = await startServer({ auth: true, env: { ALLOWED_EMAILS: 'eski@test.example,kalan@test.example' } });
    const strict = await startServer({ auth: true, env: { ALLOWED_EMAILS: 'kalan@test.example' } }); // aynı oturum anahtarı, liste daraltılmış
    try {
      const c = open.client();
      await c.login('eski@test.example');
      assert.equal((await c.get('/api/me')).status, 200);
      const moved = makeClient(strict.url);
      moved.jar.alg_session = c.jar.alg_session;
      assert.equal((await moved.get('/api/me')).status, 401);
      const ok = open.client();
      await ok.login('kalan@test.example');
      const stay = makeClient(strict.url);
      stay.jar.alg_session = ok.jar.alg_session;
      assert.equal((await stay.get('/api/me')).status, 200);
    } finally { await open.stop(); await strict.stop(); }
  });

  it('canlı ortamda giriş ayarları eksikse sunucu açılmaz', async () => {
    await assert.rejects(startServer({ env: { K_SERVICE: 'leadgen' } }), /GOOGLE_CLIENT_ID ve GOOGLE_CLIENT_SECRET tanımlı değil/);
    await assert.rejects(startServer({ auth: true, env: { K_SERVICE: 'leadgen', HOST: '127.0.0.1' } }), /ALLOWED_EMAILS boş/);
    await assert.rejects(startServer({ auth: true, env: { K_SERVICE: 'leadgen', HOST: '127.0.0.1', ALLOWED_EMAILS: 'a@b.example', SESSION_SECRET: 'kisa' } }), /SESSION_SECRET en az 32 karakter/);
    const ok = await startServer({ auth: true, env: { K_SERVICE: 'leadgen', HOST: '127.0.0.1', ALLOWED_EMAILS: 'a@b.example' } });
    await ok.stop();
  });
});

describe('CSV dışa aktarım ve siteler arası istekler', () => {
  let s, c;
  before(async () => { s = await startServer(); c = s.client(); });
  after(() => s.stop());

  it('= + - @ ile başlayan hücreler Excel\'de formül olarak çalışmaz', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', company_name: '=HYPERLINK("http://kotu.example","tıkla")', contact_name: '+905550000000',
      event_type: 'reply_received', direction: 'in', body: '@SUM(1+1)', subject: '-2+3', note: 'normal "tırnaklı" not', occurred_at: '2026-01-05T09:00:00.000Z', dedupe_key: 'csv:1' }] });
    const csv = (await c.get('/api/history/export.csv?profile=main')).data;
    assert.ok(csv.includes(`"'=HYPERLINK(""http://kotu.example"",""tıkla"")"`), csv);
    assert.ok(csv.includes(`"'+905550000000"`) && csv.includes(`"'@SUM(1+1)"`) && csv.includes(`"'-2+3"`));
    assert.ok(csv.includes('"normal ""tırnaklı"" not"'), 'normal hücrelere dokunulmaz');
  });

  it('tarayıcıdaki rapor CSV\'si de aynı korumayı uygular', () => {
    const ui = loadClient();
    ui.app.leads = [{ id: 1, company_name: '=HYPERLINK("http://kotu.example","tıkla")', contact_name: '+905550000000', title: '@SUM(1+1)', ai_email_subject: '-2+3', city: 'normal "tırnaklı" şehir', status: 'sent' }];
    const csv = ui.app.reportCsv();
    assert.ok(csv.includes(`"'=HYPERLINK(""http://kotu.example"",""tıkla"")"`), csv);
    assert.ok(csv.includes(`"'+905550000000"`) && csv.includes(`"'@SUM(1+1)"`) && csv.includes(`"'-2+3"`));
    assert.ok(csv.includes('"normal ""tırnaklı"" şehir"'), 'normal hücrelere dokunulmaz');
    assert.equal(ui.get('Rules').csvCell(null), '""');
  });

  it('başka bir siteden gelen yazma isteği reddedilir; kendi adresinden ve tarayıcı dışından gelen kabul edilir', async () => {
    const put = (headers) => fetch(`${s.url}/api/state/icp`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ value: { sector: 'x' } }) });
    const cross = await put({ Origin: 'https://kotu.example' });
    assert.deepEqual([cross.status, (await cross.json()).code], [403, 'CROSS_ORIGIN']);
    assert.equal((await put({ Origin: 'null' })).status, 403);
    assert.equal((await put({ Origin: s.url })).status, 200);
    assert.equal((await put({})).status, 200);
    assert.equal((await fetch(`${s.url}/api/state`, { headers: { Origin: 'https://kotu.example' } })).status, 200, 'okuma istekleri etkilenmez (yanıtı zaten başka site okuyamaz)');
  });

  it('"basit" içerik türüyle gönderilen gövde ayarlara yazılamaz', async () => {
    const r = await fetch(`${s.url}/api/state/company`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ value: { name: 'Ele geçirildi' } }) });
    assert.equal(r.status, 400);
    assert.equal((await c.get('/api/state')).data.company, undefined);
    const beacon = await fetch(`${s.url}/api/state/icp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: { sector: 'y' } }) });
    assert.equal(beacon.status, 200, 'sayfa kapanırken gönderilen kayıt (application/json) çalışmaya devam eder');
  });
});
