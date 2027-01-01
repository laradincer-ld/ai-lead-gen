// Yanıtın lead kaydına işlenmesi sunucuda: tarayıcı kapalıyken de lead "yanıtlandı" olur, temsilci atanır.
// Kurallar tarayıcıyla ortaktır (public/rules.js). Sunucunun eşleştiremediği yanıt tarayıcıya bırakılır.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT, COMPANY } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const SENDER = 'gonderen@test.example';
const REPS = 'Ayşe Demir, ayse@acme.example, İzmir\nCan Öz, can@acme.example, Ankara';
const mail = (id, n) => ({ to: `kisi${n}@firma${n}.example`, subject: `Konu ${n}`, body: `Metin.\n\n—\n${OPTOUT}`, lead_id: id, followups: [],
  meta: { company_key: `d:firma${n}.example`, company_name: `Firma ${n}`, contact_email: `kisi${n}@firma${n}.example`, contact_key: `e:kisi${n}@firma${n}.example` } });

describe('yanıt lead kaydına sunucuda işlenir', () => {
  let s, c;
  const ids = { a: 1700000000000001, b: 1700000000000002, c: 1700000000000003, d: 1700000000000004 };
  const thread = {};
  const records = async () => Object.fromEntries((await c.get('/api/records?profile=main')).data.leads.map((r) => [r.id, r]));
  // Tarayıcının yaptığı gibi: lead kaydı oluşturulur, mail gönderilir, konuşma kimliği kayda yazılır.
  const sendLead = async (key, n, city, saveThread = true) => {
    const id = ids[key];
    const data = { id, campaign_id: 1, company_name: `Firma ${n}`, contact_name: 'Kişi', email: `kisi${n}@firma${n}.example`, city, status: 'email_ready',
      human_approved: true, ai_email_subject: `Konu ${n}`, ai_email_content: 'Metin.' }; // onaylı mail: sunucu yalnızca bunu gönderir
    assert.equal((await c.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id, data }] } })).data.leads.applied.length, 1);
    const r = await c.post('/api/gmail/send', mail(id, n));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    thread[key] = r.data.thread_id;
    if (saveThread) await c.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id, base: 1, data: { ...data, status: 'sent', gmail_thread_id: r.data.thread_id } }] } });
  };
  before(async () => {
    s = await startServer({ auth: true });
    c = await signedIn(s, SENDER, { ...COMPANY, sender_name: 'Lara Dinçer', reps: REPS, rep_rule: 'region' });
    await sendLead('a', 1, 'İzmir');
    await sendLead('b', 2, 'Ankara');
    await sendLead('c', 3, 'Bursa', false); // konuşma kimliği kayda yazılmadı: sunucu eşleştiremez
    await sendLead('d', 4, 'İzmir');
  });
  after(() => s.stop());

  it('tarayıcı olmadan: lead yanıtlandı olur, kurallarla sınıflanır, bölgeye göre temsilci atanır', async () => {
    await s.world('gmailIncoming', { account: SENDER, threadId: thread.a, from: 'kisi1@firma1.example', text: 'Fiyat teklifi alabilir miyiz?' });
    const r = await s.cron();
    assert.deepEqual(r.data.applied, { replies: 1, bounces: 0, later: 0 });
    const lead = (await records())[ids.a];
    assert.equal(lead.version, 3);
    assert.deepEqual([lead.data.status, lead.data.reply.category, lead.data.reply.source, lead.data.reply.text], ['replied', 'info', 'gmail', 'Fiyat teklifi alabilir miyiz?']);
    assert.equal(lead.data.assigned_rep, 'Ayşe Demir');
    assert.match(lead.data.assign_reason, /İzmir/);
    assert.equal(s.db().prepare('SELECT status FROM leads WHERE id = ?').get(ids.a).status, 'replied');
    assert.equal(s.db().prepare('SELECT COUNT(*) AS n FROM inbox WHERE applied_at IS NULL').get().n, 0);
    // Aynı yanıt ikinci kez işlenmez.
    assert.deepEqual((await s.cron()).data.applied, { replies: 0, bounces: 0, later: 0 });
    assert.equal((await records())[ids.a].version, 3);
  });

  it('ulaşmayan mail leadi "bounce" yapar', async () => {
    await s.world('gmailIncoming', { account: SENDER, threadId: thread.b, from: 'mailer-daemon@googlemail.com', text: 'Address not found' });
    assert.deepEqual((await s.cron()).data.applied, { replies: 0, bounces: 1, later: 0 });
    assert.equal((await records())[ids.b].data.status, 'bounced');
  });

  it('sunucunun eşleştiremediği yanıt tarayıcıya bırakılır', async () => {
    await s.world('gmailIncoming', { account: SENDER, threadId: thread.c, from: 'kisi3@firma3.example', text: 'Görüşelim.' });
    assert.deepEqual((await s.cron()).data.applied, { replies: 0, bounces: 0, later: 0 });
    assert.equal((await records())[ids.c].data.status, 'email_ready');
    const pending = (await c.post('/api/inbox/sync', { profile_id: 'main' })).data.pending;
    assert.deepEqual(pending.map((p) => p.lead_id), [ids.c]);
  });

  it('tarayıcı sunucunun işlediği yanıtı kayıttan alır; ikinci kez işlemez ve sayıyı bildirir', async () => {
    const ui = loadClient({ request: c, confirm: () => true });
    await ui.store.sync();
    ui.app.init();
    await ui.app.loadAccount();
    await new Promise((r) => setTimeout(r, 150));
    ui.toasts.length = 0;
    await s.world('gmailIncoming', { account: SENDER, threadId: thread.d, from: 'kisi4@firma4.example', text: 'Toplantı yapalım.' });
    await ui.app.checkGmailReplies(true);
    const lead = ui.store.getLeads().find((l) => l.id === ids.d);
    assert.deepEqual([lead.status, lead.reply.category, lead.assigned_rep], ['replied', 'interested', 'Ayşe Demir']);
    assert.ok(ui.toasts.some((t) => /1 yeni yanıt/.test(t.msg)), JSON.stringify(ui.toasts));
    assert.equal(s.db().prepare("SELECT COUNT(*) AS n FROM interaction_history WHERE event_type = 'reply_received' AND company_key = 'd:firma4.example'").get().n, 1);
    assert.equal((await records())[ids.d].version, 3, 'tarayıcı aynı yanıtı yeniden yazmadı');
  });
});
