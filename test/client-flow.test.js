// Uçtan uca akış: arayüz betiği (sahte DOM ile) gerçek sunucuya, sunucu da sahte Gmail ve Claude'a bağlanır.
// Kullanıcının yaptığı adımlar aynı işlevlerle yürütülür: lead ekle → çakışma kontrolü → mail üret → onayla → gönder → yanıt al.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const SENDER = 'gonderen@test.example';
const PROFILE = { ...COMPANY, sender_name: 'Çağrı Öztürk', sender_title: 'Satış Müdürü' };
const settle = () => new Promise((r) => setTimeout(r, 120)); // bekleyen kayıtların sunucuya ulaşması için
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;

async function openUi(s, c) {
  const ui = loadClient({ request: c });
  await ui.store.sync();
  ui.app.init();
  await ui.app.loadAccount();
  await ui.app.checkAiStatus();
  await ui.app.loadSuppression();
  await settle();
  return ui;
}

describe('uçtan uca: üretimden yanıta', () => {
  let s, c, ui, app, byCompany;
  const leads = () => ui.store.getLeads();
  const find = (company) => leads().find((l) => l.company_name.startsWith(company));
  const sentTo = async (email) => (await s.world('get', 'gmail.messages')).filter((m) => header(m, 'To') === email);

  before(async () => {
    s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    c = await signedIn(s, SENDER, PROFILE);
    ui = await openUi(s, c);
    app = ui.app;
    ui.store.saveExistingCustomers([{ company_name: 'Mega Ambalaj', domain: '' }]);
    app._addCampaign('Kasım kampanyası', { sector: 'tekstil, e-ticaret', target_titles: 'Operasyon Müdürü', location: 'İstanbul', pain_points: 'stok takibi' });
    app.generateSampleLeads();
    app.runDomainCheck();
    byCompany = (name) => find(name).id;
  });
  after(() => s.stop());

  it('mevcut müşteri çakışan lead için mail üretilmez; diğerleri Claude ile takipleriyle üretilir', async () => {
    assert.equal(find('Mega Ambalaj').domain_conflict, true);
    await app.generateEmails();
    const ready = leads().filter((l) => l.status === 'email_ready');
    assert.equal(ready.length, 7);
    assert.equal(find('Mega Ambalaj').ai_email_content, null);
    assert.ok(ready.every((l) => l.email_engine === 'ai' && l.followups.length === 2 && !l.human_approved));
    assert.match(find('Modazen').ai_email_content, /^Sayın Serkan Aydın,\n\nBirinci paragraf\./);
    const calls = await s.world('get', 'ai.calls');
    assert.equal(calls.length, 7);
    assert.ok(!calls.some((x) => /Serkan|Aydın|serkan\.aydin@/.test(x.user + x.system)), 'kişi adı ve e-postası Claude\'a gitmez');
  });

  it('insan onayı olmadan hiçbir mail gitmez', async () => {
    await app.sendEmails();
    assert.equal((await s.world('get', 'gmail.messages')).length, 0);
    assert.ok(leads().every((l) => l.status !== 'sent'));
  });

  it('yalnızca onaylananlar gider; alt bilgi eklenir, takipler onaylandığı hâliyle zamanlanır', async () => {
    // Modazen: pencereden onay, 1. takip düzenlenmiş. DigiTrend: takip kapalı. Bulutsoft: toplu onay.
    app.openEmailModal(byCompany('Modazen'));
    ui.element('modal-followup-0').value = 'Sayın Serkan Aydın,\n\nDüzenlenmiş takip.\n\nSaygılarımla,\nÇağrı Öztürk';
    ui.element('modal-followup-1').value = find('Modazen').followups[1].body;
    ui.element('modal-followups-on').checked = true;
    app.approveEmail();
    app.openEmailModal(byCompany('DigiTrend'));
    ui.element('modal-followup-0').value = find('DigiTrend').followups[0].body;
    ui.element('modal-followup-1').value = find('DigiTrend').followups[1].body;
    ui.element('modal-followups-on').checked = false;
    app.approveEmail();
    app.selectedEmailIds = new Set([byCompany('Bulutsoft')]);
    app.bulkApprove();

    await app.sendEmails();
    await settle();
    const messages = await s.world('get', 'gmail.messages');
    assert.deepEqual(messages.map((m) => header(m, 'To')).sort(), ['ayse.yildirim@bulutsoft.example', 'serkan.aydin@modazen.example', 'zeynep.korkmaz@digitrend.example']);
    for (const m of messages) {
      assert.match(m.text, new RegExp(`\\n\\n—\\nAcme Yazılım · Örnek Mah\\. 1, İstanbul\\n${COMPANY.optout_text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\nListeden çık: http://127\\.0\\.0\\.1:\\d+/u/\\S+$`), 'alt bilgi ve çıkış bağlantısı mailin sonunda');
      assert.equal(header(m, 'From'), `Çağrı Öztürk <${SENDER}>`);
    }
    const modazen = find('Modazen');
    assert.deepEqual([modazen.status, modazen.send_mode, Boolean(modazen.gmail_thread_id)], ['sent', 'gmail', true]);
    assert.equal(find('Anadolu Makine').status, 'email_ready', 'onaylanmayan lead beklemede kalır');

    const sched = (lead) => s.db().prepare('SELECT step, body, subject, status FROM scheduled_sends WHERE thread_id = ? ORDER BY step').all(lead.gmail_thread_id);
    const fu = sched(modazen);
    assert.deepEqual(fu.map((x) => [x.step, x.status, x.subject]), [[1, 'scheduled', `Re: ${modazen.ai_email_subject}`], [2, 'scheduled', `Re: ${modazen.ai_email_subject}`]]);
    assert.match(fu[0].body, /Düzenlenmiş takip\.[\s\S]*Listeden çıkar/);
    assert.equal(sched(find('DigiTrend')).length, 0, 'takibi kapatılan lead için zamanlama yok');
    assert.equal(sched(find('Bulutsoft')).length, 2);
    assert.equal(app.sequenceLabel(modazen).startsWith('Takip 0/2 · sonraki '), true);

    const hist = s.db().prepare("SELECT company_key, event_type FROM interaction_history WHERE event_type = 'email_sent' ORDER BY company_key").all();
    assert.deepEqual(hist.map((h) => h.company_key), ['d:bulutsoft.example', 'd:digitrend.example', 'd:modazen.example']);
  });

  it('gelen yanıtlar leade işlenir: sınıf, temsilci, ret listesi, bounce ve takip durumu', async () => {
    const [modazen, digitrend, bulutsoft] = [find('Modazen'), find('DigiTrend'), find('Bulutsoft')];
    await s.world('gmailIncoming', { account: SENDER, threadId: modazen.gmail_thread_id, from: 'Serkan Aydın <serkan.aydin@modazen.example>', text: 'Merhaba, perşembe günü görüşelim.' });
    await s.world('gmailIncoming', { account: SENDER, threadId: digitrend.gmail_thread_id, from: 'zeynep.korkmaz@digitrend.example', text: 'Lütfen beni listeden çıkarın.' });
    await s.world('gmailIncoming', { account: SENDER, threadId: bulutsoft.gmail_thread_id, from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', text: 'Address not found' });
    await app.checkGmailReplies();
    await settle();

    const m = find('Modazen');
    assert.deepEqual([m.status, m.reply.category, m.reply.engine, m.reply.priority, m.assigned_rep], ['replied', 'interested', 'ai', 'Sıcak', 'Çağrı Öztürk']);
    assert.equal(app.sequenceLabel(m), 'Takip durdu (yanıt geldi)');
    const d = find('DigiTrend');
    assert.deepEqual([d.status, d.reply.category, d.do_not_contact], ['replied', 'unsubscribe', true]);
    assert.equal(app.isSuppressed('Zeynep.Korkmaz@digitrend.example'), true);
    assert.equal(find('Bulutsoft').status, 'bounced');
    assert.equal(app.sequenceLabel(find('Bulutsoft')), 'Takip durdu (mail ulaşmadı)');

    const metrics = app.sendMetrics(leads());
    assert.deepEqual([metrics.mode, metrics.sent, metrics.bounced, metrics.replied, metrics.positive, metrics.openRate], ['real', 3, 1, 2, 1, null]);
  });

  it('sayfa yenilenince ve yanıtlar tekrar kontrol edilince geçmişe çift kayıt düşmez', async () => {
    const count = () => s.db().prepare("SELECT event_type, COUNT(*) AS n FROM interaction_history GROUP BY event_type ORDER BY event_type").all().map((r) => `${r.event_type}:${r.n}`);
    const before = count();
    assert.ok(before.includes('reply_received:2') && before.includes('email_bounced:1') && before.includes('opt_out:1'), before.join(' '));
    const again = await openUi(s, c);
    assert.equal(again.store.getLeads().find((l) => l.company_name.startsWith('Modazen')).status, 'replied', 'durum sunucudan geri yüklendi');
    await again.app.checkGmailReplies();
    await settle();
    assert.deepEqual(count(), before);
  });

  it('ret listesindeki kişiye yeni kampanyada da mail üretilmez ve gönderilmez', async () => {
    app._addCampaign('İkinci kampanya', { sector: 'e-ticaret', target_titles: 'Genel Müdür' });
    app.generateSampleLeads();
    app.runDomainCheck();
    const again = leads().find((l) => l.campaign_id === app.currentCampaign && l.email === 'zeynep.korkmaz@digitrend.example');
    assert.deepEqual([again.suppressed, again.domain_conflict], [true, true]);
    // İlk kampanyada yazılmış kişi (Modazen) ikinci kampanyada "daha önce yazıldı" olarak elenir; yazılmamış olan elenmez.
    const inSecond = (name) => leads().find((l) => l.campaign_id === app.currentCampaign && l.company_name.startsWith(name));
    assert.deepEqual([Boolean(inSecond('Modazen').already_contacted), inSecond('Modazen').domain_conflict], [true, true]);
    assert.deepEqual([inSecond('YeniNesil').already_contacted, inSecond('YeniNesil').domain_conflict], [undefined, false]);
    await app.generateEmails();
    assert.equal(leads().find((l) => l.id === again.id).ai_email_content, null);
    assert.equal((await sentTo('zeynep.korkmaz@digitrend.example')).length, 1, 'yalnızca ilk kampanyadaki mail');
  });

  it('"kişi şirketten ayrıldı" işareti bekleyen takipleri iptal eder', async () => {
    const lead = leads().find((l) => l.campaign_id === app.currentCampaign && l.company_name.startsWith('YeniNesil'));
    app.selectedEmailIds = new Set([lead.id]);
    app.bulkApprove();
    await app.sendEmails();
    await settle();
    const sent = leads().find((l) => l.id === lead.id);
    assert.equal(sent.status, 'sent');
    await app.setContactLeft(lead.id, true);
    await settle();
    const rows = s.db().prepare('SELECT status, reason FROM scheduled_sends WHERE thread_id = ?').all(sent.gmail_thread_id);
    assert.deepEqual(rows.map((r) => `${r.status}:${r.reason}`), ['cancelled:kişi ayrıldı', 'cancelled:kişi ayrıldı']);
  });
});

describe('sıfırlama ve eski tarayıcı kopyası', () => {
  it('başka bir tarayıcıda kalan eski veri sıfırlanan kampanyaları geri getirmez', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s, SENDER, PROFILE);
      const first = await openUi(s, c);
      first.app._addCampaign('Eski kampanya', {});
      first.app.generateSampleLeads();
      await settle();
      const second = await openUi(s, c);
      assert.equal(second.store.getLeads().length, 8);

      const serverLeads = async () => (await c.get('/api/records?profile=main')).data.leads.length;
      assert.equal(await serverLeads(), 8);
      await first.store.resetAll();
      assert.equal(await serverLeads(), 0);
      assert.equal((await c.get('/api/state')).data.company.name, 'Acme Yazılım', 'Şirket Profili korunur');

      await second.store.sync();
      await settle();
      assert.equal(second.store.getLeads().length, 0, 'eski yerel kopya silindi');
      assert.equal(await serverLeads(), 0, 've sunucuya geri yüklenmedi');
    } finally { await s.stop(); }
  });
});

describe('uçtan uca: Apollo dışı leadlerde kanca', () => {
  let s, c, ui, app, answer;
  const leads = () => ui.store.getLeads();
  const find = (company) => leads().find((l) => l.company_name === company);
  const monthsAgo = (n) => { const d = new Date(); d.setMonth(d.getMonth() - n); return d.toISOString().slice(0, 10); };

  before(async () => {
    s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar', APOLLO_API_KEY: 'sahte' } });
    c = await signedIn(s, SENDER, PROFILE);
    ui = loadClient({ request: c, prompt: () => answer });
    await ui.store.sync();
    ui.app.init();
    await ui.app.checkAiStatus();
    app = ui.app;
    app._addCampaign('CSV kampanyası', { target_titles: 'Operasyon Müdürü' });
    await s.world('set', 'apollo.matches', {
      'elif@sinyalli.example': { id: 'ap1', first_name: 'Elif', last_name: 'Kaya', email: 'elif@sinyalli.example', title: 'Operasyon Müdürü',
        organization: { name: 'Sinyalli Lojistik', primary_domain: 'sinyalli.example', estimated_num_employees: 90, industry: 'logistics' },
        employment_history: [{ current: true, start_date: monthsAgo(4) }] },
      'can@notlu.example': { id: 'ap2', first_name: 'Can', last_name: 'Demir', email: 'can@notlu.example',
        organization: { name: 'Notlu Tekstil', primary_domain: 'notlu.example', organization_headcount_twelve_month_growth: 0.3 } }
    });
  });
  after(() => s.stop());

  it('CSV\'deki "kanca" sütunu kaynağıyla birlikte kancaya dönüşür', () => {
    app.importLeadsCsv({ value: '', files: [{ text: [
      'Firma;Ad;Soyad;Unvan;E-posta;Kanca',
      'Sinyalli Lojistik;Elif;Kaya;Operasyon Müdürü;elif@sinyalli.example;',
      'Notlu Tekstil;Can;Demir;Genel Müdür;can@notlu.example;"Geçen ay İzmir\'de ikinci deponuzu açtığınızı okudum."',
      'Sessiz A.Ş.;Ece;Ak;Müdür;ece@sessiz.example;'
    ].join('\n') }] });
    assert.equal(leads().length, 3);
    assert.equal(find('Sinyalli Lojistik').hook, null);
    const h = find('Notlu Tekstil').hook;
    assert.deepEqual([h.type, h.text, h.source], ['custom', "Geçen ay İzmir'de ikinci deponuzu açtığınızı okudum.", 'CSV dosyanızdaki "kanca" sütunu']);
  });

  it('Apollo\'da bulunan leade sinyal ve kanca eklenir; kullanıcının kendi kancası korunur', async () => {
    await app.enrichSignals();
    const sinyalli = find('Sinyalli Lojistik');
    assert.deepEqual([sinyalli.hook.type, sinyalli.signals.months_in_role, sinyalli.employee_count, sinyalli.sector], ['new_role', 4, 90, 'logistics']);
    assert.match(sinyalli.hook.text, /Sinyalli Lojistik'te Operasyon Müdürü görevine yaklaşık 4 ay önce başladığınızı gördüm/);
    const notlu = find('Notlu Tekstil');
    assert.deepEqual([notlu.hook.type, notlu.hook_auto.type], ['custom', 'growth']);
    const sessiz = find('Sessiz A.Ş.');
    assert.deepEqual([sessiz.hook, sessiz.signals_checked], [null, true]);
    const calls = (await s.world('get', 'apollo.calls')).length;
    await app.enrichSignals();
    assert.equal((await s.world('get', 'apollo.calls')).length, calls, 'sorulmuş leadler tekrar sorulmaz (kredi harcanmaz)');
  });

  it('skor Apollo sinyaline bakar; kendi not skoru şişirmez', () => {
    const score = ui.get('scoreLead');
    const sig = (name) => score(find(name), {}).items.find((i) => i.label === 'Sinyal');
    assert.match(sig('Sinyalli Lojistik').note, /^YÜKSEK — Yeni göreve başlama/);
    assert.match(sig('Notlu Tekstil').note, /^YÜKSEK — Çalışan artışı/);
    assert.equal(sig('Sessiz A.Ş.'), undefined);
  });

  it('lead penceresinden yazılan kanca Apollo kancasının önüne geçer; silinince Apollo\'nunki geri gelir', () => {
    const id = find('Sinyalli Lojistik').id;
    answer = 'Geçen hafta Logitrans fuarında standınızda tanışmıştık.';
    app.editHook(id);
    assert.deepEqual([find('Sinyalli Lojistik').hook.type, find('Sinyalli Lojistik').hook_auto.type], ['custom', 'new_role']);
    answer = '   ';
    app.editHook(id);
    assert.deepEqual([find('Sinyalli Lojistik').hook.type, find('Sinyalli Lojistik').hook_auto], ['new_role', undefined]);
    answer = null; // İptal
    app.editHook(id);
    assert.equal(find('Sinyalli Lojistik').hook.type, 'new_role');
  });

  it('Claude\'a kancanın kaynağı doğru bildirilir; kancası olmayan lead için kanca gönderilmez', async () => {
    app.runDomainCheck();
    await app.generateEmails();
    const calls = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'email');
    const forCompany = (name) => calls.find((x) => x.user.includes(`Firma: ${name}`)).user;
    assert.match(forCompany('Notlu Tekstil'), /Kanca \(satış ekibinin bu alıcı hakkındaki kendi notu[^)]*\): Geçen ay İzmir'de ikinci deponuzu açtığınızı okudum\./);
    assert.match(forCompany('Sinyalli Lojistik'), /Kanca \(Apollo verisinden, doğrulanmış\): Sinyalli Lojistik'te/);
    assert.ok(!/Kanca/.test(forCompany('Sessiz A.Ş.')));
  });
});

describe('Claude çalışmazsa şablona düşüş kullanıcıdan gizlenmez', () => {
  let s, c, ui;
  before(async () => {
    s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    c = await signedIn(s, SENDER, PROFILE);
    ui = await openUi(s, c);
    ui.app._addCampaign('Kredisiz kampanya', { sector: 'tekstil', target_titles: 'Operasyon Müdürü' });
    ui.app.generateSampleLeads();
    ui.app.runDomainCheck();
  });
  after(() => s.stop());

  it('uyarı son ileti olarak kalır, "üretildi" iletisi onun üzerine yazılmaz', async () => {
    // Gerçek kurulumda görülen durum: kredi bitince API her çağrıyı 400 ile reddeder.
    for (let i = 0; i < 40; i++) await s.world('push', 'ai.next', { status: 400, type: 'invalid_request_error', error: 'Your credit balance is too low' });
    ui.toasts.length = 0;
    await ui.app.generateEmails();
    const made = ui.store.getLeads().filter((l) => l.ai_email_content);
    assert.ok(made.length > 0 && made.every((l) => l.email_engine === 'template'));
    const last = ui.toasts[ui.toasts.length - 1];
    assert.equal(last.type, 'error');
    assert.match(last.msg, /AI hatası nedeniyle şablonla üretildi; metinleri göndermeden önce gözden geçirin/);
    assert.match(last.msg, /Hata: Claude API kredisi yetersiz; Anthropic Console'dan kredi yükleyin$/, 'API\'nin ham gövdesi değil, okunur ileti');
  });
});
