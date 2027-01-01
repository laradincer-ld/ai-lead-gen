// Tarayıcı ve sunucunun ortak kullandığı iş kuralları: yanıt sınıflandırma (kural tabanlı), temsilci ataması ve
// bir yanıtın lead kaydına işlenmesi. Tarayıcıda `Rules` adıyla yüklenir (index.html), sunucuda require edilir.
// Buradaki işlevler yan etkisizdir: ağ, DOM ya da veritabanı kullanmazlar; verilen lead nesnesini değiştirirler.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Rules = factory();
})(typeof self !== 'undefined' ? self : this, function () {
// ── Metin yardımcıları ──
const fold = s => String(s || '').toLocaleLowerCase('tr-TR')
  .replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ç/g, 'c');

// Sektör eş anlamlıları (ICP skoru ve sektöre göre temsilci ataması).
const SECTOR_SYN = {
  tekstil: ['tekstil', 'textile', 'apparel', 'garment'], 'e-ticaret': ['ticaret', 'commerce', 'internet', 'retail'],
  eticaret: ['ticaret', 'commerce', 'internet', 'retail'], perakende: ['perakende', 'retail', 'consumer', 'supermarket'],
  moda: ['moda', 'fashion', 'apparel', 'luxury'], giyim: ['giyim', 'apparel'],
  lojistik: ['lojistik', 'logistic', 'transport', 'warehous', 'supply chain'], fulfillment: ['fulfillment', 'logistic', 'warehous'],
  uretim: ['uretim', 'manufactur', 'industrial', 'machinery', 'chemical', 'plastic', 'automotive', 'electrical', 'mechanical', 'packaging', 'building materials', 'furniture', 'metal', 'paper', 'textile', 'production'],
  ambalaj: ['ambalaj', 'packaging'], kozmetik: ['kozmetik', 'cosmetic'], mobilya: ['mobilya', 'furniture'], otomotiv: ['otomotiv', 'automotive'],
  finans: ['bank', 'financ', 'insurance', 'capital market', 'investment'], banka: ['bank'], sigorta: ['insurance'],
  telekom: ['telecom'], oyun: ['game', 'gaming'], enerji: ['energy', 'oil', 'utilit'], kamu: ['government', 'public'],
  medya: ['media', 'broadcast', 'entertainment'], holding: ['conglomerate', 'holding']
};

// ── Yanıt sınıflandırma (kural tabanlı; her sınıfta önce Türkçe, sonra İngilizce ifadeler) ──
// Öncelik sırası önemlidir: "ilgilenmiyoruz" gibi olumsuzlar "ilgilen…" olumlularından önce yakalanır.
const REPLY_RULES = [
  ['unsubscribe', ['listeden çıkar', 'listenizden çıkar', 'abonelikten', 'bir daha yazma', 'bir daha mail', 'rahatsız etme', 'mail atmayın', 'bana yazmayın', 'bize yazmayın', 'artık yazmayın', 'lütfen yazmayın', 'bir daha bana', 'bir daha bize', 'bir daha e-posta', 'bir daha eposta',
    'bana mail yazmayın', 'bize mail yazmayın', 'bana e-posta yazmayın', 'bize e-posta yazmayın', 'bana eposta yazmayın', 'bize eposta yazmayın',
    'bana mail göndermeyin', 'bize mail göndermeyin', 'bana e-posta göndermeyin', 'bize e-posta göndermeyin', 'bana eposta göndermeyin', 'bize eposta göndermeyin', 'unsubscribe', 'beni çıkarın', 'bizi çıkarın', 'adresimi silin',
    'remove me', 'stop emailing', 'stop sending', 'take me off', 'do not contact', "don't contact", 'opt out', 'opt-out']],
  ['ooo', ['ofis dışında', 'izinde', 'otomatik yanıt', 'out of office', 'tatilde', 'yıllık izin', 'dönüş tarihi',
    'automatic reply', 'auto-reply', 'autoreply', 'on leave', 'annual leave', 'on vacation', 'away from the office']],
  ['wrong_person', ['doğru kişi', 'ilgili kişi', 'yönlendir', 'sorumluluğumda değil', 'ilgili birim', 'arkadaşıma', 'iletiyorum', 'ilgili arkadaş', 'satın alma departman',
    'right person', 'wrong person', 'not responsible', 'please contact', 'reach out to', 'forwarding your', 'forwarded your']],
  ['not_interested', ['ilgilenmiyoruz', 'ilgilenmiyorum', 'ihtiyacımız yok', 'memnunuz', 'mevcut firmamız', 'düşünmüyoruz', 'gerek yok', 'istemiyoruz', 'uygun değil',
    'not interested', 'no thanks', 'no thank you', 'happy with our', 'no need', 'not a fit', 'not looking']],
  ['later', ['ileride', 'ilerleyen', 'ay sonra', 'önümüzdeki', 'yıl başı', 'bütçe', 'şimdilik', 'sonra dönelim', 'daha sonra', 'sözleşmemiz', 'dönem sonu',
    'next quarter', 'next year', 'next month', 'not right now', 'not now', 'get back to me', 'in a few months', 'budget', 'at the moment']],
  ['interested', ['görüşme', 'görüşelim', 'toplantı', 'demo', 'arayın', 'müsait', 'randevu', 'telefon', 'ilgileniyoruz', 'ilgileniyorum', 'ilgimizi çekti', 'uygun bir zaman', 'konuşalım',
    'interested', 'a call', 'call me', 'meeting', 'available', "let's talk", 'let us talk', 'schedule', 'happy to chat']],
  ['info', ['fiyat', 'teklif', 'bilgi', 'detay', 'sunum', 'katalog', 'koşul', 'nasıl çalışıyor',
    'pricing', 'price', 'quote', 'more information', 'details', 'brochure', 'presentation', 'how does it work']]
];
const REPLY_META = {
  interested:     { label: 'İlgili — görüşme istiyor', priority: 'Sıcak', badge: 'badge-clean',    action: '24 saat içinde ara veya toplantı öner' },
  info:           { label: 'Bilgi / teklif istiyor',   priority: 'Sıcak', badge: 'badge-clean',    action: 'Fiyat ve kapsam bilgisini aynı gün içinde gönder' },
  later:          { label: 'Daha sonra',               priority: 'Ilık',  badge: 'badge-sent',     action: 'Belirttiği döneme takip hatırlatması kur' },
  wrong_person:   { label: 'Yanlış kişi / yönlendirme', priority: 'Ilık', badge: 'badge-opened',   action: 'Yönlendirilen kişiyi bul ve oraya yaz' },
  not_interested: { label: 'İlgilenmiyor',             priority: 'Soğuk', badge: 'badge-conflict', action: 'Kapat; en erken 6 ay sonra yeniden değerlendir' },
  unsubscribe:    { label: 'Listeden çıkmak istiyor',  priority: 'Kapat', badge: 'badge-conflict', action: 'Bir daha yazma (kara listeye alındı)' },
  ooo:            { label: 'Otomatik yanıt (ofis dışı)', priority: '-',   badge: 'badge-pending',  action: 'Yanıt sayılmadı; dönüş tarihinden sonra yeniden dene' },
  unknown:        { label: 'Belirsiz — insan incelemesi', priority: 'İncele', badge: 'badge-pending', action: 'Temsilci yanıtı okuyup elle sınıflandırsın' }
};

function classifyReply(text) {
  const t = fold(text);
  for (const [category, phrases] of REPLY_RULES) {
    const matched = phrases.filter(p => t.includes(fold(p)));
    if (matched.length) return { category, matched };
  }
  return { category: 'unknown', matched: [] };
}

// "Ad Soyad, e-posta, bölge ya da sektör" satırlarını temsilci listesine çevirir (profiles.js → parseReps ile aynı).
function repsFromText(text) {
  return String(text || '').split('\n').map(s => s.trim()).filter(Boolean).map(line => {
    const [name, email, ...rest] = line.split(',').map(s => (s || '').trim());
    return { name, email: email || '', region: rest.filter(Boolean).join(', ') };
  }).filter(r => r.name);
}

// Bölgeye göre temsilci; bilinmiyorsa en az yanıt yüklü temsilci.
const ANADOLU_AREAS = ['kadikoy', 'atasehir', 'tuzla', 'pendik', 'maltepe', 'kartal', 'umraniye', 'uskudar', 'sancaktepe', 'sultanbeyli', 'cekmekoy', 'beykoz', 'gebze'];
const AVRUPA_AREAS = ['merter', 'gungoren', 'sisli', 'sariyer', 'fatih', 'basaksehir', 'bagcilar', 'beylikduzu', 'esenyurt', 'bakirkoy', 'besiktas', 'kagithane', 'zeytinburnu', 'ikitelli', 'maslak', 'levent', 'avcilar'];
// Temsilciyi ve ekranda gösterilecek tek satırlık gerekçeyi döner. opts: { rule: region|sector|balanced, fallbackName }.
function assignRepFor(lead, reps, allLeads, opts) {
  if (!reps.length) {
    const me = (opts && opts.fallbackName) || 'Gönderen';
    return { name: me, reason: 'Temsilci tanımlı değil → gönderen kişiye atandı' };
  }
  const load = name => allLeads.filter(l => l.assigned_rep === name && l.id !== lead.id).length;
  const leastLoaded = () => [...reps].sort((a, b) => load(a.name) - load(b.name))[0];
  const rule = opts && opts.rule;
  if (rule === 'balanced') {
    const pick = leastLoaded();
    return { name: pick.name, reason: `Eşit dağıtım → en az yüklü temsilci (${load(pick.name)} atanmış yanıt)` };
  }
  if (rule === 'sector') {
    // Temsilcinin sektörlerinden biri (eş anlamlılarıyla) lead'in sektöründe geçiyorsa o temsilci.
    const sector = fold(lead.sector);
    const bySector = sector && reps.find(r => fold(r.region).split(/\s*[,/;]\s*/).filter(t => t.length >= 3)
      .some(t => (SECTOR_SYN[t] || [t]).some(w => sector.includes(w))));
    if (bySector) return { name: bySector.name, reason: `Sektör "${bySector.region}" lead'in sektörüyle (${lead.sector}) eşleşti` };
    const pick = leastLoaded();
    return { name: pick.name, reason: `Sektör eşleşmedi (${lead.sector || 'sektör bilgisi yok'}) → en az yüklü temsilci (${load(pick.name)} atanmış yanıt)` };
  }
  const hay = fold(`${lead.address || ''} ${lead.city || ''}`);
  // Temsilcinin bölgesi (ör. "Ankara", "Ege") lead'in şehri/adresinde geçiyorsa o temsilci.
  const byCity = reps.find(r => r.region && fold(r.region).split(/[\s,/]+/).some(w => w.length >= 3 && hay.includes(w)));
  if (byCity) return { name: byCity.name, reason: `Bölge "${byCity.region}" lead'in konumuyla (${lead.city || lead.address}) eşleşti` };
  const regionKey = ANADOLU_AREAS.some(a => hay.includes(a)) ? 'anadolu' : AVRUPA_AREAS.some(a => hay.includes(a)) ? 'avrupa' : null;
  const byRegion = regionKey && reps.find(r => fold(r.region).includes(regionKey));
  if (byRegion) {
    return { name: byRegion.name, reason: `${regionKey === 'anadolu' ? 'Anadolu' : 'Avrupa'} yakası (adres: ${lead.address}) → bölge temsilcisi` };
  }
  const pick = leastLoaded();
  return { name: pick.name, reason: `Bölge bilgisi yok → en az yüklü temsilci (${load(pick.name)} atanmış yanıt)` };
}

const EMAIL_STRICT = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

// Bir yanıtı lead kaydına işler (durum, sınıf, temsilci ataması, hatırlatma, yönlendirilen kişi). Yan etkileri
// (geçmiş kaydı, takip iptali, CRM, ret listesi) çağıran taraf yürütür. reply: { text, at, source, ai, messageId, channel };
// ctx: { reps, allLeads, rule, fallbackName }. Otomatik (ofis dışı) yanıt gerçek yanıt sayılmaz.
function applyReply(lead, reply, ctx) {
  const text = reply.text;
  let ai = reply.ai || null;
  const found = classifyReply(text);
  // Kural "listeden çık" dediği hâlde AI başka bir sınıf verdiyse AI'nın gerekçesi ve taslağı kullanılmaz.
  if (ai && found.category === 'unsubscribe' && ai.category !== 'unsubscribe') ai = null;
  const category = found.category === 'unsubscribe' ? 'unsubscribe' : (ai && REPLY_META[ai.category] ? ai.category : found.category);
  const meta = REPLY_META[category];
  const at = reply.at;
  if (category === 'ooo') {
    lead.auto_reply = { text, received_at: at, source: reply.source, message_id: reply.messageId };
    return { category, counted: false, meta };
  }
  lead.status = 'replied';
  lead.interaction_at = at;
  const assignment = assignRepFor(lead, ctx.reps || [], ctx.allLeads || [], { rule: ctx.rule, fallbackName: ctx.fallbackName });
  lead.assigned_rep = assignment.name;
  lead.assign_reason = assignment.reason;
  lead.do_not_contact = category === 'unsubscribe';
  lead.reply = {
    text, received_at: at, category, matched: found.matched, source: reply.source, priority: meta.priority, action: meta.action,
    summary: text.length > 110 ? text.slice(0, 107) + '…' : text,
    engine: ai ? 'ai' : 'rules', reason: ai ? ai.reason : '', ai_draft: ai ? ai.draft_paragraphs : null, message_id: reply.messageId
  };
  if (reply.channel) lead.reply.channel = reply.channel;
  // Hatırlatma: Claude yanıttaki tarihi çıkardıysa o, yoksa "daha sonra" için 90 gün sonrası (düzenlenebilir).
  if (ai && ai.follow_up_on) lead.reply.remind_at = ai.follow_up_on;
  else if (category === 'later') { lead.reply.remind_at = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10); lead.reply.remind_default = true; }
  // Yönlendirilen kişi: Claude'dan; yoksa "yanlış kişi" yanıtındaki başka bir e-posta adresi.
  if (ai && ai.referral) lead.reply.referral = ai.referral;
  else if (category === 'wrong_person') {
    const other = (text.match(/[^\s@<>,;:()]+@[^\s@<>,;:()]+\.[a-z]{2,}/gi) || []).map(e => e.toLowerCase().replace(/[.]+$/, '')).find(e => e !== (lead.email || '').toLowerCase());
    if (other && EMAIL_STRICT.test(other)) lead.reply.referral = { name: '', title: '', email: other };
  }
  return { category, counted: true, meta, hot: category === 'interested' || category === 'info' };
}

// ── Gönderim havuzu ──
// Metriklerin sayıldığı havuz: Gmail'den gerçek gönderim varsa yalnızca gerçek gönderimler ve gerçek yanıtlar sayılır
// (simülasyon karışmaz); yoksa simülasyon sayılır ve `mode` bunu söyler. Dashboard metrikleri, huni, kırılım ve
// yanıtlardan öğrenme aynı havuzu kullanır: sayma kuralını yalnızca burada değiştir.
function sendPool(leads) {
  const isSent = l => ['sent', 'opened', 'replied', 'bounced'].includes(l.status);
  const real = leads.filter(l => isSent(l) && l.send_mode);
  const mode = real.length ? 'real' : leads.some(isSent) ? 'sim' : 'none';
  const pool = mode === 'real' ? real : leads.filter(isSent);
  const isReply = l => l.status === 'replied' && (mode !== 'real' || Boolean(l.reply && l.reply.source !== 'simulation'));
  const isPositive = l => isReply(l) && Boolean(l.reply && ['interested', 'info'].includes(l.reply.category));
  const isNegative = l => isReply(l) && Boolean(l.reply && ['not_interested', 'unsubscribe'].includes(l.reply.category));
  return { mode, real, pool, isReply, isPositive, isNegative };
}

// Gönderim metrikleri. Gmail'den gerçek gönderim varsa yalnızca gerçek gönderimler ve gerçek yanıtlar sayılır
// (simülasyon karışmaz); açılma ölçülmez (takip pikseli yok). Gerçek gönderim yoksa simülasyon değerleri döner.
const pct = (a, b) => (b > 0 ? Math.round(a / b * 1000) / 10 : null);
function sendMetrics(leads) {
  const { mode, real, pool, isReply, isPositive } = sendPool(leads);
  const bounced = pool.filter(l => l.status === 'bounced').length;
  const replies = pool.filter(isReply);
  const positive = replies.filter(isPositive).length;
  const delivered = pool.length - bounced;
  return {
    mode, test: real.some(l => l.send_mode === 'gmail_test'), sent: pool.length, bounced, delivered,
    replied: replies.length, positive,
    deliveryRate: pct(delivered, pool.length), replyRate: pct(replies.length, delivered), positiveRate: pct(positive, delivered),
    openRate: mode === 'sim' ? pct(pool.filter(l => ['opened', 'replied'].includes(l.status)).length, delivered) : null
  };
}

// Kampanya hunisi: her aşamanın oranı bir önceki aşamaya göredir. Gönderimden sonraki aşamalar sendMetrics ile
// aynı havuzdan sayılır. Devir aşaması yalnızca devredilmiş lead varsa eklenir (simülasyonda devir olmaz).
function funnel(leads) {
  const m = sendMetrics(leads);
  const { pool, isPositive } = sendPool(leads);
  const handoffs = pool.filter(l => isPositive(l) && l.handoff).length;
  const list = [
    ['leads', 'Lead', leads.length],
    ['mail', 'Mail hazır', leads.filter(l => l.ai_email_content).length],
    ['approved', 'Onaylandı', leads.filter(l => l.human_approved).length],
    ['sent', 'Gönderildi', m.sent],
    ['delivered', 'Ulaştı', m.delivered],
    ['replied', 'Yanıt', m.replied],
    ['positive', 'Olumlu yanıt', m.positive],
    ...(handoffs ? [['handoff', 'Devredildi', handoffs]] : [])
  ];
  return { mode: m.mode, stages: list.map(([key, label, count], i) => ({ key, label, count, rate: i ? pct(count, list[i - 1][2]) : null })) };
}

// ── Yanıtlardan öğrenme ──
// Gönderim sonuçlarını firma düzeyinde gruplar (sektör, unvan, çalışan sayısı aralığı, kanca) ve her grubun ICP'de olup
// olmadığını işaretler. Çıktıda kişi adı, e-posta, firma adı ya da yanıt metni yoktur: bu tablo modele gidebilir.
const LEARN_MIN_SAMPLE = 5;
const SIZE_BANDS = [[1, 50, '1–50 çalışan'], [51, 200, '51–200 çalışan'], [201, 500, '201–500 çalışan'], [501, Infinity, '500+ çalışan']];
const HOOK_NAMES = { new_role: 'Yeni göreve başlama', growth: 'Çalışan artışı', locations: 'Çok lokasyonlu yapı', ecommerce: 'E-ticaret faaliyeti', custom: 'Kullanıcının notu' };
const listOf = text => String(text || '').split(/[,;\n]/).map(x => x.trim()).filter(Boolean);
const matches = (a, b) => { const x = fold(a), y = fold(b); return Boolean(x && y && (x.includes(y) || y.includes(x))); };
const inList = (list, value) => list.some(x => matches(x, value));
// Etiket dış veriden gelir (Apollo, CSV): kısaltılır ve satır sonları atılır.
const cleanLabel = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);

function replyOutcomes(leads, icp) {
  const { mode, pool, isReply, isPositive, isNegative } = sendPool(leads || []);
  const p = icp || {};
  const sectors = listOf(p.sector), excluded = listOf(p.excluded_sectors), titles = listOf(p.target_titles);
  const min = Number(p.employee_min) || null, max = Number(p.employee_max) || null;
  const dims = {
    sector: l => { const label = cleanLabel(l.sector); return label && { label, in_icp: sectors.length ? inList(sectors, label) : null, excluded: inList(excluded, label) }; },
    title: l => { const label = cleanLabel(l.title); return label && { label, in_icp: titles.length ? inList(titles, label) : null }; },
    size: l => {
      const n = Number(l.employee_count);
      const band = n > 0 && SIZE_BANDS.find(b => n >= b[0] && n <= b[1]);
      return band && { label: band[2], in_icp: min || max ? band[1] >= (min || 1) && band[0] <= (max || Infinity) : null };
    },
    hook: l => ({ label: l.hook ? HOOK_NAMES[l.hook.type] || 'Diğer kanca' : 'Kanca yok', in_icp: null })
  };
  const total = { delivered: 0, replied: 0, positive: 0, negative: 0 };
  const groups = new Map();
  for (const l of pool) {
    if (l.status === 'bounced') continue;
    const add = g => { g.delivered++; if (isReply(l)) g.replied++; if (isPositive(l)) g.positive++; if (isNegative(l)) g.negative++; };
    add(total);
    for (const dim of Object.keys(dims)) {
      const found = dims[dim](l);
      if (!found) continue;
      const id = `${dim}:${fold(found.label)}`;
      if (!groups.has(id)) groups.set(id, { dim, label: found.label, in_icp: found.in_icp, excluded: Boolean(found.excluded), delivered: 0, replied: 0, positive: 0, negative: 0 });
      add(groups.get(id));
    }
  }
  const order = ['sector', 'title', 'size', 'hook'];
  const KEY_PREFIX = { sector: 's', title: 't', size: 'b', hook: 'h' };
  const count = {};
  const rows = [...groups.values()].sort((a, b) => order.indexOf(a.dim) - order.indexOf(b.dim) || b.delivered - a.delivered || a.label.localeCompare(b.label, 'tr'))
    .map(g => ({ key: `${KEY_PREFIX[g.dim]}${(count[g.dim] = (count[g.dim] || 0) + 1)}`, ...g, small: g.delivered < LEARN_MIN_SAMPLE }));
  return { mode, min_sample: LEARN_MIN_SAMPLE, total, groups: rows };
}

// Bir önerinin tabloya dayanıp dayanmadığını denetler; kural tabanlı öneri de modelin önerisi de buradan geçer.
// Ekleme: ICP'de olmayan, hariç tutulmamış, örneği yeterli ve en az bir olumlu yanıt almış grup.
// Çıkarma: ICP'de olan, örneği yeterli ve hiç olumlu yanıt almamış grup.
const LEARN_FIELDS = { sector: 'sector', title: 'target_titles' };
function checkIcpSuggestion(table, action, key) {
  const g = (table.groups || []).find(x => x.key === key);
  if (!g || !LEARN_FIELDS[g.dim] || g.small) return null;
  if (action === 'add' && (g.in_icp !== false || g.excluded || g.positive < 1)) return null;
  if (action === 'drop' && (g.in_icp !== true || g.positive > 0)) return null;
  if (action !== 'add' && action !== 'drop') return null;
  return { id: `${action}:${g.dim}:${fold(g.label)}`, action, field: LEARN_FIELDS[g.dim], dim: g.dim, value: g.label, group: g.key,
    evidence: { delivered: g.delivered, replied: g.replied, positive: g.positive, negative: g.negative } };
}

// Kural tabanlı öneri: ekleme için grubun olumlu yanıt oranı genel ortalamanın altında olmamalı; çıkarma için ya bir
// olumsuz yanıt ya da eşiğin iki katı kadar yanıtsız gönderim gerekir.
function icpSuggestions(table) {
  const t = table.total || {};
  if (!t.delivered) return [];
  const overall = t.positive / t.delivered;
  const out = [];
  for (const g of table.groups) {
    const add = checkIcpSuggestion(table, 'add', g.key);
    if (add && g.positive / g.delivered >= overall) out.push(add);
    const drop = checkIcpSuggestion(table, 'drop', g.key);
    if (drop && (g.negative >= 1 || g.delivered >= 2 * LEARN_MIN_SAMPLE)) out.push(drop);
  }
  return out;
}

// Seçilen önerileri ICP'nin bir kopyasına işler (verilen nesne değişmez). Kaydetmek çağıranın işidir.
function applyIcpSuggestions(icp, suggestions) {
  const out = { ...(icp || {}) };
  for (const s of suggestions || []) {
    if (!['sector', 'target_titles'].includes(s.field)) continue;
    const list = listOf(out[s.field]);
    if (s.action === 'add' && !inList(list, s.value)) list.push(s.value);
    const kept = s.action === 'drop' ? list.filter(x => !matches(x, s.value)) : list;
    out[s.field] = kept.join(', ');
  }
  return out;
}

// ── Haftalık özet ──
// Çeyrek hedefine göre gidişat, son 7 günün ve çeyreğin sayıları, CRM özeti (sunucu verir) ve kural tabanlı öneriler.
// Sayıların hepsi burada hesaplanır; Dashboard kartı ve haftalık özet maili aynı işlevi kullanır.
const DIGEST_STALE_DAYS = 14;
function quarterOf(now) {
  const d = new Date(now || Date.now()), n = Math.floor(d.getUTCMonth() / 3);
  const start = new Date(Date.UTC(d.getUTCFullYear(), n * 3, 1)), end = new Date(Date.UTC(d.getUTCFullYear(), n * 3 + 3, 1));
  return { year: d.getUTCFullYear(), n: n + 1, start: start.toISOString(), end: end.toISOString(), elapsed: Math.min(1, Math.max(0, (d - start) / (end - start))) };
}
// Lead kaydındaki tarihler iki biçimde durur: Gmail'den gelenler ISO, tarayıcının yazdıkları yerel biçimde
// ("19.12.2026 18:28:13" ya da "19/12/2026, 18:28:13"; ikisi de gün-ay-yıl, Türkiye saati). İkisini de okur.
function parseWhen(v) {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  const n = m ? Date.UTC(+m[3], +m[2] - 1, +m[1], (+m[4] || 0) - 3, +m[5] || 0, +m[6] || 0) : Date.parse(s);
  return Number.isFinite(n) ? n : null;
}
// Hedef durumunun kısa etiketi: asistan tablosunda ve asistana giden veride kullanılır (Dashboard kartının uzun cümleleri app.js'tedir).
const GOAL_STATUS_TEXT = { reached: 'Hedefe ulaşıldı', on_track: 'Hedef tutuyor', behind: 'Hedefin gerisinde', early: 'Tahmin için erken', unknown: 'Sayılamıyor' };
// Özetteki "gönderim" leadin ilk mailidir (`sent_at`); takip mailleri lead kaydında durmadığı için sayılmaz.
function weeklyDigest({ leads, company, icp, crm, now } = {}) {
  const all = leads || [], co = company || {};
  const at = new Date(now || Date.now()).getTime();
  const q = quarterOf(at);
  const { mode, pool, isReply, isPositive } = sendPool(all);
  const since = (list, when, from) => list.filter(l => { const n = parseWhen(when(l)); return n !== null && n >= from && n <= at; }).length;
  const sentAt = l => l.sent_at, replyAt = l => (l.reply && l.reply.received_at) || '';
  const replied = pool.filter(isReply), positive = pool.filter(isPositive);
  const counts = from => ({ sent: since(pool, sentAt, from), replied: since(replied, replyAt, from), positive: since(positive, replyAt, from) });
  const week = counts(at - 7 * 86400000);
  const quarter = { year: q.year, n: q.n, elapsed_pct: Math.round(q.elapsed * 100), ...counts(Date.parse(q.start)) };
  const waiting = all.filter(l => l.ai_email_content && !l.human_approved && !['sent', 'opened', 'replied', 'bounced'].includes(l.status)).length;
  const handoffs = pool.filter(l => l.handoff).length;
  const crmOk = Boolean(crm && crm.status === 'ok');

  const target = Math.floor(Number(co.goal_target)) || 0;
  let goal = null;
  if (target > 0) {
    const metric = co.goal_metric === 'meeting' ? 'meeting' : 'positive';
    const actual = metric === 'positive' ? quarter.positive : crmOk && crm.meetings_quarter != null ? crm.meetings_quarter : null;
    const projected = actual !== null && q.elapsed >= 0.1 ? Math.round(actual / q.elapsed) : null;
    const status = actual === null ? 'unknown' : actual >= target ? 'reached' : projected === null ? 'early' : projected >= target ? 'on_track' : 'behind';
    goal = { metric, target, actual, pct: actual === null ? null : Math.round((actual / target) * 100), projected, status };
  }

  const recs = [];
  if (goal && goal.status === 'behind') recs.push({ code: 'behind', text: `Bu hızla çeyrek sonunda yaklaşık ${goal.projected} olur, hedef ${goal.target}. Yeni bir kampanya ya da daha geniş bir ICP düşünün.` });
  if (goal && goal.status === 'reached') recs.push({ code: 'reached', text: 'Çeyrek hedefine ulaşıldı.' });
  if (waiting) recs.push({ code: 'waiting', text: `${waiting} mail onay bekliyor.` });
  if (pool.length && !week.sent) recs.push({ code: 'no_sends', text: 'Son 7 günde yeni kişiye ilk mail gönderilmedi (takip mailleri bu sayıya girmez).' });
  if (crmOk && crm.stale.count) recs.push({ code: 'stale', text: `${crm.stale.count} açık fırsat ${crm.stale.days} gündür hareketsiz.` });
  const learn = icpSuggestions(replyOutcomes(all, icp || {})).length;
  if (learn) recs.push({ code: 'icp', text: `Yanıtlardan ICP için ${learn} öneri çıkıyor (ICP sayfası, "Yanıtlardan öğren").` });
  return { mode, at: new Date(at).toISOString(), quarter, week, waiting, handoffs, goal, crm: crm || null, recs };
}

// ── Arama listesi ──
// Mail dizisi bitmiş ve yanıt vermemiş kişiler telefonla aranır. Liste yalnızca öneridir: aramayı temsilci yapar,
// sonucu kendisi işaretler. Arama sonucu lead'in durumunu ve mail metriklerini DEĞİŞTİRMEZ (yanıt oranı maillerin
// yanıt oranıdır); `lead.calls` dizisine eklenir ve firma geçmişine `call_logged` olayı olarak yazılır.
// `final`: bu sonuçtan sonra kişi listeden düşer. Ulaşılamayan ve "tekrar ara" denen kişi listede kalır.
const CALL_OUTCOMES = {
  meeting: { label: 'Toplantı alındı', final: true, badge: 'badge-clean' },
  interested: { label: 'Görüşüldü, ilgileniyor', final: true, badge: 'badge-replied' },
  not_interested: { label: 'Görüşüldü, ilgilenmiyor', final: true, badge: 'badge-conflict' },
  no_answer: { label: 'Ulaşılamadı', final: false, badge: 'badge-pending' },
  callback: { label: 'Tekrar aranacak', final: false, badge: 'badge-pending' }
};
// Son takipten sonra aramadan önce beklenen gün: alıcıya yanıtlaması için süre bırakılır.
const CALL_WAIT_DAYS = 2;
const DAY_MS = 86400000;
// Bu gerekçelerle duran dizide kişi aranmaz: yanıt, bounce, ret ya da devir lead kaydına henüz işlenmemiş olabilir.
const CALL_BLOCKING_REASONS = ['reply', 'bounce', 'opt_out', 'handoff', 'kişi ayrıldı'];

// Kişinin mail dizisi bitti mi? `rows`: sunucudaki zamanlanmış takip satırları (o konuşmanın); yoksa boş dizi.
// basis: 'sequence' (sunucu kayıtlarından), 'elapsed' (kayıt yok, geçen süreden), 'sim' (simülasyon: takip hiç gitmez).
function sequenceDone(lead, rows, now) {
  const at = now || Date.now();
  if (!lead.send_mode) return { done: true, basis: 'sim' };
  const latest = {};
  (rows || []).forEach(r => { latest[r.step] = r; }); // yeniden gönderimde son satır geçerlidir
  const list = Object.values(latest);
  if (list.length) {
    if (list.some(r => r.status === 'scheduled')) return { done: false, basis: 'sequence' };
    if (list.some(r => r.status !== 'sent' && CALL_BLOCKING_REASONS.includes(r.reason))) return { done: false, basis: 'sequence' };
    const last = Math.max(0, ...list.filter(r => r.status === 'sent').map(r => parseWhen(r.sent_at) || 0), parseWhen(lead.sent_at) || 0);
    return { done: at >= last + CALL_WAIT_DAYS * DAY_MS, basis: 'sequence', stopped: list.some(r => r.status !== 'sent') };
  }
  const first = parseWhen(lead.sent_at);
  if (first === null) return { done: false, basis: 'elapsed' };
  const days = lead.followups_enabled === false ? [] : (lead.followups || []).map(f => Number(f.day) || 0);
  return { done: at >= first + (Math.max(0, ...days) + CALL_WAIT_DAYS) * DAY_MS, basis: 'elapsed' };
}

// ctx: { sequences: { <gmail_thread_id>: [satır] }, isSuppressed: e-posta → bool, now }.
// Gönderim havuzu kuralı burada da geçerlidir: gerçek gönderim varsa simülasyon leadleri listeye girmez.
function callList(leads, ctx) {
  const c = ctx || {};
  const at = c.now || Date.now();
  // "Bugün" Türkiye saatine göredir (parseWhen ile aynı sabit +3): geri arama tarihi yerel takvim günüdür.
  const today = new Date(at + 3 * 3600000).toISOString().slice(0, 10);
  const { mode, pool } = sendPool(leads || []);
  const todo = [], done = [];
  for (const l of pool) {
    if (!['sent', 'opened'].includes(l.status) || l.do_not_contact || l.contact_left || l.handoff) continue;
    if (c.isSuppressed && l.email && c.isSuppressed(l.email)) continue;
    const calls = Array.isArray(l.calls) ? l.calls : [];
    const last = calls[calls.length - 1] || null;
    if (last && CALL_OUTCOMES[last.outcome] && CALL_OUTCOMES[last.outcome].final) { done.push({ lead: l, last, calls: calls.length }); continue; }
    const seq = sequenceDone(l, (c.sequences || {})[l.gmail_thread_id], at);
    if (!seq.done) continue;
    const due = Boolean(last && last.outcome === 'callback' && last.callback_at && last.callback_at <= today);
    const later = Boolean(last && last.outcome === 'callback' && last.callback_at && last.callback_at > today);
    todo.push({ lead: l, last, calls: calls.length, basis: seq.basis, stopped: Boolean(seq.stopped), due, later });
  }
  // Günü gelen geri aramalar en üstte; sonra hiç aranmamışlar, ulaşılamayanlar, ileri tarihli geri aramalar.
  const rank = x => x.due ? 0 : !x.last ? 1 : x.later ? 3 : 2;
  todo.sort((a, b) => rank(a) - rank(b) || String(a.last && a.last.callback_at || '').localeCompare(String(b.last && b.last.callback_at || '')));
  return { mode, todo, done };
}

// Arama sonucunu lead kaydına ekler (kaydı değiştirir) ve geçmiş olayı için metinleri döndürür. Geçersiz sonuçta null.
// Takvimde var olan bir gün mü (31.02 gibi tarihleri JS bir sonraki aya kaydırır, onları reddeder).
function validDay(v) {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

// in: { outcome, note, callback_at (YYYY-AA-GG; yalnızca 'callback'), at (ISO) }.
function applyCall(lead, input) {
  const i = input || {};
  const meta = CALL_OUTCOMES[i.outcome];
  if (!meta) return null;
  const cb = i.outcome === 'callback' && validDay(i.callback_at) ? i.callback_at : null;
  const entry = { at: i.at || new Date().toISOString(), outcome: i.outcome, note: String(i.note || '').trim().slice(0, 500) };
  if (cb) entry.callback_at = cb;
  lead.calls = [...(Array.isArray(lead.calls) ? lead.calls : []), entry];
  return { entry, label: meta.label, final: meta.final,
    note: [entry.note, cb ? `tekrar aranacak: ${cb.split('-').reverse().join('.')}` : ''].filter(Boolean).join(' · ') };
}

// CSV hücresi: = + - @ (ve sekme, satır başı) ile başlayan değeri Excel formül sayar; başına ' konarak metin yapılır.
function csvCell(v) {
  const t = String(v ?? '');
  return `"${(/^[=+\-@\t\r]/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"`;
}

return { csvCell, fold, SECTOR_SYN, REPLY_RULES, REPLY_META, classifyReply, repsFromText, ANADOLU_AREAS, AVRUPA_AREAS, assignRepFor, applyReply,
  sendPool, sendMetrics, funnel, LEARN_MIN_SAMPLE, replyOutcomes, checkIcpSuggestion, icpSuggestions, applyIcpSuggestions,
  DIGEST_STALE_DAYS, GOAL_STATUS_TEXT, quarterOf, parseWhen, weeklyDigest, CALL_OUTCOMES, CALL_WAIT_DAYS, sequenceDone, callList, applyCall, validDay };
});
