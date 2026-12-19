// Takip dizileri ve arka planda yanıt okuma: zamanlama, aynı konuşmaya gönderim, iptal koşulları, geçmiş kaydı.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT } = require('./helpers/server');

const SENDER = 'gonderen@test.example';
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;
const followups = (subject) => [
  { step: 1, day: 3, subject: `Re: ${subject}`, body: `Takip bir.\n\n—\n${OPTOUT}` },
  { step: 2, day: 7, subject: `Re: ${subject}`, body: `Takip iki.\n\n—\n${OPTOUT}` }
];
const lead = (id, over = {}) => {
  const email = `kisi${id}@firma${id}.example`;
  return {
    to: email, subject: `Konu ${id}`, body: `İlk mail ${id}.\n\n—\n${OPTOUT}`, lead_id: id, followups: followups(`Konu ${id}`),
    meta: { company_key: `d:firma${id}.example`, company_name: `Firma ${id}`, company_domain: `firma${id}.example`, contact_key: `e:${email}`, contact_email: email, contact_name: `Kişi ${id}`, contact_title: 'Operasyon Müdürü' },
    ...over
  };
};

// Her test kendi lead numarasını kullanır; sunucu dosya boyunca ortaktır.
describe('takip dizileri', () => {
  let s, c, db;
  // Bu grupta bilerek bounce üretilir; bounce freni ayrı testte (protection.test.js) denenir.
  before(async () => { s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar', BOUNCE_PAUSE_PERCENT: '101' } }); c = await signedIn(s); db = s.db(); });
  after(() => s.stop());

  const send = async (id, over) => { const r = await c.post('/api/gmail/send', lead(id, over)); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  const makeDue = (threadId, step) => db.prepare(`UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ?${step ? ' AND step = ?' : ''}`).run(...[threadId, step].filter(Boolean));
  const steps = (threadId) => db.prepare('SELECT step, status, reason FROM scheduled_sends WHERE thread_id = ? ORDER BY step').all(threadId).map((x) => `${x.step}:${x.status}${x.reason ? `(${x.reason})` : ''}`);
  const tick = async () => { const r = await s.cron(); assert.equal(r.status, 200); assert.deepEqual(r.data.errors, []); return r.data; };
  const threadMessages = async (threadId) => (await s.world('get', 'gmail.messages')).filter((m) => m.threadId === threadId);
  const reply = (threadId, id, text, from) => s.world('gmailIncoming', { account: SENDER, threadId, from: from || `Kişi <kisi${id}@firma${id}.example>`, text });
  const history = (key) => db.prepare('SELECT event_type, category, note, source, body, dedupe_key FROM interaction_history WHERE company_key = ? ORDER BY id').all(key);

  it('takipler 3. ve 7. güne zamanlanır; vakti gelmeden gitmez', async () => {
    const r = await send(1);
    assert.equal(r.scheduled.length, 2);
    const days = r.scheduled.map((x) => Math.round((new Date(x.due_at) - Date.now()) / 86400000));
    assert.deepEqual(days, [3, 7]);
    assert.deepEqual(steps(r.thread_id), ['1:scheduled', '2:scheduled']);
    assert.equal((await tick()).sent, 0);
    assert.equal((await threadMessages(r.thread_id)).length, 1);
  });

  it('takip metninde ret satırı yoksa ilk mail de gitmez', async () => {
    const before = (await s.world('get', 'gmail.messages')).length;
    const r = await c.post('/api/gmail/send', lead(2, { followups: [{ step: 1, day: 3, subject: 'Re: x', body: 'ret satırı yok' }] }));
    assert.deepEqual([r.status, r.data.code], [400, 'OPTOUT_MISSING']);
    assert.equal((await s.world('get', 'gmail.messages')).length, before);
  });

  it('vakti gelen takip aynı konuşmaya yanıt olarak gider ve firma geçmişine yazılır', async () => {
    const r = await send(3);
    makeDue(r.thread_id, 1);
    assert.equal((await tick()).sent, 1);
    const [first, fu] = await threadMessages(r.thread_id);
    assert.equal(fu.requestedThreadId, r.thread_id, 'Gmail\'e konuşma kimliği verildi');
    assert.equal(header(fu, 'In-Reply-To'), header(first, 'Message-ID'));
    assert.equal(header(fu, 'References'), header(first, 'Message-ID'));
    assert.equal(header(fu, 'Subject'), 'Re: Konu 3');
    assert.equal(header(fu, 'To'), 'kisi3@firma3.example');
    assert.match(fu.text, /^Takip bir\./);
    assert.deepEqual(steps(r.thread_id), ['1:sent', '2:scheduled']);
    const h = history('d:firma3.example');
    assert.deepEqual(h.map((x) => [x.event_type, x.note, x.source]), [['email_sent', 'Takip 1', 'gmail']]);
    assert.equal((await tick()).sent, 0, 'aynı takip ikinci kez gitmez');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM send_log WHERE gmail_thread_id = ?').get(r.thread_id).n, 2, 'takip günlük limite sayılır');
  });

  it('yanıt gelince Claude ile sınıflandırılır, kalan takipler iptal olur, tarayıcıya bir kez iletilir', async () => {
    const r = await send(4);
    const aiBefore = (await s.world('get', 'ai.calls')).length;
    const mid = await reply(r.thread_id, 4, `Merhaba, perşembe günü görüşelim.\n\n4 Kas 2026 Çar, 10:00 tarihinde Çağrı <${SENDER}> şunu yazdı:\n> İlk mail 4.`);
    const t = await tick();
    assert.equal(t.replies, 1);
    assert.deepEqual(steps(r.thread_id), ['1:cancelled(reply)', '2:cancelled(reply)']);
    const calls = (await s.world('get', 'ai.calls')).slice(aiBefore);
    assert.equal(calls.length, 1);
    assert.ok(!/Kişi 4|kisi4@/.test(calls[0].user + calls[0].system), 'Claude\'a kişi adı ya da e-postası gönderilmez');
    assert.match(calls[0].user, /perşembe günü görüşelim/);
    assert.ok(!/İlk mail 4/.test(calls[0].user), 'alıntılanan eski mesaj ayıklanır');

    const h = history('d:firma4.example');
    assert.deepEqual(h.map((x) => [x.event_type, x.category, x.dedupe_key]), [['reply_received', 'İlgili — görüşme istiyor', `main:reply_received:gmail:${mid}`]]);

    const sync = (await c.post('/api/inbox/sync', { profile_id: 'main' })).data;
    const row = sync.pending.find((p) => p.message_id === mid);
    assert.deepEqual([row.lead_id, row.thread_id, row.category, row.engine, row.bounce, row.text], [4, r.thread_id, 'interested', 'ai', false, 'Merhaba, perşembe günü görüşelim.']);
    assert.deepEqual(row.draft, ['Teşekkürler, [gün/saat] uygun mu?']);
    await c.post('/api/inbox/ack', { ids: [row.id] });
    const again = (await c.post('/api/inbox/sync', { profile_id: 'main' })).data;
    assert.ok(!again.pending.some((p) => p.message_id === mid), 'onaylanan yanıt tekrar dönmez');
    assert.equal(again.summary.replies, 0, 'aynı yanıt tekrar okunmaz');
    assert.equal((await s.world('get', 'ai.calls')).length, aiBefore + 1, 'Claude tekrar çağrılmaz');
    makeDue(r.thread_id);
    assert.equal((await tick()).sent, 0, 'yanıt veren kişiye takip gitmez');
  });

  it('"listeden çıkar" yanıtı Claude\'a sorulmadan ret listesine alınır', async () => {
    const r = await send(5);
    const aiBefore = (await s.world('get', 'ai.calls')).length;
    await reply(r.thread_id, 5, 'Lütfen beni listeden çıkarın, bir daha yazmayın.');
    await tick();
    assert.equal((await s.world('get', 'ai.calls')).length, aiBefore);
    assert.deepEqual(history('d:firma5.example').map((x) => x.event_type), ['reply_received', 'opt_out']);
    const list = (await c.get('/api/suppression?profile=main')).data.entries.map((e) => e.email);
    assert.ok(list.includes('kisi5@firma5.example'));
    assert.deepEqual(steps(r.thread_id), ['1:cancelled(reply)', '2:cancelled(reply)']);
    assert.equal((await c.post('/api/gmail/send', lead(5))).status, 409, 'aynı kişiye yeni mail de gitmez');
  });

  it('otomatik (ofis dışı) yanıt takibi durdurmaz; sonraki gerçek yanıt yine okunur', async () => {
    const r = await send(6);
    await reply(r.thread_id, 6, 'Otomatik yanıt: 20 Kasım tarihine kadar ofis dışındayım.');
    assert.equal((await tick()).replies, 1);
    assert.deepEqual(history('d:firma6.example').map((x) => x.event_type), ['auto_reply']);
    assert.deepEqual(steps(r.thread_id), ['1:scheduled', '2:scheduled']);
    makeDue(r.thread_id, 1);
    assert.equal((await tick()).sent, 1);
    await reply(r.thread_id, 6, 'Döndüm, fiyat bilgisi alabilir miyim?');
    assert.equal((await tick()).replies, 1);
    assert.deepEqual(history('d:firma6.example').map((x) => [x.event_type, x.category || x.note]), [['auto_reply', 'Otomatik yanıt (ofis dışı)'], ['email_sent', 'Takip 1'], ['reply_received', 'Bilgi / teklif istiyor']]);
    assert.deepEqual(steps(r.thread_id), ['1:sent', '2:cancelled(reply)']);
  });

  it('ulaşmayan mail (bounce) takibi iptal eder', async () => {
    const r = await send(7);
    await reply(r.thread_id, 7, 'Address not found', 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>');
    await tick();
    assert.deepEqual(history('d:firma7.example').map((x) => x.event_type), ['email_bounced']);
    assert.deepEqual(steps(r.thread_id), ['1:cancelled(bounce)', '2:cancelled(bounce)']);
    const row = (await c.post('/api/inbox/sync', { profile_id: 'main' })).data.pending.find((p) => p.thread_id === r.thread_id);
    assert.equal(row.bounce, true);
  });

  it('Gmail\'in "Aboneliği iptal et" düğmesiyle gelen talep ret listesine girer ve takibi iptal eder', async () => {
    const r = await send(8);
    await s.world('gmailIncoming', { account: SENDER, from: 'Kişi 8 <KISI8@firma8.example>', subject: 'Listeden çıkar', text: '' });
    assert.equal((await tick()).opt_outs, 1);
    assert.equal((await tick()).opt_outs, 0, 'aynı talep ikinci kez sayılmaz');
    assert.deepEqual(history('d:firma8.example').map((x) => [x.event_type, x.source]), [['opt_out', 'gmail']]);
    assert.deepEqual(steps(r.thread_id), ['1:cancelled(opt_out)', '2:cancelled(opt_out)']);
  });

  it('zamanlandıktan sonra ret listesine eklenen kişiye takip gitmez', async () => {
    const r = await send(9);
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:firma9.example', contact_email: 'kisi9@firma9.example', event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: 'elle:9' }] });
    makeDue(r.thread_id);
    const t = await tick();
    assert.deepEqual([t.sent, t.cancelled], [0, 2]);
    assert.equal((await threadMessages(r.thread_id)).length, 1);
    assert.deepEqual(steps(r.thread_id), ['1:cancelled(opt_out)', '2:cancelled(opt_out)']);
  });

  it('elle durdurma yalnızca o konuşmanın takiplerini iptal eder', async () => {
    const a = await send(10), b = await send(11);
    const r = await c.post('/api/sequences/cancel', { profile_id: 'main', lead_id: 10, thread_id: a.thread_id });
    assert.equal(r.data.cancelled, 2);
    assert.deepEqual(steps(a.thread_id), ['1:cancelled(elle durduruldu)', '2:cancelled(elle durduruldu)']);
    assert.deepEqual(steps(b.thread_id), ['1:scheduled', '2:scheduled']);
    const list = (await c.get('/api/sequences?profile=main')).data.steps.filter((x) => x.thread_id === b.thread_id);
    assert.deepEqual(list.map((x) => [x.lead_id, x.step, x.status]), [[11, 1, 'scheduled'], [11, 2, 'scheduled']]);
    assert.equal((await c.post('/api/sequences/cancel', { profile_id: 'main' })).status, 400);
  });

  it('aynı leade yeniden gönderim eski takipleri iptal edip yenilerini zamanlar', async () => {
    const a = await send(12);
    const b = await send(12);
    assert.notEqual(a.thread_id, b.thread_id);
    assert.deepEqual(steps(a.thread_id), ['1:cancelled(yeniden gönderildi)', '2:cancelled(yeniden gönderildi)']);
    assert.deepEqual(steps(b.thread_id), ['1:scheduled', '2:scheduled']);
  });

  it('takip dizisi kapalıysa hiçbir şey zamanlanmaz', async () => {
    const r = await send(13, { followups: [] });
    assert.deepEqual([r.scheduled, steps(r.thread_id)], [[], []]);
  });

  it('veriler sıfırlanınca bekleyen takipler iptal olur; yeniden kullanılan lead numarası eski konuşmayla karışmaz', async () => {
    const old = await send(14);
    await reply(old.thread_id, 14, 'Eski kampanyaya yanıt: görüşelim.');
    await tick();
    const waiting = await send(15);
    await c.put('/api/state/reset_at', { value: new Date().toISOString() });
    assert.deepEqual(steps(waiting.thread_id), ['1:cancelled(veriler sıfırlandı)', '2:cancelled(veriler sıfırlandı)']);

    // Sıfırlamadan sonra lead numaraları 1'den başlar: yeni "14" başka bir firmadır.
    const fresh = await send(14, { to: 'yeni@yenifirma.example', meta: { company_key: 'd:yenifirma.example', company_name: 'Yeni Firma', contact_email: 'yeni@yenifirma.example', contact_key: 'e:yeni@yenifirma.example' } });
    const mid = await reply(fresh.thread_id, 14, 'Yeni kampanyaya yanıt: fiyat alabilir miyim?', 'Yeni <yeni@yenifirma.example>');
    assert.equal((await tick()).replies, 1, 'eski leadin yanıtı yeni leadin konuşmasını kapatmaz');
    assert.deepEqual(history('d:yenifirma.example').map((x) => [x.event_type, x.category]), [['reply_received', 'Bilgi / teklif istiyor']]);
    assert.equal(history('d:firma14.example').length, 1, 'eski firmanın geçmişine yeni yanıt yazılmaz');
    const row = (await c.post('/api/inbox/sync', { profile_id: 'main' })).data.pending.find((p) => p.message_id === mid);
    assert.equal(row.thread_id, fresh.thread_id);
    assert.deepEqual(steps(fresh.thread_id), ['1:cancelled(reply)', '2:cancelled(reply)']);
  });

  it('testler boyunca gerçek servise istek çıkmadı', async () => {
    assert.deepEqual(await s.world('get', 'unexpected'), []);
  });
});

describe('takip dizileri: sınırlar ve hata durumları', () => {
  it('günlük limit dolunca takip bekler, limit açılınca gider', async () => {
    const s = await startServer({ auth: true, env: { DAILY_SEND_LIMIT: '2' } });
    try {
      const c = await signedIn(s);
      const a = (await c.post('/api/gmail/send', lead(1))).data;
      await c.post('/api/gmail/send', lead(2));
      s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ? AND step = 1").run(a.thread_id);
      assert.equal((await s.cron()).data.sent, 0);
      assert.equal(s.db().prepare("SELECT status FROM scheduled_sends WHERE thread_id = ? AND step = 1").get(a.thread_id).status, 'scheduled');
      s.db().prepare('UPDATE send_log SET sent_at = ?').run(new Date(Date.now() - 25 * 3600e3).toISOString());
      assert.equal((await s.cron()).data.sent, 1);
    } finally { await s.stop(); }
  });

  it('Gmail bağlantısı kesilmişse takip "failed" olur, sebep yazılır', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s);
      const a = (await c.post('/api/gmail/send', lead(1))).data;
      s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE step = 1").run();
      await c.post('/auth/gmail/disconnect');
      assert.equal((await s.cron()).data.sent, 0);
      const row = s.db().prepare('SELECT status, reason FROM scheduled_sends WHERE thread_id = ? AND step = 1').get(a.thread_id);
      assert.deepEqual([row.status, row.reason], ['failed', 'Gmail bağlantısı yok']);
    } finally { await s.stop(); }
  });

  it('Gmail gönderimi hata verirse takip "failed" olur ve tekrar denenmez', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s);
      const a = (await c.post('/api/gmail/send', lead(1))).data;
      s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE step = 1").run();
      await s.world('set', 'gmail.failSend', { status: 500, message: 'Backend Error' });
      assert.equal((await s.cron()).data.sent, 0);
      const row = s.db().prepare('SELECT status, reason FROM scheduled_sends WHERE thread_id = ? AND step = 1').get(a.thread_id);
      assert.equal(row.status, 'failed');
      assert.match(row.reason, /Backend Error/);
      assert.equal((await s.cron()).data.sent, 0);
    } finally { await s.stop(); }
  });

  it('test modunda takip konusu "Re:"den sonra etiketlenir ve test adresine gider', async () => {
    const s = await startServer({ auth: true, env: { MAIL_REDIRECT_TO: 'test@kutu.example' } });
    try {
      const c = await signedIn(s);
      const a = (await c.post('/api/gmail/send', lead(1))).data;
      s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE step = 1").run();
      assert.equal((await s.cron()).data.sent, 1);
      const fu = (await s.world('get', 'gmail.messages'))[1];
      assert.equal(header(fu, 'Subject'), 'Re: [TEST → kisi1@firma1.example] Konu 1');
      assert.equal(header(fu, 'To'), 'test@kutu.example');
      assert.equal(fu.threadId, a.thread_id);
      const h = s.db().prepare("SELECT source, note FROM interaction_history WHERE event_type = 'email_sent'").get();
      assert.equal(h.source, 'gmail_test');
      assert.match(h.note, /^Takip 1 · test modu/);
    } finally { await s.stop(); }
  });

  it('CRON_SECRET tanımlı değilse ya da kısaysa cron ucu kapalıdır', async () => {
    for (const secret of ['', 'kisa']) {
      const s = await startServer({ env: { CRON_SECRET: secret } });
      try {
        assert.equal((await s.cron(secret)).status, 403);
        assert.equal((await s.client().post('/api/cron/tick')).status, 403);
      } finally { await s.stop(); }
    }
  });

  it('Claude kapalıyken ya da günlük AI sınırı dolunca yanıt yine kaydedilir; sınıflandırma tarayıcıya kalır', async () => {
    const s = await startServer({ auth: true, env: { ANTHROPIC_API_KEY: 'sahte-anahtar', DAILY_AI_LIMIT: '1' } });
    try {
      const c = await signedIn(s);
      const a = (await c.post('/api/gmail/send', lead(1))).data;
      const b = (await c.post('/api/gmail/send', lead(2))).data;
      await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'kisi1@firma1.example', text: 'Görüşelim.' });
      await s.world('gmailIncoming', { account: SENDER, threadId: b.thread_id, from: 'kisi2@firma2.example', text: 'Toplantı yapalım.' });
      assert.equal((await s.cron()).data.replies, 2);
      assert.equal((await s.world('get', 'ai.calls')).length, 1, 'sınır dolunca ikinci çağrı yapılmaz');
      const rows = (await c.post('/api/inbox/sync', { profile_id: 'main' })).data.pending;
      assert.deepEqual(rows.map((r) => [r.engine, r.category]).sort(), [['ai', 'interested'], ['none', null]]);
      assert.equal(s.db().prepare("SELECT COUNT(*) AS n FROM scheduled_sends WHERE status = 'scheduled'").get().n, 0, 'sınıflandırılamayan yanıt da takibi durdurur');
    } finally { await s.stop(); }
  });
});
