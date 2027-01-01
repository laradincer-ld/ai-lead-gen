// BDR'dan satış temsilcisine devretme: tanıştırma maili aynı konuşmadan, temsilci bilgide (CC); temsilciye iç özet;
// bekleyen takipler iptal; elle temsilci değiştirme.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const SENDER = 'gonderen@test.example';
const REPS = 'Ayşe Demir, ayse@acme.example, Marmara\nMert Kaya, , Ege\nCan Öz, can@acme.example, Ankara';
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;
const mail = (id, over = {}) => ({ to: `kisi${id}@firma${id}.example`, subject: `Konu ${id}`, body: `Metin.\n\n—\n${OPTOUT}`, lead_id: id,
  followups: [{ step: 1, day: 3, subject: `Re: Konu ${id}`, body: `Takip.\n\n—\n${OPTOUT}` }],
  meta: { company_key: `d:firma${id}.example`, company_name: `Firma ${id}`, contact_name: 'Burcu Tan', contact_email: `kisi${id}@firma${id}.example`, contact_key: `e:kisi${id}@firma${id}.example` }, ...over });
const INTRO = 'Sayın Burcu Tan,\n\nSizi Ayşe Demir ile tanıştırıyorum; kendisi bilgide.';

describe('temsilciye devretme (sunucu)', () => {
  let s, c, a, b;
  before(async () => {
    s = await startServer({ auth: true });
    c = await signedIn(s, SENDER, { ...COMPANY, reps: REPS });
    a = (await c.post('/api/gmail/send', mail(1))).data;
    b = (await c.post('/api/gmail/send', mail(2))).data;
    await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'kisi1@firma1.example', text: 'İlgileniyoruz, detay alabilir miyiz?' });
    await s.cron();
  });
  after(() => s.stop());
  const all = () => s.world('get', 'gmail.messages');

  it('temsilci listede yoksa ya da e-postası yoksa mail gitmez; alıcı ve bilgi adresi istemciden alınmaz', async () => {
    const before = (await all()).length;
    const unknown = await c.post('/api/gmail/handoff', { thread_id: a.thread_id, body: INTRO, rep: 'Saldırgan', rep_email: 'saldirgan@kotu.example' });
    assert.deepEqual([unknown.status, unknown.data.code], [400, 'REP_UNKNOWN']);
    const noMail = await c.post('/api/gmail/handoff', { thread_id: a.thread_id, body: INTRO, rep: 'Mert Kaya' });
    assert.deepEqual([noMail.status, noMail.data.code], [400, 'REP_EMAIL_MISSING']);
    const ph = await c.post('/api/gmail/handoff', { thread_id: a.thread_id, body: 'Sizi [temsilci] ile tanıştırıyorum.', rep: 'Ayşe Demir' });
    assert.deepEqual([ph.status, ph.data.code], [400, 'PLACEHOLDER']);
    assert.equal((await c.post('/api/gmail/handoff', { thread_id: 'yok', body: INTRO, rep: 'Ayşe Demir' })).status, 404);
    assert.equal((await all()).length, before);
  });

  it('tanıştırma maili aynı konuşmadan müşteriye gider, temsilci bilgidedir; temsilciye iç özet gider', async () => {
    const r = await c.post('/api/gmail/handoff', { thread_id: a.thread_id, body: INTRO, rep: 'ayşe demir', sender_name: 'Lara Dinçer', to: 'saldirgan@kotu.example', cc: 'saldirgan@kotu.example' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.rep, r.data.rep_email, r.data.rep_notified], ['Ayşe Demir', 'ayse@acme.example', true]);
    const msgs = await all();
    const intro = msgs.filter((m) => m.threadId === a.thread_id).pop();
    assert.deepEqual([header(intro, 'To'), header(intro, 'Cc'), header(intro, 'Subject')], ['kisi1@firma1.example', 'ayse@acme.example', 'Re: Konu 1']);
    assert.equal(intro.text, INTRO);
    const summary = msgs[msgs.length - 1];
    assert.notEqual(summary.threadId, a.thread_id, 'iç özet müşteriyle olan konuşmaya düşmez');
    assert.equal(header(summary, 'To'), 'ayse@acme.example');
    assert.match(header(summary, 'Subject'), /Firma 1/);
    assert.match(summary.text, /Burcu Tan/);
    assert.match(summary.text, /İlgileniyoruz, detay alabilir miyiz\?/);
    assert.match(summary.text, /kisi1@firma1\.example/);
  });

  it('devir firma geçmişine yazılır ve o konuşmanın bekleyen takibi iptal edilir; diğer konuşmaya dokunulmaz', async () => {
    const h = s.db().prepare("SELECT event_type, direction, rep, note FROM interaction_history WHERE company_key = 'd:firma1.example' ORDER BY id").all();
    assert.deepEqual(h.map((x) => x.event_type), ['reply_received', 'handoff']);
    assert.deepEqual([h[1].direction, h[1].rep], ['out', 'Ayşe Demir']);
    assert.match(h[1].note, /ayse@acme\.example/);
    const sched = (t) => s.db().prepare('SELECT status, reason FROM scheduled_sends WHERE thread_id = ?').all(t).map((x) => ({ ...x }));
    assert.deepEqual(sched(a.thread_id).map((x) => x.status), ['cancelled']);
    assert.deepEqual(sched(b.thread_id), [{ status: 'scheduled', reason: null }]);
  });

  it('devirden sonra müşteri yalnızca gönderene yanıt verirse yanıt temsilciye iletilir ve geçmişe yazılır', async () => {
    await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'Burcu Tan <kisi1@firma1.example>', text: 'Salı günü görüşebiliriz.' });
    const r = await s.cron();
    assert.equal(r.status, 200);
    const fwd = (await all()).pop();
    assert.notEqual(fwd.threadId, a.thread_id);
    assert.equal(header(fwd, 'To'), 'ayse@acme.example');
    assert.match(header(fwd, 'Subject'), /Firma 1/);
    assert.match(fwd.text, /Salı günü görüşebiliriz\./);
    assert.match(fwd.text, /kisi1@firma1\.example/);
    const row = s.db().prepare("SELECT category, extra, applied_at FROM inbox WHERE category = 'handoff_reply'").all();
    assert.equal(row.length, 1);
    assert.deepEqual(JSON.parse(row[0].extra), { post_handoff: true, rep: 'Ayşe Demir', forwarded: true });
    const h = s.db().prepare("SELECT event_type, rep, note FROM interaction_history WHERE company_key = 'd:firma1.example' ORDER BY id").all().pop();
    assert.deepEqual({ ...h }, { event_type: 'reply_received', rep: 'Ayşe Demir', note: 'Devir sonrası yanıt · Ayşe Demir temsilcisine iletildi' });
  });

  it('temsilci zaten bilgideyse yeniden iletilmez; temsilcinin kendi yanıtı yanıt sayılmaz; aynı mesaj iki kez işlenmez', async () => {
    const before = (await all()).filter((m) => (m.labelIds || []).includes('SENT')).length;
    await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'kisi1@firma1.example', cc: 'Ayşe Demir <ayse@acme.example>', text: 'Teşekkürler Ayşe Hanım.' });
    await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'Ayşe Demir <ayse@acme.example>', text: 'Memnuniyetle, Salı 10:00 uygun.' });
    await s.cron();
    await s.cron();
    assert.equal((await all()).filter((m) => (m.labelIds || []).includes('SENT')).length, before, 'yeni mail gönderilmedi');
    const rows = s.db().prepare("SELECT text, extra FROM inbox WHERE category = 'handoff_reply' ORDER BY id").all();
    assert.deepEqual(rows.map((x) => [x.text, JSON.parse(x.extra).forwarded]), [['Salı günü görüşebiliriz.', true], ['Teşekkürler Ayşe Hanım.', false]]);
    const notes = s.db().prepare("SELECT note FROM interaction_history WHERE company_key = 'd:firma1.example' AND event_type = 'reply_received' ORDER BY id").all().map((x) => x.note);
    assert.deepEqual(notes, [null, 'Devir sonrası yanıt · Ayşe Demir temsilcisine iletildi', 'Devir sonrası yanıt · Ayşe Demir bilgideydi']);
  });

  it('listeden çıkan kişiye tanıştırma maili gitmez', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:firma2.example', company_name: 'Firma 2', contact_email: 'kisi2@firma2.example',
      event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: 'main:opt_out:test:2' }] });
    const r = await c.post('/api/gmail/handoff', { thread_id: b.thread_id, body: INTRO, rep: 'Can Öz' });
    assert.deepEqual([r.status, r.data.code], [409, 'SUPPRESSED']);
  });
});

describe('temsilciye devretme (test modu)', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { MAIL_REDIRECT_TO: 'test@kutu.example' } }); c = await signedIn(s, SENDER, { ...COMPANY, reps: REPS }); });
  after(() => s.stop());

  it('test modunda ne müşteriye ne temsilciye gerçek mail gider: ikisi de test adresine yönlenir, bilgi satırı eklenmez', async () => {
    const a = (await c.post('/api/gmail/send', mail(1))).data;
    const r = await c.post('/api/gmail/handoff', { thread_id: a.thread_id, body: INTRO, rep: 'Ayşe Demir' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const msgs = (await s.world('get', 'gmail.messages')).slice(-2);
    assert.deepEqual(msgs.map((m) => header(m, 'To')), ['test@kutu.example', 'test@kutu.example']);
    assert.deepEqual(msgs.map((m) => header(m, 'Cc')), [undefined, undefined]);
    assert.match(msgs[0].text, /bilgi \(CC\): ayse@acme\.example/);
    assert.match(header(msgs[1], 'Subject'), /^\[TEST → ayse@acme\.example\]/);
  });
});

describe('temsilciye devretme ve temsilci değiştirme (arayüz)', () => {
  let s, c, ui, lead;
  const plain = (x) => JSON.parse(JSON.stringify(x));
  before(async () => {
    s = await startServer({ auth: true });
    c = await signedIn(s, SENDER, { ...COMPANY, sender_name: 'Lara Dinçer', reps: REPS });
    ui = loadClient({ request: c, confirm: () => true });
    await ui.store.sync();
    ui.app.init();
    await ui.app.loadAccount();
    ui.app._addCampaign('K', {});
    ui.app.importLeadsCsv({ value: '', files: [{ text: 'Firma;E-posta;Ad;Soyad;Şehir\nFirma 1;kisi1@firma1.example;Burcu;Tan;İzmir' }] });
    const all = ui.store.getLeads();
    lead = all[0];
    // Sunucu yalnızca onaylı kaydı gönderir: mail tarayıcıdaki gibi onaylanır ve kayda yazılır.
    Object.assign(lead, { human_approved: true, ai_email_subject: 'Konu 1', ai_email_content: 'Metin.', followups: [{ step: 1, day: 3, subject: 'Re: Konu 1', body: 'Takip.' }] });
    ui.store.saveLeads(all);
    await ui.store._pushRecords();
    const res = await c.post('/api/gmail/send', mail(1, { lead_id: lead.id })); // sunucudaki kayıt leadin gerçek kimliğini taşır
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const sent = res.data;
    Object.assign(lead, { status: 'sent', sent_at: new Date().toLocaleString('tr-TR'), gmail_thread_id: sent.thread_id, send_mode: 'gmail', ai_email_subject: 'Konu 1', ai_email_content: 'Metin.' });
    ui.app._recordReply(lead, 'İlgileniyoruz, detay alabilir miyiz?', 'gmail', ui.store.getSalesReps(), all, undefined, null, { messageId: 'm1' });
    ui.store.saveLeads(all);
  });
  after(() => s.stop());
  const cur = () => ui.store.getLeads().find((l) => l.id === lead.id);

  it('otomatik atanan temsilci elle değiştirilebilir; değişiklik geçmişe yazılır', async () => {
    const first = cur().assigned_rep;
    const other = first === 'Can Öz' ? 'Ayşe Demir' : 'Can Öz';
    ui.app.changeRep(lead.id, other);
    assert.deepEqual([cur().assigned_rep, cur().assign_reason], [other, 'Elle atandı']);
    ui.app.changeRep(lead.id, 'Listede Olmayan');
    assert.equal(cur().assigned_rep, other, 'listede olmayan ad kabul edilmez');
    await new Promise((r) => setTimeout(r, 150));
    const h = s.db().prepare("SELECT rep, note FROM interaction_history WHERE event_type = 'rep_changed'").all().map((x) => ({ ...x }));
    assert.deepEqual(h, [{ rep: other, note: `${first} → ${other}` }]);
  });

  it('tanıştırma taslağı temsilcinin ve gönderenin adını taşır, yer tutucu içermez', () => {
    ui.app.changeRep(lead.id, 'Ayşe Demir');
    const draft = ui.app.handoffDraft(cur());
    assert.match(draft, /^Sayın Burcu Tan,/);
    assert.match(draft, /Ayşe Demir/);
    assert.match(draft, /Lara Dinçer\s*$/);
    assert.doesNotMatch(draft, /\[[^\]\n]{1,40}\]/);
  });

  it('devret: mail gider, lead devredildi olarak işaretlenir; ikinci kez devredilemez', async () => {
    ui.app.openReplyModal(lead.id);
    ui.app.openHandoff(lead.id);
    ui.element('handoff-draft').value = ui.app.handoffDraft(cur());
    await ui.app.sendHandoff(lead.id);
    const l = cur();
    assert.deepEqual(plain([l.handoff.rep, l.handoff.rep_email]), ['Ayşe Demir', 'ayse@acme.example']);
    const intro = (await s.world('get', 'gmail.messages')).filter((m) => header(m, 'Cc') === 'ayse@acme.example');
    assert.equal(intro.length, 1);
    assert.match(header(intro[0], 'From'), /Lara/);
    const n = (await s.world('get', 'gmail.messages')).length;
    await ui.app.sendHandoff(lead.id);
    assert.equal((await s.world('get', 'gmail.messages')).length, n);
    assert.ok(ui.toasts.some((t) => /zaten .*devredildi/i.test(t.msg)));
  });

  it('devir sonrası gelen yanıt leadin ilk yanıtını ve temsilcisini değiştirmez; devir kaydının altına eklenir', async () => {
    // Önceki adımlardaki değişiklikler (temsilci, devir) sunucuya yazılmadan yanıt gelirse sunucudaki eski kayıt kazanır;
    // test bu yarışı değil devir sonrası yanıt kuralını sınar, o yüzden bekleyen kayıtlar önce yazılır.
    await ui.store._pushRecords();
    const before = plain(cur().reply);
    await s.world('gmailIncoming', { account: SENDER, threadId: cur().gmail_thread_id, from: 'kisi1@firma1.example', text: 'Salı günü görüşebiliriz.' });
    await ui.app.checkGmailReplies(true);
    const l = cur();
    assert.deepEqual(plain(l.reply), before);
    assert.equal(l.assigned_rep, 'Ayşe Demir');
    assert.deepEqual(plain(l.handoff.later.map((x) => [x.text, x.forwarded])), [['Salı günü görüşebiliriz.', true]]);
  });

  it('uygulamadan gönderilen cevap ve taslağı gönderenin (BDR) adını taşır, temsilcinin değil', () => {
    const draft = ui.get('replyDraft')(cur(), 'interested');
    assert.match(draft, /Lara Dinçer\s*$/);
    assert.match(ui.get('wrapReplyDraft')(cur(), ['Metin.']), /Lara Dinçer\s*$/);
  });
});
