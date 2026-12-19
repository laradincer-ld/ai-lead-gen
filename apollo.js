// Apollo.io REST API client (server-side only — never expose APOLLO_API_KEY to the browser).
const APOLLO_BASE = 'https://api.apollo.io/api/v1';

function getApiKey() {
  const key = process.env.APOLLO_API_KEY;
  if (!key) {
    const err = new Error(
      "APOLLO_API_KEY tanımlı değil. Proje kök dizininde bir .env dosyası oluşturup " +
      "APOLLO_API_KEY=... satırını ekleyin, sonra sunucuyu yeniden başlatın."
    );
    err.code = 'APOLLO_NOT_CONFIGURED';
    throw err;
  }
  return key;
}

async function apolloFetch(path, { method = 'POST', body, query } = {}) {
  const key = getApiKey();
  let url = `${APOLLO_BASE}${path}`;
  if (query) {
    const qs = new URLSearchParams(query).toString();
    url += `?${qs}`;
  }

  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'x-api-key': key
    },
    body: body ? JSON.stringify(body) : undefined
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `Apollo API hatası (HTTP ${res.status})`);
    err.status = res.status;
    err.apolloResponse = data;
    throw err;
  }
  return data;
}

// Net-new people search. Does NOT return email/phone — see bulkMatchPeople().
function searchPeople(params) {
  return apolloFetch('/mixed_people/api_search', { body: params });
}

// Up to 10 people per request. Pass Apollo person ids from searchPeople().
function bulkMatchPeople(details) {
  return apolloFetch('/people/bulk_match', { body: { details, reveal_personal_emails: false } });
}

function enrichOrganization(domain) {
  return apolloFetch('/organizations/enrich', { method: 'GET', query: { domain } });
}

module.exports = { getApiKey, searchPeople, bulkMatchPeople, enrichOrganization };
