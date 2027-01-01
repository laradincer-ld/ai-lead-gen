// Gmail API: bağlı hesaptan mail gönderme ve gönderilen maillerin konuşmalarından yanıtları okuma.
// Kalıcı token auth.js'te şifreli saklanır; erişim token'ı burada bellekte önbelleğe alınır.
const auth = require('./auth');

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const accessCache = new Map(); // email → { token, exp }

async function accessToken(email) {
  const cached = accessCache.get(email);
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const refresh = await auth.loadRefreshToken(email);
  if (!refresh) throw codeError('Gmail bağlı değil. Kenar çubuğundaki "Gmail\'i bağla" ile bağlayın.', 'GMAIL_NOT_CONNECTED');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: refresh, grant_type: 'refresh_token'
    })
  });
  const data = await res.json();
  if (!res.ok) {
    // invalid_grant: izin geri alınmış ya da (uygulama "Testing" durumundaysa) 7 günlük süre dolmuş.
    if (data.error === 'invalid_grant') {
      await auth.deleteRefreshToken(email);
      throw codeError('Gmail bağlantısının süresi dolmuş veya izin geri alınmış. Gmail\'i yeniden bağlayın.', 'GMAIL_RECONNECT');
    }
    throw new Error(data.error_description || data.error || 'Gmail erişim token\'ı alınamadı');
  }
  accessCache.set(email, { token: data.access_token, exp: Date.now() + data.expires_in * 1000 });
  return data.access_token;
}

async function gmailFetch(email, path, opts = {}, retried = false) {
  // Yanıt vermeyen tek bir istek arka plan görevini kilitlemesin: zaman aşımı durum kodsuz (geçici) hata olur.
  const res = await fetch(`${API}${path}`, {
    signal: AbortSignal.timeout(30000),
    ...opts,
    headers: { Authorization: `Bearer ${await accessToken(email)}`, 'Content-Type': 'application/json', ...(opts.headers || {}) }
  });
  // Önbellekteki erişim token'ı reddedildiyse (izin geri alınmış olabilir) bir kez yenisi alınır; izin gerçekten
  // gittiyse accessToken "yeniden bağlayın" hatası verir.
  if (res.status === 401 && !retried) {
    accessCache.delete(email);
    return gmailFetch(email, path, opts, true);
  }
  // Başarılı yanıtın gövdesi okunamazsa (yarıda kesildi, zaman aşımı) hata yutulmaz: yoksa okunamayan konuşma
  // "yanıt yok" sayılır ve yanıt vermiş kişiye takip giderdi. Hata gövdesi okunamazsa durum kodu yeter.
  const data = await res.json().catch((e) => { if (res.ok) throw e; return {}; });
  if (!res.ok) {
    const err = new Error(`Gmail API hatası: ${data?.error?.message || res.status}`);
    err.status = res.status;
    err.reason = data?.error?.errors?.[0]?.reason || '';
    throw err;
  }
  return data;
}

function codeError(msg, code) { const e = new Error(msg); e.code = code; return e; }

// Kutuya hiç ulaşılamıyor: bağlantı yok, izin geri alınmış ya da yetki eksik. Yeniden bağlanınca düzelir.
const isDisconnected = (e) => ['GMAIL_NOT_CONNECTED', 'GMAIL_RECONNECT'].includes(e.code) || e.status === 401
  || (e.status === 403 && /insufficient/i.test(`${e.reason || ''} ${e.message}`));
// Kendiliğinden geçebilecek hata: ağ (durum kodu yok), Google tarafı (5xx) ya da hız sınırı. Diğerleri (ör. geçersiz
// alıcı, silinmiş ek) yeniden denense de düzelmez.
const isTransient = (e) => !e.status || e.status === 429 || e.status >= 500
  || (e.status === 403 && /ratelimit|rate limit|quota|dailylimit/i.test(`${e.reason || ''} ${e.message}`));

// RFC 2047: Türkçe karakterli başlıklar için.
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const oneLine = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();

// Mail gövdesini kurar. `html` verilirse düz metin + biçimli sürüm birlikte gider (multipart/alternative); istemci
// biçimli olanı gösterir, gösteremeyen düz metne düşer. `attachments` ([{ name, mime, data: Buffer }]) varsa hepsi
// multipart/mixed içine alınır. Dosya adları Türkçe karakter içerebilir; hem RFC 2047 hem RFC 2231 biçiminde yazılır.
const b64lines = (buf) => buf.toString('base64').replace(/.{76}/g, '$&\r\n');
const textPart = (type, content) => [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', b64lines(Buffer.from(String(content || ''), 'utf8'))].join('\r\n');
function multipart(subtype, parts) {
  const boundary = `alg_${subtype}_${require('crypto').randomBytes(12).toString('hex')}`;
  return [`Content-Type: multipart/${subtype}; boundary="${boundary}"`, '', ...parts.map((p) => `--${boundary}\r\n${p}`), `--${boundary}--`].join('\r\n');
}
function attachmentPart(a) {
  const name = oneLine(a.name).replace(/["\\]/g, '');
  return [`Content-Type: ${a.mime}; name="${encodeHeader(name)}"`,
    `Content-Disposition: attachment; filename="${encodeHeader(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Content-Transfer-Encoding: base64', '', b64lines(a.data)].join('\r\n');
}
function buildEntity({ body, html, attachments }) {
  let entity = html ? multipart('alternative', [textPart('text/plain', body), textPart('text/html', html)]) : textPart('text/plain', body);
  if (attachments && attachments.length) entity = multipart('mixed', [entity, ...attachments.map(attachmentPart)]);
  return entity;
}

// List-Unsubscribe: alıcının tek tıkla çıkabilmesi için (Gmail/Yahoo toplu gönderici kuralları).
// threadId + inReplyTo verilirse mail aynı Gmail konuşmasına yanıt olarak gider (takip mailleri).
// unsubscribeUrl verilirse Gmail ve Yahoo kendi "Abonelikten çık" düğmesini gösterir ve tek tıkla o adrese POST atar (RFC 8058).
async function send(email, { to, cc, subject, body, html, attachments, fromName, threadId, inReplyTo, unsubscribeUrl, optOutSubject = OPT_OUT_SUBJECT }) {
  const from = fromName ? `${encodeHeader(oneLine(fromName).replace(/"/g, ''))} <${email}>` : email;
  const mime = [
    `From: ${from}`,
    `To: ${oneLine(to)}`,
    ...(cc ? [`Cc: ${oneLine(cc)}`] : []),
    `Subject: ${encodeHeader(oneLine(subject))}`,
    'MIME-Version: 1.0',
    `List-Unsubscribe: ${unsubscribeUrl ? `<${unsubscribeUrl}>, ` : ''}<mailto:${email}?subject=${encodeURIComponent(optOutSubject)}>`,
    ...(unsubscribeUrl ? ['List-Unsubscribe-Post: List-Unsubscribe=One-Click'] : []),
    ...(inReplyTo ? [`In-Reply-To: ${oneLine(inReplyTo)}`, `References: ${oneLine(inReplyTo)}`] : []),
    buildEntity({ body, html, attachments })
  ].join('\r\n');
  const data = await gmailFetch(email, '/messages/send', {
    method: 'POST', body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url'), ...(threadId ? { threadId } : {}) })
  });
  if (!data || !data.id) throw new Error('Gmail gönderim yanıtı okunamadı'); // durum kodsuz: geçici sayılır, yeniden denemeden önce konuşmaya bakılır
  return { id: data.id, threadId: data.threadId };
}

// Gönderilen mesajın RFC 822 Message-ID başlığı (takip maillerinde In-Reply-To için).
async function messageIdHeader(email, id) {
  const m = await gmailFetch(email, `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Message-ID`);
  return header(m, 'Message-ID') || null;
}

const header = (msg, name) => ((msg.payload && msg.payload.headers) || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

// Mesajın düz metin gövdesi; yoksa HTML'den metin çıkarılır.
function bodyText(payload) {
  const parts = [];
  (function walk(p) {
    if (!p) return;
    if (p.body && p.body.data) parts.push({ type: p.mimeType, text: Buffer.from(p.body.data, 'base64url').toString('utf8') });
    (p.parts || []).forEach(walk);
  })(payload);
  const plain = parts.find((p) => p.type === 'text/plain');
  if (plain) return plain.text;
  const html = parts.find((p) => p.type === 'text/html');
  return html ? html.text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ') : '';
}

// Alıntılanan eski mesajı keser: "> …" satırları ve "… wrote:" / "… tarihinde … yazdı:" başlığından sonrası.
// Gmail düz metni ~76 karakterde böldüğü için başlık iki satıra yayılabilir ("… tarihinde şunu" / "yazdı:").
const isQuoteHeader = (s) => /^On .+wrote:\s*$/.test(s) || /tarihinde .+yazdı:\s*$/i.test(s);
function stripQuoted(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*>/.test(line)) break;
    if (isQuoteHeader(line) || (i + 1 < lines.length && isQuoteHeader(`${line} ${lines[i + 1].trim()}`)) || /^-{2,}\s*Original Message/i.test(line)) break;
    // Outlook alıntı başlığı ("From: … / Kimden: …") ve ayırıcı çizgi
    if (/^\s*(From|Kimden|Gönderen|Sent|Gönderildi|Tarih):\s/i.test(line) || /^\s*_{10,}\s*$/.test(line)) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

const isBounce = (from) => /mailer-daemon|postmaster|mail delivery/i.test(from);

// Posta sunucusu bildirimi her zaman kalıcı hata değildir: "gecikti, yeniden denenecek" bildirimi de aynı gönderenden gelir.
// Onu bounce saymak diziyi iptal eder ve gönderim frenine yazılırdı; yanıt saymak da takibi durdururdu. Gecikme bildirimi
// atlanır; mail sonunda ulaşmazsa kalıcı hata bildirimi ayrıca gelir. Önce makinece okunan durum satırına (RFC 3464
// "Action:") bakılır, yoksa konuya, en son gövdedeki belirli bildirim kalıplarına. Gövdede "delay", "gecik" gibi genel
// sözcükler aranmaz: bildirim bizim mailimizi alıntılar ve o metin bu sözcükleri taşıyabilir (gerçek bir geri dönüş
// gecikme sanılırsa ölü adrese takip gider). Emin olunamayan bildirim eskisi gibi bounce sayılır.
function allText(payload) {
  const out = [];
  (function walk(p) {
    if (!p) return;
    if (p.body && p.body.data) out.push(Buffer.from(p.body.data, 'base64url').toString('utf8'));
    (p.parts || []).forEach(walk);
  })(payload);
  return out.join('\n');
}
function isDelayNotice(subject, text) {
  const action = (String(text).match(/^[ \t]*Action:[ \t]*([a-z]+)/im) || [])[1];
  if (action) return /^delayed$/i.test(action);
  if (/fail|undeliver|not delivered|couldn'?t be delivered|returned|not found|blocked|rejected|başarısız|iletilemedi|teslim edilemedi|teslim edilmedi|ulaştırılamadı|bulunamadı|engellendi/i.test(subject)) return false;
  if (/\bdelay(ed)?\b|still being retried|gecik/i.test(subject)) return true;
  return /temporary problem delivering|will retry for|will be retried|still being retried|delivery is delayed to these recipients/i.test(text);
}

// Verilen konuşmalarda gönderdiğimiz mailden sonra gelen ve bizden olmayan mesajlar.
// Her biri { lead_id, thread_id, message_id, from, received_at, text, bounce } olarak döner.
// Konuşmaların hepsi okunur (aynı anda en çok READ_PARALLEL tanesi). Okunamayan konuşma diğerlerini durdurmaz, `onFail(t, e)`
// ile bildirilir: çağıran o kişiye takip göndermemelidir. Kutuya hiç ulaşılamıyorsa hata fırlatılır. Üst üste
// READ_GIVE_UP hatadan sonra kalanlar denenmeden okunamadı sayılır.
const READ_PARALLEL = 3;
const READ_GIVE_UP = 5;
async function repliesForThreads(email, threads, onFail = (t, e) => { throw e; }) {
  const found = new Array(threads.length);
  let next = 0, failsInRow = 0, last = null;
  const worker = async () => {
    while (next < threads.length) {
      const i = next++;
      if (failsInRow >= READ_GIVE_UP) { onFail(threads[i], last); continue; }
      try { found[i] = await threadReplies(email, threads[i]); failsInRow = 0; }
      catch (e) {
        if (isDisconnected(e)) { next = threads.length; throw e; }
        failsInRow++; last = e;
        onFail(threads[i], e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_PARALLEL, threads.length) }, worker));
  return found.flatMap((x) => x || []);
}

async function threadReplies(email, t) {
  const out = [];
  let thread;
  try { thread = await gmailFetch(email, `/threads/${encodeURIComponent(t.thread_id)}?format=full`); }
  catch (e) { if (e.status === 404) return out; throw e; }
  const msgs = thread.messages || [];
  const sentIdx = msgs.findIndex((m) => m.id === t.sent_message_id);
  for (const m of msgs.slice(sentIdx + 1)) {
    const from = header(m, 'From');
    if ((m.labelIds || []).includes('SENT') || from.toLowerCase().includes(email)) continue;
    if (isBounce(from) && isDelayNotice(header(m, 'Subject'), allText(m.payload) || m.snippet || '')) continue;
    out.push({
      lead_id: t.lead_id, thread_id: t.thread_id, message_id: m.id, from, recipients: `${header(m, 'To')}, ${header(m, 'Cc')}`,
      received_at: new Date(Number(m.internalDate)).toISOString(),
      text: stripQuoted(bodyText(m.payload)) || m.snippet || '',
      bounce: isBounce(from)
    });
  }
  return out;
}

// Konuşmada bizim gönderdiğimiz mesajlar: { id, sent_at, text }. Hata veren bir gönderimin aslında gidip gitmediğini anlamak için.
async function ownMessages(email, threadId) {
  let thread;
  try { thread = await gmailFetch(email, `/threads/${encodeURIComponent(threadId)}?format=full`); }
  catch (e) { if (e.status === 404) return []; throw e; }
  return (thread.messages || []).filter((m) => (m.labelIds || []).includes('SENT'))
    .map((m) => ({ id: m.id, sent_at: new Date(Number(m.internalDate)).toISOString(), text: bodyText(m.payload) }));
}

// Gmail'in "Aboneliği iptal et" düğmesi, gönderdiğimiz List-Unsubscribe başlığındaki adrese
// "Listeden çıkar" konulu yeni bir mail atar; bu mailler konuşma dışında olduğu için ayrıca aranır.
// Her biri { message_id, email, received_at } olarak döner.
// Konu mailin dilindedir (Şirket Profili → mail dili); dil sonradan değişmiş olabileceği için ikisi birlikte aranır.
// Gmail araması gevşektir (konunun içinde geçmesi yeter), bu yüzden konunun tam olarak bu olduğu ayrıca denetlenir:
// yoksa konusunda "unsubscribe" geçen herhangi bir bülten, göndereni için ret kaydı açardı.
const OPT_OUT_SUBJECT = 'Listeden çıkar';
const OPT_OUT_SUBJECT_EN = 'Unsubscribe';
const OPT_OUT_SUBJECTS = [OPT_OUT_SUBJECT, OPT_OUT_SUBJECT_EN];
const subjectKey = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('tr-TR');
async function optOutRequests(email, days = 180) {
  const q = encodeURIComponent(`{${OPT_OUT_SUBJECTS.map((s) => `subject:"${s}"`).join(' ')}} -from:me newer_than:${days}d`);
  const list = await gmailFetch(email, `/messages?q=${q}&maxResults=100`);
  const out = [];
  for (const { id } of list.messages || []) {
    let m;
    try { m = await gmailFetch(email, `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`); }
    catch (e) { if (e.status === 404) continue; throw e; } // arada silinmiş
    if (!OPT_OUT_SUBJECTS.some((s) => subjectKey(s) === subjectKey(header(m, 'Subject')) || subjectKey(s) === subjectKey(header(m, 'Subject')).replace(/i̇/g, 'i'))) continue;
    const from = header(m, 'From');
    const addr = (from.match(/<([^>]+)>/) || [null, from])[1].trim().toLowerCase();
    // Gönderen adresi dışarıdan gelir ve arayüzde gösterilir: yalnızca sade adresler kabul edilir (tırnak, parantez vb. yok).
    if (!EMAIL_RE.test(addr) || addr === email.toLowerCase() || isBounce(from)) continue;
    out.push({ message_id: id, email: addr, received_at: new Date(Number(m.internalDate)).toISOString() });
  }
  return out;
}

module.exports = { send, messageIdHeader, isDelayNotice, repliesForThreads, ownMessages, optOutRequests, isDisconnected, isTransient, OPT_OUT_SUBJECT, OPT_OUT_SUBJECT_EN, EMAIL_RE };
