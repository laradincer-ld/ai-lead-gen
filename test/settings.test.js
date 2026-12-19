// Kullanıcı ayarları ve yardımcı akışlar: ret metni seçimi, takip günleri, e-posta alan adı kontrolü,
// temsilci dağıtım kuralı, yeni yanıt bildirimi, firma geçmişinin HubSpot'a aktarımı.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const SENDER = 'gonderen@test.example';
const LEGACY = 'Bundan sonra e-posta almak istemiyorsanız bu e-postayı "Listeden çıkar" yazarak yanıtlamanız yeterli; adresinizi listemizden hemen çıkarırız.';
const LINK = 'Bundan sonra e-posta almak istemiyorsanız aşağıdaki bağlantıdan tek tıkla listeden çıkabilirsiniz.';
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;
const settle = () => new Promise((r) => setTimeout(r, 150));
const plain = (v) => JSON.parse(JSON.stringify(v));
const PROFILE = { name: 'Acme Yazılım', offering: 'Stok yönetimi yazılımı', address: 'Örnek Mah. 1, İstanbul', sender_name: 'Çağrı Öztürk' };

async function openUi(s, c, opts = {}) {
  const ui = loadClient({ request: c, ...opts });
  await ui.store.sync();
  ui.app.init();
  await ui.app.loadAccount();
  await ui.app.checkAiStatus();
  await settle();
  return ui;
}
// Örnek leadlerden birkaçını üretip onaylayıp gönderir.
async function sendSome(ui, names) {
  const app = ui.app;
  app._addCampaign('Kampanya', { target_titles: 'Operasyon Müdürü' });
  app.generateSampleLeads();
  app.runDomainCheck();
  await app.generateEmails();
  app.selectedEmailIds = new Set(names.map((n) => ui.store.getLeads().find((l) => l.company_name.startsWith(n)).id));
  app.bulkApprove();
  await app.sendEmails();
  await settle();
}

describe('ret metni kendiliğinden seçilir', () => {
  it('çıkış bağlantısı varken bağlantıyı anlatır; eski varsayılan metin kayıtlı olsa da yenisi kullanılır', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s, SENDER, { ...PROFILE, optout_text: LEGACY }); // eski sürümden kalan kayıt
      const ui = await openUi(s, c);
      assert.equal(ui.get('optoutText')(), LINK);
      assert.equal(ui.element('co-optout_text').value, LINK, 'Şirket Profili formunda geçerli metin görünür');
      await sendSome(ui, ['Modazen']);
      const [m] = await s.world('get', 'gmail.messages');
      assert.match(m.text, new RegExp(`\\n${LINK.replace(/[.]/g, '\\.')}\\nListeden çık: http://127\\.0\\.0\\.1:\\d+/u/\\S+$`));
      assert.ok(!m.text.includes('yazarak yanıtlamanız'), 'eski metin mailde yok');
    } finally { await s.stop(); }
  });

  it('bağlantı üretilemiyorsa (uygulama adresi tanımlı değil) yanıtlayarak çıkmayı anlatır', async () => {
    const s = await startServer({ auth: true, env: { APP_BASE_URL: '' } });
    try {
      const c = await signedIn(s, SENDER, PROFILE);
      const ui = await openUi(s, c);
      assert.equal(ui.get('optoutText')(), LEGACY);
      await sendSome(ui, ['Modazen']);
      const [m] = await s.world('get', 'gmail.messages');
      assert.ok(m.text.endsWith(LEGACY));
    } finally { await s.stop(); }
  });

  it('kullanıcının kendi yazdığı metin korunur; hazır metinler "otomatik" olarak saklanır', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s, SENDER, PROFILE);
      const ui = await openUi(s, c);
      const save = (text) => {
        for (const f of ['name', 'offering', 'sender_name', 'address']) ui.element(`co-${f}`).value = PROFILE[f];
        ui.element('co-followup_days').value = '3, 7';
        ui.element('co-rep_rule').value = 'region';
        ui.element('co-optout_text').value = text;
        ui.app.saveCompany();
      };
      save(LINK);
      assert.equal(ui.store.getCompany().optout_text, '');
      save('Listeden çıkmak için bize yazabilir ya da aşağıdaki bağlantıyı kullanabilirsiniz.');
      assert.equal(ui.get('optoutText')(), 'Listeden çıkmak için bize yazabilir ya da aşağıdaki bağlantıyı kullanabilirsiniz.');
      save('Teşekkürler.');
      assert.ok(ui.toasts.some((t) => /Ret metni/.test(t.msg)), 'çıkış yolunu söylemeyen metin kabul edilmez');
      // Gelen yanıtta alıntılanan alt bilgi (hangi metin olursa olsun) ve bağlantı satırı ret talebi sayılmaz.
      const quoted = `Perşembe görüşelim.\n\n> —\n> Acme\n> ${LINK}\n> Listeden çık: https://ornek.example/u/abc.def`;
      assert.equal(ui.get('classifyReply')(ui.get('stripOwnFooter')(quoted)).category, 'interested');
    } finally { await s.stop(); }
  });
});

describe('temsilci listesi', () => {
  // Gerçek kurulumda görüldü: "Ad Soyad adres bölge" virgülsüz yazılınca satırın tamamı ad sayıldı, e-posta boş kaldı
  // ve devir ile iç bildirim sessizce çalışmaz hâle geldi.
  it('virgülsüz ya da geçersiz adresli temsilci satırı kaydedilmez', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s, SENDER, PROFILE);
      const ui = await openUi(s, c);
      const save = (reps) => {
        for (const f of ['name', 'offering', 'sender_name', 'address']) ui.element(`co-${f}`).value = PROFILE[f];
        ui.element('co-followup_days').value = '3, 7';
        ui.element('co-rep_rule').value = 'region';
        ui.element('co-reps').value = reps;
        ui.toasts.length = 0;
        ui.app.saveCompany();
        return ui.toasts.filter((t) => t.type === 'error').map((t) => t.msg);
      };
      assert.match(save('Ayşe Demir ayse@acme.example İstanbul')[0], /Temsilci satırı.*Ayşe Demir.*virgül/);
      assert.match(save('Ayşe Demir, ayse@acme, İstanbul')[0], /Temsilci satırı.*e-posta/);
      assert.match(save('Ayşe Demir, İstanbul, ayse@acme.example')[0], /Temsilci satırı/);
      assert.equal(ui.store.getCompany().reps || '', PROFILE.reps || '', 'hatalı liste profile yazılmaz');
      assert.deepEqual(save('Ayşe Demir, ayse@acme.example, İstanbul\nCan Öz, , Ankara\nDeniz Ak'), []);
      assert.equal(ui.store.getSalesReps().length, 3, 'e-postasız temsilci (yalnızca ad) hâlâ kabul edilir');
    } finally { await s.stop(); }
  });
});

describe('takip günleri ayarı', () => {
  let s, c, ui;
  before(async () => {
    s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    c = await signedIn(s, SENDER, { ...PROFILE, followup_days: '5, 12' });
    ui = await openUi(s, c);
  });
  after(() => s.stop());

  it('günler Şirket Profili\'nden gelir, Claude\'a bildirilir ve zamanlamaya yansır', async () => {
    await sendSome(ui, ['Modazen']);
    const lead = ui.store.getLeads().find((l) => l.company_name.startsWith('Modazen'));
    assert.deepEqual(plain(lead.followups.map((f) => [f.step, f.day])), [[1, 5], [2, 12]]);
    const call = (await s.world('get', 'ai.calls'))[0];
    assert.match(call.system, /1\. takip \(5\. gün\)[\s\S]*2\. takip \(12\. gün\): 25-45 kelime\. Kibar bir kapanış/);
    const rows = s.db().prepare('SELECT step, due_at FROM scheduled_sends WHERE thread_id = ? ORDER BY step').all(lead.gmail_thread_id);
    assert.deepEqual(rows.map((r) => Math.round((new Date(r.due_at) - Date.now()) / 86400000)), [5, 12]);
  });

  it('tek bir mail için gün, o mailin penceresinden değiştirilebilir', async () => {
    const lead = ui.store.getLeads().find((l) => l.company_name.startsWith('DigiTrend'));
    ui.app.openEmailModal(lead.id);
    ui.element('modal-followup-0').value = lead.followups[0].body;
    ui.element('modal-followup-1').value = lead.followups[1].body;
    ui.element('modal-followup-day-0').value = '2';
    ui.element('modal-followup-day-1').value = '99'; // geçersiz: eski değer kalır
    ui.element('modal-followups-on').checked = true;
    ui.app.approveEmail();
    assert.deepEqual(plain(ui.store.getLeads().find((l) => l.id === lead.id).followups.map((f) => [f.step, f.day])), [[1, 2], [2, 12]]);
  });

  it('tek gün tek takip, boş alan takipsiz demektir; geçersiz değer kaydedilmez', async () => {
    const parse = ui.get('parseFollowupDays');
    assert.deepEqual(plain([parse('4'), parse(''), parse('3, 7'), parse('7 3'), parse('1,2,3'), parse('0'), parse('abc'), parse('61')]), [[4], [], [3, 7], null, null, null, null, null]);
    ui.store.saveCompany({ ...ui.store.getCompany(), followup_days: '4' });
    const email = await ui.get('composeEmail')({ company_name: 'Tek Takip A.Ş.', contact_name: 'Ali' }, { code: 'custom', painText: '', carrier: '', variant: 0 });
    assert.equal(email.followups.length, 1);
    assert.equal(email.followups[0].day, 4);
    const call = (await s.world('get', 'ai.calls')).pop();
    assert.match(call.system, /tam 1 adet/);
    ui.store.saveCompany({ ...ui.store.getCompany(), followup_days: '' });
    const none = await ui.get('composeEmail')({ company_name: 'Takipsiz A.Ş.', contact_name: 'Ali' }, { code: 'custom', painText: '', carrier: '', variant: 0 });
    assert.equal(none.followups.length, 0);
    assert.match((await s.world('get', 'ai.calls')).pop().system, /Takip maili yazma/);
  });
});

describe('elle eklenen yanıtın kanalı ve kişisi olmayan firmalar', () => {
  let s, c, ui;
  before(async () => {
    s = await startServer();
    c = s.client();
    await c.put('/api/state/company', { value: PROFILE });
    ui = await openUi(s, c);
    ui.app._addCampaign('K', {});
    ui.app.importLeadsCsv({ value: '', files: [{ text: 'Firma;E-posta;Domain\nKanal A.Ş.;ali@kanal.example;kanal.example\nKişisiz Ltd.;;kisisiz.example' }] });
  });
  after(() => s.stop());

  it('yanıtın geldiği kanal leade ve firma geçmişine yazılır', async () => {
    const all = ui.store.getLeads();
    const lead = all.find((l) => l.email === 'ali@kanal.example');
    lead.status = 'sent'; lead.sent_at = new Date().toLocaleString('tr-TR');
    ui.store.saveLeads(all);
    ui.element('manual-reply-lead').value = String(lead.id);
    ui.element('manual-reply-channel').value = 'WhatsApp';
    ui.element('manual-reply-text').value = 'Merhaba, ilgileniyoruz, detay gönderir misiniz?';
    await ui.app.addManualReply();
    const after = ui.store.getLeads().find((l) => l.id === lead.id);
    assert.equal(after.status, 'replied');
    assert.deepEqual([after.reply.source, after.reply.channel], ['manual', 'WhatsApp']);
    await ui.get('interactionLog').flush?.();
    const rows = s.db().prepare("SELECT source, note FROM interaction_history WHERE event_type = 'reply_received'").all();
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ source: 'manual', note: 'Kanal: WhatsApp' }]);
  });

  it('kişisi olmayan firmalar için pipeline üstünde kalıcı bir yönlendirme görünür', () => {
    ui.app.loadLeads();
    const note = ui.element('no-contact-note');
    assert.match(note.textContent, /1 firmanın kişisi yok/);
    assert.match(note.textContent, /Hunter anahtarı/);
  });
});

describe('e-posta alan adı kontrolü ve elle doğrulama', () => {
  let s, c, ui;
  before(async () => {
    s = await startServer();
    c = s.client();
    await c.put('/api/state/company', { value: PROFILE });
    await s.world('set', 'mx', { 'gercek.example': true, 'yavas.example': 'timeout' });
    ui = await openUi(s, c);
    ui.app._addCampaign('K', {});
    ui.app.importLeadsCsv({ value: '', files: [{ text: 'Firma;E-posta\nGerçek A.Ş.;ali@gercek.example\nGerçek A.Ş.;veli@gercek.example\nYazım Hatası Ltd.;ayse@gercek-degil.example\nYavaş A.Ş.;can@yavas.example' }] });
  });
  after(() => s.stop());
  const lead = (email) => ui.store.getLeads().find((l) => l.email === email);

  it('alan adı e-posta almıyorsa adres geçersiz sayılır; alıyorsa not düşülür; kontrol edilemeyene dokunulmaz', async () => {
    await ui.app.verifyEmails();
    assert.deepEqual([lead('ali@gercek.example').email_verified, lead('ali@gercek.example').domain_ok], ['pending', true]);
    assert.deepEqual([lead('ayse@gercek-degil.example').email_verified, lead('ayse@gercek-degil.example').email_note], ['invalid', 'alan adı e-posta almıyor']);
    assert.deepEqual([lead('can@yavas.example').email_verified, lead('can@yavas.example').domain_ok], ['pending', undefined]);
    assert.match(ui.app.emailWarning(lead('ali@gercek.example')), /alan adı e-posta alıyor; posta kutusu doğrulanmadı/);
    assert.match(ui.app.emailWarning(lead('ayse@gercek-degil.example')), /alan adı e-posta almıyor/);
    const r = await c.post('/api/leads/check-domains', { domains: ['gercek.example', 'GERCEK.example', 'kötü alan', 'x'] });
    assert.deepEqual(r.data.results, [{ domain: 'gercek.example', mx: true }], 'aynı alan adı bir kez sorulur, bozuk olanlar sorulmaz');
  });

  it('kullanıcı adresi biliyorsa "doğrulandı say" diyebilir; geçersiz adres için diyemez', () => {
    ui.app.confirmEmail(lead('veli@gercek.example').id);
    assert.deepEqual([lead('veli@gercek.example').email_verified, lead('veli@gercek.example').email_confirmed_by], ['valid', 'manual']);
    assert.match(ui.app.emailWarning(lead('veli@gercek.example')), /sizin onayınızla doğrulandı/);
    ui.app.confirmEmail(lead('ayse@gercek-degil.example').id);
    assert.equal(lead('ayse@gercek-degil.example').email_verified, 'invalid');
  });
});

describe('temsilci dağıtım kuralı', () => {
  const reps = 'Tekstil Temsilcisi, t@acme.example, Tekstil, Perakende\nLojistik Temsilcisi, l@acme.example, Lojistik\nİzmir Temsilcisi, i@acme.example, İzmir';
  const make = (rule) => { const ui = loadClient(); ui.store.saveCompany({ ...PROFILE, reps, rep_rule: rule }); return ui; };
  const assign = (ui, lead, all = []) => ui.get('assignRep')({ id: 1, ...lead }, ui.store.getSalesReps(), all);

  it('sektöre göre: temsilcinin sektörü leadin sektörüyle (İngilizce adı dahil) eşleşir', () => {
    const ui = make('sector');
    assert.equal(assign(ui, { sector: 'Apparel & Fashion', city: 'İzmir' }).name, 'Tekstil Temsilcisi');
    assert.equal(assign(ui, { sector: 'Logistics & Supply Chain', city: 'İzmir' }).name, 'Lojistik Temsilcisi');
    assert.equal(assign(ui, { sector: 'Perakende' }).name, 'Tekstil Temsilcisi', 'virgülle yazılan ikinci sektör');
    const none = assign(ui, { sector: 'Bankacılık' }, [{ id: 2, assigned_rep: 'Tekstil Temsilcisi' }, { id: 3, assigned_rep: 'Lojistik Temsilcisi' }]);
    assert.equal(none.name, 'İzmir Temsilcisi');
    assert.match(none.reason, /Sektör eşleşmedi/);
    assert.match(ui.get('activeProfile()').repRuleNote, /sektöre göre/);
  });

  it('bölgeye göre (varsayılan) ve eşit dağıtım', () => {
    const region = make('region');
    assert.equal(assign(region, { sector: 'Tekstil', city: 'İzmir' }).name, 'İzmir Temsilcisi');
    const balanced = make('balanced');
    const all = [{ id: 2, assigned_rep: 'Tekstil Temsilcisi' }, { id: 3, assigned_rep: 'İzmir Temsilcisi' }];
    const pick = assign(balanced, { sector: 'Tekstil', city: 'İzmir' }, all);
    assert.equal(pick.name, 'Lojistik Temsilcisi');
    assert.match(pick.reason, /Eşit dağıtım/);
  });
});

describe('yeni yanıt bildirimi', () => {
  it('yeni gerçek yanıtlar bildirim adresine tek özet mail olarak gider; otomatik yanıt ve bounce için gitmez', async () => {
    const s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar', DAILY_SEND_LIMIT: '3' } });
    try {
      const c = await signedIn(s, SENDER, { ...PROFILE, notify_email: 'satis@acme.example, mudur@acme.example' });
      const ui = await openUi(s, c);
      await sendSome(ui, ['Modazen', 'DigiTrend', 'Bulutsoft']);
      const thread = (n) => ui.store.getLeads().find((l) => l.company_name.startsWith(n)).gmail_thread_id;
      await s.world('gmailIncoming', { account: SENDER, threadId: thread('Modazen'), from: 'serkan.aydin@modazen.example', text: 'Perşembe görüşelim.' });
      await s.world('gmailIncoming', { account: SENDER, threadId: thread('DigiTrend'), from: 'zeynep.korkmaz@digitrend.example', text: 'Otomatik yanıt: ofis dışındayım.' });
      await s.world('gmailIncoming', { account: SENDER, threadId: thread('Bulutsoft'), from: 'mailer-daemon@googlemail.com', text: 'Address not found' });
      const before = (await s.world('get', 'gmail.messages')).length;
      assert.equal((await s.cron()).data.replies, 3);
      const sent = (await s.world('get', 'gmail.messages')).slice(before).filter((m) => m.labelIds.includes('SENT'));
      assert.equal(sent.length, 1, 'tek özet mail (günlük limit dolu olsa da gider)');
      assert.deepEqual([header(sent[0], 'To'), header(sent[0], 'Subject')], ['satis@acme.example, mudur@acme.example', 'Yeni yanıt: Modazen Tekstil A.Ş. — İlgili — görüşme istiyor']);
      assert.match(sent[0].text, /Sınıf: İlgili — görüşme istiyor\nGerekçe: Görüşme istiyor\.\n\nPerşembe görüşelim\./);
      assert.ok(!/ofis dışındayım|Address not found|Listeden çık: http/.test(sent[0].text));
      await s.cron();
      assert.equal((await s.world('get', 'gmail.messages')).filter((m) => /^Yeni yanıt/.test(header(m, 'Subject') || '')).length, 1, 'aynı yanıt için ikinci bildirim gitmez');
    } finally { await s.stop(); }
  });

  it('bildirim adresi tanımlı değilse hiçbir şey gönderilmez', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s, SENDER, PROFILE);
      const ui = await openUi(s, c);
      await sendSome(ui, ['Modazen']);
      await s.world('gmailIncoming', { account: SENDER, threadId: ui.store.getLeads().find((l) => l.gmail_thread_id).gmail_thread_id, from: 'serkan.aydin@modazen.example', text: 'Görüşelim.' });
      await s.cron();
      assert.equal((await s.world('get', 'gmail.messages')).filter((m) => m.labelIds.includes('SENT')).length, 1);
    } finally { await s.stop(); }
  });
});

describe('firma geçmişi HubSpot\'a not olarak düşer', () => {
  let s, c, ui;
  before(async () => {
    s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar', HUBSPOT_ACCESS_TOKEN: 'sahte' } });
    c = await signedIn(s, SENDER, PROFILE);
    ui = await openUi(s, c);
    await sendSome(ui, ['Modazen', 'DigiTrend']);
  });
  after(() => s.stop());
  const notes = async () => (await s.world('get', 'hubspot.notes')).map((n) => n.properties.hs_note_body);

  it('gönderilen mail, takip, yanıt, gönderilen cevap ve ret kaydı birer not olur; her olay yalnızca bir kez', async () => {
    const lead = (n) => ui.store.getLeads().find((l) => l.company_name.startsWith(n));
    s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ? AND step = 1").run(lead('DigiTrend').gmail_thread_id);
    await s.world('gmailIncoming', { account: SENDER, threadId: lead('Modazen').gmail_thread_id, from: 'serkan.aydin@modazen.example', text: 'Perşembe <b>görüşelim</b>.' });
    const tick = (await s.cron()).data;
    assert.deepEqual([tick.replies, tick.sent, tick.crm.error], [1, 1, null]);
    await ui.app.checkGmailReplies();
    await settle();
    ui.app.openReplyModal(lead('Modazen').id);
    ui.element('reply-draft').value = 'Perşembe 14:00 uygun.';
    await ui.app.sendReply(lead('Modazen').id);
    const link = new URL((await s.world('get', 'gmail.messages')).find((m) => header(m, 'To') === 'zeynep.korkmaz@digitrend.example').text.match(/Listeden çık: (\S+)/)[1]);
    await s.client().post(link.pathname);
    await s.cron();
    await settle();

    const all = await notes();
    const kinds = all.map((n) => n.split(/<br>| \(/)[0]).sort();
    assert.deepEqual(kinds, ['Listeden çıkma talebi', 'Mail gönderildi', 'Mail gönderildi', 'Mail gönderildi', 'Yanıt geldi', 'Yanıta cevap gönderildi'].sort(), JSON.stringify(kinds));
    assert.ok(all.some((n) => n.startsWith('Mail gönderildi (Takip 1)')), 'takip maili ayrı not');
    assert.ok(all.some((n) => n.includes('Sınıf: İlgili — görüşme istiyor') && n.includes('Perşembe &lt;b&gt;görüşelim&lt;/b&gt;.')), 'yanıt metni etkisizleştirilerek yazılır');
    const hs = await s.world('get', 'hubspot');
    assert.deepEqual([hs.companies.length, hs.contacts.length], [2, 2], 'firma ve kişi tekrar oluşturulmaz');
    assert.equal(hs.deals.length, 1, 'sıcak yanıtta fırsat açılır');
    await s.cron();
    assert.equal((await notes()).length, all.length, 'ikinci turda yeni not yok');
  });

  it('HubSpot geçici olarak hata verirse olay kaybolmaz, sonraki turda aktarılır', async () => {
    const before = (await notes()).length;
    await s.world('set', 'hubspot.fail', { status: 429 });
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:modazen.example', company_name: 'Modazen Tekstil A.Ş.', company_domain: 'modazen.example',
      contact_email: 'serkan.aydin@modazen.example', contact_name: 'Serkan Aydın', event_type: 'contact_left', direction: 'internal', occurred_at: new Date().toISOString(), dedupe_key: 'crm:left' }] });
    const failed = (await s.cron()).data.crm;
    assert.ok(failed.error && failed.synced === 0);
    assert.equal((await notes()).length, before);
    await s.world('set', 'hubspot.fail', null);
    assert.equal((await s.cron()).data.crm.synced, 1);
    assert.ok((await notes()).pop().startsWith('Kişi şirketten ayrıldı'));
  });

  it('simülasyon olayları ve e-postası olmayan kayıtlar aktarılmaz', async () => {
    const before = (await notes()).length;
    await c.post('/api/history', { events: [
      { profile_id: 'main', company_key: 'd:x.example', contact_email: 'a@x.example', event_type: 'reply_received', source: 'simulation', occurred_at: new Date().toISOString(), dedupe_key: 'crm:sim' },
      { profile_id: 'main', company_key: 'd:x.example', event_type: 'email_sent', occurred_at: new Date().toISOString(), dedupe_key: 'crm:noemail' },
      { profile_id: 'main', company_key: 'd:x.example', contact_email: 'a@x.example', event_type: 'email_approved', occurred_at: new Date().toISOString(), dedupe_key: 'crm:approved' }
    ] });
    await s.cron();
    assert.equal((await notes()).length, before);
  });
});

describe('bağlantıyla listeden çıkan kişi arayüzde görünür', () => {
  let s, c, ui;
  before(async () => {
    s = await startServer();
    c = s.client();
    await c.put('/api/state/company', { value: PROFILE });
    ui = await openUi(s, c);
    ui.app._addCampaign('K', {});
    ui.app.importLeadsCsv({ value: '', files: [{ text: 'Firma;E-posta;Ad;Soyad\nÇıkan A.Ş.;burcu@cikan.example;Burcu;Tan\nKalan Ltd.;ali@kalan.example;Ali;Kal' }] });
    const all = ui.store.getLeads();
    all.forEach((l) => { l.status = 'sent'; l.sent_at = new Date().toLocaleString('tr-TR'); });
    ui.store.saveLeads(all);
  });
  after(() => s.stop());

  it('Yanıt Yönetimi ve lead satırı, yanıt olmasa da listeden çıkanı gösterir', async () => {
    ui.app.refreshAll();
    assert.doesNotMatch(ui.element('responses-table').innerHTML, /Listeden çıktı/);
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:cikan.example', company_name: 'Çıkan A.Ş.', contact_email: 'burcu@cikan.example',
      event_type: 'opt_out', source: 'link', note: 'Maildeki "listeden çık" bağlantısı', occurred_at: new Date().toISOString(), dedupe_key: 'main:opt_out:test:link' }] });
    await ui.app.loadSuppression();
    const responses = ui.element('responses-table').innerHTML;
    assert.match(responses, /Çıkan A\.Ş\./);
    assert.match(responses, /Listeden çıktı/);
    assert.match(responses, /Maildeki bağlantı/);
    assert.doesNotMatch(responses, /Kalan Ltd\./);
    const rows = ui.element('leads-table').innerHTML.split('<tr').filter((r) => /Listeden çıktı/.test(r));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /Çıkan A\.Ş\./);
  });
});
