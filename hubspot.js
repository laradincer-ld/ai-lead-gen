// HubSpot CRM (özel uygulama erişim anahtarı: HUBSPOT_ACCESS_TOKEN; tarayıcıya gönderilmez).
// Lead'i firma (domain'e göre) + kişi (e-postaya göre) olarak ekler ya da günceller, gönderilen mail ve
// gelen yanıtı not olarak düşer, istenirse fırsat (deal) açar. Aynı kayıt tekrar gelirse yenisi açılmaz.
const HUBSPOT_BASE = 'https://api.hubapi.com';

// HUBSPOT_DEFINED varsayılan ilişki türleri (HubSpot associations v4 rehberi).
const ASSOC = { contactToCompany: 279, noteToContact: 202, noteToCompany: 190, dealToContact: 3, dealToCompany: 341 };

const isConfigured = () => Boolean(process.env.HUBSPOT_ACCESS_TOKEN);

async function hs(method, path, body) {
  const token = process.env.HUBSPOT_ACCESS_TOKEN;
  if (!token) throw Object.assign(new Error('HUBSPOT_ACCESS_TOKEN tanımlı değil.'), { code: 'HUBSPOT_NOT_CONFIGURED' });
  const res = await fetch(`${HUBSPOT_BASE}${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 404) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const known = {
      401: 'HubSpot erişim anahtarı geçersiz.',
      403: 'HubSpot özel uygulamasında gerekli izin (scope) yok.',
      429: 'HubSpot istek sınırı aşıldı, biraz sonra tekrar deneyin.'
    };
    throw Object.assign(new Error(known[res.status] || data.message || `HubSpot API hatası (HTTP ${res.status})`), { status: res.status });
  }
  return data;
}

const assoc = (id, typeId) => ({ to: { id: String(id) }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: typeId }] });
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

async function upsertCompany({ name, domain }) {
  if (domain) {
    const found = await hs('POST', '/crm/v3/objects/companies/search', {
      filterGroups: [{ filters: [{ propertyName: 'domain', operator: 'EQ', value: domain }] }], properties: ['name', 'domain'], limit: 1
    });
    if (found && found.results && found.results[0]) return found.results[0].id;
  }
  if (!name && !domain) return null;
  const created = await hs('POST', '/crm/v3/objects/companies', { properties: clean({ name, domain }) });
  return created.id;
}

async function upsertContact({ email, firstName, lastName, jobTitle, phone }, companyId) {
  const props = clean({ email, firstname: firstName, lastname: lastName, jobtitle: jobTitle, phone });
  const existing = await hs('GET', `/crm/v3/objects/contacts/${encodeURIComponent(email)}?idProperty=email`);
  if (existing) {
    await hs('PATCH', `/crm/v3/objects/contacts/${existing.id}`, { properties: props });
    if (companyId) await hs('PUT', `/crm/v3/objects/contacts/${existing.id}/associations/companies/${companyId}/${ASSOC.contactToCompany}`);
    return existing.id;
  }
  const created = await hs('POST', '/crm/v3/objects/contacts', {
    properties: props, associations: companyId ? [assoc(companyId, ASSOC.contactToCompany)] : []
  });
  return created.id;
}

async function addNote(body, at, contactId, companyId) {
  const associations = [assoc(contactId, ASSOC.noteToContact)];
  if (companyId) associations.push(assoc(companyId, ASSOC.noteToCompany));
  const note = await hs('POST', '/crm/v3/objects/notes', {
    properties: { hs_timestamp: new Date(at || Date.now()).toISOString(), hs_note_body: body }, associations
  });
  return note.id;
}

async function createDeal(name, contactId, companyId) {
  const associations = [assoc(contactId, ASSOC.dealToContact)];
  if (companyId) associations.push(assoc(companyId, ASSOC.dealToCompany));
  const deal = await hs('POST', '/crm/v3/objects/deals', {
    properties: { dealname: name, pipeline: process.env.HUBSPOT_PIPELINE || 'default', dealstage: process.env.HUBSPOT_DEAL_STAGE || 'appointmentscheduled' },
    associations
  });
  return deal.id;
}

// Yaşam döngüsü "customer" olan firmalar (çakışma kontrolündeki mevcut müşteri listesi için). En fazla `max` kayıt.
async function listCustomerCompanies(max = 1000) {
  const out = [];
  let after;
  while (out.length < max) {
    const page = await hs('POST', '/crm/v3/objects/companies/search', {
      filterGroups: [{ filters: [{ propertyName: 'lifecyclestage', operator: 'EQ', value: 'customer' }] }],
      properties: ['name', 'domain', 'industry', 'city'], limit: 100, ...(after ? { after } : {})
    });
    for (const c of (page && page.results) || []) {
      const p = c.properties || {};
      if (p.name || p.domain) out.push({ company_name: p.name || p.domain, domain: p.domain || '', sector: p.industry || '', city: p.city || '' });
    }
    after = page && page.paging && page.paging.next && page.paging.next.after;
    if (!after) return { customers: out.slice(0, max), truncated: false };
  }
  return { customers: out.slice(0, max), truncated: true };
}

module.exports = { isConfigured, upsertCompany, upsertContact, addNote, createDeal, listCustomerCompanies };
