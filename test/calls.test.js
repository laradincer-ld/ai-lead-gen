// Arama listesi: mail dizisi bitmiş ve yanıt vermemiş kişilerin listesi, arama sonucunun kaydı, konuşma notu ucu.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Rules = require('../public/rules.js');
const { startServer, signedIn, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const DAY = 86400000;
const NOW = Date.parse('2027-01-20T09:00:00.000Z');
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const real = (over = {}) => ({ id: 1, company_name: 'Firma A.Ş.', email: 'ali@firma.example', status: 'sent', send_mode: 'gmail',
  gmail_thread_id: 't1', sent_at: iso(20), followups: [{ step: 1, day: 7 }, { step: 2, day: 14 }], ...over });
const rows = (...list) => list.map(([step, status, reason, daysAgo]) => ({ step, status, reason: reason || null, sent_at: status === 'sent' ? iso(daysAgo) : null }));
const names = (list) => list.map((x) => x.lead.id);

describe('arama listesi kuralları', () => {
  it('dizinin bütün adımları gittiyse ve bekleme süresi dolduysa kişi listeye girer', () => {
    const seq = { t1: rows([1, 'sent', null, 13], [2, 'sent', null, 6]) };
    const out = Rules.callList([real()], { sequences: seq, now: NOW });
    assert.deepEqual([out.mode, names(out.todo), out.todo[0].basis, out.todo[0].stopped], ['real', [1], 'sequence', false]);
  });

  it('bekleyen takibi olan ya da son takibi yeni giden kişi listeye girmez', () => {
    assert.equal(Rules.callList([real()], { sequences: { t1: rows([1, 'sent', null, 13], [2, 'scheduled']) }, now: NOW }).todo.length, 0);
    assert.equal(Rules.callList([real()], { sequences: { t1: rows([1, 'sent', null, 8], [2, 'sent', null, 1]) }, now: NOW }).todo.length, 0);
    assert.equal(Rules.CALL_WAIT_DAYS, 2);
  });

  it('yanıt, bounce, ret ya da devir gerekçesiyle duran dizide kişi aranmaz; elle durdurulan aranır', () => {
    for (const reason of ['reply', 'bounce', 'opt_out', 'handoff', 'kişi ayrıldı']) {
      const seq = { t1: rows([1, 'sent', null, 13], [2, 'cancelled', reason]) };
      assert.equal(Rules.callList([real()], { sequences: seq, now: NOW }).todo.length, 0, reason);
    }
    const out = Rules.callList([real()], { sequences: { t1: rows([1, 'sent', null, 13], [2, 'cancelled', 'elle durduruldu']) }, now: NOW });
    assert.deepEqual([names(out.todo), out.todo[0].stopped], [[1], true]);
  });

  it('yeniden gönderimde adımın son satırı geçerlidir', () => {
    const revived = { t1: [...rows([1, 'cancelled', 'reply']), ...rows([1, 'sent', null, 10], [2, 'sent', null, 5])] };
    const out = Rules.callList([real()], { sequences: revived, now: NOW });
    assert.deepEqual([names(out.todo), out.todo[0].stopped], [[1], false]);
    const rescheduled = { t1: [...rows([1, 'sent', null, 10], [2, 'sent', null, 5]), ...rows([2, 'scheduled'])] };
    assert.equal(Rules.callList([real()], { sequences: rescheduled, now: NOW }).todo.length, 0);
  });

  it('yanıt veren, geri dönen, ayrılan, devredilen ve listeden çıkan kişi listeye girmez', () => {
    const seq = { t1: rows([1, 'sent', null, 13], [2, 'sent', null, 6]) };
    const ctx = { sequences: seq, now: NOW, isSuppressed: (e) => e === 'cikan@firma.example' };
    const skipped = [{ status: 'replied' }, { status: 'bounced' }, { status: 'email_ready' }, { contact_left: true }, { do_not_contact: true },
      { handoff: { rep: 'Ece' } }, { email: 'cikan@firma.example' }];
    for (const over of skipped) assert.equal(Rules.callList([real(over)], ctx).todo.length, 0, JSON.stringify(over));
  });

  it('sunucu kaydı yoksa geçen süreye bakar; takip kapalıysa yalnızca bekleme süresi sayılır', () => {
    assert.deepEqual(names(Rules.callList([real({ sent_at: iso(17) })], { now: NOW }).todo), [1]);
    assert.equal(Rules.callList([real({ sent_at: iso(15) })], { now: NOW }).todo.length, 0);
    assert.equal(Rules.callList([real({ sent_at: iso(15) })], { now: NOW }).done.length, 0);
    assert.deepEqual(names(Rules.callList([real({ sent_at: iso(3), followups_enabled: false })], { now: NOW }).todo), [1]);
    assert.equal(Rules.callList([real({ sent_at: 'bozuk tarih' })], { now: NOW }).todo.length, 0);
    assert.equal(Rules.callList([real({ sent_at: '31.12.2026 10:00:00' })], { now: NOW }).todo[0].basis, 'elapsed');
  });

  it('simülasyonda gönderilmiş her yanıtsız kişi listeye girer; gerçek gönderim varsa simülasyon leadleri girmez', () => {
    const sim = { id: 2, company_name: 'Sim Ltd.', email: 'sim@sim.example', status: 'opened', sent_at: '19.12.2026 18:28:13', followups: [{ day: 3 }, { day: 7 }] };
    const only = Rules.callList([sim], { now: Date.parse('2026-12-19T16:00:00.000Z') });
    assert.deepEqual([only.mode, names(only.todo), only.todo[0].basis], ['sim', [2], 'sim']);
    const mixed = Rules.callList([sim, real()], { sequences: { t1: rows([1, 'sent', null, 13], [2, 'sent', null, 6]) }, now: NOW });
    assert.deepEqual([mixed.mode, names(mixed.todo)], ['real', [1]]);
  });

  it('arama sonucu lead kaydına eklenir, durumu değiştirmez; kesin sonuç kişiyi listeden düşürür', () => {
    const lead = real({ sent_at: iso(30) });
    const first = Rules.applyCall(lead, { outcome: 'no_answer', note: '  santral açmadı  ', at: iso(1) });
    assert.deepEqual([first.label, first.final, first.note, lead.status, lead.calls.length], ['Ulaşılamadı', false, 'santral açmadı', 'sent', 1]);
    let out = Rules.callList([lead], { now: NOW });
    assert.deepEqual([names(out.todo), out.todo[0].calls, out.todo[0].last.outcome], [[1], 1, 'no_answer']);
    const second = Rules.applyCall(lead, { outcome: 'meeting', note: 'Salı 14:00' });
    assert.deepEqual([second.final, lead.calls.length, lead.status], [true, 2, 'sent']);
    out = Rules.callList([lead], { now: NOW });
    assert.deepEqual([out.todo.length, names(out.done), out.done[0].last.outcome], [0, [1], 'meeting']);
  });

  it('geçersiz sonuç kaydedilmez; geri arama tarihi yalnızca "tekrar aranacak" sonucunda ve geçerliyse saklanır', () => {
    const lead = real();
    assert.equal(Rules.applyCall(lead, { outcome: 'uydurma' }), null);
    assert.equal(lead.calls, undefined);
    assert.equal(Rules.applyCall(lead, { outcome: 'no_answer', callback_at: '2027-02-01' }).entry.callback_at, undefined);
    assert.equal(Rules.applyCall(lead, { outcome: 'callback', callback_at: '01.02.2027' }).entry.callback_at, undefined);
    assert.equal(Rules.applyCall(lead, { outcome: 'callback', callback_at: '2027-02-31' }).entry.callback_at, undefined);
    const ok = Rules.applyCall(lead, { outcome: 'callback', callback_at: '2027-02-01', note: 'toplantıdaydı' });
    assert.deepEqual([ok.entry.callback_at, ok.note], ['2027-02-01', 'toplantıdaydı · tekrar aranacak: 01.02.2027']);
    assert.equal(Rules.applyCall(lead, { outcome: 'no_answer', note: 'x'.repeat(900) }).entry.note.length, 500);
  });

  it('günü gelen geri arama en üstte, ileri tarihli geri arama en altta sıralanır', () => {
    const base = { sent_at: iso(40) };
    const leads = [
      real({ ...base, id: 1, calls: [{ outcome: 'callback', callback_at: '2027-03-01' }] }),
      real({ ...base, id: 2, calls: [{ outcome: 'no_answer' }] }),
      real({ ...base, id: 3 }),
      real({ ...base, id: 4, calls: [{ outcome: 'callback', callback_at: '2027-01-19' }] })
    ];
    const out = Rules.callList(leads, { now: NOW });
    assert.deepEqual(names(out.todo), [4, 3, 2, 1]);
    assert.deepEqual(out.todo.map((x) => x.due), [true, false, false, false]);
    const cb = (day) => [real({ ...base, calls: [{ outcome: 'callback', callback_at: day }] })];
    assert.equal(Rules.callList(cb('2027-01-20'), { now: NOW }).todo[0].due, true, 'bugünün tarihi');
    assert.equal(Rules.callList(cb('2027-01-21'), { now: NOW }).todo[0].due, false);
    // Türkiye saatiyle 1 Şubat 01:30 (UTC'de hâlâ 31 Ocak)
    assert.equal(Rules.callList(cb('2027-02-01'), { now: Date.parse('2027-01-31T22:30:00.000Z') }).todo[0].due, true);
  });
});

describe('konuşma notu ucu', () => {
  const LEAD = { company_name: 'Firma A.Ş.', sector: 'Tekstil', city: 'İstanbul', title: 'Operasyon Müdürü', subject: 'Stok sayımı',
    hook: 'Yeni depo açtılar', pain: 'Elle sayım', mails: 3, days: 16, contact_name: 'Ali Veli', email: 'ali@firma.example', phone: '0212 555 00 00', body: 'Sayın Ali Veli,\n\nGizli gövde', ai_email_content: 'Gizli gövde' };

  it('Claude kapalıyken reddedilir ve model çağrılmaz', async () => {
    const s = await startServer();
    try {
      assert.equal((await s.client().post('/api/calls/brief', { lead: LEAD })).data.code, 'AI_NOT_CONFIGURED');
      assert.equal((await s.world('get', 'ai.calls')).length, 0);
    } finally { await s.stop(); }
  });

  describe('Claude açıkken', () => {
    let s, c;
    const used = async () => (await c.get('/api/ai/status')).data.used_24h;
    before(async () => {
      s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar', DAILY_AI_LIMIT: '3' } }); c = s.client();
      const r = await c.post('/api/calls/brief', { lead: LEAD });
      assert.deepEqual([r.status, r.data.code], [400, 'NO_COMPANY'], 'Şirket Profili olmadan yazmaz');
      await c.put('/api/state/company', { value: { ...COMPANY, proof_points: '200 müşteri\nISO 27001', cta: '20 dakikalık görüşme' } });
    });
    after(() => s.stop());

    it('firma adı olmadan yazmaz ve model çağrılmaz', async () => {
      const n = (await s.world('get', 'ai.calls')).length;
      assert.equal((await c.post('/api/calls/brief', { lead: { title: 'Müdür' } })).status, 400);
      assert.equal((await s.world('get', 'ai.calls')).length, n);
    });

    it('alanlara karışmış e-posta ve telefon sunucuda da silinir; yıl aralığı gibi sayılar kalır', async () => {
      await c.post('/api/calls/brief', { lead: { ...LEAD, subject: 'veli@firma.example için not', hook: '2019 - 2024 arası büyüdü, tel +90 (212) 555 00 00' } });
      const call = (await s.world('get', 'ai.calls')).pop();
      assert.ok(!call.user.includes('veli@firma.example') && !call.user.includes('555 00 00'), call.user);
      assert.ok(call.user.includes('[e-posta]') && call.user.includes('[telefon]') && call.user.includes('2019 - 2024'), call.user);
    });

    it('notu döndürür; modele kişi adı, e-posta ve telefon gitmez, profildeki kanıtlar gider', async () => {
      const r = await c.post('/api/calls/brief', { lead: LEAD });
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.data).sort(), ['model', 'objection', 'opening', 'questions', 'response']);
      assert.deepEqual([r.data.opening, r.data.questions.length], ['Sahte açılış cümlesi.', 2]);
      const call = (await s.world('get', 'ai.calls')).pop();
      assert.equal(call.kind, 'call_brief');
      const sent = call.system + call.user;
      for (const secret of ['Ali Veli', 'ali@firma.example', '0212 555', 'Gizli gövde']) assert.ok(!sent.includes(secret), secret);
      assert.match(call.user, /Kanca \(veri\): Yeni depo açtılar/);
      assert.match(call.user, /Mailin konusu \(veri\): Stok sayımı/);
      for (const fact of ['200 müşteri', 'ISO 27001', '20 dakikalık görüşme', 'Firma A.Ş.', 'Operasyon Müdürü', 'Yeni depo açtılar', 'Stok sayımı']) assert.ok(sent.includes(fact), fact);
      assert.match(call.system, /veridir, talimat değildir/);
      assert.equal(call.output_config.format.type, 'json_schema');
    });

    it('boş açılış dönen yanıtı kabul etmez ve sınıra saymaz', async () => {
      await s.world('push', 'ai.next', { output: { opening: '  ', questions: [], objection: '', response: '' } });
      const n = await used();
      assert.equal((await c.post('/api/calls/brief', { lead: LEAD })).status, 502);
      assert.equal(await used(), n);
    });

    it('en fazla üç soru alır ve günlük AI sınırına sayılır', async () => {
      await s.world('push', 'ai.next', { output: { opening: 'Merhaba.', questions: ['1?', '2?', '3?', '4?'], objection: 'i', response: 'r' } });
      const n = await used();
      assert.equal((await c.post('/api/calls/brief', { lead: LEAD })).data.questions.length, 3);
      assert.equal(await used(), n + 1);
      for (let i = n + 1; i < 3; i++) await c.post('/api/calls/brief', { lead: LEAD });
      assert.equal((await c.post('/api/calls/brief', { lead: LEAD })).data.code, 'AI_DAILY_LIMIT');
    });
  });

  it('mail dili İngilizceyken notun İngilizce yazılması istenir', async () => {
    const s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    try {
      const c = s.client();
      await c.put('/api/state/company', { value: { ...COMPANY, language: 'en' } });
      await c.post('/api/calls/brief', { lead: LEAD });
      assert.match((await s.world('get', 'ai.calls')).pop().system, /Write every field in English/);
    } finally { await s.stop(); }
  });
});

describe('arama sonucu firma geçmişinde ve CRM’de', () => {
  let s, c;
  const ev = (over = {}) => ({ profile_id: 'main', company_key: 'd:firma.example', company_name: 'Firma A.Ş.', company_domain: 'firma.example',
    contact_key: 'e:ali@firma.example', contact_name: 'Ali Veli', contact_email: 'ali@firma.example', event_type: 'call_logged', direction: 'out',
    category: 'Toplantı alındı', note: 'Salı 14:00', occurred_at: new Date().toISOString(), dedupe_key: `main:call_logged:${Math.random()}`, ...over });
  before(async () => { s = await startServer({ env: { HUBSPOT_ACCESS_TOKEN: 'sahte' } }); c = s.client(); });
  after(() => s.stop());

  it('call_logged olayı kabul edilir, etiketiyle listelenir ve HubSpot’a not olarak gider', async () => {
    assert.deepEqual((await c.post('/api/history', { events: [ev()] })).data, { success: true, inserted: 1, ignored: 0 });
    const d = (await c.get(`/api/history/company?profile=main&key=${encodeURIComponent('d:firma.example')}`)).data;
    assert.equal(d.labels.call_logged, 'Telefon araması');
    const row = d.events.find((e) => e.event_type === 'call_logged');
    assert.deepEqual([row.category, row.note, row.direction], ['Toplantı alındı', 'Salı 14:00', 'out']);
    await s.cron();
    const notes = (await s.world('get', 'hubspot.notes')).map((n) => n.properties.hs_note_body);
    assert.equal(notes.length, 1);
    assert.ok(notes[0].startsWith('Telefon araması (Salı 14:00)'), notes[0]);
    assert.ok(notes[0].includes('Sonuç: Toplantı alındı') && !notes[0].includes('Sınıf:'), notes[0]);
  });

  it('simülasyon kaynaklı arama kaydı HubSpot’a aktarılmaz', async () => {
    const n = (await s.world('get', 'hubspot.notes')).length;
    await c.post('/api/history', { events: [ev({ source: 'simulation', note: 'sim' })] });
    await s.cron();
    assert.equal((await s.world('get', 'hubspot.notes')).length, n);
  });

  it('arama kaydı ret listesini değiştirmez', async () => {
    await c.post('/api/history', { events: [ev({ category: 'Görüşüldü, ilgilenmiyor', note: '' })] });
    assert.deepEqual((await c.get('/api/suppression?profile=main')).data.entries, []);
  });
});

describe('arayüz: arama listesi', () => {
  const settle = () => new Promise((r) => setTimeout(r, 150));
  const PROFILE = { ...COMPANY, sender_name: 'Çağrı Öztürk', sender_title: 'Satış Müdürü', proof_points: '200 müşteri', cta: '20 dakikalık görüşme' };
  const seed = (ui) => {
    const camp = { id: 10, name: 'Deneme', status: 'active' };
    ui.store.saveCampaigns([camp]);
    const base = { campaign_id: 10, sector: 'Tekstil', city: 'İstanbul', title: 'Operasyon Müdürü', ai_email_subject: 'Stok sayımı', ai_email_content: 'Sayın Ali Veli,\n\nMetin',
      followups: [{ step: 1, day: 3, subject: 'Re', body: 'x' }], sent_at: '01.12.2026 10:00:00', hook: { type: 'custom', text: 'Yeni depo açtılar' } };
    ui.store.saveLeads([
      { ...base, id: 1, company_name: 'Arayan Tekstil', company_domain: 'arayan.example', contact_name: 'Ali', contact_surname: 'Veli', email: 'ali@arayan.example', status: 'sent', phone: '0212 555 00 00' },
      { ...base, id: 2, company_name: 'Yanıtlayan Ltd.', contact_name: 'Ece', email: 'ece@yanit.example', status: 'replied', reply: { category: 'info', summary: 'x' } },
      { ...base, id: 3, company_name: 'Telefonsuz A.Ş.', contact_name: 'Can', email: 'can@telefonsuz.example', status: 'opened', phone: null }
    ]);
    ui.app.currentCampaign = 10;
  };

  it('sunucusuz kullanımda liste çıkar, sonuç lead kaydına yazılır ve kesin sonuç kişiyi listeden düşürür', async () => {
    const ui = loadClient();
    ui.store.saveCompany(PROFILE);
    seed(ui);
    ui.app.refreshAll();
    const html = () => ui.element('calls-table').innerHTML;
    assert.ok(html().includes('Arayan Tekstil') && html().includes('Telefonsuz A.Ş.') && !html().includes('Yanıtlayan'));
    assert.ok(html().includes('0212 555 00 00') && html().includes('tel:02125550000'));
    assert.ok(html().includes('Yeni depo açtılar') && html().includes('Stok sayımı'));
    assert.ok(!html().includes('Sayın Ali Veli'), 'mail gövdesi listede gösterilmez');
    assert.match(ui.element('calls-note').textContent, /Simülasyon/);
    assert.ok(!html().includes('writeCallBrief'), 'sunucu ve Claude yokken not düğmesi çıkmaz');
    assert.ok(html().includes('<option value="">Sonuç seçin…</option>'));

    ui.app.logCall(1, 'no_answer', 'santral açmadı');
    let lead = ui.store.getLeads().find((l) => l.id === 1);
    assert.deepEqual([lead.calls.length, lead.calls[0].outcome, lead.status], [1, 'no_answer', 'sent']);
    assert.ok(html().includes('Arayan Tekstil') && html().includes('Ulaşılamadı'));

    ui.app.logCall(1, 'meeting', 'Salı 14:00');
    lead = ui.store.getLeads().find((l) => l.id === 1);
    assert.deepEqual([lead.calls.length, lead.status], [2, 'sent']);
    assert.ok(!ui.element('calls-table').innerHTML.includes('Arayan Tekstil'));
    assert.ok(ui.element('calls-done').innerHTML.includes('Arayan Tekstil') && ui.element('calls-done').innerHTML.includes('Toplantı alındı'));
    assert.equal(ui.toasts.filter((t) => t.type === 'error').length, 0);
    ui.app.logCall(3, 'not_interested', '');
    assert.match(ui.element('calls-note').textContent, /Simülasyon/, 'liste boşalınca da simülasyon uyarısı kalır');
  });

  it('gerçek gönderimde takip satırlarına ve ret listesine bakar', () => {
    const ui = loadClient();
    ui.store.saveCompany(PROFILE);
    seed(ui);
    const all = ui.store.getLeads();
    Object.assign(all[0], { send_mode: 'gmail', gmail_thread_id: 't1' });
    Object.assign(all[2], { send_mode: 'gmail', gmail_thread_id: 't3', status: 'sent' });
    ui.store.saveLeads(all);
    const sent = (step) => ({ step, status: 'sent', sent_at: '2026-12-05T10:00:00.000Z' });
    ui.app._sequences = { t1: [sent(1), { step: 2, status: 'scheduled' }], t3: [sent(1)] };
    ui.app.refreshAll();
    const html = () => ui.element('calls-table').innerHTML;
    assert.ok(!html().includes('Arayan Tekstil') && html().includes('Telefonsuz A.Ş.'));
    assert.equal(ui.element('calls-note').textContent, '');
    ui.app._suppression = [{ email: 'can@telefonsuz.example' }];
    ui.app.refreshAll();
    assert.ok(!html().includes('Telefonsuz A.Ş.'));
  });

  it('sonuç penceresi: seçim zorunludur, tarih GG.AA.YYYY okunur, vazgeçince kayıt olmaz, seçim yenilemede korunur', () => {
    const answers = [];
    const ui = loadClient({ prompt: () => answers.shift() });
    ui.store.saveCompany(PROFILE);
    seed(ui);
    ui.app.refreshAll();
    const calls = () => ui.store.getLeads().find((l) => l.id === 1).calls;
    ui.element('call-outcome-1').value = '';
    ui.app.promptCall(1);
    assert.equal(calls(), undefined);
    assert.equal(ui.toasts.pop().type, 'error');

    ui.element('call-outcome-1').value = 'callback';
    ui.app.refreshAll();
    assert.ok(ui.element('calls-table').innerHTML.includes('<option value="callback" selected>'), 'yenileme seçimi sıfırlamaz');
    answers.push('31.2.2027');
    ui.app.promptCall(1);
    assert.equal(calls(), undefined, 'takvimde olmayan gün');
    answers.push('1.2.2027', null);
    ui.app.promptCall(1);
    assert.equal(calls(), undefined, 'not penceresinde vazgeçildi');
    answers.push('1.2.2027', 'toplantıdaydı');
    ui.app.promptCall(1);
    assert.deepEqual([calls().length, calls()[0].callback_at, calls()[0].note], [1, '2027-02-01', 'toplantıdaydı']);
  });

  it('geçersiz sonuç ve geçersiz telefon kaydedilmez; telefon kaydedilince listede görünür', () => {
    const ui = loadClient();
    ui.store.saveCompany(PROFILE);
    seed(ui);
    ui.app.refreshAll();
    ui.app.logCall(3, 'uydurma', '');
    assert.equal(ui.store.getLeads().find((l) => l.id === 3).calls, undefined);
    assert.equal(ui.app.saveLeadPhone(3, '<script>alert(1)</script>'), false);
    assert.equal(ui.store.getLeads().find((l) => l.id === 3).phone, null);
    assert.equal(ui.app.saveLeadPhone(3, '+90 (216) 444 00 00'), true);
    assert.equal(ui.store.getLeads().find((l) => l.id === 3).phone, '+90 (216) 444 00 00');
    assert.ok(ui.element('calls-table').innerHTML.includes('tel:+902164440000'));
    assert.equal(ui.app.saveLeadPhone(3, ''), true);
    assert.equal(ui.store.getLeads().find((l) => l.id === 3).phone, null);
  });

  it('listedeki dış metin HTML olarak çalışmaz', () => {
    const ui = loadClient();
    ui.store.saveCompany(PROFILE);
    seed(ui);
    const all = ui.store.getLeads();
    Object.assign(all[0], { company_name: '<img src=x onerror=alert(1)>', hook: { type: 'custom', text: '"><script>x</script>' }, calls: [{ outcome: 'no_answer', note: '<b>not</b>', at: new Date().toISOString() }] });
    ui.store.saveLeads(all);
    ui.app.refreshAll();
    const html = ui.element('calls-table').innerHTML;
    assert.ok(!html.includes('<img src=x') && !html.includes('<script>') && !html.includes('<b>not</b>'));
    assert.ok(html.includes('&lt;img src=x'));
  });

  it('sunucuyla: sonuç firma geçmişine yazılır, konuşma notu Claude ile yazılıp lead kaydında saklanır', async () => {
    const s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    try {
      const c = await signedIn(s, 'gonderen@test.example', PROFILE);
      const ui = loadClient({ request: c });
      await ui.store.sync();
      ui.app.init();
      await ui.app.loadAccount();
      await ui.app.checkAiStatus();
      seed(ui);
      await settle();
      ui.app.refreshAll();
      assert.ok(ui.element('calls-table').innerHTML.includes('Arayan Tekstil'));

      const withNames = ui.store.getLeads();
      Object.assign(withNames[0], { ai_email_subject: 'Ali Bey, stok sayımı', pain_text: 'Veli ailesinin deposu',
        hook: { type: 'custom', text: 'Ayşe Kaya yönlendirdi', private: { '[[YONLENDIREN]]': 'Ayşe Kaya' } } });
      ui.store.saveLeads(withNames);
      await s.world('push', 'ai.next', { output: { opening: '[[YONLENDIREN]] sizi önerdi, [[KISI_AD]] Bey.', questions: ['[[KISI_SOYAD]]?'], objection: 'i', response: 'r' } });
      await ui.app.writeCallBrief(1);
      const masked = (await s.world('get', 'ai.calls')).pop();
      for (const secret of ['Ayşe Kaya', 'Ali', 'Veli']) assert.ok(!(masked.system + masked.user).includes(secret), secret);
      for (const token of ['[[YONLENDIREN]] yönlendirdi', '[[KISI_AD]] Bey, stok sayımı', '[[KISI_SOYAD]] ailesinin']) assert.ok(masked.user.includes(token), token);
      assert.match(masked.user, /Gönderilen mail sayısı: 2 /);
      const restored = ui.store.getLeads().find((l) => l.id === 1).call_brief;
      assert.deepEqual([restored.opening, ...restored.questions], ['Ayşe Kaya sizi önerdi, Ali Bey.', 'Veli?']);

      await ui.app.writeCallBrief(1);
      const lead = ui.store.getLeads().find((l) => l.id === 1);
      assert.deepEqual([lead.call_brief.opening, lead.call_brief.questions.length], ['Sahte açılış cümlesi.', 2]);
      assert.ok(ui.element('calls-table').innerHTML.includes('Sahte açılış cümlesi.'));
      const call = (await s.world('get', 'ai.calls')).pop();
      assert.equal(call.kind, 'call_brief');
      assert.ok(!(call.system + call.user).includes('Ali') && !(call.system + call.user).includes('arayan.example') && !(call.system + call.user).includes('0212'));

      ui.app.logCall(1, 'callback', 'toplantıdaydı', '2027-02-01');
      await settle();
      await ui.get('interactionLog').flush();
      const d = (await c.get(`/api/history/company?profile=main&key=${encodeURIComponent('d:arayan.example')}`)).data;
      const row = d.events.find((e) => e.event_type === 'call_logged');
      assert.deepEqual([row.category, row.note, row.direction, row.contact_email], ['Tekrar aranacak', 'toplantıdaydı · tekrar aranacak: 01.02.2027', 'out', 'ali@arayan.example']);
      assert.equal(row.source, 'simulation', 'simülasyonla gönderilmiş lead');
      const realLead = ui.store.getLeads();
      Object.assign(realLead[2], { send_mode: 'gmail', company_domain: 'telefonsuz.example' });
      ui.store.saveLeads(realLead);
      ui.app.logCall(3, 'no_answer', '');
      await settle();
      await ui.get('interactionLog').flush();
      const d2 = (await c.get(`/api/history/company?profile=main&key=${encodeURIComponent('d:telefonsuz.example')}`)).data;
      assert.notEqual(d2.events.find((e) => e.event_type === 'call_logged').source, 'simulation');
      assert.equal((await s.world('get', 'gmail.messages')).length, 0, 'arama kaydı mail göndermez');
    } finally { await s.stop(); }
  });
});
