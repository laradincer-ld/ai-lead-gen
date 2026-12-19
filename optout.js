// Ret (listeden çıkma) metni ve çıkış bağlantısı: sunucu ve arka plan görevi aynı kuralı kullanır; tarayıcıdaki
// karşılığı public/profiles.js → optoutText(). Şirket Profili'nde özel bir metin yazılmadıysa metin kendiliğinden
// seçilir: maile tek tıkla çıkış bağlantısı eklenebiliyorsa bağlantıyı, eklenemiyorsa yanıtlayarak çıkmayı anlatır.
const LEGACY_OPTOUT_TEXT = 'Bundan sonra e-posta almak istemiyorsanız bu e-postayı "Listeden çıkar" yazarak yanıtlamanız yeterli; adresinizi listemizden hemen çıkarırız.';
const LINK_OPTOUT_TEXT = 'Bundan sonra e-posta almak istemiyorsanız aşağıdaki bağlantıdan tek tıkla listeden çıkabilirsiniz.';
// Bağlantının görünen metni. Biçimli (HTML) mailde bu kelimeye gömülür; düz metin sürümünde "metin: adres" olarak yazılır.
const DEFAULT_LINK_LABEL = 'Listeden çık';

// Mail dili (Şirket Profili → company.language): 'en' ise varsayılan metinler arayüz sözlüğündeki İngilizce karşılıklarıyla
// yazılır. Tarayıcı aynı sözlüğü kullandığı için (profiles.js → CL) iki tarafın ürettiği metin birebir aynıdır.
const EN = require('./public/i18n-en.js');
const isEnglish = (company) => Boolean(company && company.language === 'en');
const inLang = (text, company) => (isEnglish(company) && EN[text]) || text;

// Hazır metinler profilde hangi dilde ve hangi büyük-küçük harfle kayıtlı olursa olsun "otomatik" sayılır: mailin
// diline göre yeniden seçilir. Yoksa dil değişince öbür dilin hazır metni "özel metin" gibi profile yapışır
// (canlı denemede etiket "Listeden Çık" diye kayıtlıydı ve İngilizce mailde Türkçe kaldı).
const fold = (s) => String(s || '').toLowerCase().replace(/\u0307/g, '').replace(/ı/g, 'i').replace(/\s+/g, ' ').trim();
const isStockText = (s) => [LEGACY_OPTOUT_TEXT, LINK_OPTOUT_TEXT, EN[LEGACY_OPTOUT_TEXT], EN[LINK_OPTOUT_TEXT]].some((t) => fold(t) === fold(s));
// Etikette yalnızca Türkçe hazır metin her dilde otomatik sayılır; Türkçe kurulumda bilerek yazılmış "Unsubscribe" korunur.
const isStockLabel = (s, company) => fold(s) === fold(DEFAULT_LINK_LABEL) || (isEnglish(company) && fold(s) === fold(EN[DEFAULT_LINK_LABEL]));

// Bağlantı yalnızca uygulamanın dış adresi ve imza anahtarı tanımlıysa üretilebilir.
const linkAvailable = () => Boolean(String(process.env.APP_BASE_URL || '').trim() && String(process.env.SESSION_SECRET || '').length >= 32);

function textFor(company) {
  const custom = String((company && company.optout_text) || '').trim();
  if (custom && !isStockText(custom)) return custom;
  return inLang(linkAvailable() ? LINK_OPTOUT_TEXT : LEGACY_OPTOUT_TEXT, company);
}

// Şirket Profili'ndeki bağlantı metni (ör. "Unsubscribe"); tek satır, en fazla 60 karakter.
function labelFor(company) {
  const custom = String((company && company.unsubscribe_label) || '').replace(/[\r\n<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return custom && !isStockLabel(custom, company) ? custom : inLang(DEFAULT_LINK_LABEL, company);
}

const htmlEscape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Mailin iki sürümü: düz metin (bağlantı "metin: adres" olarak) ve biçimli (bağlantı kelimeye gömülü).
// Biçimli sürüm bilerek sadedir: yalnızca satır sonları ve tek bir bağlantı; resim, renk ya da izleme yoktur.
function withLink(body, url, label, trailer = '') {
  const text = `${body}\n${label}: ${url}${trailer}`;
  const html = `<div dir="ltr">${htmlEscape(body).replace(/\r?\n/g, '<br>\n')}<br>\n<a href="${htmlEscape(url)}">${htmlEscape(label)}</a>${htmlEscape(trailer).replace(/\r?\n/g, '<br>\n')}</div>`;
  return { text, html };
}

// Gelen yanıtta alıntılanmış kendi alt bilgimizi ayıklamak için: bugüne kadar kullanılmış olabilecek tüm ret metinleri,
// bağlantı metinleri ve çıkış adresleri. Ayıklanmazsa alıntıdaki "listeden çık" ifadesi ret talebi sayılırdı.
function variants(company) {
  // İki dildeki varsayılan metinler her zaman ayıklanır: mail dili sonradan değişmiş olabilir.
  return [...new Set([textFor(company), String((company && company.optout_text) || '').trim(), LEGACY_OPTOUT_TEXT, LINK_OPTOUT_TEXT, EN[LEGACY_OPTOUT_TEXT], EN[LINK_OPTOUT_TEXT]].filter(Boolean))];
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function stripFooterParts(text, company) {
  const labels = [...new Set([labelFor(company), DEFAULT_LINK_LABEL, 'Unsubscribe', 'Tek tıkla listeden çıkmak için'])].map(escapeRe).join('|');
  let t = String(text || '')
    .replace(new RegExp(`(${labels})\\s*:?\\s*<?https?:\\/\\/\\S+\\/u\\/[\\w.-]+>?`, 'gi'), ' ') // "Listeden çık: https://…/u/…" ya da "Listeden çık <https://…>"
    .replace(/<?https?:\/\/\S+\/u\/[\w-]+\.[\w-]+>?/g, ' ')                                    // tek başına kalan çıkış adresi
    .replace(new RegExp(`^[ \\t>]*(${labels})[ \\t]*$`, 'gim'), ' ');                            // tek başına kalan bağlantı metni
  for (const v of variants(company)) t = t.split(v).join(' ');
  return t;
}

module.exports = { isEnglish, LEGACY_OPTOUT_TEXT, LINK_OPTOUT_TEXT, DEFAULT_LINK_LABEL, linkAvailable, textFor, labelFor, withLink, variants, stripFooterParts };
