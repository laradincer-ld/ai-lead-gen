// Haftalık özet: CRM'deki fırsatların özeti, özet mailinin metni ve haftalık gönderim anahtarı.
// Sayılar burada ve public/rules.js → weeklyDigest içinde hesaplanır; model kullanılmaz.
const rules = require('./public/rules.js');

// Özet haftada bir, pazartesi 08:00'den (Türkiye saati) sonraki ilk çalışmada gider. Anahtar o haftanın pazartesisidir.
function weekKey(now) {
  const local = new Date(new Date(now).getTime() + 3 * 3600000 - 8 * 3600000);
  local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 6) % 7));
  return local.toISOString().slice(0, 10);
}

// HubSpot fırsatlarını özetler. "Toplantı" ayrı bir kayıt değildir: bu çeyrekte açılmış ve bugün Şirket Profili'ndeki
// toplantı aşamasında ya da daha ilerisinde duran (kaybedilmemiş) fırsat toplantı sayılır.
function summarizeDeals(deals, pipelines, { now, quarterStart, meetingStage, truncated } = {}) {
  const at = new Date(now || Date.now()).getTime();
  const weekAgo = at - 7 * 86400000, staleBefore = at - rules.DIGEST_STALE_DAYS * 86400000, qStart = Date.parse(quarterStart || '') || 0;
  const t = (v) => { const n = Date.parse(v || ''); return Number.isFinite(n) ? n : null; };
  const stages = new Map(), meetingOrder = new Map();
  const want = rules.fold(meetingStage || '');
  for (const p of pipelines || []) {
    for (const s of p.stages || []) {
      stages.set(`${p.id}:${s.id}`, s);
      if (want && (rules.fold(s.id) === want || rules.fold(s.label) === want)) meetingOrder.set(p.id, s.order);
    }
  }
  const out = { total: (deals || []).length, truncated: Boolean(truncated), open: { count: 0, amount: 0 }, stages: [], stale: { count: 0, days: rules.DIGEST_STALE_DAYS, top: [] },
    won_week: { count: 0, amount: 0 }, lost_week: { count: 0 }, meeting_stage: String(meetingStage || ''), meetings_quarter: want && meetingOrder.size ? 0 : null };
  const byStage = new Map();
  for (const d of deals || []) {
    const s = stages.get(`${d.pipeline}:${d.stage}`) || { id: d.stage, label: d.stage || '-', order: 0, closed: false, won: false, lost: false };
    const closedAt = t(d.closed);
    if (!s.closed) {
      out.open.count++; out.open.amount += d.amount;
      const key = `${d.pipeline}:${d.stage}`;
      if (!byStage.has(key)) byStage.set(key, { label: String(s.label).slice(0, 60), order: s.order, count: 0, amount: 0 });
      const g = byStage.get(key); g.count++; g.amount += d.amount;
      const mod = t(d.modified);
      if (mod !== null && mod < staleBefore) { out.stale.count++; out.stale.top.push({ name: String(d.name || '-').slice(0, 80), stage: String(s.label).slice(0, 60), days: Math.floor((at - mod) / 86400000) }); }
    } else if (closedAt !== null && closedAt >= weekAgo && closedAt <= at) {
      if (s.won) { out.won_week.count++; out.won_week.amount += d.amount; } else out.lost_week.count++;
    }
    const created = t(d.created);
    if (out.meetings_quarter !== null && meetingOrder.has(d.pipeline) && !s.lost && created !== null && created >= qStart && s.order >= meetingOrder.get(d.pipeline)) out.meetings_quarter++;
  }
  out.stages = [...byStage.values()].sort((a, b) => a.order - b.order);
  out.stale.top = out.stale.top.sort((a, b) => b.days - a.days).slice(0, 5);
  return out;
}

const money = (n) => Math.round(n).toLocaleString('tr-TR');
const METRIC = { positive: 'Olumlu yanıt', meeting: 'Toplantı' };

// İç bildirim mailinin metni (Türkçe; alıcıya değil ekibe gider).
function mailText(d, { base } = {}) {
  const q = d.quarter, L = [];
  L.push(`${q.year} yılı ${q.n}. çeyrek — çeyreğin %${q.elapsed_pct} kadarı geçti.`, '');
  if (d.goal) {
    const g = d.goal;
    L.push('HEDEF', g.actual === null ? `${METRIC[g.metric]}: hedef ${g.target}; sayı CRM'den okunamadı.` : `${METRIC[g.metric]}: ${g.actual} / ${g.target} (%${g.pct})`);
    if (g.projected !== null && g.status !== 'reached') L.push(`Bu hızla çeyrek sonunda yaklaşık ${g.projected}.`);
    L.push('');
  }
  L.push('GÖNDERİM', `Son 7 gün: ${d.week.sent} gönderim, ${d.week.replied} yanıt, ${d.week.positive} olumlu yanıt`,
    `Bu çeyrek: ${q.sent} gönderim, ${q.replied} yanıt, ${q.positive} olumlu yanıt`, `Temsilciye devredilen: ${d.handoffs} · Onay bekleyen mail: ${d.waiting}`);
  if (d.mode !== 'real') L.push('Not: henüz gerçek gönderim yok; bu sayılar simülasyondur ya da boştur.');
  L.push('');
  const c = d.crm;
  if (c && c.status === 'ok') {
    L.push('CRM (HubSpot)', `Açık fırsat: ${c.open.count} (toplam ${money(c.open.amount)})`);
    if (c.stages.length) L.push(`Aşamalar: ${c.stages.map((s) => `${s.label} ${s.count}`).join(' · ')}`);
    if (c.stale.count) L.push(`${c.stale.days} gündür hareketsiz: ${c.stale.count} — ${c.stale.top.map((s) => `${s.name} (${s.days} gün)`).join(', ')}`);
    L.push(`Son 7 günde kazanılan: ${c.won_week.count}${c.won_week.count ? ` (${money(c.won_week.amount)})` : ''} · kaybedilen: ${c.lost_week.count}`);
    if (c.truncated) L.push(`Not: yalnızca en son değişen ${c.total} fırsat okundu.`);
    L.push('');
  } else if (c && c.status === 'error') L.push(`CRM okunamadı: ${c.error}`, '');
  if (d.recs.length) L.push('ÖNERİLER', ...d.recs.map((r) => `- ${r.text}`), '');
  L.push(base ? `Ayrıntı için: ${base}` : 'Ayrıntı için uygulamayı açın (Dashboard).');
  return L.join('\n');
}

module.exports = { weekKey, summarizeDeals, mailText };
