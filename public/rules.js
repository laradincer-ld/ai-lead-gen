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
  ['unsubscribe', ['listeden çıkar', 'listenizden çıkar', 'abonelikten', 'bir daha yazma', 'bir daha mail', 'rahatsız etme', 'mail atmayın', 'yazmayın', 'unsubscribe', 'beni çıkarın', 'bizi çıkarın', 'adresimi silin',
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

return { fold, SECTOR_SYN, REPLY_RULES, REPLY_META, classifyReply, repsFromText, ANADOLU_AREAS, AVRUPA_AREAS, assignRepFor, applyReply };
});
