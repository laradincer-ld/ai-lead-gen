// ═══════════════════════════════════════════════════════════════════
// Şirket profili
// ═══════════════════════════════════════════════════════════════════
// Her kurulum tek bir şirket içindir. Şirket bilgileri "Şirket Profili" ekranından girilir,
// app_state'te "company" anahtarıyla saklanır ve aşağıdaki buildProfile() ile uygulamanın
// kullandığı profil nesnesine çevrilir. Sunucu da mail üretirken aynı kaydı okur.

// Ret (listeden çıkma) metni. Şirket Profili'nde özel bir metin yoksa kendiliğinden seçilir: sunucu maile tek tıkla
// çıkış bağlantısı ekleyebiliyorsa bağlantıyı, ekleyemiyorsa yanıtlayarak çıkmayı anlatır (sunucudaki optout.js ile aynı).
// "Listeden çıkar" ifadesi yanıt sınıflandırıcısında listeden çıkma talebi olarak yakalanır.
const DEFAULT_OPTOUT_TEXT = 'Bundan sonra e-posta almak istemiyorsanız bu e-postayı "Listeden çıkar" yazarak yanıtlamanız yeterli; adresinizi listemizden hemen çıkarırız.';
const LINK_OPTOUT_TEXT = 'Bundan sonra e-posta almak istemiyorsanız aşağıdaki bağlantıdan tek tıkla listeden çıkabilirsiniz.';
const DEFAULT_UNSUBSCRIBE_LABEL = 'Listeden çık';
// Mail dili (Şirket Profili → "Mail dili", company.language: 'tr' varsayılan | 'en'): şablon mail ve takipler, hitap,
// alt bilgi ve ret metni, cevap ve tanıştırma taslağı, simülasyon yanıtı ve örnek leadler bu dilde üretilir. 'en' ise
// metinler sözlükten (i18n-en.js) İngilizceye çevrilir (CL); arayüz dilinden bağımsızdır. Sunucu aynı sözlüğü kullanır
// (optout.js), Claude'a giden istem de çıktıyı bu dilde ister (llm.js).
const contentLang = (co) => ((co || activeProfile().company).language === 'en' ? 'en' : 'tr');
const CL = (text, co) => (contentLang(co) === 'en' && typeof I18N !== 'undefined' ? I18N.content(text, 'en') : text);
const lowerFor = (text, co) => String(text || '').toLocaleLowerCase(contentLang(co) === 'en' ? 'en-GB' : 'tr-TR');

// Hazır metinler hangi dilde ve hangi büyük-küçük harfle kayıtlı olursa olsun "otomatik" sayılır (optout.js ile aynı kural).
const foldStock = (s) => String(s || '').toLowerCase().replace(/\u0307/g, '').replace(/ı/g, 'i').replace(/\s+/g, ' ').trim();
const stockIn = (list) => (s) => list.some(t => foldStock(t) === foldStock(s) || (typeof I18N !== 'undefined' && foldStock(I18N.content(t, 'en')) === foldStock(s)));
const isStockOptoutText = (s) => stockIn([DEFAULT_OPTOUT_TEXT, LINK_OPTOUT_TEXT])(s);
// Etikette yalnızca Türkçe hazır metin her dilde otomatik sayılır; Türkçe kurulumda bilerek yazılmış "Unsubscribe" korunur.
const isStockUnsubscribeLabel = (s, lang) => foldStock(s) === foldStock(DEFAULT_UNSUBSCRIBE_LABEL) || (lang === 'en' && stockIn([DEFAULT_UNSUBSCRIBE_LABEL])(s));
const unsubscribeLabel = () => {
  const custom = String(activeProfile().company.unsubscribe_label || '').trim().slice(0, 60);
  return custom && !isStockUnsubscribeLabel(custom, activeProfile().company.language) ? custom : CL(DEFAULT_UNSUBSCRIBE_LABEL);
};
function optoutText() {
  const custom = String(activeProfile().company.optout_text || '').trim();
  if (custom && !isStockOptoutText(custom)) return custom;
  return CL(typeof app !== 'undefined' && app._me && app._me.unsubscribe_link ? LINK_OPTOUT_TEXT : DEFAULT_OPTOUT_TEXT);
}

const COMPANY_DEFAULTS = {
  name: '', website: '', logo: '', accent: '#1a73e8',
  offering: '', description: '', value_props: '', proof_points: '',
  cta: '15 dakikalık kısa bir görüşme', tone: 'resmi',
  sender_name: '', sender_title: '', sending_domain: '',
  reps: '',
  // Yanıtların temsilcilere dağıtım kuralı: 'region' (bölge), 'sector' (sektör) ya da 'balanced' (eşit dağıtım).
  rep_rule: 'region',
  // Yanıt gelmezse takip maillerinin gideceği günler (ilk mailden sonra); en fazla iki. Boşsa takip gönderilmez.
  followup_days: '3, 7',
  // Yeni yanıt geldiğinde özet mailin gideceği adres(ler); boşsa bildirim gönderilmez.
  notify_email: '',
  // Çeyrek hedefi ve haftalık özet (Dashboard kartı, pazartesi maili). Hedef boşsa gidişat hesaplanmaz.
  // goal_metric: 'positive' (olumlu yanıt) ya da 'meeting' (CRM'de toplantı aşamasına gelen fırsat; meeting_stage o aşamanın adıdır).
  goal_target: '', goal_metric: 'positive', meeting_stage: '', weekly_digest: 'off',
  // Her mailin altına eklenen gönderen kimliği ve ret yolu (bkz. app.js → emailFooter).
  legal_name: '', registry_no: '', address: '', phone: '',
  optout_text: '', // boş: metin kendiliğinden seçilir (bkz. optoutText)
  // Mail dili: 'tr' ya da 'en' (bkz. CL).
  language: 'tr',
  // Maildeki çıkış bağlantısının görünen metni (bağlantı bu kelimeye gömülür); boşsa "Listeden çık".
  unsubscribe_label: ''
};

// "Ad Soyad, e-posta, bölge ya da sektör" satırlarını temsilci listesine çevirir. Üçüncü alan virgülle birden çok
// değer içerebilir ("Ayşe Demir, ayse@acme.com, Tekstil, Perakende").
function parseReps(text) {
  return String(text || '').split('\n').map(s => s.trim()).filter(Boolean).map(line => {
    const [name, email, ...rest] = line.split(',').map(s => (s || '').trim());
    return { name, email: email || '', region: rest.filter(Boolean).join(', ') };
  }).filter(r => r.name);
}

// "3, 7" → [3, 7]. En fazla iki gün, artan sırada, 1–60 arası; geçersizse null.
function parseFollowupDays(text) {
  const parts = String(text ?? '').split(/[,;\s]+/).filter(Boolean);
  const days = parts.map(Number);
  if (days.length > 2 || days.some(d => !Number.isInteger(d) || d < 1 || d > 60) || (days.length === 2 && days[1] <= days[0])) return null;
  return days;
}

// #rrggbb → koyu ve açık tonlar (menü, düğme ve vurgu renkleri için).
function shadeHex(hex, amount) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const ch = [n >> 16, (n >> 8) & 255, n & 255].map(c => Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount));
  return '#' + ch.map(c => c.toString(16).padStart(2, '0')).join('');
}

const hookPct = v => Math.round(v * 100);
const hookWhen = f => (f.months === 0 ? 'bu ay' : `yaklaşık ${f.months} ay önce`);

// Gerçek gönderim bağlı değilken açılma/yanıt simülasyonunda kullanılan yanıt havuzu (kaynak: 'simulation').
const GENERIC_REPLY_BANK = {
  interested: [n => `Merhaba, mailiniz ilgimizi çekti. Bu hafta bir görüşme ayarlayabiliriz, perşembe öğleden sonra müsaitim. İyi çalışmalar, ${n}`,
               n => `Merhaba, şu an bu konuda seçenekleri değerlendiriyoruz. Kısa bir demo için arayabilir misiniz? İyi günler, ${n}`],
  info: [n => `Merhaba, fiyat ve hizmet kapsamı hakkında detaylı bilgi ve örnek bir teklif paylaşabilir misiniz? ${n}`,
         n => `İlginiz için teşekkürler. Önce yazılı bir sunum ve fiyat bilgisi gönderirseniz iç değerlendirmeye alırız. ${n}`],
  later: [n => `Teşekkürler, şu an mevcut sözleşmemiz devam ediyor. Önümüzdeki çeyrek sonunda tekrar yazar mısınız? ${n}`,
          n => `Konu ilginç ancak bütçe planlamamız yıl başında yapılıyor, şimdilik ileri aşamaya geçemeyiz. ${n}`],
  wrong_person: [n => `Merhaba, bu konu benim sorumluluğumda değil. Satın alma departmanımızdaki ilgili arkadaşımıza yönlendirebilirsiniz. ${n}`],
  not_interested: [n => `Geri dönüşünüz için teşekkürler, mevcut çözümümüzden memnunuz ve şu an değişiklik düşünmüyoruz. ${n}`,
                   n => `Teşekkürler ancak ilgilenmiyoruz. ${n}`],
  unsubscribe: [n => `Lütfen bizi listenizden çıkarın, bir daha mail atmayın. ${n}`]
};
const GENERIC_REPLY_WEIGHTS = [['interested', 30], ['info', 15], ['later', 20], ['wrong_person', 10], ['not_interested', 20], ['unsubscribe', 5]];

function buildProfile(raw) {
  const co = { ...COMPANY_DEFAULTS, ...(raw || {}) };
  const accent = /^#[0-9a-f]{6}$/i.test(co.accent) ? co.accent : COMPANY_DEFAULTS.accent;
  const proofs = co.proof_points.split('\n').map(s => s.trim()).filter(Boolean);
  const values = co.value_props.split('\n').map(s => s.trim()).filter(Boolean);
  const reps = parseReps(co.reps);
  return {
    id: 'main', company: co, configured: Boolean(co.name.trim() && co.offering.trim() && co.sender_name.trim()),
    label: co.name || 'Şirket', appName: co.name || 'AI Lead Gen', logo: co.logo || '', internal: false,
    accent: { primary: accent, dark: shadeHex(accent, -0.2), light: shadeHex(accent, 0.9) },
    claimsNote: `Mailler yalnızca Şirket Profili'ndeki bilgilerle (ne sunduğunuz, faydalar${proofs.length ? `, ${proofs.length} kanıtlanmış bilgi` : ''}) ve Apollo'dan gelen gerçek verilerle yazılır. Profilde olmayan rakam, referans ve garanti maillere eklenmez; göndermeden önce her maili okuyun.`,
    customersNote: 'Çakışma kontrolü bu listeyle yapılır. Mevcut müşterilerinizi CSV ile yükleyin.',
    sendingDomain: co.sending_domain || (co.website ? co.website.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '') : '-'),
    senderDefault: co.sender_name,
    hero: { title: 'Bugün hangi firmalara ulaşalım?', text: "ICP'nizi tanımlayın, Apollo'dan gerçek leadleri çekin (eksik e-postalar Lusha'dan tamamlanır), kişiye özel mailleri üretin ve yanıtları doğru temsilciye yönlendirin." },
    showShipment: false, showSampleData: true, maxPerPage: 25, meeting: co.cta || CL('15 dakikalık kısa bir görüşme', co),
    labels: {
      sectorPlaceholder: 'Üretim, E-Ticaret, Yazılım...', titlesPlaceholder: 'Genel Müdür, Satın Alma Müdürü, Operasyon Müdürü...',
      carrier: 'Rakip / Mevcut Tedarikçi', carrierPlaceholder: 'Opsiyonel — girilirse maillere zahmetsiz geçiş cümlesi eklenir',
      pain: 'Müşteri Acı Noktaları — her satır bir acı noktası; leadlere sırayla dağıtılır ve mailde vurgulanır',
      painPlaceholder: 'Yüksek maliyet\nManuel süreçlerde zaman kaybı\nRaporlama eksikliği'
    },
    icpDefaults: {
      sector: '', location: 'İstanbul', shipment_min: null, shipment_max: null,
      target_titles: '', current_carrier: '', pain_points: '',
      employee_min: null, employee_max: null, excluded_sectors: ''
    },
    existingCustomers: [],
    reps,
    repRuleNote: !reps.length ? 'Temsilci tanımlı değil; yanıtlar gönderen kişiye atanır. Şirket Profili\'nden temsilci ekleyebilirsiniz.'
      : co.rep_rule === 'sector' ? 'Atama sektöre göre yapılır: temsilcinin sektörü lead\'in sektörüyle eşleşiyorsa o temsilciye, eşleşme yoksa en az yüklü temsilciye.'
      : co.rep_rule === 'balanced' ? 'Yanıtlar temsilcilere eşit dağıtılır: her yeni yanıt en az yüklü temsilciye atanır.'
      : 'Atama bölgeye göre yapılır: temsilcinin bölgesi lead\'in şehri veya adresinde geçiyorsa o temsilciye, eşleşme yoksa en az yüklü temsilciye.',
    kpi: { delivery: 95, open: 0, reply: 2.5 },
    // Fırsat hesaplayıcı varsayımları (ekranda değiştirilebilir).
    calc: { mode: 'deal', meeting: 40, win: 25, valueLabel: 'Müşteri başı yıllık ortalama gelir (₺) — varsayım', valueDefault: 100000, valueMin: 5000, valueMax: 2000000, valueStep: 5000, currency: 'TRY', manualMinutes: 15 },
    scoreWeights: { sector: 30, size: 20, title: 25, location: 15, signal: 15, email: 10 },
    defaultScenario: 'general',
    scenarioLabels: { general: 'Genel tanıtım' },
    painKeywords: [],
    replyBank: GENERIC_REPLY_BANK, replyWeights: GENERIC_REPLY_WEIGHTS,
    hookText(type, f, company, title) {
      const text = this.hookTextTr(type, f, company, title);
      return text && CL(text, co);
    },
    hookTextTr(type, f, company, title) {
      if (type === 'new_role') return `${company}'de ${title ? title + ' görevine' : 'yeni görevinize'} ${hookWhen(f)} başladığınızı gördüm; yeni bir görevde tedarikçi ve süreçleri gözden geçirmek için uygun bir dönem olabilir.`;
      if (type === 'growth') return `Son 12 ayda ${company}'nin çalışan sayısının yaklaşık %${hookPct(f.growth12)} arttığını gördüm; hızlı büyüyen ekiplerde süreçlerin de aynı hızda ölçeklenmesi gerekiyor.`;
      if (type === 'locations') return `${company}'nin yaklaşık ${f.count} lokasyonlu bir yapısı olduğunu gördüm; çok noktalı operasyonlarda süreçleri tek elden yönetmek önem kazanıyor.`;
      if (type === 'ecommerce') return `${company}'nin e-ticaret faaliyetini gördüm.`;
      return null;
    },

    // AI anahtarı yokken (veya AI hatasında) kullanılan yedek şablon. Yalnızca profil bilgilerini kullanır.
    compose(lead, { painText, carrier, variant }) {
      const v = variant || 0;
      const sector = lowerFor(trSector(lead.sector), co);
      const company = lead.company_name;
      const value = values.length ? values[v % values.length] : co.offering;
      const proof = proofs.length ? proofs[v % proofs.length] : '';
      const openers = [
        `${company}'de ${lead.title || 'yönetici'} olarak ${sector ? `${sector} sektöründeki ` : ''}süreçlerden sorumlu olduğunuzu gördüm.`,
        `${company} gibi ${sector ? `${sector} sektöründe ` : ''}büyüyen firmalarla çalışıyoruz ve sizinle de tanışmak istedim.`,
        `${lead.title ? `${lead.title} olarak ` : ''}${company}'nin günlük operasyonunu yakından bildiğinizi tahmin ediyorum.`
      ];
      const paras = [];
      if (lead.hook && lead.hook.text) paras.push(lead.hook.text); else paras.push(openers[v % openers.length]);
      if (painText) paras.push(`Birçok firmanın "${lowerFor(painText, co)}" konusunda zorlandığını görüyoruz.`);
      paras.push(`${co.name} olarak bu konuda yardımcı oluyoruz: ${co.offering.replace(/\.$/, '')}.${value && value !== co.offering ? ` ${value.replace(/\.$/, '')}.` : ''}${proof ? ` ${proof.replace(/\.$/, '')}.` : ''}`);
      if (carrier) paras.push(`Şu anda ${carrier} ile çalışıyorsanız, geçiş sürecini mevcut işleyişinizi aksatmadan birlikte planlayabiliriz.`);
      paras.push(`${company} için bunun nasıl çalışacağını anlatmak üzere ${co.cta || 'kısa bir görüşme'} ayarlayabilir miyiz? Bu hafta size uygun bir zaman var mı?`);
      const subjects = [`${company} için kısa bir öneri`, `${co.name} × ${company}`, `${company}: ${painText || 'tanışma'}`];
      const followups = [
        [`Birkaç gün önce ${company} için kısa bir not göndermiştim; gözünüzden kaçmış olabilir diye tekrar yazıyorum.${value && value !== co.offering ? ` Kısaca: ${value.replace(/\.$/, '')}.` : ''}`,
          `Uygun olursanız ${co.cta || 'kısa bir görüşme'} için bu hafta bir zaman ayarlayabilir miyiz?`],
        [`Konu şu an gündeminizde değilse anlayışla karşılarım; bir daha rahatsız etmeyeceğim.`,
          `İleride ihtiyaç olursa ya da bu konuyla ilgilenen başka bir arkadaşınız varsa yönlendirmeniz yeterli.`]
      ];
      // İçerik dili İngilizceyse her cümle sözlükten çevrilir; kanca gibi zaten çevrilmiş parçalar aynen kalır.
      const L = (t) => CL(t, co);
      return { subject: L(subjects[v % subjects.length]), paragraphs: paras.map(L), followups: followups.map((f) => f.map(L)) };
    }
  };
}

let _profileCache = null;
const activeProfile = () => (_profileCache || (_profileCache = buildProfile(store.getCompany())));
const resetProfileCache = () => { _profileCache = null; };
