// Takip dizileri ve arka planda yanıt okuma: zamanlama, aynı konuşmaya gönderim, iptal koşulları, geçmiş kaydı.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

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

  it('tek başına "yazmayın" ret talebi sayılmaz: başka adrese yönlendiren ilgili yanıt listeden çıkarmaz', async () => {
    const r = await send(51);
    await reply(r.thread_id, 51, 'Merhaba, ofis adresine yazmayın, cep telefonumdan ulaşın; görüşmek isterim.');
    await tick();
    const row = db.prepare('SELECT category FROM inbox WHERE thread_id = ?').get(r.thread_id);
    assert.notEqual(row.category, 'unsubscribe');
    assert.equal(history('d:firma51.example').some((h) => h.event_type === 'opt_out'), false);
    const r2 = await send(52);
    await reply(r2.thread_id, 52, 'Lütfen artık yazmayın.');
    await tick();
    assert.equal(db.prepare('SELECT category FROM inbox WHERE thread_id = ?').get(r2.thread_id).category, 'unsubscribe');
    // Sunucunun kuralı ile tarayıcıyla ortak kural (rules.js) aynı cümlelerde aynı kararı verir.
    const { UNSUBSCRIBE_RE } = require('../sequences');
    const rules = require('../public/rules.js');
    const both = (t) => [UNSUBSCRIBE_RE.test(t), rules.classifyReply(t).category === 'unsubscribe'];
    for (const t of ['Bir daha bana mail yazmayın.', 'Lütfen bana bir daha mail atmayın', 'Bize e-posta göndermeyin.', 'Bana mail yazmayın lütfen', 'bir daha bize yazmayın',
      'Artık yazmayın', 'Beni listeden çıkarın', 'Bir daha mail istemiyorum', 'Bize mail göndermeyin']) assert.deepEqual(both(t), [true, true], t);
    for (const t of ['Ofis numarasına yazmayın, cep telefonuma yazın.', 'Lütfen ofis adresine yazmayın, cebimden arayın', 'Artık bu adrese yazmayın, yeni adresim şu: yeni@firma.example',
      'Bana ofis adresinden yazmayın, görüşmek isterim', 'Teklifi bu hafta yazmayın, haftaya konuşalım']) assert.deepEqual(both(t), [false, false], t);
  });

  it('posta sunucusunun "gecikti" bildirimi bounce ya da yanıt sayılmaz; kalıcı hata bildirimi bounce olur', async () => {
    const r = await send(53);
    const daemon = 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>';
    await s.world('gmailIncoming', { account: SENDER, threadId: r.thread_id, from: daemon, subject: 'Delivery Status Notification (Delay)',
      text: 'Delivery incomplete\n\nThere was a temporary problem delivering your message to kisi53@firma53.example. Gmail will retry for 46 more hours. You will be notified if the delivery fails permanently.' });
    assert.equal((await tick()).replies, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE thread_id = ?').get(r.thread_id).n, 0);
    assert.deepEqual(steps(r.thread_id), ['1:scheduled', '2:scheduled'], 'gecikme bildirimi diziyi iptal etmez');
    assert.equal(history('d:firma53.example').some((h) => h.event_type === 'email_bounced' || h.event_type === 'reply_received'), false);
    await s.world('gmailIncoming', { account: SENDER, threadId: r.thread_id, from: daemon, subject: 'Delivery Status Notification (Failure)',
      text: 'Address not found\n\nYour message wasn\'t delivered to kisi53@firma53.example because the address couldn\'t be found.' });
    assert.equal((await tick()).replies, 1);
    assert.deepEqual(steps(r.thread_id), ['1:cancelled(bounce)', '2:cancelled(bounce)']);
    // Makinece okunan durum satırı konudan önce gelir: "Action: delayed" gecikmedir.
    const r2 = await send(54);
    await s.world('gmailIncoming', { account: SENDER, threadId: r2.thread_id, from: 'postmaster@firma54.example', subject: 'Undeliverable: Konu 54',
      text: 'Reporting-MTA: dns; firma54.example\nAction: delayed\nStatus: 4.4.1\nWill-Retry-Until: Tue, 5 Jan 2027 10:00:00 +0300' });
    assert.equal((await tick()).replies, 0);
    assert.deepEqual(steps(r2.thread_id), ['1:scheduled', '2:scheduled']);
    // Kalıcı hata bildirimi bizim mailimizi alıntılar: alıntıdaki "geciken", "delay" gibi sözcükler bildirimi gecikme yapmaz.
    const { isDelayNotice } = require('../gmail');
    const quoted = '\n\n----- Original message -----\nMerhaba, geciken sevkiyatlar ve stok farkları için yazıyorum. We can fix every delay. Delayed orders cost money.';
    assert.equal(isDelayNotice('Teslim Durumu Bildirimi (Başarısız)', `Adres bulunamadı${quoted}`), false);
    assert.equal(isDelayNotice('Mail System Notification', `The recipient mailbox does not exist.${quoted}`), false, 'tanınmayan bildirim bounce sayılır');
    assert.equal(isDelayNotice('Delivery Status Notification (Failure)', `Delivery incomplete. Gmail will retry${quoted}`), false, 'konu kalıcı hata diyorsa gövdeye bakılmaz');
    assert.equal(isDelayNotice('Delayed Mail (still being retried)', 'This is the mail system.'), true);
    assert.equal(isDelayNotice('İletiniz gecikiyor', ''), true);
    assert.equal(isDelayNotice('Mail System Notification', `There was a temporary problem delivering your message. Gmail will retry for 46 more hours. You'll be notified if the delivery fails permanently.${quoted}`), true);
    assert.equal(isDelayNotice('Undeliverable: Konu', `Action: failed\nStatus: 5.1.1${quoted}`), false);
    assert.equal(isDelayNotice('Whatever', `Final-Recipient: rfc822; a@b.example\n  ACTION:   Delayed  \nStatus: 4.4.7`), true);
    const r3 = await send(55);
    await s.world('gmailIncoming', { account: SENDER, threadId: r3.thread_id, from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'Teslim Durumu Bildirimi (Başarısız)', text: `Adres bulunamadı${quoted}` });
    assert.equal((await tick()).replies, 1);
    assert.deepEqual(steps(r3.thread_id), ['1:cancelled(bounce)', '2:cancelled(bounce)']);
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

// Takip, kişinin yanıt verip vermediği bilinmeden gitmez; gönderilemeyen takip sessizce düşmez.
describe('takip dizileri: okunamayan yanıtlar ve bekletme', () => {
  const DAY = 86400000;
  const PAST = '2020-01-01T00:00:00.000Z';
  const open = async (env = {}) => {
    const s = await startServer({ auth: true, env });
    const c = await signedIn(s), db = s.db();
    return {
      s, c, db,
      send: async (id) => { const r = await c.post('/api/gmail/send', lead(id)); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.thread_id; },
      due: (thread, step = 1) => db.prepare('UPDATE scheduled_sends SET due_at = ? WHERE thread_id = ? AND step = ?').run(PAST, thread, step),
      held: (thread, days) => db.prepare("UPDATE scheduled_sends SET held_at = ? WHERE thread_id = ? AND held_at IS NOT NULL").run(new Date(Date.now() - days * DAY).toISOString(), thread),
      row: (thread, step = 1) => db.prepare('SELECT status, reason, due_at, held_at, attempts FROM scheduled_sends WHERE thread_id = ? AND step = ?').get(thread, step),
      count: async (thread) => (await s.world('get', 'gmail.messages')).filter((m) => m.threadId === thread && m.labelIds.includes('SENT')).length,
      reply: (thread, id, text = 'Görüşelim.') => s.world('gmailIncoming', { account: SENDER, threadId: thread, from: `Kişi <kisi${id}@firma${id}.example>`, text }),
      alert: async () => (await c.get('/api/sequences?profile=main')).data.alert
    };
  };
  const using = (env, fn) => async () => { const w = await open(env); try { await fn(w); } finally { await w.s.stop(); } };

  it('yanıtlar okunamazsa o saat takip gitmez; okununca yanıt işlenir ve takip iptal olur', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t); await w.reply(t, 1);
    await w.s.world('set', 'gmail.failThreads', ['*']);
    const r = (await w.s.cron()).data;
    assert.deepEqual([r.sent, r.held, await w.count(t)], [0, 1, 1]);
    assert.ok(r.errors.length, 'hata özete yazılır');
    assert.deepEqual([w.row(t).status, w.row(t).reason], ['scheduled', 'Yanıtlar okunamadı']);
    await w.s.world('set', 'gmail.failThreads', []);
    const r2 = (await w.s.cron()).data;
    assert.deepEqual([r2.replies, r2.sent, w.row(t).status, w.row(t).reason], [1, 0, 'cancelled', 'reply']);
  }));

  it('konuşma yanıtının gövdesi yarıda kesilirse "yanıt yok" sayılmaz, takip bekler', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t); await w.reply(t, 1, 'Lütfen bir daha yazmayın.');
    await w.s.world('set', 'gmail.cutThreads', true);
    const r = (await w.s.cron()).data;
    assert.deepEqual([r.sent, r.held, await w.count(t), w.row(t).status], [0, 1, 1, 'scheduled']);
    await w.s.world('set', 'gmail.cutThreads', false);
    assert.deepEqual([(await w.s.cron()).data.sent, w.row(t).status], [0, 'cancelled']);
  }));

  it('limit beklemesi 14 gün sayacına girmez: uzun bekleyişten sonraki tek aksaklık takibi düşürmez', using({ DAILY_SEND_LIMIT: '1' }, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.s.cron();
    assert.equal(w.row(t).reason, 'Günlük limit ya da gönderim freni');
    w.held(t, 15);
    w.db.prepare('UPDATE send_log SET sent_at = ?').run(new Date(Date.now() - 2 * DAY).toISOString());
    await w.s.world('set', 'gmail.failSend', { status: 503 });
    assert.deepEqual([(await w.s.cron()).data.sent, w.row(t).status], [0, 'scheduled']);
    assert.deepEqual([(await w.s.cron()).data.sent, w.row(t).status], [1, 'sent']);
  }));

  it('tek konuşma okunamazsa yalnızca onun takibi bekler, diğer yanıtlar okunur ve diğer takipler gider', using({}, async (w) => {
    const bad = await w.send(1), replied = await w.send(2), fine = await w.send(3);
    [bad, replied, fine].forEach((t) => w.due(t));
    await w.reply(replied, 2);
    await w.s.world('set', 'gmail.failThreads', [bad]);
    const r = (await w.s.cron()).data;
    assert.deepEqual([r.replies, r.sent, r.held], [1, 1, 1]);
    assert.deepEqual([bad, replied, fine].map((t) => w.row(t).status), ['scheduled', 'cancelled', 'sent']);
  }));

  it('çıkış talepleri okunamazsa o kutunun takipleri bekler', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.s.world('gmailIncoming', { account: SENDER, from: 'Kişi <kisi1@firma1.example>', subject: 'Listeden çıkar' });
    await w.s.world('set', 'gmail.failSearch', 503);
    assert.deepEqual([(await w.s.cron()).data.sent, w.row(t).status], [0, 'scheduled']);
    await w.s.world('set', 'gmail.failSearch', null);
    assert.deepEqual([(await w.s.cron()).data.sent, w.row(t).reason], [0, 'opt_out']);
  }));

  it('100\'den fazla konuşmada sondaki yanıt da okunur', using({ DAILY_SEND_LIMIT: '500' }, async (w) => {
    let t;
    for (let i = 1; i <= 101; i++) t = await w.send(i);
    w.due(t); await w.reply(t, 101);
    const r = (await w.s.cron()).data;
    assert.deepEqual([r.replies, r.sent, w.row(t).reason], [1, 0, 'reply']);
  }));

  it('30 günden eski konuşmada takip bekliyorsa yanıt yine okunur', using({}, async (w) => {
    const t = await w.send(1);
    w.db.prepare('UPDATE send_log SET sent_at = ?').run(new Date(Date.now() - 45 * DAY).toISOString());
    w.due(t); await w.reply(t, 1);
    const r = (await w.s.cron()).data;
    assert.deepEqual([r.replies, r.sent, w.row(t).reason], [1, 0, 'reply']);
  }));

  it('bağlantı kesilince takip bekler ve uyarı verir; yeniden bağlanınca gider, sonraki takip aynı süre ötelenir', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.c.post('/auth/gmail/disconnect');
    const r = (await w.s.cron()).data;
    assert.deepEqual([r.sent, r.held, w.row(t).status, w.row(t).reason], [0, 1, 'scheduled', 'Gmail bağlantısı yok']);
    const a = await w.alert();
    assert.deepEqual([a.disconnected, a.disconnected_count], [[SENDER], 2]);
    w.held(t, 5); w.due(t, 2); // beş gün bağlı değil; bu arada ikinci takibin de günü gelir
    await w.c.connectGmail(SENDER);
    assert.deepEqual([(await w.s.cron()).data.sent, await w.count(t)], [1, 2], 'iki takip aynı anda gitmez');
    assert.deepEqual([w.row(t).status, w.row(t).reason, w.row(t, 2).status], ['sent', null, 'scheduled']);
    assert.ok(Math.abs(new Date(w.row(t, 2).due_at) - Date.now() - 2 * DAY) < 60000, 'ikinci takip en az iki gün sonraya kalır (beş gün ötelemek geçmişte bırakırdı)');
    assert.deepEqual([(await w.s.cron()).data.sent, await w.count(t)], [0, 2]);
    assert.equal((await w.alert()).disconnected_count, 0);
  }));

  it('izin Google tarafında geri alınırsa da takip düşmez', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.s.world('set', 'gmail.revoked', [SENDER]);
    await w.s.cron();
    assert.deepEqual([w.row(t).status, w.row(t).reason], ['scheduled', 'Gmail bağlantısı yok']);
    await w.s.world('set', 'gmail.revoked', []);
    await w.c.connectGmail(SENDER);
    assert.deepEqual([(await w.s.cron()).data.sent, w.row(t).status], [1, 'sent']);
  }));

  it('14 gün gönderilemeyen takip düşer, sebebi yazılır; konuşmanın sonraki takibi de gitmez', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.c.post('/auth/gmail/disconnect');
    await w.s.cron();
    w.held(t, 15);
    await w.s.cron();
    assert.deepEqual([1, 2].map((n) => [w.row(t, n).status, w.row(t, n).reason]), [['failed', '14 gün beklendi: Gmail bağlantısı yok'], ['failed', '14 gün beklendi: Gmail bağlantısı yok']]);
  }));

  it('geçici gönderim hatasında sonraki çalışmada yeniden denenir', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.s.world('set', 'gmail.failSend', { status: 503, message: 'Backend Error' });
    assert.equal((await w.s.cron()).data.sent, 0);
    assert.equal(w.row(t).status, 'scheduled');
    assert.match(w.row(t).reason, /Gönderim hatası: .*Backend Error/);
    assert.equal((await w.alert()).stuck_count, 0, 'tek seferlik aksama uyarı vermez');
    w.held(t, 1);
    assert.equal((await w.alert()).stuck_count, 1);
    assert.deepEqual([(await w.s.cron()).data.sent, await w.count(t), w.row(t).status], [1, 2, 'sent']);
  }));

  it('hata dönen gönderim aslında gittiyse aynı takip ikinci kez gitmez', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.s.world('set', 'gmail.failSend', { status: 503, delivered: true });
    await w.s.cron();
    assert.deepEqual([w.row(t).status, await w.count(t)], ['scheduled', 2]);
    await w.s.cron();
    assert.deepEqual([w.row(t).status, await w.count(t)], ['sent', 2]);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM interaction_history WHERE event_type = 'email_sent'").get().n, 1);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM send_log WHERE gmail_thread_id = ?').get(t).n, 2, 'giden takip gönderim kaydına (limit ve bounce oranı) da girer');
  }));

  it('kalıcı hatada (ör. geçersiz alıcı) takip "failed" olur ve tekrar denenmez', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.s.world('set', 'gmail.failSend', { status: 400, message: 'Invalid To header' });
    await w.s.cron();
    assert.equal(w.row(t).status, 'failed');
    assert.match(w.row(t).reason, /Invalid To header/);
    assert.deepEqual([(await w.s.cron()).data.sent, await w.count(t)], [0, 1]);
  }));

  it('bekletilen takip ileride günü gelince ötelenir: beş gün bekleyen birinci adımdan sonra ikinci adım beş gün kayar', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t);
    await w.c.post('/auth/gmail/disconnect');
    await w.s.cron();
    w.held(t, 5);
    const before = new Date(w.row(t, 2).due_at).getTime();
    await w.c.connectGmail(SENDER);
    assert.equal((await w.s.cron()).data.sent, 1);
    assert.ok(Math.abs(new Date(w.row(t, 2).due_at) - before - 5 * DAY) < 60000);
  }));

  it('iki adımın da günü gelmişse aynı çalışmada yalnızca ilki gider; ikincisi en az iki gün sonraya kalır', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t); w.due(t, 2);
    assert.deepEqual([(await w.s.cron()).data.sent, await w.count(t)], [1, 2]);
    assert.deepEqual([w.row(t).status, w.row(t, 2).status], ['sent', 'scheduled']);
    assert.ok(new Date(w.row(t, 2).due_at) - Date.now() > 2 * DAY - 60000);
    assert.deepEqual([(await w.s.cron()).data.sent, await w.count(t)], [0, 2]);
  }));

  it('birinci adım geçici hata alırsa ikinci adım onun önüne geçmez', using({}, async (w) => {
    const t = await w.send(1);
    w.due(t); w.due(t, 2);
    await w.s.world('set', 'gmail.failSend', { status: 503 });
    assert.deepEqual([(await w.s.cron()).data.sent, await w.count(t)], [0, 1]);
    assert.deepEqual([(await w.s.cron()).data.sent, w.row(t).status, w.row(t, 2).status], [1, 'sent', 'scheduled']);
    const texts = (await w.s.world('get', 'gmail.messages')).filter((m) => m.threadId === t).map((m) => m.text.split('\n')[0]);
    assert.deepEqual(texts, ['İlk mail 1.', 'Takip bir.']);
  }));

  it('limit yüzünden bekleyen iki adım limit açılınca peş peşe gitmez; bu bekleme uyarıda "gönderilemiyor" sayılmaz', using({ DAILY_SEND_LIMIT: '1' }, async (w) => {
    const t = await w.send(1);
    w.due(t); w.due(t, 2);
    const r = (await w.s.cron()).data;
    assert.deepEqual([r.sent, r.blocked, w.row(t).reason], [0, 'DAILY_LIMIT', 'Günlük limit ya da gönderim freni']);
    w.held(t, 1);
    assert.equal((await w.alert()).stuck_count, 0);
    w.db.prepare('UPDATE send_log SET sent_at = ?').run(new Date(Date.now() - 2 * DAY).toISOString());
    assert.deepEqual([(await w.s.cron()).data.sent, await w.count(t), w.row(t, 2).status], [1, 2, 'scheduled']);
    assert.ok(new Date(w.row(t, 2).due_at) - Date.now() > 2 * DAY - 60000);
  }));

  it('ana sayfa uyarısı bağlantı kopunca ve takip takılınca görünür, sorun yokken boştur', () => {
    const ui = loadClient();
    const show = (a) => { ui.app.renderFollowupAlert(a); return ui.element('followup-alert').innerHTML; };
    assert.match(show({ disconnected: ['a<b@test.example'], disconnected_count: 2, stuck_count: 0, hold_days: 14 }), /2 takip maili bekliyor \(kutu: a&lt;b@test\.example\)/);
    assert.match(show({ disconnected: [], disconnected_count: 0, stuck_count: 1, stuck_reason: 'Yanıtlar okunamadı' }), /1 takip maili gönderilemiyor[\s\S]*Yanıtlar okunamadı/);
    assert.equal(show({ disconnected: [], disconnected_count: 0, stuck_count: 0 }), '');
    // Pencere kapalıyken (gece, hafta sonu, tatil) "her saat yeniden denenir" denmez: o sürede deneme yoktur.
    assert.match(show({ disconnected: [], disconnected_count: 0, stuck_count: 1, stuck_reason: 'Yanıtlar okunamadı', window_open: true }), /Her saat yeniden denenir/);
    const closed = show({ disconnected: [], disconnected_count: 0, stuck_count: 1, stuck_reason: 'Yanıtlar okunamadı', window_open: false });
    assert.match(closed, /Gönderim saati gelince yeniden denenir/);
    assert.doesNotMatch(closed, /Her saat/);
    assert.equal(show(undefined), '');
  });
});
