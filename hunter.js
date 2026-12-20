// Hunter.io REST API (sunucu tarafı; HUNTER_API_KEY tarayıcıya gönderilmez).
// E-posta bulma (domain + ad soyad) ve doğrulama. Bulunamayan e-posta için kredi düşülmez.
const HUNTER_BASE = 'https://api.hunter.io/v2';

// Anahtarın başında ya da sonunda yanlışlıkla kalan boşluk yok sayılır.
const apiKey = () => String(process.env.HUNTER_API_KEY || '').trim();
const isConfigured = () => Boolean(apiKey());

async function hunterGet(path, params) {
  const key = apiKey();
  if (!key) throw Object.assign(new Error('HUNTER_API_KEY tanımlı değil.'), { code: 'HUNTER_NOT_CONFIGURED' });
  const res = await fetch(`${HUNTER_BASE}${path}?${new URLSearchParams(params)}`, {
    headers: { 'Accept': 'application/json', 'X-API-KEY': key }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 202) {
    const known = {
      401: 'Hunter API anahtarı geçersiz.',
      403: 'Hunter istek hızı sınırı aşıldı, biraz sonra tekrar deneyin.',
      429: 'Hunter aylık kullanım kotası doldu.',
      451: 'Bu kişi verisinin işlenmesini istemiyor (Hunter).'
    };
    const msg = known[res.status] || (data.errors && data.errors[0] && data.errors[0].details) || `Hunter API hatası (HTTP ${res.status})`;
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return { status: res.status, data: data.data || {} };
}

// Hunter doğrulama durumu → uygulamanın e-posta durumu. Yalnızca "valid" doğrulanmış sayılır;
// accept_all / webmail / unknown gönderimden önce insan kontrolü ister.
function toEmailStatus(s) {
  if (s === 'valid') return 'valid';
  if (s === 'invalid' || s === 'disposable') return 'invalid';
  return 'pending';
}

async function findEmail({ domain, firstName, lastName }) {
  const { data } = await hunterGet('/email-finder', { domain, first_name: firstName, last_name: lastName });
  if (!data.email) return null;
  const v = (data.verification && data.verification.status) || 'unknown';
  return { email: data.email, score: data.score ?? null, verification: v, email_verified: toEmailStatus(v) };
}

// Doğrulama 20 saniyeye kadar sürebilir; 202 dönerse aynı istek tekrarlanır (tek istek sayılır).
async function verifyEmail(email) {
  for (let i = 0; i < 4; i++) {
    const { status, data } = await hunterGet('/email-verifier', { email });
    if (status !== 202) return { verification: data.status || 'unknown', score: data.score ?? null, email_verified: toEmailStatus(data.status) };
    await new Promise((r) => setTimeout(r, 5000));
  }
  return { verification: 'unknown', score: null, email_verified: 'pending' };
}

// Bir alan adındaki kişileri listeler (ad, unvan, e-posta, doğrulama durumu). Arama başına bir kredi harcar.
// Yalnızca kişiye ait adresler istenir (info@, satis@ gibi genel adresler değil).
async function domainSearch(domain, limit = 10, department = '') {
  return people(await hunterGet('/domain-search', { domain, limit: String(limit), type: 'personal', ...(department ? { department } : {}) }));
}

// Hedef unvanlardan Hunter'ın bölüm süzgeci çıkarılır. Büyük kurumlarda (üniversite, holding) süzgeçsiz arama ilk on
// kişiyi rastgele bölümlerden getirir; gerçek denemede 20 üniversitenin 18'inde bilgi işlem yöneticisi yerine başka
// bölümden biri önerildi, aynı arama bölüm süzgeciyle 11'inde doğru kişiyi buldu. Unvanlar tek bir bölümü
// göstermiyorsa boş döner (süzgeç uygulanmaz).
const DEPARTMENTS = [
  ['it', /bilgi islem|bilgi teknoloj|bilgi sistem|\bbt\b|\bit\b|\bcio\b|\bcto\b|information tech|information system|yazilim|software/],
  ['finance', /finans|muhasebe|mali isler|\bcfo\b|finance|accounting/],
  ['hr', /insan kaynak|\bik\b|\bhr\b|human resources/],
  ['marketing', /pazarlama|marketing|\bcmo\b/],
  ['sales', /satis|sales/],
  ['operations', /operasyon|lojistik|depo|tedarik|operations|logistics|supply chain|warehouse/]
];
const fold = (s) => String(s || '').toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
function departmentFor(titles) {
  const list = String(titles || '').split(',').map((t) => fold(t).trim()).filter(Boolean);
  const hits = new Set(list.map((t) => (DEPARTMENTS.find(([, re]) => re.test(t)) || [''])[0]));
  return hits.size === 1 ? [...hits][0] : '';
}

// Alan adı bilinmeyen şirket için aynı arama şirket adıyla yapılır; Hunter eşleştirdiği alan adını ve kuruluş adını da
// döndürür. Eşleşmenin doğru şirket olduğunu çağıran denetler (dönen kuruluş adı aranan adla tutmalı).
async function companySearch(company, limit = 10) {
  return people(await hunterGet('/domain-search', { company, limit: String(limit), type: 'personal' }));
}

function people({ data }) {
  return {
    domain: String(data.domain || '').toLowerCase(),
    organization: data.organization || '',
    people: (data.emails || []).filter((e) => e && e.value).map((e) => ({
      email: String(e.value).toLowerCase(), first_name: e.first_name || '', last_name: e.last_name || '', title: e.position || '',
      seniority: e.seniority || '', department: e.department || '', linkedin_url: e.linkedin || null, confidence: e.confidence ?? null,
      verification: (e.verification && e.verification.status) || 'unknown', email_verified: toEmailStatus(e.verification && e.verification.status)
    }))
  };
}

module.exports = { isConfigured, findEmail, verifyEmail, domainSearch, companySearch, toEmailStatus, departmentFor };
