// Gönderim kutusu havuzu: birden fazla Gmail hesabı bağlanır; ilk mailler kutulara dağıtılır, limit ve ısınma kutu
// başınadır; takip, cevap ve devir ilk mailin gittiği kutudan çıkar; yanıtlar her kutudan okunur.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT } = require('./helpers/server');

const A = 'gonderen@test.example';
const B = 'kutu2@test.example';
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;
const mail = (id, over = {}) => ({ to: `kisi${id}@firma${id}.example`, subject: `Konu ${id}`, body: `Metin.\n\n—\n${OPTOUT}`, lead_id: id,
  followups: [{ step: 1, day: 3, subject: `Re: Konu ${id}`, body: `Takip.\n\n—\n${OPTOUT}` }],
  meta: { company_key: `d:firma${id}.example`, company_name: `Firma ${id}`, contact_email: `kisi${id}@firma${id}.example`, contact_key: `e:kisi${id}@firma${id}.example` }, ...over });

describe('gönderim kutusu havuzu', () => {
  let s, c;
  const sent = {};
  before(async () => {
    // Giriş yalnızca A'ya açık; B yalnızca gönderim kutusu olarak bağlanır. Kutu başına günlük limit 2.
    s = await startServer({ auth: true, env: { ALLOWED_EMAILS: A, DAILY_SEND_LIMIT: '2' } });
    c = await signedIn(s, A);
  });
  after(() => s.stop());
  const outgoing = async () => (await s.world('get', 'gmail.messages')).filter((m) => (m.labelIds || []).includes('SENT'));

  it('oturum değişmeden ikinci bir kutu bağlanır; kutunun izinli giriş listesinde olması gerekmez', async () => {
    const r = await c.connectGmail(B);
    assert.equal(r.status, 302, JSON.stringify(r.data));
    const me = (await c.get('/api/me')).data;
    assert.equal(me.email, A, 'oturum giriş yapan hesapta kalır');
    assert.deepEqual(me.mailboxes, [A, B]);
    assert.equal(me.gmail_connected, true);
    // Kutu olarak bağlanan hesap uygulamaya giremez.
    const other = s.client();
    assert.equal((await other.login(B)).status, 403);
  });

  it('ilk mailler kutulara dağıtılır; limit kutu başınadır ve hepsi dolunca gönderim durur', async () => {
    for (const id of [1, 2, 3, 4]) {
      const r = await c.post('/api/gmail/send', mail(id));
      assert.equal(r.status, 200, JSON.stringify(r.data));
      sent[id] = r.data;
    }
    const by = {};
    Object.values(sent).forEach((x) => { by[x.sender] = (by[x.sender] || 0) + 1; });
    assert.deepEqual(by, { [A]: 2, [B]: 2 });
    const full = await c.post('/api/gmail/send', mail(5));
    assert.deepEqual([full.status, full.data.code], [429, 'DAILY_LIMIT']);
    const d = (await c.get('/api/deliverability')).data;
    assert.deepEqual(d.mailboxes.map((m) => [m.sender, m.used_24h, m.limit]), [[A, 2, 2], [B, 2, 2]]);
    assert.deepEqual([d.used_24h, d.limit], [4, 4]);
  });

  it('takip ilk mailin gittiği kutudan, aynı konuşmadan çıkar', async () => {
    const viaB = Object.entries(sent).find(([, x]) => x.sender === B);
    const thread = viaB[1].thread_id;
    assert.equal(s.db().prepare('SELECT sender FROM scheduled_sends WHERE thread_id = ?').get(thread).sender, B);
    // Limit dolu olduğu için takip bekler; limit kalkınca B'den gider.
    s.db().prepare("UPDATE send_log SET sent_at = '2020-01-01T00:00:00.000Z'").run();
    s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ?").run(thread);
    const r = await s.cron();
    assert.deepEqual([r.data.sent, r.data.errors], [1, []]);
    const m = (await outgoing()).pop();
    assert.deepEqual([m.account, m.threadId], [B, thread]);
  });

  it('yanıtlar her kutudan okunur; cevap konuşmanın kendi kutusundan gider', async () => {
    const viaB = Object.values(sent).find((x) => x.sender === B);
    const leadId = Number(Object.keys(sent).find((k) => sent[k] === viaB));
    await s.world('gmailIncoming', { account: B, threadId: viaB.thread_id, from: `kisi${leadId}@firma${leadId}.example`, text: 'Görüşelim.' });
    assert.equal((await s.cron()).data.replies, 1);
    const r = await c.post('/api/gmail/reply', { thread_id: viaB.thread_id, body: 'Perşembe uygun.' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const m = (await outgoing()).pop();
    assert.deepEqual([m.account, m.threadId, header(m, 'To')], [B, viaB.thread_id, `kisi${leadId}@firma${leadId}.example`]);
  });

  it('aynı firmadaki ikinci kişiye, o firmaya daha önce yazan kutudan yazılır', async () => {
    const first = Object.entries(sent).find(([, x]) => x.sender === B);
    const id = Number(first[0]);
    s.db().prepare("UPDATE send_log SET sent_at = '2020-01-01T00:00:00.000Z'").run(); // limitler boşalsın
    const r = await c.post('/api/gmail/send', mail(90, { to: `baska@firma${id}.example`, followups: [] }));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.sender, B);
  });

  it('bir kutunun bağlantısı kesilince gönderim diğerinden sürer; son kutu da kesilince Gmail bağlı değildir', async () => {
    assert.equal((await c.post('/api/mailboxes/disconnect', { email: B })).status, 200);
    assert.deepEqual((await c.get('/api/me')).data.mailboxes, [A]);
    const r = await c.post('/api/gmail/send', mail(91, { followups: [] }));
    assert.deepEqual([r.status, r.data.sender], [200, A]);
    // Kutusu kesilmiş konuşmaya cevap gönderilemez.
    const viaB = Object.values(sent).find((x) => x.sender === B);
    const gone = await c.post('/api/gmail/reply', { thread_id: viaB.thread_id, body: 'Merhaba.' });
    assert.deepEqual([gone.status, gone.data.code], [400, 'GMAIL_NOT_CONNECTED']);
    assert.equal((await c.post('/api/mailboxes/disconnect', { email: A })).status, 200);
    assert.equal((await c.get('/api/me')).data.gmail_connected, false);
    assert.equal((await c.post('/api/gmail/send', mail(92))).data.code, 'GMAIL_NOT_CONNECTED');
  });
});

describe('havuzda bounce freni', () => {
  let s, c;
  before(async () => {
    s = await startServer({ auth: true, env: { DAILY_SEND_LIMIT: '50', BOUNCE_PAUSE_PERCENT: '10' } });
    c = await signedIn(s, A);
    await c.connectGmail(B);
  });
  after(() => s.stop());

  it('freni çeken kutu atlanır, diğeri göndermeye devam eder; kutu başına devam ettirilir', async () => {
    const rows = [];
    for (let i = 1; i <= 20; i++) rows.push((await c.post('/api/gmail/send', mail(i, { followups: [] }))).data);
    const fromA = rows.filter((x) => x.sender === A);
    assert.equal(fromA.length, 10);
    for (const x of fromA.slice(0, 3)) await s.world('gmailIncoming', { account: A, threadId: x.thread_id, from: 'mailer-daemon@googlemail.com', text: 'Address not found' });
    await s.cron();
    const d = (await c.get('/api/deliverability')).data;
    assert.deepEqual(d.mailboxes.map((m) => [m.sender, m.bounce.paused]), [[A, true], [B, false]]);
    for (let i = 21; i <= 23; i++) assert.equal((await c.post('/api/gmail/send', mail(i, { followups: [] }))).data.sender, B);
    const resumed = await c.post('/api/deliverability/resume', { sender: A });
    assert.equal(resumed.status, 200);
    assert.equal((await c.get('/api/deliverability')).data.mailboxes[0].bounce.paused, false);
  });
});
