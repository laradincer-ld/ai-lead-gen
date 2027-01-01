// Biçimli mail (çıkış bağlantısı kelimeye gömülü) ve ek dosyalar (sunum, vaka analizi…).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, signedIn, OPTOUT, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const SENDER = 'gonderen@test.example';
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;
const settle = () => new Promise((r) => setTimeout(r, 150));
const mail = (id, over = {}) => ({ to: `kisi${id}@firma${id}.example`, subject: `Konu ${id}`, body: `Sayın Kişi,\n\nİlk <b>mail</b> & devamı.\n\n—\n${OPTOUT}`, lead_id: id,
  followups: [{ step: 1, day: 3, subject: `Re: Konu ${id}`, body: `Takip.\n\n—\n${OPTOUT}` }],
  meta: { company_key: `d:firma${id}.example`, company_name: `Firma ${id}`, contact_email: `kisi${id}@firma${id}.example`, contact_key: `e:kisi${id}@firma${id}.example` }, ...over });
const file = (name, bytes = 2000) => { const data = crypto.randomBytes(bytes); return { name, data, base64: data.toString('base64'), sha: crypto.createHash('sha1').update(data).digest('hex') }; };

describe('çıkış bağlantısı kelimeye gömülü gider', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } }); c = await signedIn(s); });
  after(() => s.stop());

  it('biçimli sürümde adres görünmez, bağlantı "Listeden çık" kelimesindedir; düz metin sürümünde adres yedek olarak durur', async () => {
    await c.post('/api/gmail/send', mail(1));
    const [m] = await s.world('get', 'gmail.messages');
    const url = m.text.match(/Listeden çık: (\S+)$/)[1];
    assert.match(header(m, 'Content-Type'), /^multipart\/alternative/);
    assert.ok(m.sentHtml.endsWith(`<br>\n<a href="${url}">Listeden çık</a></div>`), m.sentHtml);
    assert.equal(m.sentHtml.replace(/<a href="[^"]*">/g, '').includes('http'), false, 'adres yalnızca bağlantının içinde');
    assert.ok(m.sentHtml.includes('İlk &lt;b&gt;mail&lt;/b&gt; &amp; devamı.<br>'), 'gövde etkisizleştirilir, satırlar korunur');
    assert.ok(!m.sentHtml.includes('<b>'));
  });

  it('bağlantı metni Şirket Profili\'nden gelir (ör. "Unsubscribe") ve etkisizleştirilir', async () => {
    await c.put('/api/state/company', { value: { ...COMPANY, unsubscribe_label: 'Unsubscribe <now>' } });
    await c.post('/api/gmail/send', mail(2));
    const m = (await s.world('get', 'gmail.messages')).pop();
    assert.match(m.sentHtml, /<a href="http[^"]+\/u\/[^"]+">Unsubscribe now<\/a><\/div>$/);
    assert.match(m.text, /\nUnsubscribe now: http\S+$/);
    await c.put('/api/state/company', { value: { ...COMPANY, unsubscribe_label: 'Unsubscribe' } });
  });

  it('test modunda not bağlantıdan sonra gelir; temsilcinin birebir cevabı düz metin gider', async () => {
    const t = await startServer({ auth: true, env: { MAIL_REDIRECT_TO: 'test@kutu.example' } });
    try {
      const tc = await signedIn(t);
      const a = (await tc.post('/api/gmail/send', mail(1))).data;
      const [m] = await t.world('get', 'gmail.messages');
      assert.match(m.sentHtml, /Listeden çık<\/a><br>\n<br>\n—<br>\nTest modu: bu mail kisi1@firma1\.example adresine gidecekti/);
      await t.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'test@kutu.example', text: 'Merhaba' });
      await t.cron();
      await tc.post('/api/gmail/reply', { thread_id: a.thread_id, body: 'Cevap.' });
      const answer = (await t.world('get', 'gmail.messages')).pop();
      assert.deepEqual([answer.sentHtml, header(answer, 'Content-Type')], [null, 'text/plain; charset=UTF-8']);
    } finally { await t.stop(); }
  });

  it('yanıtta alıntılanan bağlantı metni ("Unsubscribe <adres>") ret talebi sayılmaz', async () => {
    const a = (await c.post('/api/gmail/send', mail(3))).data;
    const url = (await s.world('get', 'gmail.messages')).pop().text.match(/Unsubscribe: (\S+)$/)[1];
    const calls = (await s.world('get', 'ai.calls')).length;
    await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'kisi3@firma3.example', text: `Perşembe görüşelim.\n\nİlk mail\n${OPTOUT}\nUnsubscribe <${url}>` });
    await s.cron();
    const row = (await c.post('/api/inbox/sync', { profile_id: 'main' })).data.pending.find((p) => p.thread_id === a.thread_id);
    assert.deepEqual([row.category, row.engine], ['interested', 'ai']);
    assert.equal((await s.world('get', 'ai.calls')).length, calls + 1);
    assert.equal((await c.get('/api/suppression?profile=main')).data.entries.length, 0);
    // Tarayıcıdaki kural tabanlı yedek de aynı metni ret saymaz.
    const ui = loadClient();
    ui.store.saveCompany({ ...COMPANY, unsubscribe_label: 'Unsubscribe' });
    assert.equal(ui.get('classifyReply')(ui.get('stripOwnFooter')(`Perşembe görüşelim.\n> Unsubscribe <${url}>\n> Listeden çık: ${url}\n> Unsubscribe`)).category, 'interested');
    assert.equal(ui.get('classifyReply')(ui.get('stripOwnFooter')('Lütfen unsubscribe edin beni.')).category, 'unsubscribe', 'kişinin kendi yazdığı talep yine yakalanır');
  });
});

describe('ek dosyalar (sunucu)', () => {
  let s, c, deck, study;
  before(async () => { s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } }); c = await signedIn(s); });
  after(() => s.stop());
  const upload = (f, name = f.name) => c.post('/api/attachments', { profile_id: 'main', name, data_base64: f.base64 });

  it('belge ve görsel türleri yüklenir; ad temizlenir, Türkçe karakter korunur', async () => {
    deck = file('Şirket Sunumu 2026.pdf');
    study = file('vaka-analizi.pptx', 3000);
    const a = await upload(deck, 'C:\\Belgeler\\"Şirket Sunumu 2026.pdf"');
    assert.deepEqual([a.status, a.data.file.name, a.data.file.mime, a.data.file.size], [200, 'Şirket Sunumu 2026.pdf', 'application/pdf', 2000]);
    deck.id = a.data.file.id;
    study.id = (await upload(study)).data.file.id;
    const list = (await c.get('/api/attachments?profile=main')).data;
    assert.deepEqual(list.files.map((f) => [f.id, f.name, f.size]), [[deck.id, 'Şirket Sunumu 2026.pdf', 2000], [study.id, 'vaka-analizi.pptx', 3000]]);
    assert.equal(list.files[0].data, undefined, 'içerik listede dönmez');
  });

  it('çalıştırılabilir, HTML, uzantısız, boş ve 5 MB üstü dosyalar reddedilir', async () => {
    for (const name of ['virus.exe', 'sayfa.html', 'arsiv.zip', 'betik.js', 'uzantisiz', 'cift.pdf.exe']) assert.equal((await upload(file(name), name)).status, 400, name);
    assert.equal((await c.post('/api/attachments', { name: 'bos.pdf', data_base64: '' })).status, 400);
    const big = await c.post('/api/attachments', { name: 'buyuk.pdf', data_base64: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') });
    assert.deepEqual([big.status, big.data.code], [400, 'ATTACHMENT_TOO_LARGE']);
    assert.equal((await c.get('/api/attachments?profile=main')).data.files.length, 2);
  });

  it('ilk maile ve takibe farklı dosyalar eklenir; içerik bozulmadan gider', async () => {
    const a = (await c.post('/api/gmail/send', mail(1, { attachments: [deck.id], followups: [{ ...mail(1).followups[0], attachments: [study.id] }] }))).data;
    assert.deepEqual(a.attachments, ['Şirket Sunumu 2026.pdf']);
    const first = (await s.world('get', 'gmail.messages')).pop();
    assert.match(header(first, 'Content-Type'), /^multipart\/mixed/);
    assert.deepEqual(first.attachments, [{ filename: 'Şirket Sunumu 2026.pdf', mime: 'application/pdf', size: 2000, sha: deck.sha }]);
    assert.ok(first.sentHtml.includes('Listeden çık</a>') && first.text.includes('İlk <b>mail</b>'), 'gövde ve bağlantı eklerle birlikte de yerinde');

    s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ?").run(a.thread_id);
    assert.equal((await s.cron()).data.sent, 1);
    const fu = (await s.world('get', 'gmail.messages')).pop();
    assert.deepEqual(fu.attachments.map((x) => [x.filename, x.sha]), [['vaka-analizi.pptx', study.sha]]);
    const note = s.db().prepare("SELECT note FROM interaction_history WHERE event_type = 'email_sent' AND company_key = 'd:firma1.example'").get().note;
    assert.equal(note, 'Takip 1 · Ek: vaka-analizi.pptx');
  });

  it('eki bulunamayan mail hiç gönderilmez; zamanlanmış takibe bağlı dosya silinemez', async () => {
    const before = (await s.world('get', 'gmail.messages')).length;
    const missing = await c.post('/api/gmail/send', mail(2, { attachments: [99999] }));
    assert.equal(missing.status, 400);
    const missingFu = await c.post('/api/gmail/send', mail(2, { followups: [{ ...mail(2).followups[0], attachments: [99999] }] }));
    assert.equal(missingFu.status, 400);
    assert.equal((await s.world('get', 'gmail.messages')).length, before, 'ilk mail de gitmez');

    const b = (await c.post('/api/gmail/send', mail(2, { followups: [{ ...mail(2).followups[0], attachments: [study.id] }] }))).data;
    const blocked = await c.del(`/api/attachments/${study.id}`);
    assert.deepEqual([blocked.status, blocked.data.code], [409, 'ATTACHMENT_IN_USE']);
    await c.post('/api/sequences/cancel', { profile_id: 'main', lead_id: 2, thread_id: b.thread_id });
    assert.equal((await c.del(`/api/attachments/${study.id}`)).data.deleted, 1);
  });

  it('temsilcinin cevabına da dosya eklenebilir', async () => {
    const a = (await c.post('/api/gmail/send', mail(3))).data;
    await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'kisi3@firma3.example', text: 'Sunumunuzu gönderir misiniz?' });
    await s.cron();
    const r = await c.post('/api/gmail/reply', { thread_id: a.thread_id, body: 'Sunum ekte.', attachments: [deck.id] });
    assert.deepEqual(r.data.attachments, ['Şirket Sunumu 2026.pdf']);
    const answer = (await s.world('get', 'gmail.messages')).pop();
    assert.deepEqual([answer.text, answer.attachments.length, answer.attachments[0].sha], ['Sunum ekte.', 1, deck.sha]);
    const note = s.db().prepare("SELECT note FROM interaction_history WHERE event_type = 'reply_sent'").get().note;
    assert.equal(note, 'Ek: Şirket Sunumu 2026.pdf');
  });

  it('veriler sıfırlanınca dosyalar da silinir', async () => {
    await c.post('/api/records/reset', { profile_id: 'main' });
    assert.deepEqual((await c.get('/api/attachments?profile=main')).data.files, []);
  });
});

describe('ek dosyalar (arayüz)', () => {
  let s, c, ui, app, deck, study;
  const leads = () => ui.store.getLeads();
  const find = (n) => leads().find((l) => l.company_name.startsWith(n));
  before(async () => {
    s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    c = await signedIn(s, SENDER, { ...COMPANY, sender_name: 'Çağrı Öztürk' });
    c.autoApprove = false; // tarayıcı akışı onayı sunucuya kendisi yazar; yardımcı karışmaz
    ui = loadClient({ request: c });
    await ui.store.sync();
    ui.app.init();
    await ui.app.loadAccount();
    await ui.app.checkAiStatus();
    app = ui.app;
    app._addCampaign('Kampanya', { target_titles: 'Operasyon Müdürü' });
    app.generateSampleLeads();
    app.runDomainCheck();
    await app.generateEmails();
    deck = file('sunum.pdf');
    study = file('vaka.pdf', 1500);
  });
  after(() => s.stop());

  it('"Dosya Ekle" ile yüklenen dosya listeye düşer; hangi maile ekleneceği kampanyada seçilir', async () => {
    app.uploadAttachment({ value: 'x', files: [{ name: deck.name, size: deck.data.length, base64: deck.base64 }] });
    await settle();
    app.uploadAttachment({ value: 'x', files: [{ name: study.name, size: study.data.length, base64: study.base64 }] });
    await settle();
    assert.deepEqual(app._files.map((f) => f.name), ['sunum.pdf', 'vaka.pdf']);
    app.uploadAttachment({ value: 'x', files: [{ name: 'buyuk.pdf', size: 6 * 1024 * 1024, base64: '' }] });
    assert.ok(ui.toasts.some((t) => /5 MB/.test(t.msg)));
    const [d, v] = app._files;
    app.setAttachmentStep(d.id, '1');
    app.setAttachmentStep(v.id, '0');
    assert.equal(app.attachmentSummary(app.currentCampaign), 'ilk mail: vaka.pdf · 1. takip: sunum.pdf');
    app.setAttachmentStep(v.id, '');
    assert.equal(app.attachmentSummary(app.currentCampaign), '1. takip: sunum.pdf');
    const html = ui.element('attachments-box').innerHTML;
    assert.ok(html.includes('sunum.pdf') && html.includes('1. takip (3. gün)') && html.includes('spam filtrelerine'));
  });

  it('gönderimde ilk mail eksiz, 1. takip sunumla gider', async () => {
    app.selectedEmailIds = new Set([find('Modazen').id]);
    app.bulkApprove();
    await app.sendEmails();
    await settle();
    const first = (await s.world('get', 'gmail.messages')).pop();
    assert.deepEqual(first.attachments, []);
    const rows = s.db().prepare('SELECT step, attachment_ids FROM scheduled_sends WHERE thread_id = ? ORDER BY step').all(find('Modazen').gmail_thread_id);
    assert.deepEqual(rows.map((r) => [r.step, JSON.parse(r.attachment_ids)]), [[1, [app._files[0].id]], [2, []]]);
    s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE step = 1").run();
    await s.cron();
    const fu = (await s.world('get', 'gmail.messages')).pop();
    assert.deepEqual(fu.attachments.map((x) => [x.filename, x.sha]), [['sunum.pdf', deck.sha]]);
  });

  it('yanıta cevap verirken seçilen dosya eklenir; seçim her pencerede sıfırlanır', async () => {
    const m = find('Modazen');
    await s.world('gmailIncoming', { account: SENDER, threadId: m.gmail_thread_id, from: m.email, text: 'Vaka analizinizi görebilir miyim? Görüşelim.' });
    await app.checkGmailReplies();
    await settle();
    app.openReplyModal(m.id);
    assert.match(ui.element('reply-modal-body').innerHTML, /Cevaba eklenecek dosyalar:.*vaka\.pdf/s);
    app.toggleReplyAttachment(app._files[1].id, true);
    ui.element('reply-draft').value = 'Vaka analizimiz ekte.';
    await app.sendReply(m.id);
    await settle();
    const answer = (await s.world('get', 'gmail.messages')).pop();
    assert.deepEqual(answer.attachments.map((x) => [x.filename, x.sha]), [['vaka.pdf', study.sha]]);
    app.openReplyModal(m.id);
    assert.equal(app._replyAttach.size, 0);
  });

  it('silinen dosya kampanyadaki seçimden de kalkar', async () => {
    const id = app._files[0].id;
    await app.deleteAttachment(id);
    assert.deepEqual(app._files.map((f) => f.name), ['vaka.pdf']);
    assert.equal(app.attachmentSummary(app.currentCampaign), '');
    assert.equal(ui.store.getCampaigns()[0].attachments[id], undefined);
  });
});
