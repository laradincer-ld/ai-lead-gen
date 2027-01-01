// İngilizce arayüz: metinler kaynakta Türkçe kalır, ekranda sözlükten (public/i18n-en.js) çevrilir. Burada çeviri
// katmanının kuralları, sözlüğün ekrandaki bütün metinleri kapsadığı, içerik dili (company.language) ve
// UI_LANG=en ile açılan İngilizce demo sınanır. Varsayılan (Türkçe) davranış değişmemelidir.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('./helpers/server');
const { loadClient } = require('./helpers/client');
const { createTranslator } = require('../public/i18n.js');
const dict = require('../public/i18n-en.js');
const { extract } = require('../scripts/i18n-extract.js');

const TURKISH = /[çğışöüÇĞİŞÖÜ]/;

describe('çeviri katmanı', () => {
  const t = createTranslator(dict);

  it('birebir metinleri ve değişkenli kalıpları çevirir, değişkenin içini de', () => {
    assert.equal(t.piece('Şirket Profili'), 'Company Profile');
    assert.equal(t.piece('  Şirket Profili\n'), '  Company Profile\n'); // çevredeki boşluk korunur
    assert.equal(t.piece('1 e-posta yeniden üretildi'), '1 email regenerated');
    assert.equal(t.piece('11 e-posta yeniden üretildi'), '11 emails regenerated');
    assert.equal(t.piece('Modazen Tekstil A.Ş. — Yanlış kişi / yönlendirme'), 'Modazen Tekstil A.Ş. — Wrong person / referral');
    assert.equal(t.piece('%45'), '45%');
  });

  it('sözlükte olmayan metne (kullanıcı verisi) dokunmaz ve onu eksik olarak bildirir', () => {
    const name = 'Çağrı Öztürk Lojistik';
    assert.equal(t.piece(name), name);
    assert.ok(t.missed().includes(name));
    assert.equal(t.piece('a@b.example'), 'a@b.example');
    assert.equal(t.piece(''), '');
  });

  it('virgüllü listeyi yalnızca bütün öğeler sözlükteyse çevirir', () => {
    assert.equal(t.piece('tekstil, e-ticaret, lojistik'), 'textiles, e-commerce, logistics');
    assert.equal(t.piece('tekstil, Çağrı Öztürk'), 'tekstil, Çağrı Öztürk');
  });

  it('çok satırlı metni satır satır çevirir', () => {
    assert.equal(t.piece('Sayın Serkan Aydın,\n\nSaygılarımla,\nDeniz'), 'Dear Serkan Aydın,\n\nKind regards,\nDeniz');
  });
});

describe('sözlük kapsamı', () => {
  it('ekrana çıkan her metin sözlükte vardır (yeni metin eklenince çevirisi de eklenmeli)', () => {
    const missing = extract().filter((text) => !(text in dict));
    assert.deepEqual(missing, []);
  });

  it('çevirilerde değişken sayısı kaynakla aynıdır ve Türkçe harf kalmamıştır', () => {
    const holes = (s) => (s.match(/\{\d+\}/g) || []).sort().join();
    for (const [tr, en] of Object.entries(dict)) {
      if (en == null) continue; // bilerek çevrilmeyenler (marka, kod)
      assert.equal(holes(en), holes(tr), `değişkenler tutmuyor: ${tr}`);
      assert.ok(!TURKISH.test(en.replace(/İstanbul|Türkçe|Ş\.|MERSİS/g, '')), `çeviride Türkçe harf: ${en}`);
    }
  });
});

describe('içerik dili (company.language)', () => {
  const company = { name: 'Lojiq', offering: 'Warehouse software', value_props: 'Reduces stock count differences', cta: 'a short call',
    sender_name: 'Deniz Yılmaz', tone: 'resmi', legal_name: 'Lojiq Inc.', address: 'Sample St. 1' };
  const lead = { id: 1, company_name: 'Acme Ltd.', contact_name: 'Jane', contact_surname: 'Doe', title: 'Operations Manager', sector: 'Textiles', email: 'jane@acme.example' };

  function mail(language) {
    const ui = loadClient();
    ui.store.saveCompany({ ...company, language });
    return { ...ui.get('buildEmail')(lead, {}), footer: ui.get('emailFooter')(), draft: ui.get('replyDraft')(lead, 'interested') };
  }

  it("'en' ise şablon mail, takipler, alt bilgi ve cevap taslağı İngilizce üretilir", () => {
    const m = mail('en');
    const all = [m.subject, m.body, ...m.followups.map((f) => f.body), m.footer, m.draft].join('\n').split('Deniz Yılmaz').join('');
    assert.ok(m.body.startsWith('Dear Jane Doe,'), m.body);
    assert.match(m.body, /Kind regards,/);
    assert.match(m.footer, /unsubscribe|reply/i);
    assert.equal(m.followups.length, 2);
    assert.ok(!TURKISH.test(all), all);
  });

  it('varsayılan dilde metinler Türkçe kalır', () => {
    const m = mail(undefined);
    assert.ok(m.body.startsWith('Sayın Jane Doe,'), m.body);
    assert.match(m.body, /Saygılarımla,/);
  });
});

describe('UI_LANG', () => {
  it('varsayılan kurulumda sayfa Türkçe sunulur', async () => {
    const s = await startServer();
    try { assert.match(await (await fetch(`${s.url}/`)).text(), /<html lang="tr">/); } finally { await s.stop(); }
  });

  describe('İngilizce demo (DEMO_MODE=1, UI_LANG=en)', () => {
    let s, c;
    before(async () => { s = await startServer({ env: { DEMO_MODE: '1', UI_LANG: 'en' } }); c = s.client(); });
    after(() => s.stop());

    it('sayfa İngilizce açılır, örnek veri İngilizcedir ve demo yine salt okunurdur', async () => {
      assert.match(await (await fetch(`${s.url}/`)).text(), /<html lang="en">/);
      const st = await c.get('/api/state');
      assert.equal(st.headers.get('x-demo-mode'), '1');
      assert.equal(st.data.company.language, 'en');
      const flat = (row) => (row.data && typeof row.data === 'object' ? row.data : row);
      const rec = (await c.get('/api/records?profile=main')).data;
      const leads = rec.leads.map(flat), campaigns = rec.campaigns.map(flat);
      assert.equal(campaigns[0].name, 'Warehouse management — Istanbul');
      const mails = leads.filter((l) => l.ai_email_content);
      assert.ok(mails.length >= 5);
      for (const l of mails) {
        assert.match(l.ai_email_content, /^Dear /);
        const text = [l.ai_email_subject, l.ai_email_content, ...(l.followups || []).map((f) => f.body), l.reply ? l.reply.text : '']
          .join('\n').split(l.company_name).join('').split(`${l.contact_name} ${l.contact_surname}`).join('').split('Deniz Yılmaz').join('');
        assert.ok(!TURKISH.test(text), text);
      }
      const [run] = (await c.get('/api/agent/runs?profile=main')).data.runs;
      assert.equal(run.status, 'done');
      assert.match(run.result.summary, /^I found five companies/);
      // Asistanın kayıtlı sohbeti de İngilizcedir.
      const [chat] = (await c.get('/api/assistant/chats?profile=main')).data.chats;
      assert.equal(chat.turns[0].text, 'How is the campaign doing, and where are we against the quarterly goal?');
      for (const t of chat.turns) assert.ok(!TURKISH.test(t.text), t.text);
      assert.equal((await c.put('/api/state/company', { name: 'x' })).status, 403);
    });
  });

  it('iki dildeki örnek veri aynı yapıdadır', () => {
    const load = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'demo', f), 'utf8'));
    const tr = load('seed.json'), en = load('seed.en.json');
    for (const table of ['campaigns', 'leads', 'prospects', 'agent_runs', 'assistant_chats']) assert.equal(en[table].length, tr[table].length, table);
    // Asistanın kayıtlı sohbeti iki dilde aynı soruları, aynı araçları ve aynı sayıları taşır.
    const turns = (seed) => JSON.parse(seed.assistant_chats[0].state).turns;
    assert.deepEqual(turns(en).map((t) => [t.role, (t.tools || []).map((x) => x.tool).join()]), turns(tr).map((t) => [t.role, (t.tools || []).map((x) => x.tool).join()]));
    const numbers = (seed) => turns(seed).filter((t) => t.role === 'assistant').map((t) => (t.text.match(/\d+(?:[.,]\d+)?/g) || []).map((n) => n.replace(',', '.')).join(' '));
    assert.deepEqual(numbers(en), numbers(tr));
  });
});
