// Lusha REST API client (server-side only — never expose LUSHA_API_KEY to the browser).
// Used as an email fallback when Apollo can't return a usable address for a lead.
const LUSHA_BASE = 'https://api.lusha.com/v3';

function isConfigured() {
  return Boolean(process.env.LUSHA_API_KEY);
}

async function lushaFetch(path, body) {
  const key = process.env.LUSHA_API_KEY;
  if (!key) {
    const err = new Error('LUSHA_API_KEY tanımlı değil.');
    err.code = 'LUSHA_NOT_CONFIGURED';
    throw err;
  }

  const res = await fetch(`${LUSHA_BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'api_key': key
    },
    body: JSON.stringify(body)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const known = {
      401: 'Lusha API anahtarı geçersiz.',
      402: 'Lusha kredisi yetersiz.',
      403: 'Lusha hesabında bu API erişimi yok (hesap pasif veya V3 kapalı).',
      429: 'Lusha istek limiti aşıldı, biraz sonra tekrar deneyin.'
    };
    const err = new Error(known[res.status] || data?.message || `Lusha API hatası (HTTP ${res.status})`);
    err.status = res.status;
    err.lushaResponse = data;
    throw err;
  }
  return data;
}

// Finds contacts and reveals their emails in one call (max 100 per request).
// Each contact: { clientReferenceId, firstName, lastName, companyName, companyDomain, linkedinUrl }.
// Charges one search credit plus one per revealed field — see billing.creditsCharged.
function searchAndEnrichEmails(contacts) {
  return lushaFetch('/contacts/search-and-enrich', { contacts, reveal: ['emails'] });
}

// ICP'ye göre kişi araması (prospecting). Sonuçlarda e-posta yoktur; `has` alanı açılabilecek
// verileri listeler. pagination.page 0'dan başlar, size 10–100 arasıdır.
function prospectContacts(filters, page = 0, size = 25, options = {}) {
  return lushaFetch('/contacts/prospecting', { filters, pagination: { page, size }, options });
}

// Arama sonuçlarındaki kişi kimlikleriyle e-postaları açar (en fazla 100; açılan e-posta başına kredi).
function enrichContacts(ids) {
  return lushaFetch('/contacts/enrich', { ids, reveal: ['emails'] });
}

module.exports = { isConfigured, searchAndEnrichEmails, prospectContacts, enrichContacts };
