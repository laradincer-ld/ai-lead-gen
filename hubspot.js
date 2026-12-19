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

// HubSpot'un araması yeni kaydı birkaç saniye sonra görür: aynı firma art arda iki kez gelirse ikinci arama boş
// döner ve firma iki kez açılır (gerçek hesapta görüldü). Bu sürecin az önce açtığı firmalar kısa süre bellekte tutulur.
const RECENT_MS = 10 * 60 * 1000;
const recentCompanies = new Map();
const companyKey = ({ name, domain }) => String(domain || name || '').trim().toLowerCase();
function recentCompany(key) {
  const hit = recentCompanies.get(key);
  if (hit && Date.now() - hit.at < RECENT_MS) return hit.id;
  recentCompanies.delete(key);
  return null;
}

async function upsertCompany({ name, domain }) {
  if (domain) {
    const found = await hs('POST', '/crm/v3/objects/companies/search', {
      filterGroups: [{ filters: [{ propertyName: 'domain', operator: 'EQ', value: domain }] }], properties: ['name', 'domain'], limit: 1
    });
    if (found && found.results && found.results[0]) return found.results[0].id;
  }
  if (!name && !domain) return null;
  const key = companyKey({ name, domain });
  const recent = recentCompany(key);
  if (recent) return recent;
  const created = await hs('POST', '/crm/v3/objects/companies', { properties: clean({ name, domain }) });
  if (recentCompanies.size > 500) recentCompanies.clear();
  recentCompanies.set(key, { id: created.id, at: Date.now() });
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

// Fırsatın açılacağı aşama: HUBSPOT_DEAL_STAGE yazılmışsa o. Yazılmamışsa önce HubSpot'un standart ilk aşaması
// denenir; satış hattı özelleştirilmiş hesapta o aşama yoktur (gerçek hesapta 400 döndü), o zaman hattın ilk açık
// aşaması aşama listesinden okunur ve sonraki fırsatlar için hatırlanır. Elle yazılan aşama yanlışsa hata olduğu gibi döner.
let resolvedStage = null;
async function firstOpenStage(pipelineId) {
  const pipes = await dealPipelines();
  const pipe = pipes.find((p) => p.id === pipelineId) || pipes[0];
  const open = pipe ? pipe.stages.filter((s) => !s.closed).sort((a, b) => a.order - b.order)[0] : null;
  return open ? open.id : null;
}

async function createDeal(name, contactId, companyId) {
  const associations = [assoc(contactId, ASSOC.dealToContact)];
  if (companyId) associations.push(assoc(companyId, ASSOC.dealToCompany));
  const pipeline = process.env.HUBSPOT_PIPELINE || 'default';
  const fixed = process.env.HUBSPOT_DEAL_STAGE;
  const post = (dealstage) => hs('POST', '/crm/v3/objects/deals', { properties: { dealname: name, pipeline, dealstage }, associations });
  if (fixed) return (await post(fixed)).id;
  try {
    return (await post(resolvedStage || 'appointmentscheduled')).id;
  } catch (e) {
    if (resolvedStage || e.status !== 400 || !/stage/i.test(String(e.message))) throw e;
    const stage = await firstOpenStage(pipeline);
    if (!stage) throw e;
    const deal = await post(stage);
    resolvedStage = stage;
    return deal.id;
  }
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

// Fırsatlar (haftalık özet için), en son değişenden başlayarak en fazla `max` kayıt. Yalnızca okur.
// Özel uygulamada crm.objects.deals.read izni gerekir.
const DEAL_PROPS = ['dealname', 'amount', 'dealstage', 'pipeline', 'closedate', 'createdate', 'hs_lastmodifieddate'];
async function listDeals(max = 1000) {
  const out = [];
  let after;
  while (out.length < max) {
    const page = await hs('POST', '/crm/v3/objects/deals/search', {
      sorts: [{ propertyName: 'hs_lastmodifieddate', direction: 'DESCENDING' }], properties: DEAL_PROPS, limit: 100, ...(after ? { after } : {})
    });
    for (const d of (page && page.results) || []) {
      const p = d.properties || {};
      out.push({ id: String(d.id), name: p.dealname || '', amount: Number(p.amount) || 0, stage: p.dealstage || '', pipeline: p.pipeline || '',
        created: p.createdate || '', modified: p.hs_lastmodifieddate || '', closed: p.closedate || '' });
    }
    after = page && page.paging && page.paging.next && page.paging.next.after;
    if (!after) return { deals: out.slice(0, max), truncated: false };
  }
  return { deals: out.slice(0, max), truncated: true };
}

// Fırsat hatları ve aşamaları. Aşama kimlikleri hesaba göre değişir (varsayılan hatta "appointmentscheduled" gibi adlar,
// özel hatlarda sayılar); kapalı/kazanıldı bilgisi aşamanın metadata alanından okunur (olasılık 1: kazanıldı, 0: kaybedildi).
async function dealPipelines() {
  const data = await hs('GET', '/crm/v3/pipelines/deals');
  return ((data && data.results) || []).map((p) => ({
    id: String(p.id), label: p.label || '',
    stages: (p.stages || []).map((s) => {
      const m = s.metadata || {}, prob = m.probability === undefined || m.probability === '' ? NaN : Number(m.probability);
      const closed = String(m.isClosed) === 'true' || prob === 0 || prob === 1;
      return { id: String(s.id), label: s.label || String(s.id), order: Number(s.displayOrder) || 0, closed, won: closed && prob === 1, lost: closed && prob !== 1 };
    })
  }));
}

module.exports = { isConfigured, upsertCompany, upsertContact, addNote, createDeal, listCustomerCompanies, listDeals, dealPipelines };
