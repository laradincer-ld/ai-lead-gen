// Takip dizileri ve arka planda yanıt okuma.
// Tarayıcı açık olmasa da çalışır: Cloud Scheduler saatte bir /api/cron/tick'i çağırır (yerelde uygulama
// açıkken tarayıcı çağırır). Leadlerin JSON kaydına dokunulmaz; sonuçlar kendi tablolarına yazılır
// (scheduled_sends, inbox) ve tarayıcı açılışta bunları okuyup leadlere uygular. Böylece açık bir tarayıcı
// sunucunun yaptığı değişikliği eski kopyasıyla ezemez.
// Kayıtlar lead numarasıyla değil Gmail konuşma kimliğiyle (thread_id) eşleşir: "sıfırla"dan sonra lead
// numaraları 1'den yeniden başlar, konuşma kimliği ise tekrar etmez.

// Hafta içi 09:00–18:00 (Türkiye saati) dışında takip maili gönderilmez. SEND_WINDOW=off ile kapatılır.
function inSendWindow(now = new Date()) {
  if (process.env.SEND_WINDOW === 'off') return true;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour);
  return !['Sat', 'Sun'].includes(parts.weekday) && hour >= 9 && hour < 18;
}

// Sunucu tarafındaki asgari kurallar: Claude'dan bağımsız olarak "listeden çık" ve otomatik yanıt yakalanır.
const UNSUBSCRIBE_RE = /listeden çık|listenizden çık|abonelikten çık|bir daha (mail|yazma|e-?posta)|mail atmayın|yazmayın|beni çıkarın|bizi çıkarın|adresimi silin|unsubscribe/i;
const OOO_RE = /ofis dışında|otomatik yanıt|out of office|yıllık izin|izindeyim|tatildeyim|dönüş tarihi|auto-?reply/i;
// Geçmişte görünen sınıf adları (public/app.js REPLY_META ile aynı).
const CATEGORY_LABELS = { interested: 'İlgili — görüşme istiyor', info: 'Bilgi / teklif istiyor', later: 'Daha sonra',
  wrong_person: 'Yanlış kişi / yönlendirme', not_interested: 'İlgilenmiyor', unsubscribe: 'Listeden çıkmak istiyor',
  ooo: 'Otomatik yanıt (ofis dışı)', unknown: 'Belirsiz — insan incelemesi' };

const optout = require('./optout');

function create({ db, gmail, llm, auth, loadCompany, suppressionList, insertHistory, aiAllowed, recordAiUse, sendTracked }) {
  let running = null;

  // Firma/kişi bilgisi gönderimde kaydedilir. Bu özellikten önce gönderilmiş konuşmalar için yoktur: o zaman
  // geçmişe sunucu yazmaz, tarayıcı yanıtı uygularken aynı dedupe anahtarıyla yazar.
  async function metaFor(threadId) {
    const rows = await db.all('SELECT meta FROM thread_meta WHERE thread_id = ?', [threadId]);
    return rows.length ? db.parseJson(rows[0].meta) : null;
  }

  const CANCEL = `UPDATE scheduled_sends SET status = 'cancelled', reason = ? WHERE status = 'scheduled'`;
  const cancelThread = (threadId, reason) => db.run(`${CANCEL} AND thread_id = ?`, [reason, threadId]);
  // Arayüzden gelen iptal: konuşma kimliği biliniyorsa onunla, yoksa lead numarasıyla.
  const cancelLead = (profile, leadId, reason, threadId) => (threadId ? cancelThread(threadId, reason)
    : db.run(`${CANCEL} AND profile_id = ? AND lead_id = ?`, [reason, profile, leadId]));
  // Veriler sıfırlandığında bekleyen bütün takipler iptal edilir.
  const cancelAll = (reason) => db.run(CANCEL, [reason]);

  // Yanıtta alıntılanmış kendi alt bilgimizi (ret metni ve çıkış bağlantısı) ayıklar; yoksa her alıntılı yanıt
  // "listeden çık" içerdiği için ret talebi sayılırdı.
  function stripFooter(text, company) {
    return optout.stripFooterParts(text, company).split(/\n\s*—\s*\n/)[0].trim();
  }

  // Yeni gerçek yanıtlar için Şirket Profili'ndeki bildirim adresine özet mail (uygulama kapalıyken de haber verir).
  // İç bildirimdir: günlük limite sayılmaz, alıcıya özel çıkış bağlantısı eklenmez.
  async function notify(sender, company, items) {
    const to = String((company && company.notify_email) || '').split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => gmail.EMAIL_RE.test(e));
    if (!items.length || !to.length) return 0;
    const base = String(process.env.APP_BASE_URL || '').replace(/\/$/, '');
    const first = items[0];
    const subject = `Yeni yanıt: ${first.company}${first.label ? ` — ${first.label}` : ''}${items.length > 1 ? ` (+${items.length - 1})` : ''}`;
    const body = `${items.map((i) => `${i.company}${i.contact ? ` · ${i.contact}` : ''}\nSınıf: ${i.label || 'sınıflandırılmadı'}${i.reason ? `\nGerekçe: ${i.reason}` : ''}\n\n${i.text.slice(0, 800)}`).join('\n\n────────\n\n')}

${base ? `Yanıtları görmek ve cevaplamak için: ${base}` : 'Yanıtları görmek için uygulamayı açın (Yanıt Yönetimi).'}`;
    await gmail.send(sender, { to: to.join(', '), subject, body, fromName: (company && company.name) || 'AI Lead Gen' });
    return items.length;
  }

  async function classify(company, meta, text) {
    if (UNSUBSCRIBE_RE.test(text)) return { category: 'unsubscribe', reason: 'Yanıtta listeden çıkma talebi var.', draft: [], engine: 'rules' };
    if (llm.isConfigured() && await aiAllowed()) {
      try {
        const out = await llm.classifyReply({ company: company || {}, lead: { company_name: meta.company_name, title: meta.contact_title }, sentSubject: meta.subject, replyText: text.slice(0, 5000) });
        await recordAiUse('reply', out.model);
        return { category: out.category, reason: out.reason, draft: out.draft_paragraphs, engine: 'ai', extra: { follow_up_on: out.follow_up_on, referral: out.referral } };
      } catch (e) { console.error('Arka plan yanıt sınıflandırma:', e.message); }
    }
    if (OOO_RE.test(text)) return { category: 'ooo', reason: 'Otomatik yanıt ifadesi.', draft: [], engine: 'rules' };
    return { category: null, reason: '', draft: [], engine: 'none' }; // tarayıcı kurallarla sınıflandırır
  }

  // Gönderilmiş konuşmalardaki yeni mesajları okur, sınıflandırır, inbox'a ve silinmez geçmişe yazar.
  async function ingest(sender, company) {
    const since = new Date(Date.now() - 30 * 86400000).toISOString();
    const sends = await db.all(`SELECT profile_id, lead_id, gmail_thread_id, gmail_message_id, subject, sent_at FROM send_log
      WHERE sender = ? AND gmail_thread_id IS NOT NULL AND gmail_message_id IS NOT NULL AND lead_id IS NOT NULL AND sent_at >= ? ORDER BY sent_at`, [sender, since]);
    const threads = {};
    sends.forEach((s) => { if (!threads[s.gmail_thread_id]) threads[s.gmail_thread_id] = s; }); // ilk gönderim çapadır
    // Yanıtı ya da bounce'u zaten gelmiş konuşmalar tekrar taranmaz (otomatik yanıtlar hariç).
    const done = new Set((await db.all(`SELECT DISTINCT thread_id FROM inbox WHERE thread_id IS NOT NULL AND (bounce = 1 OR category IS NULL OR category <> 'ooo')`))
      .map((r) => r.thread_id));
    // Temsilciye devredilmiş konuşmalar ayrı işlenir: yanıtları sınıflandırılmaz, temsilciye iletilir.
    const handoffs = Object.fromEntries((await db.all('SELECT thread_id, meta FROM thread_meta')).map((r) => [r.thread_id, db.parseJson(r.meta)])
      .filter(([id, m]) => m && m.handoff && threads[id]));
    const shape = (t) => ({ lead_id: t.lead_id, thread_id: t.gmail_thread_id, sent_message_id: t.gmail_message_id, profile_id: t.profile_id || 'main', subject: t.subject });
    let forwarded = 0;
    try { forwarded = await ingestHandoffs(sender, company, Object.keys(handoffs).map((id) => ({ ...shape(threads[id]), meta: handoffs[id] }))); }
    catch (e) { console.error('Devir sonrası yanıtlar işlenemedi:', e.message); }
    const list = Object.values(threads).filter((t) => !done.has(t.gmail_thread_id) && !handoffs[t.gmail_thread_id]).map(shape);
    if (!list.length) return forwarded;
    const byThread = Object.fromEntries(list.map((t) => [t.thread_id, t]));
    const replies = await gmail.repliesForThreads(sender, list.slice(0, 100));
    const news = [];
    let n = 0;
    for (const r of replies) {
      const t = byThread[r.thread_id];
      if (!t) continue;
      const seen = await db.all('SELECT id FROM inbox WHERE message_id = ?', [r.message_id]);
      if (seen.length) continue;
      const meta = await metaFor(t.thread_id);
      const text = stripFooter(r.text, company);
      const c = r.bounce ? { category: 'bounce', reason: '', draft: [], engine: 'rules' } : await classify(company, { ...(meta || {}), subject: t.subject }, text);
      const now = new Date().toISOString();
      await db.run(`INSERT INTO inbox (profile_id, lead_id, thread_id, message_id, from_addr, text, received_at, bounce, category, reason, draft, engine, created_at, extra)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (message_id) DO NOTHING`,
        [t.profile_id, t.lead_id, t.thread_id, r.message_id, r.from, text, r.received_at, r.bounce ? 1 : 0, c.category, c.reason, JSON.stringify(c.draft || []), c.engine, now, JSON.stringify(c.extra || {})]);
      const type = r.bounce ? 'email_bounced' : c.category === 'ooo' ? 'auto_reply' : 'reply_received';
      if (meta) await insertHistory(meta, type, { direction: 'in', body: text, category: CATEGORY_LABELS[c.category] || '', source: 'gmail',
        occurred_at: r.received_at, dedupe_key: `${t.profile_id}:${type}:gmail:${r.message_id}` });
      if (meta && c.category === 'unsubscribe' && meta.contact_email) {
        await insertHistory(meta, 'opt_out', { direction: 'in', source: 'gmail', note: 'Yanıtta listeden çıkma talebi',
          occurred_at: r.received_at, dedupe_key: `${t.profile_id}:opt_out:${meta.contact_email}:gmail:${r.message_id}` });
      }
      if (c.category !== 'ooo') await cancelThread(t.thread_id, r.bounce ? 'bounce' : 'reply');
      if (!r.bounce && c.category !== 'ooo') {
        news.push({ company: (meta && meta.company_name) || r.from, contact: (meta && (meta.contact_name || meta.contact_email)) || '', label: CATEGORY_LABELS[c.category] || '', reason: c.reason, text });
      }
      n++;
    }
    try { await notify(sender, company, news); } catch (e) { console.error('Yanıt bildirimi gönderilemedi:', e.message); }
    return n + forwarded;
  }

  // Devirden sonra aynı konuşmaya gelen müşteri yanıtları. Müşteri "tümünü yanıtla" dediyse temsilci zaten bilgidedir;
  // yalnızca gönderene yanıt verdiyse mesaj temsilciye iç mail olarak iletilir (test modunda test adresine).
  // Temsilcinin kendi yazdıkları yanıt sayılmaz. Kayıtlar inbox'a "handoff_reply" olarak düşer; tarayıcı bunları
  // leadin ilk yanıtının üzerine yazmaz, devir kaydının altına ekler.
  async function ingestHandoffs(sender, company, list) {
    if (!list.length) return 0;
    const byThread = Object.fromEntries(list.map((t) => [t.thread_id, t]));
    let n = 0;
    for (const r of await gmail.repliesForThreads(sender, list.slice(0, 100))) {
      const t = byThread[r.thread_id];
      const h = t && t.meta.handoff;
      if (!h || r.bounce || r.received_at <= h.at) continue;
      const repEmail = String(h.rep_email || '').toLowerCase();
      if (repEmail && r.from.toLowerCase().includes(repEmail)) continue;
      if ((await db.all('SELECT id FROM inbox WHERE message_id = ?', [r.message_id])).length) continue;
      const text = stripFooter(r.text, company);
      const copied = Boolean(repEmail) && String(r.recipients || '').toLowerCase().includes(repEmail);
      let sent = false;
      if (!copied && gmail.EMAIL_RE.test(repEmail)) {
        const redirect = process.env.MAIL_REDIRECT_TO;
        const title = `Müşteri yanıtladı: ${t.meta.company_name || t.meta.contact_email || ''}`;
        const body = [`${t.meta.company_name || 'Firma'}${t.meta.contact_name ? ` · ${t.meta.contact_name}` : ''}`, `E-posta: ${t.meta.contact_email || r.from}`, '',
          'Size devredilen bu müşteri yalnızca gönderim adresine yanıt verdi; yanıt size ulaşmadığı için iletiliyor. Müşteriye kendi adresinizden yanıt verebilirsiniz.',
          '', '— Müşterinin yanıtı —', text.slice(0, 3000)].join('\n');
        try {
          await gmail.send(sender, { to: redirect || repEmail, subject: redirect ? `[TEST → ${repEmail}] ${title}` : title, body, fromName: (company && company.name) || 'AI Lead Gen' });
          sent = true;
        } catch (e) { console.error('Devir sonrası yanıt temsilciye iletilemedi:', e.message); continue; } // sonraki turda yeniden denenir
      }
      const now = new Date().toISOString();
      await db.run(`INSERT INTO inbox (profile_id, lead_id, thread_id, message_id, from_addr, text, received_at, bounce, category, reason, draft, engine, created_at, extra)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'handoff_reply', '', '[]', 'none', ?, ?) ON CONFLICT (message_id) DO NOTHING`,
        [t.profile_id, t.lead_id, t.thread_id, r.message_id, r.from, text, r.received_at, now, JSON.stringify({ post_handoff: true, rep: h.rep, forwarded: sent })]);
      await insertHistory({ ...t.meta, rep: h.rep }, 'reply_received', { direction: 'in', body: text, source: 'gmail',
        note: `Devir sonrası yanıt · ${h.rep} ${sent ? 'temsilcisine iletildi' : 'bilgideydi'}`,
        occurred_at: r.received_at, dedupe_key: `${t.profile_id}:reply_received:gmail:${r.message_id}` });
      n++;
    }
    return n;
  }

  // Gmail'in "Aboneliği iptal et" düğmesiyle gelen talepler ret listesine yazılır.
  // Dönen sayı yalnızca yeni kaydedilen taleplerdir (aynı talep her çalışmada tekrar okunur, dedupe ile atlanır).
  // Bir adresi ret listesine yazar (silinmez geçmişe opt_out olayı) ve o kişiye bekleyen takipleri iptal eder.
  // Kişi bir gönderimden tanınıyorsa olay o firmanın geçmişine, tanınmıyorsa alan adına yazılır. Yeni kayıtsa 1 döner.
  async function optOut(email, { source, note, occurred_at, key }) {
    const metas = (await db.all('SELECT thread_id, meta FROM thread_meta')).map((r) => ({ ...db.parseJson(r.meta), thread_id: r.thread_id }));
    const domain = email.split('@')[1];
    const known = metas.filter((m) => String(m.contact_email || '').toLowerCase() === email);
    const meta = known[known.length - 1] || { profile_id: 'main', company_key: `d:${domain}`, company_name: domain, company_domain: domain };
    const profile = meta.profile_id || 'main';
    const n = await insertHistory({ ...meta, contact_email: email, contact_key: `e:${email}` }, 'opt_out', { direction: 'in', source, note,
      occurred_at: occurred_at || new Date().toISOString(), dedupe_key: `${profile}:opt_out:${email}:${key}` });
    for (const k of known) await cancelThread(k.thread_id, 'opt_out');
    return n;
  }

  async function ingestOptOuts(sender) {
    let n = 0;
    for (const o of await gmail.optOutRequests(sender)) {
      n += await optOut(o.email, { source: 'gmail', note: 'Gmail "Aboneliği iptal et" talebi', occurred_at: o.received_at, key: `gmail:${o.message_id}` });
    }
    return n;
  }

  // Zamanı gelmiş takip maillerini gönderir (yanıt/bounce/ret/limit kontrolüyle).
  async function sendDue(now) {
    const due = await db.all(`SELECT * FROM scheduled_sends WHERE status = 'scheduled' AND due_at <= ? ORDER BY due_at, step`, [now.toISOString()]);
    const out = { sent: 0, cancelled: 0, waiting: due.length && !inSendWindow(now) ? due.length : 0 };
    if (!due.length || !inSendWindow(now)) return out;
    const suppressed = {};
    const full = new Set(); // limiti dolan ya da freni çeken kutular: yalnızca onların takipleri bekler, diğer kutular sürer
    for (const s of due) {
      if (full.has(s.sender)) continue;
      const replied = await db.all(`SELECT id FROM inbox WHERE thread_id = ? AND (bounce = 1 OR category IS NULL OR category <> 'ooo')`, [s.thread_id]);
      if (replied.length) { out.cancelled += await cancelThread(s.thread_id, 'reply'); continue; }
      if (!suppressed[s.profile_id]) suppressed[s.profile_id] = new Set((await suppressionList(s.profile_id)).map((x) => x.email));
      if (suppressed[s.profile_id].has(String(s.recipient).toLowerCase())) { out.cancelled += await cancelThread(s.thread_id, 'opt_out'); continue; }
      if (!(await auth.loadRefreshToken(s.sender))) { await db.run(`UPDATE scheduled_sends SET status = 'failed', reason = ? WHERE id = ?`, ['Gmail bağlantısı yok', s.id]); continue; }
      try {
        let attachmentIds = [];
        try { attachmentIds = JSON.parse(s.attachment_ids || '[]'); } catch { /* bozuk kayıt: eksiz gider */ }
        const r = await sendTracked({ sender: s.sender, to: s.recipient, subject: s.subject, body: s.body, fromName: s.sender_name,
          leadId: s.lead_id, profile: s.profile_id, threadId: s.thread_id, inReplyTo: s.in_reply_to, attachmentIds });
        await db.run(`UPDATE scheduled_sends SET status = 'sent', sent_at = ?, gmail_message_id = ? WHERE id = ?`, [new Date().toISOString(), r.id, s.id]);
        const meta = await metaFor(s.thread_id);
        if (meta) await insertHistory(meta, 'email_sent', { direction: 'out', subject: s.subject, body: s.body, source: r.redirected_to ? 'gmail_test' : 'gmail',
          note: `Takip ${s.step}${r.attachments && r.attachments.length ? ` · Ek: ${r.attachments.join(', ')}` : ''}${r.redirected_to ? ` · test modu: ${r.redirected_to} adresine yönlendirildi` : ''}`,
          occurred_at: new Date().toISOString(), dedupe_key: `${s.profile_id}:followup:${s.id}` });
        out.sent++;
      } catch (e) {
        if (e.code === 'DAILY_LIMIT' || e.code === 'BOUNCE_PAUSE') { out.blocked = e.code; full.add(s.sender); continue; } // takip bekler, sonraki çalışmada yeniden denenir
        await db.run(`UPDATE scheduled_sends SET status = 'failed', reason = ? WHERE id = ?`, [String(e.message).slice(0, 300), s.id]);
      }
    }
    return out;
  }

  // Tek seferde bir çalışma (Cloud Run en fazla 1 sunucu; aynı anda iki istek gelirse ikincisi ilkini bekler).
  function tick(now = new Date()) {
    if (running) return running;
    running = (async () => {
      const company = await loadCompany();
      const senders = (await db.all('SELECT email FROM oauth_tokens')).map((r) => r.email);
      const summary = { replies: 0, opt_outs: 0, sent: 0, cancelled: 0, waiting: 0, errors: [] };
      for (const sender of senders) {
        try { summary.replies += await ingest(sender, company); } catch (e) { summary.errors.push(`${sender}: ${e.message}`); }
        try { summary.opt_outs += await ingestOptOuts(sender); } catch (e) { summary.errors.push(`${sender}: ${e.message}`); }
      }
      const d = await sendDue(now);
      Object.assign(summary, { sent: d.sent, cancelled: d.cancelled, waiting: d.waiting, blocked: d.blocked || null, in_window: inSendWindow(now) });
      return summary;
    })().finally(() => { running = null; });
    return running;
  }

  return { tick, cancelLead, cancelAll, optOut, inSendWindow };
}

module.exports = { create, inSendWindow };
