// İngilizce içerik (Şirket Profili → mail dili: English): Claude'a giden istem İngilizce yazdırır, sunucu İngilizce
// ret satırını tanır, çıkış sayfası İngilizce açılır ve kural tabanlı sınıflandırma İngilizce yanıtları da tanır.
// Varsayılan dil Türkçedir ve kuralları gevşemez: Türkçe kurulumda İngilizce ret satırı yine reddedilir.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');
const optout = require('../optout');
const Rules = require('../public/rules.js');

const EN = { name: 'Lojiq', offering: 'Warehouse software', address: 'Sample St. 1, Istanbul', cta: 'a short call', language: 'en', tone: 'resmi', sender_name: 'Deniz Yılmaz' };
const LEAD = { id: 1, company_name: 'Acme Ltd.', contact_name: 'Jane', contact_surname: 'Doe', title: 'Operations Manager', sector: 'Textiles', email: 'jane@acme.example' };

describe('İngilizce ret metni: sunucu ve tarayıcı aynı metni üretir', () => {
  it('varsayılan metin ve bağlantı etiketi dile göre seçilir; özel metin her dilde aynen kalır', () => {
    const ui = loadClient();
    ui.store.saveCompany(EN);
    assert.equal(optout.textFor(EN), ui.get('optoutText')());
    assert.match(optout.textFor(EN), /^If you no longer wish to receive emails/);
    assert.equal(optout.labelFor(EN), 'Unsubscribe');
    assert.equal(optout.labelFor({ ...EN, unsubscribe_label: 'Opt out' }), 'Opt out');
    assert.equal(optout.textFor({ ...EN, optout_text: 'Reply STOP to opt out.' }), 'Reply STOP to opt out.');
    assert.match(optout.textFor({ name: 'X' }), /^Bundan sonra e-posta almak istemiyorsanız/);
    assert.equal(optout.labelFor({ name: 'X' }), 'Listeden çık');
  });

  it('alıntılanmış İngilizce alt bilgi yanıttan ayıklanır (yoksa her alıntılı yanıt ret talebi sayılırdı)', () => {
    const quoted = `Sounds good, call me Thursday.\n\n> Kind regards,\n> —\n> Lojiq Inc.\n> ${optout.textFor(EN)}\n> Unsubscribe: https://app.example/u/abc.def`;
    for (const company of [EN, { name: 'X' }]) {
      const clean = optout.stripFooterParts(quoted, company);
      assert.ok(!/unsubscribe/i.test(clean), clean);
      assert.equal(Rules.classifyReply(clean).category, 'interested');
    }
  });
});

describe('dil değişince öbür dilin hazır metni profile yapışmaz', () => {
  // Canlı turda görüldü: profilde etiket "Listeden Çık" diye (büyük Ç ile) kayıtlıydı; hazır metinle birebir aynı
  // olmadığı için "özel metin" sayıldı ve İngilizce mailde de Türkçe kaldı. Hazır metinler hangi dilde ve hangi
  // büyük-küçük harfle kayıtlı olursa olsun "otomatik" sayılır ve mailin diline göre yazılır.
  const en = require('../public/i18n-en.js');
  const variants = (lang) => [
    { ...EN, language: lang, unsubscribe_label: 'Listeden Çık', optout_text: optout.LINK_OPTOUT_TEXT },
    { ...EN, language: lang, unsubscribe_label: 'UNSUBSCRIBE', optout_text: en[optout.LEGACY_OPTOUT_TEXT] },
    { ...EN, language: lang, unsubscribe_label: ' listeden çık ', optout_text: en[optout.LINK_OPTOUT_TEXT] }
  ];
  it('sunucu ve tarayıcı: kayıtlı hazır metin mailin diline çevrilir', () => {
    const ui = loadClient();
    for (const [lang, stock, start] of [['en', 'Unsubscribe', 'If you no longer wish'], ['tr', 'Listeden çık', 'Bundan sonra e-posta almak istemiyorsanız']]) {
      for (const co of variants(lang)) {
        // Türkçe kurulumda bilerek yazılmış "Unsubscribe" özel metindir ve korunur; tersi (İngilizce mailde Türkçe hazır etiket) korunmaz.
        const label = lang === 'tr' && co.unsubscribe_label === 'UNSUBSCRIBE' ? 'UNSUBSCRIBE' : stock;
        assert.equal(optout.labelFor(co), label, JSON.stringify([lang, co.unsubscribe_label]));
        assert.ok(optout.textFor(co).startsWith(start), optout.textFor(co));
        ui.store.saveCompany(co);
        assert.equal(ui.get('unsubscribeLabel')(), label);
        assert.equal(ui.get('optoutText')(), optout.textFor({ ...co, optout_text: '' }).startsWith(start) ? ui.get('optoutText')() : '');
        assert.ok(ui.get('optoutText')().startsWith(start));
      }
    }
    assert.equal(optout.labelFor({ ...EN, unsubscribe_label: 'Opt out here' }), 'Opt out here', 'gerçekten özel metin korunur');
  });
  it('profil kaydedilirken hazır metinler (iki dilde) boş, yani "otomatik" olarak saklanır', () => {
    const ui = loadClient();
    ui.store.saveCompany(EN);
    for (const f of ['name', 'offering', 'sender_name', 'address']) ui.element(`co-${f}`).value = EN[f];
    ui.element('co-language').value = 'en';
    ui.element('co-followup_days').value = '3, 7';
    ui.element('co-rep_rule').value = 'region';
    ui.element('co-unsubscribe_label').value = 'Listeden Çık';
    ui.element('co-optout_text').value = en[optout.LINK_OPTOUT_TEXT];
    ui.app.saveCompany();
    const co = ui.store.getCompany();
    assert.deepEqual([co.unsubscribe_label, co.optout_text], ['', ''], JSON.stringify(ui.toasts));
  });
});

describe('kural tabanlı sınıflandırma İngilizce yanıtları da tanır', () => {
  const cases = [
    ['Please unsubscribe me from this list.', 'unsubscribe'],
    ['Stop emailing me.', 'unsubscribe'],
    ['Take me off your list, thanks.', 'unsubscribe'],
    ['I am out of office until Monday.', 'ooo'],
    ['Automatic reply: I am on annual leave.', 'ooo'],
    ['I am not the right person for this, please contact our logistics team.', 'wrong_person'],
    ['Thanks, but we are not interested.', 'not_interested'],
    ['We are happy with our current provider.', 'not_interested'],
    ['Not right now, please get back to me next quarter.', 'later'],
    ['Sure, let us set up a call. I am available on Thursday.', 'interested'],
    ['Could you send pricing and a short brochure?', 'info'],
    ['ok', 'unknown']
  ];
  for (const [text, category] of cases) it(`${category}: ${text}`, () => assert.equal(Rules.classifyReply(text).category, category));

  it('"not interested" olumsuzu "interested" olumlusundan önce yakalanır; Türkçe kurallar değişmez', () => {
    assert.equal(Rules.classifyReply('We are not interested in a demo.').category, 'not_interested');
    assert.equal(Rules.classifyReply('İlgilenmiyoruz, teşekkürler.').category, 'not_interested');
    assert.equal(Rules.classifyReply('Perşembe görüşelim.').category, 'interested');
  });
});

describe('İngilizce içerik: Claude istemi', () => {
  let s, c;
  before(async () => { s = await startServer({ env: { ANTHROPIC_API_KEY: 'sk-ant-test' } }); c = s.client(); });
  after(() => s.stop());
  const lastCall = async () => (await s.world('get', 'ai.calls')).pop();

  it('mail dili English ise model İngilizce yazmaya yönlendirilir; kurallar ve kişisel veri kuralı aynı kalır', async () => {
    await c.put('/api/state/company', { value: { ...EN, proof_points: 'Used in 120 warehouses' } });
    const r = await c.post('/api/emails/generate', { lead: LEAD, pain: 'stock count differences' });
    assert.equal(r.status, 200);
    const call = await lastCall();
    assert.match(call.system, /Write the email in English/);
    assert.ok(!/Türkçe yazıyorsun/.test(call.system));
    assert.match(call.system, /Used in 120 warehouses/);
    assert.match(call.system, /uydurma/i, 'uydurmama kuralı yerinde');
    assert.match(call.system, /a short call/);
    assert.ok(!/Jane|Doe|jane@/.test(call.system + call.user));
  });

  it('yanıt sınıflandırmada gerekçe ve cevap taslağı İngilizce istenir', async () => {
    const r = await c.post('/api/replies/classify', { reply_text: 'Let us talk on Thursday.', lead: LEAD, sent_subject: 'Subject' });
    assert.equal(r.status, 200);
    const call = await lastCall();
    assert.match(call.system, /in English/);
    assert.ok(!/Türkçe bir cevap taslağı/.test(call.system));
  });

  it('varsayılan dilde istem Türkçe kalır', async () => {
    await c.put('/api/state/company', { value: COMPANY });
    await c.post('/api/emails/generate', { lead: LEAD });
    const call = await lastCall();
    assert.match(call.system, /Türkçe yazıyorsun/);
    assert.ok(!/in English/.test(call.system));
  });
});

describe('İngilizce içerik: gönderim ve çıkış sayfası', () => {
  let s, c;
  const body = (line) => `Dear Jane Doe,\n\nText.\n\nKind regards,\nDeniz\n\n—\nLojiq Inc.\n${line}`;
  // Test sunucusunda çıkış bağlantısı üretilebildiği için geçerli metin bağlantılı olandır.
  const LINE = require('../public/i18n-en.js')[optout.LINK_OPTOUT_TEXT];
  const mail = (over = {}) => ({ to: 'jane@acme.example', subject: 'A short suggestion for Acme Ltd.', body: body(LINE), sender_name: 'Deniz Yılmaz', lead_id: 1, ...over });
  before(async () => { s = await startServer({ auth: true }); c = await signedIn(s, 'gonderen@test.example', EN); });
  after(() => s.stop());

  it('İngilizce ret satırı olan mail gider; bağlantı "Unsubscribe" etiketiyle eklenir', async () => {
    const r = await c.post('/api/gmail/send', mail());
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const [m] = await s.world('get', 'gmail.messages');
    assert.match(m.text, /Unsubscribe: https?:\/\/\S+\/u\/\S+/);
    assert.ok(!/Listeden çık/.test(m.text));
    // Posta istemcisinin kendi çıkış düğmesi bu başlıktaki adrese mail atar; konusu da mailin dilindedir.
    const lu = (m.headers.find((h) => h.name.toLowerCase() === 'list-unsubscribe') || {}).value;
    assert.ok(lu.endsWith('<mailto:gonderen@test.example?subject=Unsubscribe>'), lu);
  });

  it('ret satırı olmayan ya da başka dildeki ret satırını taşıyan mail gönderilmez', async () => {
    for (const line of ['', optout.LINK_OPTOUT_TEXT]) {
      const r = await c.post('/api/gmail/send', mail({ to: 'other@acme.example', lead_id: 2, body: body(line) }));
      assert.deepEqual([r.status, r.data.code], [400, 'OPTOUT_MISSING']);
    }
    assert.equal((await s.world('get', 'gmail.messages')).length, 1);
  });

  it('çıkış sayfası alıcıya İngilizce açılır ve onay yine yalnızca POST ile yazılır', async () => {
    const [m] = await s.world('get', 'gmail.messages');
    const link = new URL(m.text.match(/Unsubscribe: (\S+)/)[1]);
    const anon = s.client();
    const page = await anon.get(link.pathname);
    assert.match(page.data, /<html lang="en">/);
    assert.match(page.data, /Do you want to unsubscribe\?/);
    assert.ok(!/Listeden/.test(page.data));
    assert.equal((await c.get('/api/suppression?profile=main')).data.entries.length, 0, 'sayfayı açmak kayıt yapmaz');
    const done = await anon.post(link.pathname, {});
    assert.match(done.data, /You have been unsubscribed/);
    assert.deepEqual((await c.get('/api/suppression?profile=main')).data.entries.map((e) => e.email), ['jane@acme.example']);
  });

  it('posta istemcisinin çıkış düğmesiyle gelen "Unsubscribe" konulu mail ret sayılır; konusunda yalnızca geçen mail sayılmaz', async () => {
    const optOuts = () => s.db().prepare("SELECT contact_email FROM interaction_history WHERE event_type = 'opt_out'").all().map((x) => x.contact_email);
    await s.world('gmailIncoming', { account: 'gonderen@test.example', from: 'Bülten <news@bulten.example>', subject: 'How to unsubscribe from noise', text: '' });
    await s.world('gmailIncoming', { account: 'gonderen@test.example', from: 'Bülten <news@bulten.example>', subject: 'Re: Listeden çıkarma hakkında', text: '' });
    assert.equal((await s.cron()).data.opt_outs, 0);
    await s.world('gmailIncoming', { account: 'gonderen@test.example', from: 'Sam Lee <sam@acme.example>', subject: ' unsubscribe ', text: '' });
    assert.equal((await s.cron()).data.opt_outs, 1);
    assert.ok(optOuts().includes('sam@acme.example'));
    assert.ok(!optOuts().includes('news@bulten.example'), 'konusunda yalnızca geçen mailin göndereni ret listesine girmez');
  });
});

describe('Türkçe kurulumda kural gevşemez', () => {
  it('İngilizce ret satırı Türkçe kurulumda ret satırı sayılmaz', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s, 'gonderen@test.example', { name: 'Acme', offering: 'x', address: 'Örnek Mah. 1' });
      const en = require('../public/i18n-en.js');
      const r = await c.post('/api/gmail/send', { to: 'a@b.example', subject: 'Konu', body: `Metin.\n\n—\n${en[optout.LINK_OPTOUT_TEXT]}\n${en[optout.LEGACY_OPTOUT_TEXT]}`, lead_id: 1 });
      assert.deepEqual([r.status, r.data.code], [400, 'OPTOUT_MISSING']);
    } finally { await s.stop(); }
  });
});

describe('Şirket Profili: mail dili alanı', () => {
  it('profil kaydında dil saklanır ve şablon mail o dilde üretilir', () => {
    const ui = loadClient();
    assert.ok(ui.app._companyFields.includes('language'));
    ui.store.saveCompany({ ...EN, language: 'en' });
    assert.match(ui.get('buildEmail')(LEAD, {}).body, /^Dear Jane Doe,/);
    ui.store.saveCompany({ ...EN, language: 'tr' });
    assert.match(ui.get('buildEmail')(LEAD, {}).body, /^Sayın Jane Doe,/);
  });
});
