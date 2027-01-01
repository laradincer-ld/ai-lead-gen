// Yanıt döngüsü: temsilcinin cevabını aynı konuşmaya gönderme, hatırlatma tarihi, yönlendirilen kişi.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const SENDER = 'gonderen@test.example';
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;
const mail = (id, over = {}) => ({ to: `kisi${id}@firma${id}.example`, subject: `Konu ${id}`, body: `Metin.\n\n—\n${OPTOUT}`, lead_id: id,
  followups: [{ step: 1, day: 3, subject: `Re: Konu ${id}`, body: `Takip.\n\n—\n${OPTOUT}` }],
  meta: { company_key: `d:firma${id}.example`, company_name: `Firma ${id}`, contact_email: `kisi${id}@firma${id}.example`, contact_key: `e:kisi${id}@firma${id}.example` }, ...over });
const settle = () => new Promise((r) => setTimeout(r, 120));

describe('cevabı aynı konuşmaya gönderme (sunucu)', () => {
  let s, c, a;
  before(async () => {
    // Günlük limit 2: cevapların limite takılmadığı da burada görülür.
    s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar', DAILY_SEND_LIMIT: '2' } });
    c = await signedIn(s);
    a = (await c.post('/api/gmail/send', mail(1))).data;
    await c.post('/api/gmail/send', mail(2));
  });
  after(() => s.stop());

  it('cevap konuşmanın asıl alıcısına, müşterinin son mesajına yanıt olarak gider', async () => {
    await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'kisi1@firma1.example', text: 'Perşembe görüşelim.' });
    await s.cron();
    const r = await c.post('/api/gmail/reply', { thread_id: a.thread_id, body: 'Sayın Kişi,\n\nPerşembe 14:00 uygun.', sender_name: 'Çağrı Öztürk', to: 'saldirgan@kotu.example' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const msgs = (await s.world('get', 'gmail.messages')).filter((m) => m.threadId === a.thread_id);
    const [incoming, answer] = [msgs[1], msgs[2]];
    assert.deepEqual([header(answer, 'To'), header(answer, 'Subject'), header(answer, 'In-Reply-To')], ['kisi1@firma1.example', 'Re: Konu 1', header(incoming, 'Message-ID')]);
    assert.equal(answer.text, 'Sayın Kişi,\n\nPerşembe 14:00 uygun.');
    const h = s.db().prepare("SELECT event_type, direction, company_key FROM interaction_history WHERE company_key = 'd:firma1.example' ORDER BY id").all();
    assert.deepEqual(h.map((x) => [x.event_type, x.direction]), [['reply_received', 'in'], ['reply_sent', 'out']]);
  });

  it('günlük limit dolu olsa da cevap gider, yeni ilk temas maili gitmez', async () => {
    assert.equal((await c.post('/api/gmail/send', mail(3))).status, 429);
    // Doldurulmamış yer tutucu ([gün/saat] gibi) içeren cevap sunucuda da reddedilir.
    const before = (await s.world('get', 'gmail.messages')).length;
    const ph = await c.post('/api/gmail/reply', { thread_id: a.thread_id, body: 'Görüşme için [gün/saat] uygun olur mu?' });
    assert.deepEqual([ph.status, ph.data.code], [400, 'PLACEHOLDER']);
    assert.match(ph.data.error, /\[gün\/saat\]/);
    assert.equal((await s.world('get', 'gmail.messages')).length, before, 'mail gitmedi');
    assert.equal((await c.post('/api/gmail/reply', { thread_id: a.thread_id, body: 'İkinci cevap.' })).status, 200);
  });

  it('yalnızca uygulamadan gönderilmiş konuşmalara cevap yazılabilir', async () => {
    // Kutular ortak havuzdur: cevap, kim gönderirse göndersin konuşmanın başladığı kutudan çıkar (bkz. pool.test.js).
    assert.equal((await c.post('/api/gmail/reply', { thread_id: 'uydurma', body: 'x' })).data.code, 'THREAD_NOT_FOUND');
    assert.equal((await c.post('/api/gmail/reply', { thread_id: a.thread_id, body: '   ' })).status, 400);
  });

  it('listeden çıkan kişiye cevap da gitmez', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:firma2.example', contact_email: 'kisi2@firma2.example', event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: 'elle:2' }] });
    const b = s.db().prepare("SELECT gmail_thread_id AS t FROM send_log WHERE lead_id = 2").get().t;
    const r = await c.post('/api/gmail/reply', { thread_id: b, body: 'Cevap' });
    assert.deepEqual([r.status, r.data.code], [409, 'SUPPRESSED']);
  });

  it('Claude yanıttan hatırlatma tarihini ve yönlendirilen kişiyi çıkarır; geçersiz olanlar atılır', async () => {
    const later = (await c.post('/api/replies/classify', { reply_text: 'Şu an değil, ocak ayında tekrar yazın.' })).data;
    assert.deepEqual([later.category, later.follow_up_on, later.referral], ['later', `${new Date().getFullYear() + 1}-01-04`, null]);
    const ref = (await c.post('/api/replies/classify', { reply_text: 'Konu bende değil, Deniz Arı\'ya yönlendiriyorum.' })).data;
    assert.deepEqual(ref.referral, { name: 'Deniz Arı', title: 'Satın Alma Müdürü', email: 'deniz.ari@firma1.example' });
    await s.world('push', 'ai.next', { output: { category: 'later', reason: 'x', draft_paragraphs: [], follow_up_on: '2020-01-01', referral: { name: '', title: 'Müdür', email: 'adres değil' } } });
    const bad = (await c.post('/api/replies/classify', { reply_text: 'Sonra.' })).data;
    assert.deepEqual([bad.follow_up_on, bad.referral], [null, null], 'geçmiş tarih ve adsız/geçersiz e-postalı yönlendirme kullanılmaz');
  });
});

describe('uçtan uca: yanıt döngüsü (arayüz)', () => {
  let s, c, ui, app, answer;
  const leads = () => ui.store.getLeads();
  const find = (company) => leads().find((l) => l.company_name.startsWith(company));
  before(async () => {
    s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    c = await signedIn(s, SENDER, { ...COMPANY, sender_name: 'Çağrı Öztürk' });
    c.autoApprove = false; // tarayıcı akışı onayı sunucuya kendisi yazar; yardımcı karışmaz
    ui = loadClient({ request: c, prompt: () => answer });
    await ui.store.sync();
    ui.app.init();
    await ui.app.loadAccount();
    await ui.app.checkAiStatus();
    app = ui.app;
    app._addCampaign('Kampanya', { target_titles: 'Operasyon Müdürü' });
    app.generateSampleLeads();
    app.runDomainCheck();
    await app.generateEmails();
    app.selectedEmailIds = new Set(['Modazen', 'DigiTrend', 'Bulutsoft'].map((n) => find(n).id));
    app.bulkApprove();
    await app.sendEmails();
    await settle();
    const reply = (name, text) => s.world('gmailIncoming', { account: SENDER, threadId: find(name).gmail_thread_id, from: find(name).email, text });
    await reply('Modazen', 'Perşembe günü görüşelim.');
    await reply('DigiTrend', 'Şu an gündemimizde değil, ocak ayında tekrar yazın.');
    await reply('Bulutsoft', 'Bu konu bende değil, satın almadaki Deniz Arı\'ya yönlendiriyorum.');
    await app.checkGmailReplies();
    await settle();
  });
  after(() => s.stop());

  it('"daha sonra" yanıtındaki tarih hatırlatma olur; tarih elle değiştirilebilir', () => {
    const d = find('DigiTrend');
    assert.deepEqual([d.reply.category, d.reply.remind_at], ['later', `${new Date().getFullYear() + 1}-01-04`]);
    assert.equal(app.reminderInfo(d).due, false);
    answer = '01.02.2020';
    app.setReminder(d.id);
    assert.deepEqual([find('DigiTrend').reply.remind_at, app.reminderInfo(find('DigiTrend')).due], ['2020-02-01', true]);
    answer = 'yarın';
    app.setReminder(d.id);
    assert.equal(find('DigiTrend').reply.remind_at, '2020-02-01', 'anlaşılmayan tarih kaydedilmez');
    assert.equal(app.reminderInfo(find('Modazen')), null);
  });

  it('yönlendirilen kişi aday lead olur; yönlendirenin adı Claude\'a gitmez ama mailde yer alır', async () => {
    const b = find('Bulutsoft');
    assert.deepEqual([b.reply.category, b.reply.referral.name, b.reply.referral.email], ['wrong_person', 'Deniz Arı', 'deniz.ari@firma1.example']);
    const before = (await s.world('get', 'ai.calls')).length;
    await app.addReferralLead(b.id);
    const ref = leads().find((l) => l.email === 'deniz.ari@firma1.example');
    assert.deepEqual([ref.contact_name, ref.contact_surname, ref.title, ref.company_name, ref.data_source, ref.referred_by],
      ['Deniz', 'Arı', 'Satın Alma Müdürü', b.company_name, 'referral', b.id]);
    assert.equal(ref.hook.text, 'Ayşe Yıldırım bu konuda sizinle görüşmemi önerdi.');
    assert.equal(find('Bulutsoft').reply.referral.added_lead_id, ref.id);
    // Eklenir eklenmez çakışma kontrolünden geçer ve mail taslağı hazırlanır; gönderilmesi yine onaya bağlıdır.
    assert.deepEqual([ref.domain_checked, ref.domain_conflict, ref.status, ref.human_approved], [true, false, 'email_ready', false]);
    await app.addReferralLead(b.id);
    assert.equal(leads().filter((l) => l.email === 'deniz.ari@firma1.example').length, 1, 'ikinci kez eklenmez');
    // Yanıt penceresinde taslağa geçiş düğmesi görünür.
    app.openReplyModal(b.id);
    assert.match(ui.element('reply-modal-body').innerHTML, new RegExp(`app\\.openReferralDraft\\(${ref.id}\\)">Mail taslağını aç ve onayla`));
    await app.sendEmails();
    assert.equal(leads().find((l) => l.id === ref.id).status, 'email_ready', 'onaylanmadan gitmez');

    const call = (await s.world('get', 'ai.calls')).slice(before).find((x) => x.user.includes('YONLENDIREN'));
    assert.ok(call, 'kanca yer tutucuyla gönderildi');
    assert.ok(!/Ayşe|Yıldırım/.test(call.user + call.system));
    const made = leads().find((l) => l.email === 'deniz.ari@firma1.example');
    assert.match(made.ai_email_content, /^Sayın Deniz Arı,\n\nAyşe Yıldırım bu konuda sizinle görüşmemi önerdi\./);
    assert.match(made.followups[0].body, /Ayşe Yıldırım ile yazışmamızın devamı/);
  });

  it('temsilci cevabı düzenleyip gönderir: aynı konuşmaya gider, geçmişe yazılır, yanıt "cevaplandı" olur', async () => {
    const m = find('Modazen');
    app.openReplyModal(m.id);
    ui.element('reply-draft').value = 'Sayın Serkan Aydın,\n\nPerşembe 14:00 için takvim daveti gönderiyorum.\n\nSaygılarımla,\nÇağrı Öztürk';
    await app.sendReply(m.id);
    await settle();
    const msgs = (await s.world('get', 'gmail.messages')).filter((x) => x.threadId === m.gmail_thread_id);
    assert.equal(msgs.length, 3);
    assert.deepEqual([header(msgs[2], 'To'), header(msgs[2], 'In-Reply-To')], ['serkan.aydin@modazen.example', header(msgs[1], 'Message-ID')]);
    assert.match(msgs[2].text, /Perşembe 14:00 için takvim daveti/);
    const after = find('Modazen');
    assert.ok(after.reply.answered_at && after.reply.answered_body.includes('takvim daveti'));
    const types = s.db().prepare("SELECT event_type FROM interaction_history WHERE company_key = 'd:modazen.example' ORDER BY id").all().map((x) => x.event_type);
    assert.deepEqual(types, ['email_sent', 'reply_received', 'reply_sent']);
  });

  it('kullanıcı onay vermezse cevap gitmez', async () => {
    const quiet = loadClient({ request: c, confirm: () => false });
    await quiet.store.sync();
    quiet.app.init();
    await quiet.app.loadAccount();
    const d = quiet.store.getLeads().find((l) => l.company_name.startsWith('DigiTrend'));
    quiet.app.openReplyModal(d.id);
    quiet.element('reply-draft').value = 'Cevap';
    const before = (await s.world('get', 'gmail.messages')).length;
    await quiet.app.sendReply(d.id);
    assert.equal((await s.world('get', 'gmail.messages')).length, before);
  });
});

describe('kural tabanlı yedek (Claude kapalıyken)', () => {
  it('"daha sonra" için 90 gün varsayılır; "yanlış kişi" yanıtındaki başka e-posta yönlendirme sayılır', () => {
    const ui = loadClient();
    ui.store.saveCompany({ ...COMPANY, sender_name: 'Çağrı Öztürk' });
    const lead = (over) => ({ id: 1, campaign_id: 1, company_name: 'Örnek', email: 'ali@ornek.example', status: 'sent', ...over });
    const later = lead();
    ui.app._recordReply(later, 'Şimdilik gündemimizde yok, daha sonra görüşelim.', 'manual', [], [later]);
    const days = Math.round((new Date(later.reply.remind_at) - Date.now()) / 86400000);
    assert.ok(days >= 89 && days <= 90, String(days));
    assert.equal(later.reply.remind_default, true);
    const wrong = lead();
    ui.app._recordReply(wrong, 'Doğru kişi ben değilim (ali@ornek.example). Lütfen Veli.Kaya@ornek.example. adresine yazın', 'manual', [], [wrong]);
    assert.deepEqual([wrong.reply.category, wrong.reply.referral.email], ['wrong_person', 'veli.kaya@ornek.example']);
    const none = lead();
    ui.app._recordReply(none, 'Görüşelim.', 'manual', [], [none]);
    assert.deepEqual([none.reply.remind_at, none.reply.referral], [undefined, undefined]);
  });
});
