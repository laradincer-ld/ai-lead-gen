// Ortak iş kuralları (public/rules.js): tarayıcı ve sunucu aynı sınıflandırma ve atama kurallarını kullanır.
const { fold, SECTOR_SYN, REPLY_RULES, REPLY_META, classifyReply, ANADOLU_AREAS, AVRUPA_AREAS } = Rules;
const assignRep = (lead, reps, allLeads) => Rules.assignRepFor(lead, reps, allLeads, { rule: activeProfile().company.rep_rule, fallbackName: store.getSettings().sender_name });

// Tarih ve sayı biçimi arayüz diline göre (public/i18n.js); dil katmanı yüklü değilse Türkçe.
const LOCALE = (typeof I18N !== 'undefined' && I18N.locale) || 'tr-TR';

// ── Data Store ──
// Okumalar eşzamanlı olarak localStorage'dan yapılır (hızlı önbellek); her yazma ayrıca sunucuya gönderilir.
// Ayarlar (BASE_KEYS) anahtar başına tek JSON olarak /api/state'e, leadler ve kampanyalar (RECORD_KINDS) kayıt
// kayıt /api/records'a gider. Sunucu yoksa (ör. python http.server) yalnızca localStorage kullanılır.
// Her kurulum tek bir şirket içindir; şirket bilgileri "company" anahtarında saklanır (bkz. profiles.js).
const BASE_KEYS = ['company', 'icp', 'existing_customers', 'apollo_cursors', 'settings', 'apollo_snapshot'];
const RECORD_KINDS = ['campaigns', 'leads'];

// Anahtar sırasından bağımsız karşılaştırma (Postgres JSONB anahtarları yeniden sıralar).
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

const store = {
  serverMode: false,
  // Demo modu (sunucu X-Demo-Mode başlığıyla bildirir): veri sunucudan okunur ama hiçbir şey geri yazılmaz;
  // ziyaretçinin değişiklikleri yalnızca bu tarayıcıda kalır ve sayfa yenilenince örnek veriye dönülür.
  demo: false,
  _timers: {},
  profileId: 'main',

  _fk(key) { return key; },
  _getFull(fk, fallback) {
    try { const v = localStorage.getItem('alg_' + fk); return v ? JSON.parse(v) : fallback; }
    catch { return fallback; }
  },
  _get(key, fallback) { return this._getFull(this._fk(key), fallback); },
  _set(key, val) {
    const fk = this._fk(key);
    try { localStorage.setItem('alg_' + fk, JSON.stringify(val)); } catch {}
    if (!this.serverMode || this.demo) return;
    clearTimeout(this._timers[fk]);
    this._timers[fk] = setTimeout(() => this._push(fk), 200);
  },

  async _push(fk) {
    delete this._timers[fk];
    if (this.demo) return;
    const value = this._getFull(fk, null);
    if (value === null) return;
    try {
      const res = await fetch('/api/state/' + fk, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value })
      });
      if (!res.ok) throw new Error('save failed');
      this._setStatus(true);
    } catch { this._setStatus(false); }
  },

  // Sayfa kapanırken bekleyen yazımları gönderir.
  flush() {
    for (const fk of Object.keys(this._timers)) {
      clearTimeout(this._timers[fk]); delete this._timers[fk];
      if (fk === 'records') {
        const { any, body } = this._diffRecords();
        if (any) navigator.sendBeacon('/api/records/sync', new Blob([JSON.stringify(body)], { type: 'application/json' }));
        continue;
      }
      const value = this._getFull(fk, null);
      if (value !== null) navigator.sendBeacon('/api/state/' + fk, new Blob([JSON.stringify({ value })], { type: 'application/json' }));
    }
  },

  // ── Leadler ve kampanyalar: satır bazında eşitleme ──
  // Okumalar yine localStorage'daki diziden yapılır. Yazmada dizi, sunucunun bildiği son hâlle (_base: kimlik →
  // { v: sürüm, json }) karşılaştırılır ve yalnızca değişen kayıtlar gönderilir. Sunucu sürümü tutmayan kaydı
  // yazmaz, güncel hâlini döndürür; o kayıtta sunucudaki kazanır (başka bir pencere ya da kişi değiştirmiştir).
  _base: { campaigns: new Map(), leads: new Map() },
  _pushing: null,
  onConflict: null, // (adet) → arayüz bilgilendirir

  _setRecords(kind, list) {
    try { localStorage.setItem('alg_' + kind, JSON.stringify(list)); } catch {}
    if (!this.serverMode || this.demo) return;
    clearTimeout(this._timers.records);
    this._timers.records = setTimeout(() => { delete this._timers.records; this._pushRecords(); }, 200);
  },

  // Gönderilecek farkı çıkarır: yeni ya da değişmiş kayıtlar (upsert) ve artık listede olmayanlar (remove).
  _diffRecords() {
    const body = { profile_id: this.profileId };
    const sent = {};
    let any = false;
    for (const kind of RECORD_KINDS) {
      const base = this._base[kind];
      const ids = new Set();
      const upsert = [];
      sent[kind] = new Map();
      for (const row of this._get(kind, [])) {
        ids.add(row.id);
        const json = JSON.stringify(row);
        const b = base.get(row.id);
        if (b && b.json === json) continue;
        upsert.push({ id: row.id, base: b ? b.v : null, data: row });
        sent[kind].set(row.id, json);
      }
      const remove = [...base.keys()].filter(id => !ids.has(id));
      if (upsert.length || remove.length) any = true;
      body[kind] = { upsert, remove };
    }
    return { any, body, sent };
  },

  // Aynı anda tek gönderim; sürerken yapılan değişiklikler bir sonraki turda gider.
  _pushRecords() {
    if (this.demo) return Promise.resolve();
    // Gönderim sürerken gelen istek kaybolmasın: bitince bir tur daha atılır.
    if (this._pushing) { this._pushDirty = true; return this._pushing; }
    this._pushing = (async () => {
      for (let round = 0; round < 6; round++) {
        const { any, body, sent } = this._diffRecords();
        if (!any) break;
        const res = await fetch('/api/records/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) throw new Error('save failed');
        const out = await res.json();
        let real = 0;
        for (const kind of RECORD_KINDS) {
          const base = this._base[kind];
          const r = out[kind] || {};
          (r.applied || []).forEach(a => base.set(a.id, { v: a.version, json: sent[kind].get(a.id) }));
          (r.removed || []).forEach(id => base.delete(id));
          if (r.conflicts && r.conflicts.length) real += this._takeServerRows(kind, r.conflicts, sent[kind]);
        }
        if (real && this.onConflict) this.onConflict(real);
      }
      this._setStatus(true);
    })().catch(() => this._setStatus(false)).finally(() => {
      this._pushing = null;
      if (this._pushDirty) { this._pushDirty = false; this._setRecords.call(this, 'leads', this._get('leads', [])); }
    });
    return this._pushing;
  },

  // Çakışan kayıtlarda sunucudaki hâli yerel listeye yazar. İçerik zaten aynıysa (ör. yanıtı kaybolmuş bir
  // isteğin tekrarı) çakışma sayılmaz. Dönen sayı, gerçekten farklı olan kayıtlardır.
  _takeServerRows(kind, rows, sentJson) {
    const base = this._base[kind];
    let list = this._get(kind, []);
    let real = 0;
    for (const c of rows) {
      if (c.deleted) { list = list.filter(x => x.id !== c.id); base.delete(c.id); real++; continue; }
      if (sentJson && canonicalJson(JSON.parse(sentJson.get(c.id) || 'null')) !== canonicalJson(c.data)) real++;
      const i = list.findIndex(x => x.id === c.id);
      if (i >= 0) list[i] = c.data; else list.push(c.data);
      base.set(c.id, { v: c.version, json: JSON.stringify(c.data) });
    }
    try { localStorage.setItem('alg_' + kind, JSON.stringify(list)); } catch {}
    return real;
  },

  // Sunucudaki kayıtları yükler. Açılışta (initial) yerelde olup sunucuda olmayan kayıtlar korunur ve gönderilir
  // (ilk geçiş ya da kaydedilememiş iş); sunucuda bu tarayıcının görmediği bir sıfırlama varsa (stale) atılır.
  // Sonraki çağrılarda başka pencerelerin değişiklikleri alınır; yerelde bekleyen değişikliği olan kayda dokunulmaz.
  async _loadRecords({ initial = false, stale = false } = {}) {
    const res = await fetch(`/api/records?profile=${encodeURIComponent(this.profileId)}`);
    if (!res.ok) throw new Error('no records');
    const remote = await res.json();
    let changed = false;
    for (const kind of RECORD_KINDS) {
      const base = this._base[kind];
      const local = this._get(kind, []);
      const byId = new Map(local.map(r => [r.id, r]));
      const seen = new Set();
      const next = [];
      for (const r of remote[kind] || []) {
        seen.add(r.id);
        const b = base.get(r.id), mine = byId.get(r.id);
        const pending = !initial && mine && b && JSON.stringify(mine) !== b.json;
        if (pending || (b && b.v === r.version && mine)) { next.push(mine); continue; }
        next.push(r.data);
        base.set(r.id, { v: r.version, json: JSON.stringify(r.data) });
        if (!mine || JSON.stringify(mine) !== JSON.stringify(r.data)) changed = true;
      }
      for (const row of local) {
        if (seen.has(row.id)) continue;
        // Sunucuda yok: bu oturumda eşitlenmiş bir kayıtsa başka yerde silinmiştir; hiç gönderilmemişse yenidir.
        if (base.has(row.id) || (initial && stale)) { base.delete(row.id); changed = true; continue; }
        next.push(row);
      }
      if (initial && stale && local.length) { try { localStorage.setItem('alg_backup_' + kind, JSON.stringify(local)); } catch {} }
      try { localStorage.setItem('alg_' + kind, JSON.stringify(next)); } catch {}
    }
    return changed;
  },

  // Başka pencerelerde yapılan değişiklikleri alır; bir şey değiştiyse true döner.
  async pull() {
    if (!this.serverMode || this.demo || this._pushing || this._timers.records) return false;
    try { return await this._loadRecords(); } catch { return false; }
  },



  // Açılışta sunucudaki kayıtlı durumu yükler. Sunucuda olmayan ama tarayıcıda
  // bulunan veri (ilk geçiş) sunucuya taşınır; sunucudan gelen veri yerel kopyayı değiştirirse
  // eski yerel kopya alg_backup_<anahtar> altında saklanır. Sunucuda bu tarayıcının görmediği bir
  // sıfırlama (reset_at) varsa yerel kopyalar sunucuya geri taşınmaz, silinir; yoksa başka bir
  // tarayıcıda kalan eski veri sıfırlanan kampanyaları geri getirirdi.
  async sync() {
    try {
      const res = await fetch('/api/state');
      // Google girişi açıksa ve oturum yoksa giriş sayfasına gidilir.
      if (res.status === 401) { location.href = '/login.html'; return; }
      if (!res.ok) throw new Error('no server state');
      const remote = await res.json();
      this.serverMode = true;
      this.demo = Boolean(res.headers && res.headers.get && res.headers.get('x-demo-mode') === '1');
      if (this.demo) this._clearLocal(); // her açılışta örnek veriden başlanır
      let seenReset = null;
      try { seenReset = localStorage.getItem('alg_reset_at'); } catch {}
      const staleLocal = Boolean(remote.reset_at) && remote.reset_at !== seenReset;
      for (const fk of BASE_KEYS) {
        const local = localStorage.getItem('alg_' + fk);
        if (remote[fk] !== undefined && remote[fk] !== null) {
          const remoteStr = JSON.stringify(remote[fk]);
          if (local !== null && local !== remoteStr) { try { localStorage.setItem('alg_backup_' + fk, local); } catch {} }
          try { localStorage.setItem('alg_' + fk, remoteStr); } catch {}
        } else if (local !== null && staleLocal) {
          try { localStorage.setItem('alg_backup_' + fk, local); localStorage.removeItem('alg_' + fk); } catch {}
        } else if (local !== null) {
          await this._push(fk);
        }
      }
      await this._loadRecords({ initial: true, stale: staleLocal });
      if (remote.reset_at) { try { localStorage.setItem('alg_reset_at', remote.reset_at); } catch {} }
      this._setStatus(true);
      await this._pushRecords(); // yalnızca bu tarayıcıda kalmış kayıt varsa gönderilir
    } catch {
      this.serverMode = false;
      this._setStatus(null);
    }
  },

  // Bu uygulamanın tarayıcıdaki bütün kayıtlarını siler (demo modunda her açılışta).
  _clearLocal() {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith('alg_')) keys.push(k); }
      keys.forEach(k => localStorage.removeItem(k));
    } catch {}
    this._base = { campaigns: new Map(), leads: new Map() };
  },

  _setStatus(ok) {
    const el = document.getElementById('persist-status');
    if (!el) return;
    if (this.demo) {
      el.textContent = 'Demo: değişiklikler yalnızca bu tarayıcıda';
      el.style.color = '#b45309';
      const banner = document.getElementById('demo-banner');
      if (banner) banner.classList.remove('hidden');
      return;
    }
    el.textContent = ok === true ? '✓ Veriler sunucuda saklanıyor'
      : ok === false ? '⚠ Sunucuya kaydedilemedi (yalnızca bu tarayıcıda)'
      : 'Yalnızca bu tarayıcıda saklanıyor (sunucu yok)';
    el.style.color = ok === true ? '' : '#b45309';
  },

  getICP() { return this._get('icp', { ...activeProfile().icpDefaults }); },
  saveICP(icp) { this._set('icp', icp); },

  getCampaigns() { return this._get('campaigns', []); },
  saveCampaigns(c) { this._setRecords('campaigns', c); },

  getLeads() { return this._get('leads', []); },
  saveLeads(l) { this._setRecords('leads', l); },

  getExistingCustomers() { return this._get('existing_customers', activeProfile().existingCustomers.map(c => ({ ...c }))); },
  saveExistingCustomers(list) { this._set('existing_customers', list); },

  getSalesReps() { return activeProfile().reps; },

  getCompany() { return this._get('company', null); },
  saveCompany(c) { this._set('company', c); resetProfileCache(); },

  // Gönderen adı mail imzasında kullanılır; Şirket Profili'nden gelir.
  getSettings() { return { ...this._get('settings', {}), sender_name: activeProfile().senderDefault }; },

  getApolloCursors() { return this._get('apollo_cursors', {}); },
  getApolloSnapshot() { return this._get('apollo_snapshot', { saved_at: null, leads: [] }); },
  saveApolloSnapshot(s) { this._set('apollo_snapshot', s); },
  saveApolloCursors(c) { this._set('apollo_cursors', c); },

  // Kimlikler zamana dayalıdır ve tekrar kullanılmaz: eskiden 1'den başlayan sayaç, sıfırlamadan sonra aynı
  // numaraları yeni kayıtlara veriyor, sunucudaki eski kayıtlarla (gönderim, yanıt) karışıyordu. İki tarayıcı aynı
  // anda kayıt eklese de çakışmaz. Değer JavaScript'in güvenli tam sayı aralığındadır.
  _lastId: 0,
  nextId(list) {
    const floor = list.length ? Math.max(...list.map(i => Number(i.id) || 0)) : 0;
    this._lastId = Math.max(Date.now() * 1000 + Math.floor(Math.random() * 1000), floor + 1, this._lastId + 1);
    return this._lastId;
  },

  // Kampanya, lead ve ICP verisini siler; Şirket Profili ve etkileşim geçmişi korunur.
  async resetAll() {
    Object.values(this._timers).forEach(clearTimeout);
    this._timers = {};
    for (const base of BASE_KEYS.filter(k => k !== 'company')) {
      const fk = this._fk(base);
      if (this.serverMode) { try { await fetch('/api/state/' + fk, { method: 'DELETE' }); } catch {} }
      localStorage.removeItem('alg_' + fk);
    }
    if (this.serverMode) {
      try { await fetch('/api/records/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_id: this.profileId }) }); } catch {}
    }
    for (const kind of RECORD_KINDS) { localStorage.removeItem('alg_' + kind); this._base[kind].clear(); }
    // Diğer tarayıcılar bu işareti görünce kendi eski kopyalarını sunucuya geri yüklemez (bkz. sync).
    const at = new Date().toISOString();
    if (this.serverMode) {
      try { await fetch('/api/state/reset_at', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: at }) }); } catch {}
    }
    try { localStorage.setItem('alg_reset_at', at); } catch {}
    location.reload();
  }
};

// ── Firma bazlı etkileşim geçmişi ──
// Olaylar sunucudaki silinmez interaction_history tablosuna yazılır (app_state'ten ayrı; "Sıfırla"
// ona dokunmaz). Kayıtlar firmaya bağlıdır: kişi ayrılsa da firma geçmişi kalır. Sunucuya
// ulaşılamazsa olaylar tarayıcıda kuyrukta bekler ve sonraki açılışta gönderilir.
function companyKey(l) {
  const d = String(l.company_domain || '').toLowerCase().trim()
    .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  if (d) return 'd:' + d;
  return 'n:' + (normalizeCompanyName(l.company_name) || fold(l.company_name || '-'));
}
function contactKey(l) {
  if (l.email) return 'e:' + l.email.toLowerCase().trim();
  if (l.apollo_person_id) return 'a:' + l.apollo_person_id;
  if (l.linkedin_url) return 'li:' + l.linkedin_url.toLowerCase();
  return 'n:' + fold(`${l.contact_name || ''} ${l.contact_surname || ''}`).trim();
}
// toLocaleString(LOCALE) çıktısı ("20.10.2026 15:21:50") → ISO; sıralanabilir olsun diye.
function trDateToIso(s) {
  const m = String(s || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  const d = m ? new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +(m[6] || 0)) : new Date(s || Date.now());
  return isNaN(d) ? new Date().toISOString() : d.toISOString();
}

const interactionLog = {
  _qk: 'alg_history_queue',
  _queue() { try { return JSON.parse(localStorage.getItem(this._qk) || '[]'); } catch { return []; } },
  _saveQueue(q) { try { localStorage.setItem(this._qk, JSON.stringify(q)); } catch {} },

  // `at`: olayın tr-TR zaman damgası (lead'de saklanan); dedupe anahtarı bundan türetilir ki
  // canlı kayıt ile açılıştaki geriye dönük doldurma aynı olayı iki kez yazmasın.
  event(lead, type, extra = {}, at = new Date().toLocaleString(LOCALE)) {
    const camp = store.getCampaigns().find(c => c.id === lead.campaign_id);
    return {
      profile_id: store.profileId, company_key: companyKey(lead), company_name: lead.company_name || '',
      company_domain: lead.company_domain || '', campaign_id: lead.campaign_id, campaign_name: camp ? camp.name : '',
      lead_id: lead.id, contact_key: contactKey(lead),
      contact_name: [lead.contact_name, lead.contact_surname].filter(Boolean).join(' '),
      contact_title: lead.title || '', contact_email: lead.email || '', event_type: type,
      scenario: lead.scenario_code ? app.scenarioLabel(lead.scenario_code, lead) : '', rep: lead.assigned_rep || '',
      occurred_at: trDateToIso(at), dedupe_key: `${store.profileId}:${type}:${lead.id}:${at}`, ...extra
    };
  },

  log(events) {
    if (!events.length || store.demo) return Promise.resolve(); // demo: geçmişe yazılmaz
    this._saveQueue([...this._queue(), ...events]);
    return this.flush();
  },

  // Aynı anda tek gönderim; sürerken gelen olaylar bittikten sonra gönderilir.
  flush() {
    if (!store.serverMode) return Promise.resolve();
    if (this._flushing) return this._flushing.then(() => this.flush());
    this._flushing = (async () => {
      let sentAny = false;
      try {
        for (let round = 0; round < 5; round++) {
          const q = this._queue();
          if (!q.length) break;
          for (let i = 0; i < q.length; i += 500) {
            const res = await fetch('/api/history', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events: q.slice(i, i + 500) })
            });
            if (!res.ok) throw new Error('history save failed');
          }
          const sent = new Set(q.map(e => e.dedupe_key));
          this._saveQueue(this._queue().filter(e => !sent.has(e.dedupe_key)));
          sentAny = true;
        }
      } catch { /* kuyrukta kalır, sonraki açılışta yeniden denenir */ }
      if (sentAny) await app.refreshHistoryCompanies();
    })().finally(() => { this._flushing = null; });
    return this._flushing;
  },

  // Bu özellikten önce gönderilmiş/yanıtlanmış leadlerin olaylarını bir kez aktarır (dedupe sayesinde tekrar etmez).
  backfill() {
    const ev = [];
    const note = { note: 'Mevcut kayıttan aktarıldı' };
    for (const l of store.getLeads()) {
      if (!l.sent_at) continue;
      ev.push(this.event(l, 'email_sent', { direction: 'out', subject: l.ai_email_subject, body: l.ai_email_content, rep: '', ...note }, l.sent_at));
      if (l.opened_at) ev.push(this.event(l, 'email_opened', { direction: 'in', rep: '', ...note }, l.opened_at));
      // Gmail'den gelenler sunucudaki kayıtla aynı (mesaj kimliğine dayalı) anahtarı kullanır.
      const gk = (type, id) => (id ? { dedupe_key: `${store.profileId}:${type}:gmail:${id}` } : {});
      if (l.status === 'bounced') ev.push(this.event(l, 'email_bounced', { direction: 'in', rep: '', ...note, ...gk('email_bounced', l.bounce_message_id) }, l.sent_at));
      if (l.auto_reply) ev.push(this.event(l, 'auto_reply', { direction: 'in', body: l.auto_reply.text, source: l.auto_reply.source, rep: '', ...note, ...gk('auto_reply', l.auto_reply.message_id) }, l.auto_reply.received_at));
      if (l.reply) ev.push(this.event(l, 'reply_received', {
        direction: 'in', body: l.reply.text, category: (REPLY_META[l.reply.category] || {}).label || l.reply.category, source: l.reply.source, ...note, ...gk('reply_received', l.reply.message_id)
      }, l.reply.received_at));
    }
    this.log(ev);
  }
};

function parsePainPoints(text) {
  const keywords = activeProfile().painKeywords;
  return String(text || '').split(/[,\n]/).map(s => s.trim()).filter(Boolean).map(t => {
    const f = fold(t);
    const hit = keywords.find(k => k.words.some(w => f.includes(fold(w))));
    return { code: hit ? hit.code : 'custom', text: t };
  });
}

// Lead için kullanılacak acı noktasını seçer. Lead'in mevcut seçimi hâlâ ICP'de
// geçerliyse korunur (yeniden üretimde senaryo değişmesin); aksi halde ICP'deki
// acı noktaları sırayla dağıtılır ki her biri en az bir lead'e uygulansın.
function pickPain(lead, pains, rrIndex) {
  // Mail penceresinden elle seçilen senaryo, ICP'de olmasa da yeniden üretimde korunur.
  if (lead.scenario_manual && lead.scenario_code) return { code: lead.scenario_code, text: lead.pain_text || '' };
  if (!pains.length) return { code: lead.scenario_code || activeProfile().defaultScenario, text: '' };
  const keep = lead.pain_assigned && pains.find(p => p.code === lead.scenario_code && (p.code !== 'custom' || p.text === lead.pain_text));
  return keep || pains[rrIndex % pains.length];
}

// Apollo sektör adları İngilizce gelir; mailde Türkçe karşılığı kullanılır (bilinmeyen olduğu gibi kalır).
const INDUSTRY_TR = {
  'apparel & fashion': 'hazır giyim ve moda', 'textiles': 'tekstil', 'retail': 'perakende', 'consumer goods': 'tüketici ürünleri',
  'logistics & supply chain': 'lojistik ve tedarik zinciri', 'transportation/trucking/railroad': 'taşımacılık', 'warehousing': 'depolama',
  'import & export': 'ithalat ve ihracat', 'wholesale': 'toptan ticaret', 'e-commerce': 'e-ticaret', 'internet': 'internet ve e-ticaret',
  'chemicals': 'kimya', 'plastics': 'plastik', 'machinery': 'makine', 'industrial automation': 'endüstriyel otomasyon',
  'automotive': 'otomotiv', 'electrical/electronic manufacturing': 'elektrik-elektronik üretimi', 'mechanical or industrial engineering': 'makine mühendisliği',
  'furniture': 'mobilya', 'cosmetics': 'kozmetik', 'packaging and containers': 'ambalaj', 'paper & forest products': 'kağıt ve orman ürünleri',
  'building materials': 'yapı malzemeleri', 'construction': 'inşaat', 'oil & energy': 'enerji', 'renewables & environment': 'yenilenebilir enerji ve çevre',
  'environmental services': 'çevre hizmetleri', 'food production': 'gıda üretimi', 'food & beverages': 'gıda ve içecek',
  'information technology & services': 'bilgi teknolojileri', 'computer software': 'yazılım', 'marketing & advertising': 'pazarlama ve reklam',
  'sporting goods': 'spor ürünleri', 'luxury goods & jewelry': 'lüks ürünler ve mücevher', 'leisure, travel & tourism': 'turizm',
  'mining & metals': 'madencilik ve metal', 'manufacturing': 'üretim', 'industrial': 'sanayi'
};
function trSector(s) {
  return String(s || '').split(/\s*[,/]\s*/).map(x => INDUSTRY_TR[x.trim().toLowerCase()] || x.trim()).filter(Boolean).join(' / ');
}

// ── Türkçe ek uyumu ──
// Şablonlar şirket adından sonra sabit ek yazar ("X'de", "X'nin"). Son sesli ve son ünsüze göre doğrusunu
// seçer: Derimod'da, Logistics'in, Süvari'de, ALFEMO'da. Kısaltmalarda en iyi tahmindir.
const TR_VOWELS = 'aeıioöuü';
// Son seslisi kalın olduğu hâlde ince ek alan adlar ve alıntı sözcükler (Kemal'e, Resul'ü, Petrol'e). Liste kısadır:
// burada olmayan benzer bir sözcükte ek kalın düşer.
const SOFT_ENDINGS = new Set(['kemal', 'cemal', 'celal', 'bilal', 'hilal', 'nihal', 'zuhal', 'ikbal', 'iclal', 'şevval', 'resul', 'hayal',
  'petrol', 'metal', 'kristal', 'mineral', 'terminal', 'kontrol', 'protokol', 'alkol', 'sembol', 'global', 'dijital', 'festival', 'saat', 'seyahat', 'şefkat']);
// Adın ek alırken okunduğu biçim (küçük harfle). Şablon mailler de asistanın yanıtı da eki buradan çeker: kural tektir.
function trSpoken(name) {
  const text = String(name == null ? '' : name).trim();
  // Kısaltmalar okunuşlarına göre çekimlenir: "A.Ş." → "a-şe" (A.Ş.'nin), "Ltd." → "limited" (Ltd.'nin değil Ltd.'in),
  // "Ltd. Şti." → "şirketi". Yalnızca ayrı yazılmış kısaltma sayılır: büyük harfle yazılmış ve "AŞ" ile biten ad
  // (BOTAŞ, AKTAŞ) sözcük gibi okunur.
  if (/(^|[^\p{L}])A\.?\s?Ş\.?\s*$/u.test(text)) return 'aşe';
  const ltd = /(^|[^\p{L}])Ltd\.?\s*(Şti\.?)?\s*$/iu.exec(text);
  if (ltd) return ltd[2] ? 'şirketi' : 'limited';
  const low = text.toLocaleLowerCase('tr-TR');
  const word = (low.match(/\p{L}+(?=[^\p{L}]*$)/u) || [''])[0];
  // İnce okunan ad, son seslisi ince söylenmiş gibi çekilir; seslisi olmayan kısa kısaltma harf harf okunur (THY'ye).
  if (SOFT_ENDINGS.has(word)) return word.replace(/[aıou](?=[^aeıioöuü]*$)/, (v) => ({ a: 'e', ı: 'i', o: 'ö', u: 'ü' }[v]));
  if (word.length <= 4 && /^[bcçdfgğhjklmnprsştvyz]+$/.test(word)) return `${word}e`;
  return low;
}
// Yalnızca eki verir. Şablonların kullandığı türler: loc -de, abl -den, gen -(n)in, dat -(y)e. Asistanın yanıtı için
// ayrıca: acc -(y)i, ins -(y)le, locki -deki, pl -ler, cop -dir.
function trSuffixOnly(name, kind) {
  const low = trSpoken(name).replace(/[^a-zçğıöşü]/g, '');
  if (!low) return kind === 'gen' ? 'in' : kind === 'dat' ? 'e' : 'de';
  let v = 'e';
  for (let i = low.length - 1; i >= 0; i--) { if (TR_VOWELS.includes(low[i])) { v = low[i]; break; } }
  const last = low[low.length - 1];
  const endsVowel = TR_VOWELS.includes(last);
  const back = 'aıou'.includes(v), rounded = 'oöuü'.includes(v);
  const d = 'çfhkpsşt'.includes(last) ? 't' : 'd', y = endsVowel ? 'y' : '';
  const two = back ? 'a' : 'e';
  const four = back ? (rounded ? 'u' : 'ı') : (rounded ? 'ü' : 'i');
  if (kind === 'loc') return `${d}${two}`;
  if (kind === 'abl') return `${d}${two}n`;
  if (kind === 'locki') return `${d}${two}ki`;
  if (kind === 'cop') return `${d}${four}r`;
  if (kind === 'gen') return `${endsVowel ? 'n' : ''}${four}n`;
  if (kind === 'acc') return `${y}${four}`;
  if (kind === 'ins') return `${y}l${two}`;
  if (kind === 'pl') return `l${two}r`;
  return `${y}${two}`; // dat
}
function trSuffix(name, kind) { return `${name}'${trSuffixOnly(name, kind)}`; }

// Asistan adı görmeden yazar ("[[r1]]'e devredildi"); kod yerine ad konunca ek de ada uydurulur. Ekin türü
// yazılışından tanınır. Tanınmayan ek, rakamla biten ad ve Latin harfi taşımayan ad olduğu gibi kalır.
const SUFFIX_FAMILY = [[/^y?[ae]$/, 'dat'], [/^y?[ıiuü]$/, 'acc'], [/^n?[ıiuü]n$/, 'gen'], [/^[dt][ae]$/, 'loc'], [/^[dt][ae]n$/, 'abl'],
  [/^[dt][ae]ki$/, 'locki'], [/^y?l[ae]$/, 'ins'], [/^l[ae]r$/, 'pl'], [/^[dt][ıiuü]r$/, 'cop']];
function trSuffixFor(name, suffix) {
  const family = SUFFIX_FAMILY.find(([re]) => re.test(suffix));
  const text = String(name || '').trim();
  if (!family || !/[a-zçğıöşü]/.test(text.toLocaleLowerCase('tr-TR')) || /\d[^\p{L}\d]*$/u.test(text)) return suffix;
  return trSuffixOnly(text, family[1]);
}

const SUFFIX_KIND = { de: 'loc', da: 'loc', te: 'loc', ta: 'loc', den: 'abl', dan: 'abl', ten: 'abl', tan: 'abl',
  nin: 'gen', 'nın': 'gen', nun: 'gen', 'nün': 'gen', in: 'gen', 'ın': 'gen', un: 'gen', 'ün': 'gen', ye: 'dat', ya: 'dat', e: 'dat', a: 'dat' };
function fixSuffixes(text, company) {
  if (!company || !text) return text;
  const esc2 = company.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(esc2 + "'(nin|nın|nun|nün|in|ın|un|ün|den|dan|ten|tan|de|da|te|ta|ye|ya|e|a)(?![\\p{L}])", 'gu');
  return text.replace(re, (m, suf) => trSuffix(company, SUFFIX_KIND[suf]));
}

// Hitap ve imza burada eklenir; böylece AI'ya kişinin adı gönderilmez ve her mailde biçim aynı kalır.
function wrapEmail(lead, subject, paragraphs) {
  const co = activeProfile().company;
  const fullName = [lead.contact_name, lead.contact_surname].filter(Boolean).join(' ');
  const formal = co.tone !== 'samimi';
  const hello = CL(formal ? `Sayın ${fullName || 'Yetkili'},` : `Merhaba ${lead.contact_name || ''},`.replace(' ,', ','));
  const signature = [co.sender_name, co.sender_title, co.name].filter(Boolean).join('\n');
  const body = `${hello}\n\n${paragraphs.join('\n\n')}\n\n${CL(formal ? 'Saygılarımla,' : 'İyi çalışmalar,')}\n${signature}`;
  return { subject: fixSuffixes(subject, lead.company_name), body: fixSuffixes(body, lead.company_name) };
}

// Her maile gönderim anında eklenen alt bilgi: gönderen kimliği ve ret (listeden çıkma) yolu.
// Mail metninde düzenlenemez; Şirket Profili'nden değişir. Sunucu da ret satırı olmayan maili göndermez.
function emailFooter() {
  const co = activeProfile().company;
  const identity = [co.legal_name || co.name, co.address, co.phone, co.website].filter(Boolean).join(' · ');
  return ['—', identity, co.registry_no ? CL(`MERSİS / VKN: ${co.registry_no}`) : '', optoutText()]
    .filter(Boolean).join('\n');
}
function withFooter(body) {
  return String(body || '').includes(optoutText()) ? body : `${String(body || '').trimEnd()}\n\n${emailFooter()}`;
}
// Gelen yanıtta alıntılanan kendi alt bilgimizi çıkarır; yoksa her alıntılı yanıt "listeden çık" sayılırdı.
function stripOwnFooter(text) {
  // Bugüne kadar kullanılmış olabilecek tüm ret metinleri, bağlantı metinleri ve çıkış adresleri ayıklanır
  // (sunucudaki optout.js → stripFooterParts ile aynı kural).
  const labels = [...new Set([unsubscribeLabel(), DEFAULT_UNSUBSCRIBE_LABEL, 'Unsubscribe', 'Tek tıkla listeden çıkmak için'])]
    .map(l => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  let t = String(text || '')
    .replace(new RegExp(`(${labels})\\s*:?\\s*<?https?:\\/\\/\\S+\\/u\\/[\\w.-]+>?`, 'gi'), ' ')
    .replace(/<?https?:\/\/\S+\/u\/[\w-]+\.[\w-]+>?/g, ' ')
    .replace(new RegExp(`^[ \\t>]*(${labels})[ \\t]*$`, 'gim'), ' ');
  const english = typeof I18N !== 'undefined' ? [I18N.content(DEFAULT_OPTOUT_TEXT, 'en'), I18N.content(LINK_OPTOUT_TEXT, 'en')] : [];
  for (const v of new Set([optoutText(), activeProfile().company.optout_text, DEFAULT_OPTOUT_TEXT, LINK_OPTOUT_TEXT, ...english].filter(Boolean))) t = t.split(v).join(' ');
  return t.split(/\n\s*—\s*\n/)[0].trim();
}

// Takip mailleri: ilk maile yanıt gelmezse aynı Gmail konuşmasına "Re:" ile gider. Günler Şirket Profili'ndeki
// "takip günleri" ayarından gelir (varsayılan 3 ve 7); her mailin penceresinden o maile özel değiştirilebilir.
function followupDays() {
  return parseFollowupDays(activeProfile().company.followup_days) || [3, 7];
}
function wrapFollowups(lead, subject, list) {
  const base = String(subject || '').replace(/^\s*(re|ynt|yanıt)\s*:\s*/i, '');
  const days = followupDays();
  return (list || []).slice(0, days.length).map((paragraphs, i) => ({
    step: i + 1, day: days[i], subject: `Re: ${base}`, body: wrapEmail(lead, base, paragraphs).body
  }));
}

// Yedek şablon (AI anahtarı yokken veya AI hata verdiğinde).
function buildEmail(lead, opts) {
  const r = activeProfile().compose(lead, opts);
  const email = wrapEmail(lead, r.subject, r.paragraphs);
  return { ...email, followups: wrapFollowups(lead, email.subject, r.followups) };
}

// AI açıksa sunucudaki Claude uç noktasıyla, değilse şablonla üretir. AI hata verirse şablona düşer
// ve hata `ai_error` olarak döner; çağıran tarafı kullanıcıya bildirir.
async function composeEmail(lead, opts) {
  if (!app.aiConfigured) return { ...buildEmail(lead, opts), engine: 'template' };
  // Kancadaki kişi adları (ör. yönlendiren kişi) Claude'a gitmez: yer tutucuyla gönderilir, dönen metinde geri konur.
  const priv = Object.entries((lead.hook && lead.hook.private) || {});
  const mask = t => priv.reduce((s, [token, name]) => String(s).split(name).join(token), t);
  const unmask = t => priv.reduce((s, [token, name]) => String(s).split(token).join(name), t);
  try {
    const res = await fetch('/api/emails/generate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lead: { company_name: lead.company_name, sector: trSector(lead.sector), title: lead.title, city: lead.city,
          employee_count: lead.employee_count, hook: lead.hook && mask(lead.hook.text), hook_custom: Boolean(lead.hook && lead.hook.type === 'custom') },
        pain: opts.painText || '', competitor: opts.carrier, variant: opts.variant,
        previous_subject: lead.ai_email_subject || '', followup_days: followupDays()
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Sunucu hatası (${res.status})`);
    const email = wrapEmail(lead, unmask(data.subject), data.paragraphs.map(unmask));
    return { ...email, followups: wrapFollowups(lead, email.subject, (data.followups || []).map(f => f.map(unmask))), engine: 'ai', model: data.model };
  } catch (e) {
    return { ...buildEmail(lead, opts), engine: 'template', ai_error: e.message };
  }
}

// İşleri en fazla `limit` eşzamanlı çalıştırır (Claude API hız sınırına takılmamak için).
async function runPool(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  });
  await Promise.all(workers);
}

// ── Sample Leads Data ──
// Kurgusal firmalar ve .example alan adları: gerçek kişilere veya firmalara mail gitmez.
const SAMPLE_LEADS = [
  { company_name:'Modazen Tekstil A.Ş.', company_domain:'modazen.example', sector:'Tekstil', employee_count:120, city:'İstanbul', address:'Merter, Güngören', contact_name:'Serkan', contact_surname:'Aydın', title:'Operasyon Müdürü', email:'serkan.aydin@modazen.example', source_channel:'Örnek veri', email_verified:'valid' },
  { company_name:'DigiTrend E-Ticaret Ltd.', company_domain:'digitrend.example', sector:'E-Ticaret', employee_count:65, city:'İstanbul', address:'Maslak, Sarıyer', contact_name:'Zeynep', contact_surname:'Korkmaz', title:'Genel Müdür', email:'zeynep.korkmaz@digitrend.example', source_channel:'Örnek veri', email_verified:'valid' },
  { company_name:'Anadolu Makine San. A.Ş.', company_domain:'anadolumakine.example', sector:'Üretim', employee_count:340, city:'Kocaeli', address:'Gebze OSB', contact_name:'Burak', contact_surname:'Çelik', title:'Satın Alma Müdürü', email:'burak.celik@anadolumakine.example', source_channel:'Örnek veri', email_verified:'valid' },
  { company_name:'Bulutsoft Yazılım', company_domain:'bulutsoft.example', sector:'Yazılım', employee_count:45, city:'İstanbul', address:'Ataşehir', contact_name:'Ayşe', contact_surname:'Yıldırım', title:'Operasyon Direktörü', email:'ayse.yildirim@bulutsoft.example', source_channel:'Örnek veri', email_verified:'valid' },
  { company_name:'Mega Ambalaj', company_domain:'megaambalaj.example', sector:'Ambalaj', employee_count:210, city:'İstanbul', address:'İkitelli, Başakşehir', contact_name:'Hakan', contact_surname:'Özdemir', title:'Genel Müdür Yardımcısı', email:'hakan.ozdemir@megaambalaj.example', source_channel:'Örnek veri', email_verified:'valid' },
  { company_name:'Ege Gıda Dağıtım', company_domain:'egegida.example', sector:'Gıda', employee_count:150, city:'İzmir', address:'Bornova', contact_name:'Fatma', contact_surname:'Şahin', title:'Lojistik Müdürü', email:'fatma.sahin@egegida.example', source_channel:'Örnek veri', email_verified:'pending' },
  { company_name:'YeniNesil Perakende A.Ş.', company_domain:'yeninesil.example', sector:'Perakende', employee_count:800, city:'İstanbul', address:'Bağcılar', contact_name:'Emre', contact_surname:'Arslan', title:'Operasyon Müdürü', email:'emre.arslan@yeninesil.example', source_channel:'Örnek veri', email_verified:'valid' },
  { company_name:'Kuzey Enerji', company_domain:'kuzeyenerji.example', sector:'Enerji', employee_count:95, city:'Ankara', address:'Çankaya', contact_name:'Deniz', contact_surname:'Kara', title:'Finans Direktörü', email:'deniz.kara@kuzeyenerji.example', source_channel:'Örnek veri', email_verified:'valid' },
];

// ── Rehberli tur ──
// Demoda ziyaretçiyi ürünün ana akışında gezdirir. Her adım bir sayfayı açar ve o sayfadaki bir kartı vurgular.
const TOUR_STEPS = [
  { page: 'dashboard', target: '#funnel-card', title: 'Kampanya hunisi',
    text: 'Örnek kampanyadaki leadlerin hangi aşamaya kadar ilerlediğini gösterir. Okların üzerindeki oran bir önceki aşamaya göredir.' },
  { page: 'dashboard', target: '#breakdown-card', title: 'Ne işe yarıyor?',
    text: 'Yanıt oranını kancaya, sektöre, unvana ya da mail motoruna göre karşılaştırın. Az gönderimli satırlar yanıltmasın diye ayrıca işaretlenir.' },
  { page: 'icp', target: '#page-icp .card', title: 'ICP: kime yazacağız?',
    text: 'Hedef sektör, unvan, bölge ve çözülen sorun burada tanımlanır. Lead skoru ve mailin içeriği bu tanıma göre şekillenir.' },
  { page: 'agent', target: '#page-agent .card', title: 'Kampanya ajanı',
    text: 'Hedefi bir cümleyle yazarsınız; ajan firmaları araştırır, kişileri arar ve gerekçeli bir liste önerir. Mail gönderemez ve kayıt yapamaz: listeyi siz içe aktarırsınız.' },
  { page: 'assistant', target: '#page-assistant .card', title: 'Asistan',
    text: 'Kampanya hakkında soru sorabilirsiniz: asistan uygulamanın kendi verisini okur, mail gönderemez ve kayıt değiştiremez. Hazır sorulardan birine tıklayın; demoda yanıtlar kayıtlı bir canlandırmadır.' },
  { page: 'pipeline', target: '#page-pipeline .card', title: 'Lead pipeline',
    text: 'Her lead ICP\'ye göre skorlanır ve mevcut müşterilerle çakışma kontrolünden geçer. Kanca yalnızca gerçek bir bilgiden üretilir; bilgi yoksa uydurulmaz.' },
  { page: 'emails', target: '#page-emails .card', title: 'İnsan onayı',
    text: 'İlk mail ve iki takip maili birlikte yazılır ve aynı pencerede onaylanır. Onaylanmayan mail gönderilmez; bu kampanyada iki mail onay bekliyor.' },
  { page: 'responses', target: '#page-responses .card', title: 'Yanıt yönetimi',
    text: 'Gelen yanıtlar sınıflandırılır, olumlu olanlar bölgeye göre temsilciye atanır ve o kişiye giden takip mailleri kendiliğinden durur.' },
  { page: 'icp', target: '#icp-learn-card', title: 'Yanıtlardan öğren',
    text: 'Gönderim sonuçlarından ICP için öneri çıkarır: hangi sektör ve unvan olumlu yanıt veriyor, hangisi vermiyor. Karttaki düğmeye basıp deneyin; öneriler yalnızca forma yazılır, kararı siz verirsiniz.' },
  { page: 'history', target: '#page-history .card', title: 'Firma geçmişi',
    text: 'Her gönderim, yanıt ve ret talebi firma bazında saklanır. Bu kayıtlar değiştirilemez ve silinemez.' }
];

// ── Main App ──
const OPTOUT_SOURCE = { gmail: 'Gmail yanıtı', manual: 'Yapıştırılan yanıt', manual_list: 'Elle eklendi', link: 'Maildeki bağlantı', simulation: 'Simülasyon' };

const app = {
  currentPage: 'dashboard',
  _historyCompanies: new Set(),
  _historyCompaniesList: [],
  _historySelected: null,
  _historyDetail: null,
  _historyFilter: '',
  currentCampaign: null,
  leads: [],
  modalLeadId: null,

  // Aktif profile göre marka, tema, metinler ve görünür alanları ayarlar.
  applyProfile() {
    const prof = activeProfile();
    const root = document.documentElement.style;
    root.setProperty('--primary', prof.accent.primary);
    root.setProperty('--primary-dark', prof.accent.dark);
    root.setProperty('--primary-light', prof.accent.light);
    document.title = prof.company.name ? `${prof.company.name} · AI Lead Gen` : 'AI Lead Gen';

    // Marka: Şirket Profili'nde logo varsa göster, yoksa yerleşik işaret + ad
    const logo = document.getElementById('brand-logo');
    document.getElementById('brand-name').textContent = prof.appName;
    document.getElementById('brand-name').style.display = '';
    document.getElementById('brand-mark').style.display = '';
    if (prof.logo) {
      logo.src = prof.logo;
    } else {
      logo.removeAttribute('src');
      logo.style.display = 'none';
    }

    // İlk kurulum: profil tamamlanana kadar diğer sayfalar kilitli
    document.body.classList.toggle('setup-mode', !prof.configured);

    // Karşılama metni
    document.getElementById('hero-title').textContent = prof.hero.title;
    document.getElementById('hero-text').textContent = prof.hero.text;

    // ICP formu etiketleri ve alanları
    document.getElementById('icp-sector').placeholder = prof.labels.sectorPlaceholder;
    document.getElementById('icp-titles').placeholder = prof.labels.titlesPlaceholder;
    document.getElementById('lbl-carrier').textContent = prof.labels.carrier;
    document.getElementById('icp-carrier').placeholder = prof.labels.carrierPlaceholder;
    document.getElementById('lbl-pain').textContent = prof.labels.pain;
    document.getElementById('icp-pain').placeholder = prof.labels.painPlaceholder;
    document.getElementById('fg-shipment-min').classList.toggle('hidden', !prof.showShipment);
    document.getElementById('fg-shipment-max').classList.toggle('hidden', !prof.showShipment);

    // Örnek veri düğmesi yalnızca demo profilinde
    document.getElementById('sample-btn').classList.toggle('hidden', !prof.showSampleData);
    document.getElementById('apollo-per-page').max = prof.maxPerPage;

    // İçerik uyarıları
    const claims = document.getElementById('claims-note');
    claims.textContent = prof.claimsNote;
    document.getElementById('customers-note').textContent = prof.customersNote;
    document.getElementById('rep-rule-note').textContent = prof.repRuleNote;

    // KPI hedef metinleri
    const tgt = v => (v ? `Hedef: %${v}+` : 'Hedef: yok (güvenilir ölçülemiyor)');
    document.getElementById('sub-delivery').textContent = tgt(prof.kpi.delivery);
    document.getElementById('sub-open').textContent = tgt(prof.kpi.open);
    document.getElementById('sub-reply').textContent = tgt(prof.kpi.reply);
  },

  init() {
    this.applyProfile();
    store.onConflict = (n) => {
      this.toast(`${n} kayıt başka bir pencerede değiştirilmişti; güncel hâli yüklendi, buradaki değişiklik uygulanmadı`, 'error');
      this.refreshAll();
    };
    document.querySelectorAll('.nav-item').forEach(item => {
      item.addEventListener('click', () => this.navigate(item.dataset.page));
    });
    document.querySelectorAll('.filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.loadLeads(btn.dataset.filter);
      });
    });
    document.getElementById('icp-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.saveICP();
    });
    document.getElementById('campaign-selector').addEventListener('change', (e) => {
      this.currentCampaign = e.target.value ? Number(e.target.value) : null;
      this.refreshAll();
    });

    document.getElementById('company-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.saveCompany();
    });

    this.loadCampaigns();
    this.loadICP();
    this.loadCompanyForm();
    this.loadExistingCustomers();
    this.loadSalesReps();
    this.checkApolloStatus();
    this.checkAiStatus();
    this.loadSuppression();
    this.checkMailStatus();
    this.loadAccount();
    this.loadAttachments();
    interactionLog.backfill();
    this.refreshHistoryCompanies();
    this.refreshAll();
    if (!activeProfile().configured) this.navigate('company');
  },

  navigate(page) {
    if (page !== 'company' && !activeProfile().configured) {
      this.toast('Önce Şirket Profili\'ni doldurup kaydedin', 'error');
      page = 'company';
    }
    this.currentPage = page;
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    document.getElementById(`page-${page}`).classList.add('active');
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    document.querySelector(`.nav-item[data-page="${page}"]`).classList.add('active');
    const titles = { company:'Şirket Profili', dashboard:'Dashboard', icp:'ICP Tanımı', pipeline:'Lead Pipeline', emails:'E-posta Kampanyası', responses:'Yanıt Yönetimi', campaigns:'Kampanyalar', reports:'Raporlar', history:'Firma Geçmişi', prospects:'Aday Havuzu', agent:'Kampanya Ajanı', assistant:'Asistan' };
    document.getElementById('page-title').textContent = titles[page] || page;
    this.refreshAll();
    // Maildeki bağlantıyla çıkışlar sunucuda kaydedilir; Yanıt Yönetimi açılırken liste tazelenir.
    if (page === 'responses' && store.serverMode) this.loadSuppression();
  },

  refreshAll() {
    this.leads = this.getFilteredLeads();
    this.renderLeadsTable();
    this.loadDashboard();
    this.loadEmailsTable();
    this.loadResponsesTable();
    this.loadCallsTable();
    this.loadReportsTable();
    this.renderCampaignIcpCard();
    this.updateNextStepButton();
    this.updateSnapshotButton();
    this.loadCampaignsPage();
    this.renderAttachments();
    if (this.currentPage === 'history') this.loadHistoryPage();
    if (this.currentPage === 'prospects') this.loadProspectsPage();
    if (this.currentPage === 'agent') this.loadAgentPage();
    if (this.currentPage === 'assistant') this.loadAssistantPage();
  },

  getFilteredLeads(statusFilter) {
    let leads = store.getLeads();
    if (this.currentCampaign) leads = leads.filter(l => l.campaign_id === this.currentCampaign);
    if (statusFilter) leads = leads.filter(l => l.status === statusFilter);
    return leads;
  },

  // Pipeline → E-posta geçiş butonu: çakışma kontrolü yapılıp temiz lead çıkana kadar pasif.
  updateNextStepButton() {
    const btn = document.getElementById('go-emails-btn');
    if (!btn) return;
    const all = this.getFilteredLeads();
    const checked = all.filter(l => l.domain_checked);
    const clean = checked.filter(l => !l.domain_conflict).length;
    btn.disabled = clean === 0;
    const noEmail = checked.filter(l => !l.domain_conflict && !l.email).length;
    btn.textContent = clean > 0 ? `E-posta Kampanyasına Geç (${clean} temiz lead${noEmail ? `, ${noEmail} e-postasız` : ''}) →` : 'E-posta Kampanyasına Geç →';
    btn.title = all.length === 0 ? 'Önce lead çekin'
      : checked.length === 0 ? 'Önce "Çakışma Kontrolü Çalıştır" ile temiz leadleri belirleyin'
      : clean === 0 ? 'Tüm leadler mevcut müşteri ile çakışıyor' : 'Mail üretimi için E-posta Kampanyası sayfasına geç';
  },

  // ── Toast ──
  toast(msg, type = 'success') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  },

  // ── Campaigns ──
  loadCampaigns() {
    const campaigns = store.getCampaigns();
    const sel = document.getElementById('campaign-selector');
    sel.innerHTML = '<option value="">Kampanya Seçin...</option>';
    campaigns.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = `${c.name} (${c.status})`;
      sel.appendChild(opt);
    });
    if (campaigns.length > 0 && !this.currentCampaign) {
      this.currentCampaign = campaigns[0].id;
      sel.value = this.currentCampaign;
    }
  },

  createCampaign() {
    document.getElementById('campaign-modal').classList.remove('hidden');
    document.getElementById('campaign-name').value = '';
    setTimeout(() => document.getElementById('campaign-name').focus(), 100);
  },

  // Kampanya oluştururken o anki ICP'nin bir kopyası kampanyaya kaydedilir; böylece
  // sonradan ICP formu değişse bile eski kampanyalar kendi ICP'siyle çalışmaya devam eder.
  _addCampaign(name, icp) {
    const campaigns = store.getCampaigns();
    const id = store.nextId(campaigns);
    campaigns.push({ id, name, status: 'active', created_at: new Date().toLocaleString(LOCALE), icp: { ...icp } });
    store.saveCampaigns(campaigns);
    this.currentCampaign = id;
    this.loadCampaigns();
    document.getElementById('campaign-selector').value = id;
    return id;
  },

  saveCampaign() {
    const name = document.getElementById('campaign-name').value.trim();
    if (!name) return this.toast('Kampanya adı girin', 'error');
    this._addCampaign(name, store.getICP());
    document.getElementById('campaign-modal').classList.add('hidden');
    this.toast('Kampanya kayıtlı ICP ile oluşturuldu');
    this.refreshAll();
  },

  // Eski (ICP kopyası olmayan) kampanyalar için kayıtlı genel ICP'ye düşer.
  getCampaignIcp(id = this.currentCampaign) {
    const c = store.getCampaigns().find(c => c.id === id);
    return (c && c.icp) || store.getICP();
  },

  // ── ICP ──
  loadICP(icp = store.getICP()) {
    document.getElementById('icp-sector').value = icp.sector || '';
    document.getElementById('icp-location').value = icp.location || 'İstanbul';
    document.getElementById('icp-shipment-min').value = icp.shipment_min || 100;
    document.getElementById('icp-shipment-max').value = icp.shipment_max || 1000;
    document.getElementById('icp-titles').value = icp.target_titles || '';
    document.getElementById('icp-carrier').value = icp.current_carrier || '';
    document.getElementById('icp-pain').value = (icp.pain_points || '').replace(/,/g, '\n');
    document.getElementById('icp-emp-min').value = icp.employee_min || '';
    document.getElementById('icp-emp-max').value = icp.employee_max || '';
    document.getElementById('icp-excluded').value = icp.excluded_sectors ?? activeProfile().icpDefaults.excluded_sectors;
  },

  readICPForm() {
    return {
      sector: document.getElementById('icp-sector').value,
      location: document.getElementById('icp-location').value,
      shipment_min: parseInt(document.getElementById('icp-shipment-min').value) || 100,
      shipment_max: parseInt(document.getElementById('icp-shipment-max').value) || 1000,
      target_titles: document.getElementById('icp-titles').value,
      current_carrier: document.getElementById('icp-carrier').value,
      pain_points: document.getElementById('icp-pain').value.replace(/\n/g, ','),
      employee_min: parseInt(document.getElementById('icp-emp-min').value) || null,
      employee_max: parseInt(document.getElementById('icp-emp-max').value) || null,
      excluded_sectors: document.getElementById('icp-excluded').value.trim()
    };
  },

  saveICP() {
    store.saveICP(this.readICPForm());
    this.toast('ICP kaydedildi. Yeni açacağınız kampanyalar bu ICP ile başlar; mevcut kampanyalar etkilenmez');
    this.updateStep(1, 'done');
  },

  createCampaignFromICP() {
    const nameEl = document.getElementById('icp-campaign-name');
    const name = nameEl.value.trim();
    if (!name) { nameEl.focus(); return this.toast('Yeni kampanya için bir ad girin', 'error'); }
    const icp = this.readICPForm();
    store.saveICP(icp);
    this._addCampaign(name, icp);
    nameEl.value = '';
    this.updateStep(1, 'done');
    this.toast(`"${name}" kampanyası bu ICP ile oluşturuldu`);
    this.navigate('pipeline');
  },

  loadCampaignIcpToForm() {
    if (!this.currentCampaign) return this.toast('Önce bir kampanya seçin', 'error');
    this.loadICP(this.getCampaignIcp());
    this.toast('Kampanyanın ICP\'si forma yüklendi');
  },

  applyFormIcpToCampaign() {
    if (!this.currentCampaign) return this.toast('Önce bir kampanya seçin', 'error');
    const campaigns = store.getCampaigns();
    const c = campaigns.find(c => c.id === this.currentCampaign);
    if (!c) return;
    c.icp = this.readICPForm();
    store.saveCampaigns(campaigns);
    this.toast('Formdaki ICP seçili kampanyaya uygulandı. Mevcut mailleri güncellemek için "Yeniden Üret" kullanın');
    this.refreshAll();
  },

  renderCampaignIcpCard() {
    const el = document.getElementById('campaign-icp-summary');
    if (!el) return;
    const c = store.getCampaigns().find(c => c.id === this.currentCampaign);
    if (!c) { el.innerHTML = '<span style="color:var(--text-secondary)">Kampanya seçilmedi. Yukarıdaki formdan ICP tanımlayıp yeni kampanya oluşturabilirsiniz.</span>'; return; }
    const icp = c.icp || store.getICP();
    const row = (k, v) => `<tr><td style="width:160px;color:var(--text-secondary)">${k}</td><td>${esc(v || '-')}</td></tr>`;
    el.innerHTML = `
      <p style="margin-bottom:8px"><strong>${esc(c.name)}</strong>${c.icp ? '' : ' <span class="badge badge-pending">kayıtlı ICP yok, genel ICP kullanılıyor</span>'}</p>
      <table><tbody>
        ${row('Sektör', icp.sector)}${row('Lokasyon', icp.location)}${row('Hedef unvanlar', icp.target_titles)}
        ${row('Çalışan sayısı', (icp.employee_min || icp.employee_max) ? `${icp.employee_min || '-'} – ${icp.employee_max || '-'}` : '')}${row('Dışlanan sektörler', icp.excluded_sectors)}${row('Rakip / tedarikçi', icp.current_carrier)}${row('Acı noktaları', (icp.pain_points || '').split(',').join(' · '))}
      </tbody></table>`;
  },

  // ── Şirket Profili ──
  _companyFields: ['name', 'website', 'offering', 'description', 'value_props', 'proof_points', 'cta', 'tone', 'language', 'sender_name', 'sender_title', 'sending_domain', 'reps', 'rep_rule', 'followup_days', 'notify_email', 'goal_target', 'goal_metric', 'meeting_stage', 'weekly_digest', 'unsubscribe_label', 'accent',
    'legal_name', 'registry_no', 'address', 'phone', 'optout_text'],

  // ── Web sitesinden profil önerisi ──
  // Claude şirketin sitesini okur ve alanlar için öneri getirir. Öneri forma kullanıcının seçtiği kadarıyla yazılır,
  // profil ancak "Kaydet" ile değişir. Kanıt adayları maillerde rakam olarak kullanılacağı için önceden seçili gelmez.
  _site: null,
  _sitePicked: new Set(),
  _siteFields: [['name', 'Şirket adı'], ['offering', 'Ne sunuyorsunuz'], ['description', 'Kime, hangi sorunu çözüyorsunuz'], ['value_props', 'Öne çıkan faydalar']],

  async fillFromWebsite() {
    const url = document.getElementById('co-website').value.trim();
    if (!url) return this.toast('Önce web sitesi adresini yazın', 'error');
    if (!confirm('Claude web sitenizi okuyup profil alanları için öneri hazırlayacak.\n\nBir dakika kadar sürebilir. Web araması ve Claude kullanımı ücretlidir.\n\nDevam edilsin mi?')) return;
    this.toast('Claude web sitenizi okuyor… Bu bir dakika kadar sürebilir', 'info');
    let data;
    try {
      const res = await fetch('/api/company/from-website', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'Site okunamadı', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı ya da işlem zaman aşımına uğradı', 'error'); }
    const s = data.suggestion;
    if (!s || !(s.offering || s.description || (s.value_props || []).length || (data.proof_candidates || []).length)) return this.toast('Siteden kullanılabilir bilgi çıkarılamadı', 'info');
    this._site = data;
    const value = f => (Array.isArray(s[f]) ? s[f].join('\n') : s[f] || '');
    // Yalnızca formda boş olan alanların önerisi seçili gelir: kullanıcının yazdığının üzerine kendiliğinden yazılmaz.
    this._sitePicked = new Set(this._siteFields.map(([f]) => f).filter(f => value(f) && !document.getElementById(`co-${f}`).value.trim()));
    this.renderSiteSuggest();
  },

  renderSiteSuggest() {
    const box = document.getElementById('site-suggest');
    const d = this._site;
    if (!d) { box.innerHTML = ''; return; }
    const safeUrl = u => (/^https?:\/\//i.test(u || '') ? u : '');
    const check = key => `<input type="checkbox" style="width:auto;margin-top:3px" ${this._sitePicked.has(key) ? 'checked' : ''} onchange="app.toggleSitePick(${jsArg(key)}, this.checked)">`;
    const s = d.suggestion;
    const fields = this._siteFields.map(([f, label]) => {
      const v = Array.isArray(s[f]) ? s[f].join('\n') : s[f] || '';
      return v ? `<label style="display:flex;gap:10px;align-items:flex-start;margin:8px 0;font-weight:400">${check(f)}<span><strong>${label}</strong><br><span data-no-i18n style="white-space:pre-line">${esc(v)}</span></span></label>` : '';
    }).join('');
    const proofs = (d.proof_candidates || []).map((p, i) => `<label style="display:flex;gap:10px;align-items:flex-start;margin:8px 0;font-weight:400">${check(`proof:${i}`)}<span><span data-no-i18n>${esc(p.text)}</span>
      <span style="font-size:13px;color:${p.source_verified ? '#047857' : '#b45309'}">${p.source_verified ? '✓ sitede görüldü' : '⚠ kaynak doğrulanamadı'}</span>
      ${safeUrl(p.source_url) ? `<a href="${esc(safeUrl(p.source_url))}" target="_blank" rel="noopener noreferrer" style="font-size:13px">kaynağı aç</a>` : ''}</span></label>`).join('');
    box.innerHTML = `<div class="card" style="margin:8px 0 16px;border:1px solid var(--border)"><div class="card-body">
      <strong>Web sitesinden öneri</strong>
      <p style="color:var(--text-secondary);margin:6px 0 10px">Öneriler sitenizdeki metinden çıkarıldı. Seçtikleriniz forma yazılır; profil siz kaydedene kadar değişmez.</p>
      ${fields}
      ${proofs ? `<p style="margin:14px 0 4px"><strong>Kanıtlanmış bilgi adayları</strong></p>
      <p style="color:var(--text-secondary);margin:0 0 6px">Bunlar maillerde rakam ve referans olarak kullanılır. Doğru olduğundan emin olduklarınızı kendiniz seçin.</p>${proofs}` : ''}
      <div style="display:flex;gap:8px;margin-top:12px">
        <button type="button" class="btn btn-primary btn-sm" onclick="app.applySiteSuggestion()">Seçilenleri forma yaz</button>
        <button type="button" class="btn btn-outline btn-sm" onclick="app.dismissSiteSuggestion()">Vazgeç</button>
      </div></div></div>`;
  },

  toggleSitePick(key, on) {
    if (on) this._sitePicked.add(key); else this._sitePicked.delete(key);
  },

  applySiteSuggestion() {
    const d = this._site;
    if (!d) return;
    const s = d.suggestion;
    for (const [f] of this._siteFields) {
      if (this._sitePicked.has(f)) document.getElementById(`co-${f}`).value = Array.isArray(s[f]) ? s[f].join('\n') : s[f] || '';
    }
    // Kanıtlar mevcut satırların altına eklenir; aynı satır ikinci kez yazılmaz.
    const el = document.getElementById('co-proof_points');
    const lines = el.value.split('\n').map(x => x.trim()).filter(Boolean);
    (d.proof_candidates || []).forEach((p, i) => { if (this._sitePicked.has(`proof:${i}`) && !lines.includes(p.text)) lines.push(p.text); });
    el.value = lines.join('\n');
    this.dismissSiteSuggestion();
    this.toast('Seçilenler forma yazıldı. Gözden geçirip "Şirket Profilini Kaydet" ile kaydedin', 'info');
  },

  dismissSiteSuggestion() {
    this._site = null;
    this._sitePicked = new Set();
    this.renderSiteSuggest();
  },

  loadCompanyForm() {
    const co = activeProfile().company;
    this._companyFields.forEach(f => { const el = document.getElementById(`co-${f}`); if (el) el.value = co[f] || ''; });
    // Ret metni özel yazılmadıysa o an geçerli olan (bağlantılı ya da yanıtla çıkış) metin gösterilir.
    const opt = document.getElementById('co-optout_text');
    if (opt) opt.value = optoutText();
    this._pendingLogo = co.logo || '';
    this._renderLogoPreview();
    document.getElementById('company-welcome').classList.toggle('hidden', activeProfile().configured);
  },

  _renderLogoPreview() {
    const box = document.getElementById('co-logo-preview');
    box.innerHTML = this._pendingLogo
      ? `<img src="${this._pendingLogo}" alt="Logo"><button type="button" class="btn btn-outline btn-sm" onclick="app.removeLogo()">Logoyu kaldır</button>`
      : '<span style="color:var(--text-secondary);font-size:14px">Logo yok — menüde şirket adı görünür.</span>';
  },

  // Logo tarayıcıda en fazla 320×120 piksele küçültülüp PNG olarak saklanır (veritabanını şişirmesin).
  pickLogo(input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    if (!/^image\//.test(file.type)) return this.toast('Lütfen bir görsel dosyası seçin', 'error');
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 320 / img.width, 120 / img.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      this._pendingLogo = canvas.toDataURL('image/png');
      URL.revokeObjectURL(img.src);
      this._renderLogoPreview();
    };
    img.onerror = () => this.toast('Görsel okunamadı', 'error');
    img.src = URL.createObjectURL(file);
  },

  removeLogo() {
    this._pendingLogo = '';
    this._renderLogoPreview();
  },

  saveCompany() {
    const co = { ...activeProfile().company };
    this._companyFields.forEach(f => { const el = document.getElementById(`co-${f}`); if (el) co[f] = el.value.trim(); });
    co.logo = this._pendingLogo || '';
    // Hazır metinlerden biri ya da boşsa "otomatik" olarak saklanır; yalnızca kullanıcının kendi yazdığı metin sabitlenir.
    if (isStockUnsubscribeLabel(co.unsubscribe_label, co.language)) co.unsubscribe_label = '';
    if (isStockOptoutText(co.optout_text)) co.optout_text = '';
    else if (co.optout_text && !/listeden çık|abonelik|almak istemiyorsanız|unsubscribe/i.test(co.optout_text)) {
      return this.toast('Ret metni, alıcının nasıl listeden çıkacağını açıkça söylemeli (örn. "aşağıdaki bağlantıdan listeden çıkabilirsiniz")', 'error');
    }
    if (parseFollowupDays(co.followup_days) === null) return this.toast('Takip günleri en fazla iki sayı olmalı, artan sırada ve 1–60 arasında (ör. "3, 7")', 'error');
    co.followup_days = parseFollowupDays(co.followup_days).join(', ');
    if (String(co.goal_target || '').trim() && !/^[1-9]\d{0,4}$/.test(String(co.goal_target).trim())) return this.toast('Çeyrek hedefi pozitif bir tam sayı olmalı (ör. 20)', 'error');
    co.goal_target = String(co.goal_target || '').trim();
    const badNotify = co.notify_email.split(/[,;\s]+/).filter(Boolean).find(e => !EMAIL_OK.test(e));
    if (badNotify) return this.toast(`Bildirim e-postası geçersiz: "${badNotify}"`, 'error');
    // Temsilci satırı "Ad Soyad, e-posta, bölge" biçimindedir. Virgülsüz yazılan satırın tamamı ad sayılır ve e-posta
    // boş kalır; devir ve iç bildirim o zaman sessizce çalışmaz, o yüzden kaydetmeden önce yakalanır.
    for (const line of co.reps.split('\n').map(s => s.trim()).filter(Boolean)) {
      const [name, email = ''] = line.split(',').map(s => s.trim());
      if (name.includes('@') || line.split(',').slice(2).some(x => x.includes('@'))) return this.toast(`Temsilci satırı "${line.slice(0, 60)}" ayrıştırılamadı: ad, e-posta ve bölgeyi virgülle ayırın (ör. "Ayşe Demir, ayse@acme.com.tr, İstanbul")`, 'error');
      if (email && !EMAIL_OK.test(email)) return this.toast(`Temsilci satırı "${line.slice(0, 60)}": e-posta adresi geçersiz`, 'error');
    }
    if (!['region', 'sector', 'balanced'].includes(co.rep_rule)) co.rep_rule = 'region';
    const missing = [['name', 'Şirket adı'], ['offering', 'Ne sunuyorsunuz'], ['sender_name', 'Gönderen adı']].filter(([f]) => !co[f]).map(([, l]) => l);
    if (missing.length) return this.toast(`Zorunlu alanlar: ${missing.join(', ')}`, 'error');
    const badRep = co.reps.split('\n').map(s => s.trim()).filter(Boolean).find(l => { const e = (l.split(',')[1] || '').trim(); return e && !EMAIL_OK.test(e); });
    if (badRep) return this.toast(`Temsilci satırındaki e-posta geçersiz: "${badRep}"`, 'error');
    const firstSetup = !activeProfile().configured;
    store.saveCompany(co);
    this.applyProfile();
    this.loadCompanyForm();
    this.loadSalesReps();
    this.renderCalculator(true);
    if (!co.address) this.toast('Not: Gerçek gönderim için "Gönderen kimliği" bölümünde adres gerekli', 'info');
    if (firstSetup) {
      this.toast('Şirket profili kaydedildi. Şimdi hedef müşteri profilinizi (ICP) tanımlayın');
      this.navigate('icp');
    } else {
      this.toast('Şirket profili kaydedildi. Mevcut mailleri güncellemek için "Yeniden Üret" kullanın');
    }
  },

  async factoryReset() {
    const typed = prompt('Şirket Profili, kampanyalar, leadler ve Gmail bağlantısı silinecek, oturum kapanacak. Bu işlem geri alınamaz.\n\nOnaylamak için SIFIRLA yazın:');
    if (typed === null) return;
    if (typed.trim().toLocaleUpperCase('tr-TR') !== 'SIFIRLA') return this.toast('Onay metni eşleşmedi; hiçbir şey silinmedi', 'error');
    try {
      const res = await fetch('/api/admin/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'SIFIRLA' }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'Sıfırlama başarısız', 'error');
      // Bu tarayıcıdaki kopyalar da silinir; diğer tarayıcılar reset_at işaretini görünce kendi kopyalarını bırakır.
      Object.keys(localStorage).filter(k => k.startsWith('alg_')).forEach(k => localStorage.removeItem(k));
      location.href = data.auth_enabled ? '/login.html' : '/';
    } catch { this.toast('Sunucuya ulaşılamadı', 'error'); }
  },

  async checkAiStatus() {
    try {
      const res = await fetch('/api/ai/status');
      const data = await res.json();
      this.aiConfigured = Boolean(data.configured);
      this.aiModel = data.model;
      this.aiUsed = data.used_24h || 0;
      this.aiLimit = data.daily_limit || 0;
    } catch { this.aiConfigured = false; }
    const researchBtn = document.getElementById('research-btn');
    if (researchBtn) researchBtn.classList.toggle('hidden', !this.aiConfigured);
    const el = document.getElementById('ai-status');
    if (el) {
      el.innerHTML = this.aiConfigured
        ? `<span class="badge badge-clean">AI açık</span> Mailler Claude ile kişiye özel yazılır (<code>${esc(this.aiModel)}</code>). Son 24 saat: ${this.aiUsed}/${this.aiLimit} AI işlemi (mail + yanıt sınıflandırma); sınır dolunca şablon ve kurallar kullanılır.`
        : '<span class="badge badge-pending">Şablon modu</span> <code>.env</code> içine <code>ANTHROPIC_API_KEY</code> eklenene kadar mailler Şirket Profili\'nden basit bir şablonla üretilir.';
    }
  },

  // ── Existing Customers ──
  loadExistingCustomers() {
    const customers = store.getExistingCustomers();
    document.getElementById('existing-customers-table').innerHTML = customers.map(c =>
      `<tr><td>${esc(c.company_name)}</td><td>${esc(c.domain || '-')}</td><td>${esc(c.sector || '-')}</td><td>${esc(c.city || '-')}</td></tr>`
    ).join('');
  },

  importCustomersCsv(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const rows = parseCsv(String(reader.result || '').replace(/^\uFEFF/, ''));
      input.value = '';
      if (rows.length === 0) return this.toast('CSV boş görünüyor', 'error');
      const head = rows[0].map(h => h.trim().toLocaleLowerCase('tr-TR'));
      const find = (...names) => head.findIndex(h => names.some(n => h.includes(n)));
      const hasHeader = find('firma', 'şirket', 'sirket', 'company', 'ad') !== -1 || find('domain', 'web', 'site') !== -1;
      const ci = { name: 0, domain: 1, sector: 2, city: 3 };
      if (hasHeader) {
        ci.name = find('firma', 'şirket', 'sirket', 'company', 'ad');
        ci.domain = find('domain', 'web', 'site');
        ci.sector = find('sektör', 'sektor', 'sector');
        ci.city = find('şehir', 'sehir', 'city', 'il');
      }
      const existing = store.getExistingCustomers();
      const known = new Set(existing.map(c => (c.domain || '').toLowerCase()));
      let id = store.nextId(existing);
      let added = 0, skipped = 0;
      for (const r of rows.slice(hasHeader ? 1 : 0)) {
        const name = (r[ci.name] || '').trim();
        const domain = normalizeDomain(r[ci.domain]);
        if (!name && !domain) continue;
        if (domain && known.has(domain)) { skipped++; continue; }
        if (domain) known.add(domain);
        existing.push({ id: id++, company_name: name || domain, domain,
          sector: ci.sector >= 0 ? (r[ci.sector] || '').trim() : '', city: ci.city >= 0 ? (r[ci.city] || '').trim() : '' });
        added++;
      }
      store.saveExistingCustomers(existing);
      this.loadExistingCustomers();
      this.toast(`${added} müşteri eklendi${skipped ? `, ${skipped} tanesi zaten listede olduğu için atlandı` : ''}`);
    };
    reader.readAsText(file, 'utf-8');
  },

  // HubSpot'ta "müşteri" aşamasındaki firmaları listeye ekler (domain ya da ad ile zaten varsa atlanır).
  async importCrmCustomers() {
    this.toast('HubSpot\'tan müşteriler alınıyor…', 'info');
    let data;
    try {
      const res = await fetch('/api/crm/customers');
      data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'HubSpot\'tan alınamadı', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const existing = store.getExistingCustomers();
    const domains = new Set(existing.map(c => normalizeDomain(c.domain)).filter(Boolean));
    let id = store.nextId(existing);
    let added = 0, skipped = 0;
    for (const c of data.customers || []) {
      const domain = normalizeDomain(c.domain);
      if ((domain && domains.has(domain)) || (!domain && existing.some(x => companyNamesMatch(x.company_name, c.company_name)))) { skipped++; continue; }
      if (domain) domains.add(domain);
      existing.push({ id: id++, company_name: c.company_name, domain, sector: c.sector || '', city: c.city || '', source: 'hubspot' });
      added++;
    }
    store.saveExistingCustomers(existing);
    this.loadExistingCustomers();
    this.toast(`HubSpot: ${added} müşteri eklendi${skipped ? `, ${skipped} tanesi zaten listedeydi` : ''}${data.truncated ? ' (ilk 1000 kayıt alındı)' : ''}. Leadleri yeniden elemek için "Çakışma Kontrolü Çalıştır"a basın`, added || skipped ? 'success' : 'info');
  },

  clearCustomers() {
    if (!confirm('Mevcut müşteri listesi tamamen boşaltılacak. Devam edilsin mi?')) return;
    store.saveExistingCustomers([]);
    this.loadExistingCustomers();
    this.toast('Mevcut müşteri listesi temizlendi');
  },

  // ── Sales Reps ──
  loadSalesReps() {
    const reps = store.getSalesReps();
    document.getElementById('reps-table').innerHTML = reps.length ? reps.map(r =>
      `<tr><td>${esc(r.name)}</td><td>${esc(r.email || '-')}</td><td>${esc(r.region || '-')}</td></tr>`
    ).join('') : '<tr><td colspan="3" style="color:var(--text-secondary)">Temsilci yok — Şirket Profili\'nden ekleyin</td></tr>';
    document.getElementById('rep-rule-note').textContent = activeProfile().repRuleNote;
  },

  // ── Leads ──
  loadLeads(statusFilter) {
    this.leads = this.getFilteredLeads(statusFilter);
    this.renderLeadsTable();
  },

  renderLeadsTable() {
    const tbody = document.getElementById('leads-table');
    const empty = document.getElementById('leads-empty');
    // Araştırmayla ya da alan adıyla eklenmiş, kişisi olmayan firmalar: ne yapılacağı kalıcı olarak yazılır.
    const noContact = store.getLeads().filter(l => l.campaign_id === this.currentCampaign && !l.email && !l.sent_at).length;
    const nc = document.getElementById('no-contact-note');
    if (nc) {
      nc.classList.toggle('hidden', !noContact);
      nc.textContent = noContact ? `${noContact} firmanın kişisi yok; bu firmalara mail üretilemez. `
        + (this._hunterConfigured ? 'Yukarıdaki "Kişi Bul" ile karar vericiyi arayın ya da satırdaki "E-posta ekle" ile kişiyi elle girin.'
          : 'AI araştırması yalnızca firma bulur, kişi ve e-posta bulmaz. Satırdaki "E-posta ekle" ile kişiyi elle girin; otomatik bulmak için Hunter anahtarı (HUNTER_API_KEY) eklenmeli.') : '';
    }
    if (this.leads.length === 0) {
      tbody.innerHTML = '';
      empty.classList.remove('hidden');
    } else {
      empty.classList.add('hidden');
      // Her lead kendi kampanyasının ICP'sine göre puanlanır; en uyumlu lead üstte.
      const icps = {};
      const scored = this.leads.map(l => {
        icps[l.campaign_id] = icps[l.campaign_id] || this.getCampaignIcp(l.campaign_id);
        return { l, sc: scoreLead(l, icps[l.campaign_id]) };
      }).sort((a, b) => b.sc.score - a.sc.score);
      tbody.innerHTML = scored.map(({ l, sc }) => `
        <tr>
          <td><strong>${esc(l.company_name)}</strong>${l.data_source === 'apollo' ? ' <span class="badge badge-clean" style="font-size:12px">Apollo</span>' : ''}${this._historyCompanies.has(companyKey(l)) ? ` <button class="link-btn" style="font-size:12px" title="Bu firmayla önceki kampanyalardaki yazışmalar" onclick="app.openCompanyHistory(${jsArg(companyKey(l))})">📁 Geçmiş</button>` : ''}${l.email_source === 'lusha' ? ` <span class="badge badge-clean" style="font-size:12px" title="E-posta Lusha'dan geldi${l.email_confidence ? ` (güven: ${esc(l.email_confidence)})` : ''}">Lusha</span>` : ''}${l.hook ? ` <span title="Kanca: ${esc(l.hook.evidence)}">🎯</span>` : ''}
            <div style="font-family:ui-monospace,Menlo,monospace;font-size:13px;color:var(--text-secondary)">${esc(l.company_domain || '-')}</div></td>
          <td><span class="badge ${scoreBadge(sc.score)}" style="cursor:pointer;font-size:14px" title="Neden bu skor? Detay için tıklayın" onclick="app.openLeadModal(${l.id})">${sc.score}</span></td>
          <td>${esc(l.sector || '-')}</td>
          <td>${l.contact_name || l.contact_surname ? `<strong>${esc(l.contact_name)} ${esc(l.contact_surname || '')}</strong>` : `<span style="color:var(--text-secondary)">${esc(l.contact_note ? `kişi yok (${l.contact_note})` : 'kişi henüz bulunmadı')}</span>`}${l.contact_title_match === false ? ' <span title="Bulunan kişinin unvanı hedef unvanlarla tam uyuşmuyor; göndermeden önce kontrol edin" style="color:#b45309">⚠</span>' : ''}${l.contact_left ? ' <span class="badge badge-conflict" style="font-size:12px" title="Kişi şirketten ayrıldı; bu kişiye mail üretilmez ve gönderilmez">Ayrıldı</span>' : ''}${this.isSuppressed(l.email) ? ' <span class="badge badge-conflict" style="font-size:12px" title="Bu kişi listeden çıktı; bir daha mail gönderilmez">Listeden çıktı</span>' : ''}
            <div style="font-size:13.5px;color:var(--text-secondary)">${esc(l.title || '-')}</div></td>
          ${this.emailCell(l)}
          <td>${l.domain_checked ? (l.domain_conflict ? `<span class="badge badge-conflict"${l.already_contacted ? ` title="Bu kişiye ${esc(l.already_contacted.sent_at)} tarihinde başka bir kayıttan yazıldı"` : ''}>${l.suppressed ? 'Ret listesinde' : l.already_contacted ? 'Daha önce yazıldı' : 'Çakışma'}</span>` : '<span class="badge badge-clean">Temiz</span>') : '<span class="badge badge-pending">Bekliyor</span>'}</td>
          <td><span class="badge badge-${esc(l.status)}">${this.statusLabel(l.status)}</span></td>
          <td>${l.ai_email_content ? `<button class="btn btn-sm btn-outline" onclick="app.openEmailModal(${l.id})">Görüntüle</button>` : ''}</td>
        </tr>
      `).join('');
    }
    document.getElementById('lead-count').textContent = `${this.leads.length} lead`;
  },

  openLeadModal(id) {
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead) return;
    const sc = scoreLead(lead, this.getCampaignIcp(lead.campaign_id));
    const rows = sc.items.map(i => `
      <tr>
        <td style="width:22px">${i.max ? (i.ok ? '✓' : '✗') : '⚠'}</td>
        <td style="width:110px"><strong>${esc(i.label)}</strong></td>
        <td>${esc(i.note)}</td>
        <td style="text-align:right;white-space:nowrap">${i.max ? `${i.points}/${i.max}` : ''}</td>
      </tr>`).join('');
    const h = lead.hook;
    const hookHtml = h
      ? `<div style="padding:10px 12px;border-radius:6px;background:#ecfdf5;line-height:1.55">🎯 <strong>${esc(HOOK_LABEL[h.type] || h.type)}</strong><br>${esc(h.text)}<br><span style="color:var(--text-secondary)">Kanıt: ${esc(h.evidence)} · Kaynak: ${esc(h.source)} · ${esc(h.retrieved_at || '')}</span></div>`
      : `<div style="padding:10px 12px;border-radius:6px;background:#f1f5f9;line-height:1.55">Kanca yok: ${lead.signals || lead.data_source === 'apollo' ? 'Apollo verisinde mailde kullanılabilecek bir tetikleyici (yeni göreve başlama, çalışan artışı vb.) bulunamadı.' : lead.signals_checked ? 'Bu kişi Apollo\'da bulunamadı.' : 'Bu lead için henüz sinyal aranmadı.'} Mail genel bir açılışla yazılır; isterseniz kendi bildiğiniz bir bilgiyi kanca olarak yazabilirsiniz.</div>`;
    const canEditHook = ['candidate', 'email_ready'].includes(lead.status);
    const hookTools = `${canEditHook ? `<div style="margin-top:8px"><button class="btn btn-outline btn-sm" onclick="app.editHook(${lead.id})">${h && h.type === 'custom' ? 'Kendi kancanı düzenle' : 'Kendi kancanı yaz'}</button></div>` : ''}${lead.apollo_company_note ? `<div style="margin-top:8px;color:#b45309">⚠ Apollo'ya göre bu kişi şu an <strong>${esc(lead.apollo_company_note)}</strong> şirketinde görünüyor. Şirketten ayrılmış olabilir; göndermeden önce kontrol edin.</div>` : ''}`;
    const sig = lead.signals || {};
    const pct = v => (typeof v === 'number' ? `%${Math.round(v * 100)}` : '-');
    const sigRows = lead.signals ? [
      ['Çalışan sayısı', sig.employee_count || '-'], ['12 aylık çalışan artışı', pct(sig.headcount_growth_12m)],
      ['6 aylık çalışan artışı', pct(sig.headcount_growth_6m)], ['Kuruluş yılı', sig.founded_year || '-'],
      ['Görevde (ay)', sig.months_in_role ?? '-'], ['Kıdem', sig.seniority || '-']
    ].map(([k, v]) => `<tr><td style="color:var(--text-secondary);width:200px">${esc(k)}</td><td>${esc(String(v))}</td></tr>`).join('') : '';
    const linkedin = lead.linkedin_url && /^https?:\/\//.test(lead.linkedin_url)
      ? `<a href="${esc(lead.linkedin_url)}" target="_blank" rel="noopener">LinkedIn profili</a>` : '';
    document.getElementById('lead-modal-title').textContent = `${lead.company_name} — Uyum Skoru ${sc.score}/100`;
    document.getElementById('lead-modal-body').innerHTML = `
      <p style="margin-bottom:12px">${esc(lead.contact_name)} ${esc(lead.contact_surname || '')} · ${esc(lead.title || '-')} ${linkedin ? '· ' + linkedin : ''}</p>
      <div class="btn-group" style="margin-bottom:14px;align-items:center;flex-wrap:wrap">
        ${lead.contact_left
          ? `<span class="badge badge-conflict">Şirketten ayrıldı</span> <button class="btn btn-outline btn-sm" onclick="app.setContactLeft(${lead.id}, false)">Ayrıldı işaretini geri al</button>`
          : `<button class="btn btn-outline btn-sm" onclick="app.setContactLeft(${lead.id}, true)" title="Kişiye artık mail üretilmez/gönderilmez; firma geçmişi korunur">Kişi şirketten ayrıldı</button>`}
        <button class="btn btn-outline btn-sm" onclick="document.getElementById('lead-modal').classList.add('hidden'); app.openCompanyHistory(${jsArg(companyKey(lead))})">Firma geçmişi</button>
        ${this._crmConfigured ? `<button class="btn btn-outline btn-sm" onclick="app.crmSyncManual(${lead.id})" title="Firma ve kişi HubSpot'a eklenir ya da güncellenir">HubSpot'a aktar</button>${lead.crm && lead.crm.contact_id ? ' <span class="badge badge-clean">HubSpot\'ta</span>' : ''}` : ''}
      </div>
      <h4 style="margin:0 0 6px">Neden bu skor?</h4>
      <table style="margin-bottom:16px"><tbody>${rows}</tbody></table>
      ${lead.research ? `<h4 style="margin:0 0 6px">Web araştırması</h4>
        <div style="padding:10px 12px;border-radius:6px;background:#eff6ff;line-height:1.55;margin-bottom:16px">
          <strong>Neden uygun:</strong> ${esc(lead.research.why_fit || '-')}
          ${lead.research.signal ? `<br><strong>Güncel gelişme:</strong> ${esc(lead.research.signal)}` : ''}
          <br><span style="color:var(--text-secondary)">${/^https?:\/\//i.test(lead.research.source_url || '') ? `<a href="${esc(lead.research.source_url)}" target="_blank" rel="noopener noreferrer">Kaynağı aç</a> · ` : ''}${lead.research.source_verified ? 'kaynak aramada görüldü' : 'kaynak doğrulanamadı; bilgiyi kullanmadan önce kontrol edin'} · ${esc(lead.research.found_at || '')}</span>
          ${lead.research.signal && ['candidate', 'email_ready'].includes(lead.status) ? `<div style="margin-top:8px"><button class="btn btn-outline btn-sm" onclick="app.useResearchSignal(${lead.id})">Bu gelişmeyi kanca yap</button></div>` : ''}
        </div>` : ''}
      <h4 style="margin:0 0 6px">Mailde kullanılacak kanca</h4>
      ${hookHtml}
      ${hookTools}
      ${sigRows ? `<h4 style="margin:16px 0 6px">Apollo sinyalleri</h4><table><tbody>${sigRows}</tbody></table>` : ''}`;
    document.getElementById('lead-modal').classList.remove('hidden');
  },

  // ── Kişi ayrıldı işareti ──
  // Aynı firmadaki aynı kişinin tüm leadlerine (tüm kampanyalar) uygulanır. Mail üretimi ve
  // gönderimi bu kişileri atlar; geçmişe "contact_left" olayı eklenir, eski kayıtlar silinmez.
  _applyContactLeft(ck, pk, left) {
    const all = store.getLeads();
    let n = 0;
    const ids = [];
    all.forEach(l => { if (companyKey(l) === ck && contactKey(l) === pk) { l.contact_left = left || undefined; ids.push(l.id); n++; } });
    if (n) store.saveLeads(all);
    if (left) ids.forEach(id => this.cancelSequence(id, 'kişi ayrıldı', true));
  },

  async setContactLeft(id, left) {
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead) return;
    const name = `${lead.contact_name} ${lead.contact_surname || ''}`.trim();
    if (left && !confirm(`${name} (${lead.company_name}) şirketten ayrıldı olarak işaretlensin mi?\n\nBu kişiye artık mail üretilmez ve gönderilmez. Firmayla olan yazışma geçmişi silinmez.`)) return;
    this._applyContactLeft(companyKey(lead), contactKey(lead), left);
    this.toast(left ? `${name} ayrıldı olarak işaretlendi; firma geçmişi korunuyor` : `${name} için ayrıldı işareti geri alındı`);
    this.refreshAll();
    this.openLeadModal(id);
    await interactionLog.log([interactionLog.event(lead, left ? 'contact_left' : 'contact_active', { direction: 'internal', rep: '' })]);
  },

  async setHistoryContactLeft(pk, left) {
    const d = this._historyDetail;
    const c = d && d.contacts.find(x => x.contact_key === pk);
    if (!c) return;
    const name = c.contact_name || c.contact_email || 'Kişi';
    if (left && !confirm(`${name} (${d.company_name}) şirketten ayrıldı olarak işaretlensin mi?\n\nBu kişiye artık mail üretilmez ve gönderilmez. Firmayla olan yazışma geçmişi silinmez.`)) return;
    this._applyContactLeft(d.key, pk, left);
    const at = new Date().toLocaleString(LOCALE);
    const type = left ? 'contact_left' : 'contact_active';
    await interactionLog.log([{
      profile_id: store.profileId, company_key: d.key, company_name: d.company_name, company_domain: d.company_domain,
      contact_key: pk, contact_name: c.contact_name || '', contact_title: c.contact_title || '', contact_email: c.contact_email || '',
      event_type: type, direction: 'internal', occurred_at: trDateToIso(at), dedupe_key: `${store.profileId}:${type}:${pk}:${at}`
    }]);
    this.toast(left ? `${name} ayrıldı olarak işaretlendi; firma geçmişi korunuyor` : `${name} için ayrıldı işareti geri alındı`);
    this.refreshAll();
  },

  // ── Firma Geçmişi ──
  async refreshHistoryCompanies() {
    if (!store.serverMode) return;
    try {
      const res = await fetch(`/api/history/companies?profile=${encodeURIComponent(store.profileId)}`);
      if (!res.ok) return;
      this._historyCompaniesList = (await res.json()).companies || [];
      this._historyCompanies = new Set(this._historyCompaniesList.map(c => c.company_key));
      this.renderLeadsTable();
      if (this.currentPage === 'history') this.renderHistoryList();
    } catch {}
  },

  openCompanyHistory(key) {
    this._historySelected = key;
    this.navigate('history');
  },

  closeCompanyHistory() {
    this._historySelected = null;
    this._historyDetail = null;
    this.renderHistoryDetail();
    this.renderHistoryList();
  },

  loadHistoryPage() {
    const off = document.getElementById('history-offline');
    off.classList.toggle('hidden', store.serverMode);
    if (!store.serverMode) return;
    this.renderHistoryList();
    this.refreshHistoryCompanies();
    if (this._historySelected) this.loadCompanyHistory(this._historySelected);
    else this.renderHistoryDetail();
  },

  filterHistory(q) {
    this._historyFilter = q;
    this.renderHistoryList();
  },

  renderHistoryList() {
    const f = fold(this._historyFilter);
    const list = this._historyCompaniesList.filter(c => !f || fold(`${c.company_name} ${c.company_domain || ''}`).includes(f));
    const fmt = iso => iso ? new Date(iso).toLocaleString(LOCALE) : '-';
    document.getElementById('history-empty').classList.toggle('hidden', this._historyCompaniesList.length > 0);
    document.getElementById('history-table').innerHTML = list.map(c => `
      <tr${c.company_key === this._historySelected ? ' style="background:var(--bg-secondary, #f1f5f9)"' : ''}>
        <td><strong>${esc(c.company_name || '-')}</strong>
          <div style="font-family:ui-monospace,Menlo,monospace;font-size:13px;color:var(--text-secondary)">${esc(c.company_domain || '-')}</div></td>
        <td>${c.contacts}${c.contacts_left ? ` <span class="badge badge-conflict" style="font-size:12px">${c.contacts_left} ayrıldı</span>` : ''}</td>
        <td>${c.campaigns}</td>
        <td>${c.sent}</td>
        <td>${c.replies}</td>
        <td style="white-space:nowrap">${fmt(c.last_at)}</td>
        <td><button class="btn btn-sm btn-outline" onclick="app.openCompanyHistory(${jsArg(c.company_key)})">Geçmişi gör</button></td>
      </tr>`).join('');
  },

  async loadCompanyHistory(key) {
    try {
      const res = await fetch(`/api/history/company?profile=${encodeURIComponent(store.profileId)}&key=${encodeURIComponent(key)}`);
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (key !== this._historySelected) return;
      this.renderHistoryList();
      const first = data.events.find(e => e.company_name) || {};
      this._historyDetail = { key, company_name: first.company_name || '-', company_domain: first.company_domain || '', ...data };
    } catch {
      this._historyDetail = null;
      this.toast('Firma geçmişi yüklenemedi', 'error');
    }
    this.renderHistoryDetail();
  },

  renderHistoryDetail() {
    const card = document.getElementById('history-detail');
    const d = this._historyDetail;
    if (!d) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    const fmt = iso => iso ? new Date(iso).toLocaleString(LOCALE) : '-';
    const badge = { email_approved: 'badge-email_ready', email_sent: 'badge-sent', email_opened: 'badge-opened', email_bounced: 'badge-bounced',
      reply_received: 'badge-replied', auto_reply: 'badge-pending', contact_left: 'badge-conflict', contact_active: 'badge-clean', call_logged: 'badge-opened' };
    const arrow = { out: '→ Giden', in: '← Gelen', internal: '• İç' };
    document.getElementById('history-detail-title').textContent = `${d.company_name}${d.company_domain ? ' · ' + d.company_domain : ''}`;
    document.getElementById('history-contacts').innerHTML = d.contacts.map(c => `
      <tr>
        <td><strong>${esc(c.contact_name || '-')}</strong><div style="font-size:13.5px;color:var(--text-secondary)">${esc(c.contact_title || '')}</div></td>
        <td>${esc(c.contact_email || '-')}</td>
        <td>${c.events}</td>
        <td style="white-space:nowrap">${fmt(c.last_at)}</td>
        <td>${c.left ? '<span class="badge badge-conflict">Ayrıldı</span>' : '<span class="badge badge-clean">Aktif</span>'}</td>
        <td>${c.left
          ? `<button class="link-btn" onclick="app.setHistoryContactLeft(${jsArg(c.contact_key)}, false)">Geri al</button>`
          : `<button class="link-btn" onclick="app.setHistoryContactLeft(${jsArg(c.contact_key)}, true)">Ayrıldı işaretle</button>`}</td>
      </tr>`).join('');
    document.getElementById('history-timeline').innerHTML = d.events.map(e => `
      <li class="hist-item">
        <div class="hist-meta">
          <span class="badge ${badge[e.event_type] || 'badge-pending'}">${esc(d.labels[e.event_type] || e.event_type)}</span>
          <span>${esc(arrow[e.direction] || '')}</span>
          <span>${fmt(e.occurred_at)}</span>
          ${e.contact_name ? `<span>· ${esc(e.contact_name)}${e.contact_title ? ` (${esc(e.contact_title)})` : ''}</span>` : ''}
          ${e.campaign_name ? `<span>· Kampanya: ${esc(e.campaign_name)}</span>` : ''}
          ${e.scenario ? `<span>· Senaryo: ${esc(e.scenario)}</span>` : ''}
          ${e.category ? (e.event_type === 'call_logged' ? `<span>· Sonuç: ${esc(e.category)}</span>` : `<span>· Sınıf: ${esc(e.category)}</span>`) : ''}
          ${e.rep ? `<span>· Temsilci: ${esc(e.rep)}</span>` : ''}
          ${e.source === 'simulation' ? '<span>· simülasyon</span>' : ''}
          ${e.note ? `<span>· ${esc(e.note)}</span>` : ''}
        </div>
        ${e.subject ? `<div class="hist-subject" data-no-i18n>${esc(e.subject)}</div>` : ''}
        ${e.body ? `<details><summary>İçeriği göster</summary><div class="hist-body" data-no-i18n>${esc(e.body)}</div></details>` : ''}
      </li>`).join('') || '<li class="note">Bu firma için kayıt yok.</li>';
  },

  exportHistoryCsv(key) {
    const q = `profile=${encodeURIComponent(store.profileId)}${key ? `&key=${encodeURIComponent(key)}` : ''}`;
    const a = document.createElement('a');
    a.href = `/api/history/export.csv?${q}`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    this.toast('Etkileşim geçmişi CSV olarak indiriliyor');
  },

  // ── Eksik e-postayı elle girme ──
  emailCell(l) {
    if (!l.email) {
      return `<td data-email-cell="${l.id}"><span style="color:var(--text-secondary)">-</span> <button class="link-btn" onclick="app.editLeadEmail(${l.id})">E-posta ekle</button></td>`;
    }
    const editable = l.email_source === 'manual' && ['candidate', 'email_ready'].includes(l.status) && !l.human_approved;
    const canConfirm = l.email_verified === 'pending' && ['candidate', 'email_ready'].includes(l.status);
    return `<td data-email-cell="${l.id}" style="font-size:14px">${esc(l.email)}${this.emailWarning(l)}${editable ? ` <button class="link-btn" onclick="app.editLeadEmail(${l.id})">düzenle</button>` : ''}${canConfirm ? ` <button class="link-btn" onclick="app.confirmEmail(${l.id})" title="Adresin doğru olduğunu biliyorsanız (kartvizit, önceki yazışma) doğrulanmış sayın">doğrulandı say</button>` : ''}</td>`;
  },

  // Kullanıcı adresin doğru olduğunu kendisi biliyorsa (kartvizit, önceki yazışma…) doğrulanmış sayar.
  confirmEmail(id) {
    const all = store.getLeads();
    const lead = all.find(l => l.id === id);
    if (!lead || !lead.email || lead.email_verified !== 'pending') return;
    lead.email_verified = 'valid';
    lead.email_confirmed_by = 'manual';
    store.saveLeads(all);
    this.refreshAll();
  },

  // Doğrulanmamış adreslerin alan adını kontrol eder (ücretsiz): alan adı e-posta almıyorsa adres geçersiz sayılır,
  // alıyorsa "alan adı geçerli" notu düşülür. Posta kutusunu doğrulamaz; onun için Hunter kullanılır.
  async verifyEmails() {
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const targets = store.getLeads().filter(l => l.campaign_id === this.currentCampaign && l.email && l.email_verified === 'pending' && !l.domain_checked_mx && !l.sent_at);
    if (!targets.length) return this.toast('Kontrol edilecek doğrulanmamış e-posta yok', 'info');
    let data;
    try {
      const res = await fetch('/api/leads/check-domains', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domains: [...new Set(targets.map(l => l.email.split('@')[1]))] }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'Kontrol yapılamadı', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const byDomain = Object.fromEntries((data.results || []).map(r => [r.domain, r]));
    const all = store.getLeads();
    const count = { ok: 0, bad: 0, unknown: 0 };
    for (const t of targets) {
      const l = all.find(x => x.id === t.id);
      const r = byDomain[String(l.email).split('@')[1].toLowerCase()];
      if (!r || r.mx === null) { count.unknown++; continue; }
      l.domain_checked_mx = true;
      if (r.mx) { l.domain_ok = true; count.ok++; }
      else { l.email_verified = 'invalid'; l.email_note = 'alan adı e-posta almıyor'; count.bad++; }
    }
    store.saveLeads(all);
    this.refreshAll();
    this.toast(`${count.ok} adresin alan adı e-posta alıyor${count.bad ? `, ${count.bad} adres geçersiz (alan adı e-posta almıyor)` : ''}${count.unknown ? `, ${count.unknown} tanesi kontrol edilemedi` : ''}. Posta kutusu düzeyinde doğrulama için ${this._hunterConfigured ? '"Hunter ile E-posta"yı kullanın' : 'Hunter anahtarı gerekir'}; adresi biliyorsanız "doğrulandı say" diyebilirsiniz`, count.bad ? 'info' : 'success');
  },

  editLeadEmail(id) {
    const cell = document.querySelector(`[data-email-cell="${id}"]`);
    const lead = store.getLeads().find(l => l.id === id);
    if (!cell || !lead) return;
    const guess = lead.company_domain ? `@${normalizeDomain(lead.company_domain)}` : '';
    cell.innerHTML = `
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <input type="email" id="email-input-${id}" value="${esc(lead.email || '')}" placeholder="ad.soyad${esc(guess) || '@firma.com'}"
          style="min-width:210px;padding:8px 12px;border:1px solid var(--border);border-radius:12px;font-size:14px"
          onkeydown="if(event.key==='Enter')app.saveLeadEmail(${id});if(event.key==='Escape')app.refreshAll()">
        <button class="btn btn-primary btn-sm" onclick="app.saveLeadEmail(${id})">Kaydet</button>
        <button class="btn btn-outline btn-sm" onclick="app.refreshAll()">İptal</button>
      </div>`;
    document.getElementById(`email-input-${id}`).focus();
  },

  saveLeadEmail(id) {
    const input = document.getElementById(`email-input-${id}`);
    const email = (input.value || '').trim().toLowerCase();
    if (!EMAIL_OK.test(email)) { input.focus(); return this.toast('Geçerli bir e-posta adresi girin (ör. ad.soyad@firma.com)', 'error'); }
    const allLeads = store.getLeads();
    const lead = allLeads.find(l => l.id === id);
    if (!lead) return;
    lead.email = email;
    lead.email_verified = 'pending';
    lead.email_source = 'manual';
    // Firma domain'i bilinmiyorsa kurumsal adresten alınır (ücretsiz posta servisleri hariç) ve çakışma yeniden hesaplanır.
    const domain = normalizeDomain(email.split('@')[1]);
    const freeMail = ['gmail.com', 'hotmail.com', 'outlook.com', 'yahoo.com', 'yandex.com', 'icloud.com', 'live.com', 'msn.com'];
    if (!lead.company_domain && !freeMail.includes(domain)) lead.company_domain = domain;
    if (lead.domain_checked) lead.domain_conflict = leadConflicts(lead, store.getExistingCustomers());
    store.saveLeads(allLeads);
    this.toast(lead.domain_conflict
      ? `${lead.company_name} için e-posta kaydedildi; ancak firma mevcut müşteri listesiyle çakışıyor`
      : `${lead.company_name} için e-posta kaydedildi (elle girildi, doğrulanmadı)`, lead.domain_conflict ? 'error' : 'success');
    this.refreshAll();
  },

  hookLabel(l) {
    return l.hook ? `<div style="font-size:13px;color:var(--text-secondary)">🎯 <span>${esc(HOOK_LABEL[l.hook.type] || '')}</span></div>` : '';
  },

  generateSampleLeads() {
    if (!this.currentCampaign) return this.toast('Önce bir kampanya oluşturun', 'error');
    const allLeads = store.getLeads();
    const existing = allLeads.filter(l => l.campaign_id === this.currentCampaign);
    if (existing.length > 0) return this.toast('Bu kampanyada zaten lead var', 'error');

    let nextId = store.nextId(allLeads);
    const now = new Date().toLocaleString(LOCALE);
    const newLeads = SAMPLE_LEADS.map(s => ({
      ...s, title: CL(s.title), sector: CL(s.sector), id: (store._lastId = nextId++), campaign_id: this.currentCampaign, status: 'candidate',
      human_approved: false, domain_checked: false, domain_conflict: false,
      sending_domain: activeProfile().sendingDomain, created_at: now, data_source: 'sample',
      ai_email_subject: null, ai_email_content: null, sent_at: null,
      opened_at: null, interaction_at: null, assigned_rep: null, notes: null
    }));
    store.saveLeads([...allLeads, ...newLeads]);
    this.toast(`${newLeads.length} örnek lead oluşturuldu`);
    this.updateStep(2, 'done');
    this.refreshAll();
  },

  // ── Apollo (real data) ──
  // ── Gmail test gönderimi (yalnızca .env'deki test adresine) ──
  async checkMailStatus() {
    const btn = document.getElementById('test-send-btn');
    try {
      const r = await (await fetch('/api/mail/status')).json();
      btn.classList.toggle('hidden', !r.configured);
      if (r.configured) btn.title = `Mail yalnızca test adresine gider: ${r.to.join(', ')}`;
    } catch { btn.classList.add('hidden'); }
  },

  async testSendEmail() {
    if (!this.modalLeadId) return;
    const lead = store.getLeads().find(l => l.id === this.modalLeadId);
    const btn = document.getElementById('test-send-btn');
    btn.disabled = true;
    try {
      const res = await fetch('/api/emails/test-send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: document.getElementById('modal-subject').value,
          body: withFooter(document.getElementById('modal-body-text').value),
          original_to: lead ? `${lead.contact_name} ${lead.contact_surname || ''} <${lead.email || '-'}>` : '',
          sender_name: store.getSettings().sender_name
        })
      });
      const data = await res.json();
      if (!res.ok) return this.toast(data.error || 'Test gönderimi başarısız', 'error');
      this.toast(`Test maili gönderildi: ${data.to.join(', ')} (gelen kutunuzu kontrol edin)`);
    } catch {
      this.toast('Sunucuya ulaşılamadı', 'error');
    } finally {
      btn.disabled = false;
    }
  },

  async checkApolloStatus() {
    const badge = document.getElementById('apollo-status-badge');
    if (!badge) return;
    try {
      const res = await fetch('/api/apollo/status');
      if (!res.ok) throw new Error('status not ok');
      const data = await res.json();
      this._lushaConfigured = Boolean(data.lusha_configured);
      this._hunterConfigured = Boolean(data.hunter_configured);
      this._crmConfigured = Boolean(data.hubspot_configured);
      document.getElementById('lusha-search-btn').classList.toggle('hidden', !this._lushaConfigured);
      document.getElementById('hunter-btn').classList.toggle('hidden', !this._hunterConfigured);
      document.getElementById('signals-btn').classList.toggle('hidden', !data.configured);
      document.getElementById('crm-customers-btn').classList.toggle('hidden', !this._crmConfigured);
      document.getElementById('contacts-btn').classList.toggle('hidden', !this._hunterConfigured);
      const extra = [data.hunter_configured && 'Hunter', data.hubspot_configured && 'HubSpot CRM'].filter(Boolean);
      const crmEl = document.getElementById('integrations-note');
      if (crmEl) crmEl.textContent = extra.length ? `Ek bağlantılar: ${extra.join(', ')}` : '';
      if (data.configured) {
        badge.textContent = 'Apollo: Bağlı';
        badge.className = 'badge badge-clean';
        badge.title = 'APOLLO_API_KEY yapılandırılmış. Gerçek veri çekebilirsiniz.';
        if (data.lusha_configured) {
          badge.textContent = 'Apollo + Lusha: Bağlı';
          badge.title += ' Apollo e-posta bulamazsa Lusha yedek olarak denenir.';
        }
      } else {
        badge.textContent = 'Apollo: Anahtar Eksik';
        badge.className = 'badge badge-conflict';
        badge.title = 'Proje kökünde .env dosyasına APOLLO_API_KEY=... ekleyip sunucuyu yeniden başlatın.';
      }
    } catch {
      badge.textContent = 'Apollo: Sunucuya Ulaşılamıyor';
      badge.className = 'badge badge-conflict';
      badge.title = 'Bu özellik için "npm start" ile Node sunucusunu çalıştırmanız gerekir (python http.server yetmez).';
    }
  },

  // Sunucu kancanın ham olgularını (facts) döndürür; cümleyi aktif profilin diliyle burada kurarız.
  localizeHook(lead) {
    const h = lead.hook;
    if (!h) return null;
    if (h.type === 'custom') return h; // kullanıcının kendi cümlesi olduğu gibi kalır
    const text = h.facts ? activeProfile().hookText(h.type, h.facts, lead.company_name, lead.title) : null;
    return { ...h, text: fixSuffixes(text || h.text, lead.company_name) };
  },

  // ── Apollo canlı ilerleme penceresi ──
  _apolloSteps: [
    ['search', "Apollo'da karar vericiler aranıyor"],
    ['filter', 'Mevcut müşteriler, pipeline ve dışlanan sektörler eleniyor'],
    ['enrich', 'Yetkililer zenginleştiriliyor (e-posta, unvan, şirket verisi)'],
    ['lusha', "Apollo'da bulunamayan e-postalar Lusha'da aranıyor"],
    ['hooks', 'Kanca ve satış sinyalleri bulunuyor'],
    ['done', "Leadler pipeline'a ekleniyor"]
  ],

  _progressOpen(title) {
    document.getElementById('apollo-modal-title').textContent = title;
    document.getElementById('apollo-steps').innerHTML = this._visibleSteps().map(([key, label]) => `
      <li data-stage="${key}" class="pstep">
        <span class="pstep-icon"></span>
        <div><div class="pstep-label">${esc(label)}</div><div class="pstep-detail"></div></div>
      </li>`).join('');
    document.getElementById('apollo-summary').innerHTML = '';
    document.getElementById('apollo-footer').innerHTML = '';
    document.getElementById('apollo-modal').classList.remove('hidden');
  },

  // stage'i "active" (veya verilen durum) yapar, ondan önceki adımları "done" işaretler.
  // Lusha adımı yalnızca LUSHA_API_KEY tanımlıyken gösterilir.
  _visibleSteps() {
    return this._apolloSteps.filter(([key]) => key !== 'lusha' || this._lushaConfigured);
  },

  _progressSet(stage, detail, state = 'active') {
    const keys = this._visibleSteps().map(s => s[0]);
    const idx = keys.indexOf(stage);
    document.querySelectorAll('#apollo-steps .pstep').forEach((li, i) => {
      if (i < idx) li.className = 'pstep done';
      else if (i === idx) li.className = `pstep ${state}`;
      if (i === idx && detail !== undefined) li.querySelector('.pstep-detail').textContent = detail;
    });
  },

  _progressFooter(html) { document.getElementById('apollo-footer').innerHTML = html; },
  _progressClose() { document.getElementById('apollo-modal').classList.add('hidden'); },

  _progressEvent(ev) {
    if (ev.stage === 'search') {
      this._progressSet('search', ev.page ? `Sayfa ${ev.page} · ${ev.found} kişi tarandı · ${ev.kept} aday` : 'Arama başlatıldı…');
    } else if (ev.stage === 'filter') {
      const parts = [];
      if (ev.skipped_existing) parts.push(`${ev.skipped_existing} zaten kayıtlı/mevcut müşteri`);
      if (ev.skipped_by_sector) parts.push(`${ev.skipped_by_sector} dışlanan sektör`);
      if (ev.duplicates) parts.push(`${ev.duplicates} aynı firmadan tekrar`);
      this._progressSet('filter', `${parts.length ? parts.join(', ') + ' elendi → ' : ''}${ev.kept} benzersiz firma kaldı`);
    } else if (ev.stage === 'enrich') {
      this._progressSet('enrich', `${ev.done} / ${ev.total} kişi`);
    } else if (ev.stage === 'lusha') {
      const skipped = ev.skipped_no_identity ? ` · ${ev.skipped_no_identity} kişi soyad/LinkedIn eksik, atlandı` : '';
      const detail = ev.error ? `Lusha hatası: ${ev.error}`
        : ev.total === 0 ? `Lusha'ya sorulacak kişi yok${skipped || ' — tüm e-postalar Apollo\'dan geldi'}`
        : `${ev.done} / ${ev.total} kişi soruldu · ${ev.found} e-posta bulundu${skipped}`;
      this._progressSet('lusha', detail);
    } else if (ev.stage === 'hooks') {
      this._progressSet('hooks', `${ev.with_hook} / ${ev.total} leadde kaynaklı kanca · ${ev.verified} doğrulanmış e-posta`);
    }
  },

  // Sunucudan gelen ham leadleri pipeline'a ekler (canlı çekim ve yedekten yükleme ortak yolu).
  _addApolloLeads(rawLeads, extra = {}) {
    const allLeads = store.getLeads();
    let nextId = store.nextId(allLeads);
    const now = new Date().toLocaleString(LOCALE);
    const newLeads = rawLeads.map(l => ({
      ...l, ...extra, hook: this.localizeHook(l), id: (store._lastId = nextId++), campaign_id: this.currentCampaign, status: 'candidate',
      human_approved: false, domain_checked: false, domain_conflict: false,
      sending_domain: activeProfile().sendingDomain, created_at: now,
      ai_email_subject: null, ai_email_content: null, sent_at: null,
      opened_at: null, interaction_at: null, assigned_rep: null, notes: null
    }));
    store.saveLeads([...allLeads, ...newLeads]);
    this.updateStep(2, 'done');
    this.refreshAll();
    return newLeads;
  },

  // Son gerçek Apollo sonuçları yedek olarak saklanır (demo sırasında Apollo/kredi sorununa karşı).
  _saveSnapshot(rawLeads) {
    const snap = store.getApolloSnapshot();
    const seen = new Set(snap.leads.map(l => l.apollo_person_id));
    const merged = [...rawLeads.filter(l => !seen.has(l.apollo_person_id)), ...snap.leads].slice(0, 60);
    store.saveApolloSnapshot({ saved_at: new Date().toLocaleString(LOCALE), leads: merged });
  },

  _unusedSnapshotLeads() {
    const known = new Set(store.getLeads().map(l => l.apollo_person_id).filter(Boolean));
    return store.getApolloSnapshot().leads.filter(l => !known.has(l.apollo_person_id));
  },

  updateSnapshotButton() {
    const btn = document.getElementById('snapshot-btn');
    if (!btn) return;
    const n = this._unusedSnapshotLeads().length;
    btn.classList.toggle('hidden', n === 0);
    btn.textContent = `Yedekten yükle (${n})`;
  },

  loadApolloSnapshot() {
    if (!this.currentCampaign) return this.toast('Önce bir kampanya oluşturun', 'error');
    const perPageInput = document.getElementById('apollo-per-page');
    const perPage = Math.min(perPageInput ? (parseInt(perPageInput.value) || 10) : 10, activeProfile().maxPerPage);
    const fresh = this._unusedSnapshotLeads().slice(0, perPage);
    this._progressClose();
    if (!fresh.length) return this.toast('Yedekteki sonuçların hepsi zaten pipeline\'da', 'error');
    const snap = store.getApolloSnapshot();
    this._addApolloLeads(fresh, { from_snapshot: true });
    this.toast(`${fresh.length} gerçek lead yedekten yüklendi (Apollo çekim tarihi: ${snap.saved_at}). Kredi harcanmadı.`, 'info');
  },

  async fetchApolloLeads() {
    if (!this.currentCampaign) return this.toast('Önce bir kampanya oluşturun', 'error');
    const icp = this.getCampaignIcp();
    const perPageInput = document.getElementById('apollo-per-page');
    const prof = activeProfile();
    const perPage = Math.min(perPageInput ? (parseInt(perPageInput.value) || 10) : 10, prof.maxPerPage);

    // Kredi harcayan işlemden önce tahmini maliyet gösterilir ve onay alınır.
    const lushaLine = this._lushaConfigured
      ? `\n\nApollo'nun e-posta bulamadığı kişiler Lusha'ya sorulur (yalnızca eksik e-postalar için, kişi başı 1 Lusha kredisi).`
      : '';
    if (!confirm(`Apollo'dan yaklaşık ${perPage} kişi aranacak.\n\nTahmini kredi kullanımı: 1–4 arama sayfası + en fazla ${perPage} kişi zenginleştirmesi (kişi başı kredi; eşleşmeyenler ücretsiz).${lushaLine}\n\nDevam edilsin mi?`)) return;

    // Daha önce çekilmiş (tüm kampanyalar) ve mevcut müşteri olan firmalar/kişiler Apollo'da atlanır;
    // aynı ICP araması kaldığı sayfadan devam eder, böylece her tıklama yeni firmalar getirir.
    const known = store.getLeads();
    const customers = store.getExistingCustomers();
    const exclude = {
      names: [...known.map(l => l.company_name), ...customers.map(c => c.company_name)].filter(Boolean),
      domains: [...known.map(l => l.company_domain), ...customers.map(c => c.domain)].filter(Boolean),
      person_ids: known.map(l => l.apollo_person_id).filter(Boolean)
    };
    const sig = [icp.sector, icp.location, icp.target_titles, icp.excluded_sectors, icp.employee_min, icp.employee_max].map(v => v || '').join('|').toLowerCase();
    const cursors = store.getApolloCursors();

    this._progressOpen(`${this._lushaConfigured ? 'Apollo + Lusha (e-posta yedeği)' : 'Apollo'} ile gerçek leadler çekiliyor (${perPage} firma hedefi)`);
    this._progressSet('search', 'Bağlanılıyor…');

    const fail = (msg) => {
      document.querySelectorAll('#apollo-steps .pstep.active').forEach(li => { li.className = 'pstep error'; });
      document.getElementById('apollo-summary').innerHTML = `<p style="color:var(--danger);font-weight:500">${esc(msg)}</p>`;
      const n = this._unusedSnapshotLeads().length;
      this._progressFooter(`${n ? `<button class="btn btn-primary btn-sm" onclick="app.loadApolloSnapshot()">Yedekten yükle (${n} gerçek lead, kredisiz)</button>` : ''}
        <button class="btn btn-outline btn-sm" onclick="app._progressClose()">Kapat</button>`);
    };

    let data = null;
    try {
      const res = await fetch('/api/leads/apollo-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stream: true,
          sector: icp.sector,
          location: icp.location,
          titles: icp.target_titles,
          per_page: perPage,
          enrich_emails: true,
          excluded_sectors: icp.excluded_sectors || '',
          employee_min: icp.employee_min || null,
          employee_max: icp.employee_max || null,
          start_page: cursors[sig] || 1,
          exclude
        })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return fail(err.error || 'Apollo araması başarısız oldu');
      }
      // NDJSON akışı: her satır bir ilerleme olayı; son satır sonuç ya da hata.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const ev = JSON.parse(line);
          if (ev.type === 'progress') this._progressEvent(ev);
          else if (ev.type === 'result') data = ev;
          else if (ev.type === 'error') return fail(ev.error);
        }
      }
    } catch (e) {
      return fail('Apollo sunucusuna ulaşılamadı. "npm start" ile Node sunucusunun çalıştığından emin olun.');
    }
    if (!data) return fail('Apollo yanıtı yarıda kesildi');

    cursors[sig] = data.next_page || 1;
    store.saveApolloCursors(cursors);
    const skipped = (data.skipped_existing ? ` ${data.skipped_existing} kayıt zaten pipeline'da/mevcut müşteri olduğu için atlandı.` : '')
      + (data.skipped_by_sector ? ` ${data.skipped_by_sector} firma dışlanan sektörde olduğu için elendi.` : '');
    if (data.count === 0) {
      return fail(data.exhausted
        ? `Bu ICP için Apollo'da yeni firma kalmadı.${skipped} ICP'yi genişletmeyi deneyin.`
        : `Bu denemede yeni firma bulunamadı.${skipped} Tekrar denerseniz aramaya kaldığı yerden devam edilir.`);
    }

    this._saveSnapshot(data.leads);
    const added = this._addApolloLeads(data.leads);
    this._progressSet('done', `${added.length} yeni lead eklendi`, 'done');
    const hooked = added.filter(l => l.hook).length;
    document.getElementById('apollo-summary').innerHTML = `
      <div class="apollo-summary-grid">
        <div><div class="v">${added.length}</div><div class="k">yeni lead</div></div>
        <div><div class="v">${hooked}</div><div class="k">kaynaklı kanca</div></div>
        <div><div class="v">${added.filter(l => l.email_verified === 'valid').length}</div><div class="k">doğrulanmış e-posta</div></div>
        <div><div class="v">${(data.skipped_existing || 0) + (data.skipped_by_sector || 0)}</div><div class="k">kredisiz elenen</div></div>
      </div>
      <p class="note" style="margin:12px 0 0">${esc(data.credits_note || '')}</p>`;
    this._progressFooter(`<button class="btn btn-primary btn-sm" onclick="app._progressClose()">Pipeline'ı göster</button>`);
  },

  // ── CSV'den lead içe aktarma (LinkedIn, fuar listesi, başka araçlar) ──
  // Sütunlar başlıktan tanınır: firma, domain, ad, soyad, unvan, e-posta, sektör, şehir, linkedin, telefon.
  importLeadsCsv(input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    if (!this.currentCampaign) return this.toast('Önce bir kampanya oluşturun', 'error');
    const reader = new FileReader();
    reader.onload = () => {
      const rows = parseCsv(String(reader.result || '').replace(/^﻿/, ''));
      if (rows.length < 2) return this.toast('CSV boş ya da yalnızca başlık satırı var', 'error');
      const head = rows[0].map(h => fold(h));
      // Önce birebir eşleşme; kısa adlar ("ad", "il") yalnızca birebir eşleşir ki "firma adı", "adres" karışmasın.
      const col = (...names) => {
        const exact = head.findIndex(h => names.includes(h));
        return exact >= 0 ? exact : head.findIndex(h => names.some(n => n.length >= 4 && h.includes(n)));
      };
      const ci = {
        company: col('firma', 'firma adi', 'sirket', 'company', 'company name', 'organization'), domain: col('domain', 'website', 'web', 'site'),
        first: col('ad', 'isim', 'first name', 'firstname'), last: col('soyad', 'soyadi', 'last name', 'lastname', 'surname'), full: col('ad soyad', 'adi soyadi', 'full name', 'name', 'kisi'),
        title: col('unvan', 'title', 'pozisyon', 'position'), email: col('e-posta', 'eposta', 'email', 'mail'),
        sector: col('sektor', 'industry', 'sector'), city: col('sehir', 'city', 'il'), linkedin: col('linkedin'), phone: col('telefon', 'phone'),
        // İsteğe bağlı: bu kişi hakkında bildiğiniz gerçek bir bilgi; mailin açılış cümlesi olur.
        hook: col('kanca', 'hook', 'acilis cumlesi', 'opening line')
      };
      // "ad" sütunu "ad soyad" ile karışmasın
      if (ci.full >= 0 && ci.first === ci.full) ci.first = -1;
      if (ci.company < 0 || (ci.email < 0 && ci.domain < 0)) {
        // Başlıklar tanınmadı (ör. başka bir araçtan dışa aktarılmış dosya): Claude açıksa sütunları o eşleştirir.
        if (this.aiConfigured && store.serverMode) return this._importCsvWithAi(rows);
        return this.toast('CSV\'de en az "firma" ve "e-posta" (ya da "domain") sütunu olmalı', 'error');
      }
      this._importCsvRows(rows, ci);
    };
    reader.readAsText(file, 'utf-8');
  },

  // Eşleşen sütunlara göre satırları lead'e çevirir (ci: alan → sütun numarası, yoksa -1).
  _importCsvRows(rows, ci) {
    const known = new Set(store.getLeads().map(l => (l.email || '').toLowerCase()).filter(Boolean));
    const get = (r, i) => (i >= 0 ? String(r[i] || '').trim() : '');
    const leads = [];
    let dup = 0, bad = 0;
    for (const r of rows.slice(1)) {
      const company = get(r, ci.company);
      let email = get(r, ci.email).toLowerCase();
      if (!company) continue;
      if (email && !EMAIL_OK.test(email)) { bad++; email = ''; }
      if (email && known.has(email)) { dup++; continue; }
      if (email) known.add(email);
      let first = get(r, ci.first), last = get(r, ci.last);
      if (!first && ci.full >= 0) { const parts = get(r, ci.full).split(/\s+/); last = parts.length > 1 ? parts.pop() : ''; first = parts.join(' '); }
      leads.push({
        company_name: company, company_domain: normalizeDomain(get(r, ci.domain)) || (email ? email.split('@')[1] : ''),
        sector: get(r, ci.sector), city: get(r, ci.city), address: get(r, ci.city), contact_name: first, contact_surname: last,
        title: get(r, ci.title), email: email || null, phone: get(r, ci.phone) || null,
        email_verified: 'pending', email_source: email ? 'csv' : null, linkedin_url: get(r, ci.linkedin) || null,
        source_channel: 'CSV', data_source: 'csv', hook: get(r, ci.hook) ? this._customHook(get(r, ci.hook), 'CSV dosyanızdaki "kanca" sütunu') : null, signals: null
      });
    }
    if (!leads.length) return this.toast(`Eklenecek yeni lead yok${dup ? ` (${dup} tanesi zaten pipeline'da)` : ''}`, 'error');
    this._addApolloLeads(leads);
    const hooks = leads.filter(l => l.hook).length;
    this.toast(`${leads.length} lead CSV'den eklendi${hooks ? ` (${hooks} tanesinde kendi kancanız var)` : ''}${dup ? `, ${dup} tekrar atlandı` : ''}${bad ? `, ${bad} geçersiz e-posta boş bırakıldı` : ''}. E-postalar doğrulanmamış sayılır${this._hunterConfigured ? '; "Hunter ile E-posta" ile doğrulayabilirsiniz' : ''}`);
  },

  // Başlıkları tanınmayan CSV: sütunları Claude eşleştirir. Örnek satırlar maskelenerek gönderilir
  // (harfler "a", rakamlar "9"): model biçimi görür, kişilerin adını ve e-postasını görmez.
  async _importCsvWithAi(rows) {
    this.toast('Sütun başlıkları tanınmadı; Claude ile eşleştiriliyor…', 'info');
    const mask = v => String(v || '').slice(0, 40).replace(/\p{L}/gu, 'a').replace(/\d/g, '9');
    let data;
    try {
      const res = await fetch('/api/leads/map-columns', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ headers: rows[0], samples: rows.slice(1, 4).map(r => r.map(mask)) }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'Sütunlar eşleştirilemedi', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const m = data.mapping || {};
    const ci = { company: m.company, domain: m.domain, first: m.first_name, last: m.last_name, full: m.full_name, title: m.title, email: m.email,
      sector: m.sector, city: m.city, linkedin: m.linkedin, phone: m.phone, hook: m.hook };
    Object.keys(ci).forEach(k => { if (!Number.isInteger(ci[k])) ci[k] = -1; });
    if (ci.company < 0 || (ci.email < 0 && ci.domain < 0)) {
      return this.toast('Bu dosyada firma ve e-posta (ya da web sitesi) sütunu bulunamadı. Sütun başlıklarını "firma, e-posta, ad, soyad, unvan" olarak düzenleyip tekrar deneyin', 'error');
    }
    const name = i => (i >= 0 ? rows[0][i] : null);
    this.toast(`Sütunlar eşleştirildi: firma → "${name(ci.company)}"${ci.email >= 0 ? `, e-posta → "${name(ci.email)}"` : `, web sitesi → "${name(ci.domain)}"`}`, 'info');
    this._importCsvRows(rows, ci);
  },

  // ── Lusha ile kişi araması ──
  async fetchLushaLeads() {
    if (!this.currentCampaign) return this.toast('Önce bir kampanya oluşturun', 'error');
    const icp = this.getCampaignIcp();
    const perPage = Math.min(parseInt(document.getElementById('apollo-per-page').value) || 10, 25);
    if (!confirm(`Lusha'da ICP unvanları ve konumuyla yaklaşık ${perPage} kişi aranacak.\n\nKredi: arama ücreti + bulunan her e-posta için Lusha kredisi.\n\nDevam edilsin mi?`)) return;
    const known = store.getLeads();
    const customers = store.getExistingCustomers();
    const sig = 'lusha|' + [icp.location, icp.target_titles, icp.employee_min, icp.employee_max].map(v => v || '').join('|').toLowerCase();
    const cursors = store.getApolloCursors();
    this.toast('Lusha\'da aranıyor…', 'info');
    try {
      const res = await fetch('/api/leads/lusha-search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          titles: icp.target_titles, location: icp.location, per_page: perPage, start_page: cursors[sig] || 0,
          employee_min: icp.employee_min || null, employee_max: icp.employee_max || null,
          exclude: { names: [...known.map(l => l.company_name), ...customers.map(c => c.company_name)].filter(Boolean),
            domains: [...known.map(l => l.company_domain), ...customers.map(c => c.domain)].filter(Boolean) }
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'Lusha araması başarısız', 'error');
      cursors[sig] = data.next_page || 0;
      store.saveApolloCursors(cursors);
      if (!data.count) return this.toast(`Lusha'da yeni kişi bulunamadı${data.skipped_existing ? ` (${data.skipped_existing} tanesi zaten pipeline'da)` : ''}. ${data.credits_note || ''}`, 'error');
      const added = this._addApolloLeads(data.leads);
      this.toast(`Lusha: ${added.length} lead eklendi, ${added.filter(l => l.email).length} tanesinde e-posta var. ${data.credits_note || ''}`);
    } catch {
      this.toast('Sunucuya ulaşılamadı', 'error');
    }
  },

  // ── Apollo dışı leadler için sinyal ve kanca ──
  // CSV ve Lusha leadleri Apollo'da eşleştirilir; kanca yalnızca dönen veriden üretilir. Kullanıcının kendi
  // yazdığı kanca (CSV sütunu ya da lead penceresi) Apollo kancasının önüne geçer, Apollo'nunki yedekte kalır.
  async enrichSignals() {
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const targets = store.getLeads().filter(l => l.campaign_id === this.currentCampaign && l.data_source !== 'apollo' && l.data_source !== 'sample'
      && !l.signals && !l.signals_checked && !l.domain_conflict && !l.sent_at && !l.contact_left).slice(0, 25);
    if (!targets.length) return this.toast('Sinyal aranacak lead yok (CSV ya da Lusha\'dan gelen, henüz sorulmamış lead bulunamadı)', 'info');
    if (!confirm(`${targets.length} lead Apollo'da aranacak; bulunursa yeni göreve başlama, çalışan artışı gibi sinyallerden kanca üretilir.\n\nEşleşen her kişi için Apollo kredisi harcanır (eşleşmeyenler ücretsiz).\n\nDevam edilsin mi?`)) return;
    this.toast('Apollo\'da sinyal aranıyor…', 'info');
    let data;
    try {
      const res = await fetch('/api/leads/enrich-signals', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leads: targets.map(l => ({ id: l.id, email: l.email, linkedin_url: l.linkedin_url, contact_name: l.contact_name,
          contact_surname: l.contact_surname, company_name: l.company_name, company_domain: l.company_domain, title: l.title })) }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok && !(data.results && data.results.length)) return this.toast(data.error || 'Apollo isteği başarısız', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const all = store.getLeads();
    const count = { matched: 0, hooks: 0, moved: 0 };
    for (const r of data.results || []) {
      const l = all.find(x => x.id === r.id);
      if (!l) continue;
      l.signals_checked = true;
      if (!r.matched) continue;
      count.matched++;
      if (r.apollo_person_id) l.apollo_person_id = r.apollo_person_id;
      if (r.company_mismatch) { l.apollo_company_note = r.company_mismatch; count.moved++; continue; }
      l.signals = r.signals;
      if (!l.employee_count && r.employee_count) l.employee_count = r.employee_count;
      if (!l.sector && r.sector) l.sector = r.sector;
      const auto = this.localizeHook({ ...l, hook: r.hook });
      if (auto) count.hooks++;
      if (l.hook && l.hook.type === 'custom') l.hook_auto = auto; else l.hook = auto;
    }
    store.saveLeads(all);
    this.refreshAll();
    this.toast(`Apollo: ${targets.length} leadden ${count.matched} tanesi bulundu, ${count.hooks} tanesinde kanca üretildi${count.moved ? `; ${count.moved} kişi Apollo'ya göre başka bir şirkette görünüyor (lead penceresinde uyarı var)` : ''}${data.error ? ` · Durdu: ${data.error}` : ''}`, data.error ? 'error' : 'success');
  },

  // Kullanıcının kendi bildiği gerçek bir bilgi (fuarda tanışma, haberde okunan gelişme…). Uydurma değildir:
  // kaynağı "sizin notunuz" olarak işaretlenir ve mail önizlemesinde öyle görünür.
  _customHook(text, source = 'Sizin notunuz') {
    return { type: 'custom', strength: 3, source, retrieved_at: new Date().toISOString().slice(0, 10), evidence: 'Elle girilen bilgi', text: String(text).trim().slice(0, 400) };
  },

  editHook(id) {
    const all = store.getLeads();
    const lead = all.find(l => l.id === id);
    if (!lead) return;
    if (!['candidate', 'email_ready'].includes(lead.status)) return this.toast('Gönderilmiş mailin kancası değiştirilemez', 'error');
    const current = lead.hook && lead.hook.type === 'custom' ? lead.hook.text : '';
    const text = prompt('Bu kişi ya da firma hakkında bildiğiniz gerçek bir bilgiyi, mailin ilk cümlesi olacak şekilde yazın.\n\nÖrnek: "Geçen ay İzmir\'de ikinci deponuzu açtığınızı okudum."\n\nBoş bırakırsanız kendi notunuz kaldırılır.', current);
    if (text === null) return;
    if (text.trim()) {
      if (lead.hook && lead.hook.type !== 'custom') lead.hook_auto = lead.hook;
      lead.hook = this._customHook(text);
    } else if (current) {
      lead.hook = lead.hook_auto || null;
      delete lead.hook_auto;
    } else return;
    store.saveLeads(all);
    this.refreshAll();
    this.openLeadModal(id);
    this.toast(lead.ai_email_content ? 'Kanca kaydedildi; maile yansıması için "Yeniden Üret" kullanın' : 'Kanca kaydedildi; mail üretilirken kullanılacak', 'info');
  },

  // ── Claude ile firma araştırması (web aramasıyla) ──
  // Veri sağlayıcı olmadan ICP'ye uyan firmaları bulur. Sonuçlar önce bir pencerede gösterilir; kullanıcı kaynağına
  // bakıp seçtiklerini pipeline'a ekler. Firma düzeyindedir: kişi "Kişi Bul" (Hunter), Lusha ya da elle eklenir.
  _research: [],
  _researchPicked: new Set(),

  async researchCompanies() {
    if (!this.currentCampaign) return this.toast('Önce bir kampanya oluşturun', 'error');
    const icp = this.getCampaignIcp();
    const count = Math.min(parseInt(document.getElementById('apollo-per-page').value) || 10, 20);
    if (!confirm(`Claude web'de arayarak ICP'nize uyan yaklaşık ${count} firma bulacak.\n\nBir-iki dakika sürebilir. Web araması ve Claude kullanımı ücretlidir (araştırma başına birkaç arama).\n\nDevam edilsin mi?`)) return;
    const known = store.getLeads();
    const customers = store.getExistingCustomers();
    this.toast('Claude web\'de araştırıyor… Bu bir-iki dakika sürebilir, sayfayı kapatmayın', 'info');
    let data;
    try {
      const res = await fetch('/api/leads/research', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ icp, count, exclude: { names: [...new Set([...known.map(l => l.company_name), ...customers.map(c => c.company_name)].filter(Boolean))],
          domains: [...known.map(l => l.company_domain), ...customers.map(c => c.domain)].filter(Boolean) } }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'Araştırma başarısız', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı ya da araştırma zaman aşımına uğradı', 'error'); }
    this.checkAiStatus();
    if (!data.companies.length) return this.toast(`Uygun yeni firma bulunamadı${data.skipped ? ` (${data.skipped} tanesi zaten listenizde)` : ''}. ICP'yi genişletmeyi deneyin`, 'info');
    this._research = data.companies;
    // Alan adı ve doğrulanmış kaynağı olanlar önceden seçili gelir; diğerlerini kullanıcı bakıp kendisi seçer.
    this._researchPicked = new Set(data.companies.map((c, i) => (c.domain && c.source_verified ? i : -1)).filter(i => i >= 0));
    this._researchNote = `${data.companies.length} firma bulundu${data.skipped ? `, ${data.skipped} tanesi zaten listenizde olduğu için elendi` : ''}. ${data.note || ''}`;
    this.renderResearch();
    document.getElementById('research-modal').classList.remove('hidden');
  },

  renderResearch() {
    const safeUrl = u => (/^https?:\/\//i.test(u || '') ? u : '');
    document.getElementById('research-modal-body').innerHTML = `
      <p style="margin-bottom:10px;color:var(--text-secondary)">${esc(this._researchNote || '')} Kişi bilgisi içermez; ekledikten sonra "Kişi Bul" ile ya da elle kişi ekleyin.</p>
      <div class="table-container"><table>
        <thead><tr><th></th><th>Firma</th><th>Neden uygun</th><th>Güncel gelişme</th><th>Kaynak</th></tr></thead>
        <tbody>${this._research.map((c, i) => `<tr>
          <td><input type="checkbox" style="width:auto" ${this._researchPicked.has(i) ? 'checked' : ''} onchange="app.toggleResearch(${i}, this.checked)"></td>
          <td><strong>${esc(c.name)}</strong><div style="font-family:ui-monospace,Menlo,monospace;font-size:13px;color:var(--text-secondary)">${esc(c.domain || 'alan adı bulunamadı')}</div>
            <div style="font-size:13px;color:var(--text-secondary)">${esc([c.sector, c.city, c.employee_estimate ? `≈${c.employee_estimate} çalışan` : ''].filter(Boolean).join(' · '))}</div></td>
          <td>${esc(c.why_fit || '-')}</td>
          <td>${esc(c.signal || '-')}</td>
          <td style="white-space:nowrap">${safeUrl(c.source_url) ? `<a href="${esc(safeUrl(c.source_url))}" target="_blank" rel="noopener noreferrer">kaynağı aç</a>` : '-'}
            <div style="font-size:13px;color:${c.source_verified ? '#047857' : '#b45309'}">${c.source_verified ? '✓ aramada görüldü' : '⚠ kaynak doğrulanamadı'}</div></td>
        </tr>`).join('')}</tbody></table></div>`;
  },

  toggleResearch(i, on) {
    if (on) this._researchPicked.add(i); else this._researchPicked.delete(i);
  },

  addResearchLeads() {
    const picked = this._research.filter((c, i) => this._researchPicked.has(i));
    if (!picked.length) return this.toast('Eklemek için en az bir firma seçin', 'error');
    const employees = t => { const m = String(t || '').replace(/[.,](?=\d{3})/g, '').match(/\d+/); return m ? Number(m[0]) : null; };
    const leads = picked.map(c => ({
      company_name: c.name, company_domain: c.domain || '', sector: c.sector || '', city: c.city || '', address: c.city || '',
      employee_count: employees(c.employee_estimate), contact_name: '', contact_surname: '', title: '', email: null, phone: null,
      email_verified: 'pending', email_source: null, linkedin_url: null, source_channel: 'AI araştırma', data_source: 'research', hook: null, signals: null,
      research: { why_fit: c.why_fit, signal: c.signal, source_url: c.source_url, source_verified: c.source_verified, found_at: new Date().toISOString().slice(0, 10) }
    }));
    this._addApolloLeads(leads);
    document.getElementById('research-modal').classList.add('hidden');
    this._research = [];
    this.toast(`${leads.length} firma pipeline'a eklendi. Kişi bilgisi yok: ${this._hunterConfigured ? '"Kişi Bul" ile karar vericiyi arayın' : 'kişiyi "E-posta ekle" ile elle girin ya da Hunter anahtarı ekleyin'}`);
  },

  // Araştırmada bulunan güncel gelişmeyi kanca yapar. Kullanıcı kaynağı görüp kendisi onaylar; cümleyi düzenleyebilir.
  useResearchSignal(id) {
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead || !lead.research || !lead.research.signal) return;
    const text = prompt('Bu gelişmeyi mailin açılış cümlesi olarak kullanın. Kaynağı kontrol ettikten sonra cümleyi alıcıya hitap edecek şekilde düzenleyin:', lead.research.signal);
    if (text === null || !text.trim()) return;
    const all = store.getLeads();
    const l = all.find(x => x.id === id);
    if (l.hook && l.hook.type !== 'custom') l.hook_auto = l.hook;
    l.hook = { ...this._customHook(text, 'Web araştırması (sizin onayınızla)'), evidence: l.research.source_url || 'Web araştırması' };
    store.saveLeads(all);
    this.refreshAll();
    this.openLeadModal(id);
  },

  // ── Firmadan kişiye: Hunter alan adı araması ──
  async findContacts() {
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const targets = store.getLeads().filter(l => l.campaign_id === this.currentCampaign && !l.email && l.company_domain && !l.contact_checked && !l.sent_at).slice(0, 15);
    if (!targets.length) return this.toast('Kişi aranacak lead yok (alan adı olan ama e-postası olmayan, henüz aranmamış lead bulunamadı)', 'info');
    const icp = this.getCampaignIcp();
    if (!confirm(`${targets.length} firmanın alan adında${icp.target_titles ? ` "${icp.target_titles}" unvanına en yakın` : ''} kişi aranacak.\n\nAlan adı başına bir Hunter kredisi harcanır.\n\nDevam edilsin mi?`)) return;
    this.toast('Hunter\'da kişiler aranıyor…', 'info');
    let data;
    try {
      const res = await fetch('/api/leads/find-contacts', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ titles: icp.target_titles || '', leads: targets.map(l => ({ id: l.id, company_domain: l.company_domain })) }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok && !(data.results && data.results.length)) return this.toast(data.error || 'Hunter isteği başarısız', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const all = store.getLeads();
    const count = { found: 0, matched: 0, none: 0 };
    for (const r of data.results || []) {
      const l = all.find(x => x.id === r.id);
      if (!l) continue;
      l.contact_checked = true;
      if (!r.found) { l.contact_note = r.reason || 'kişi bulunamadı'; count.none++; continue; }
      Object.assign(l, r.contact, { email_source: 'hunter', hunter_checked: true, source_channel: `${l.source_channel || 'Lead'} + Hunter`, contact_title_match: r.title_match });
      if (l.domain_checked) l.suppressed = this.isSuppressed(l.email);
      count.found++;
      if (r.title_match) count.matched++;
    }
    store.saveLeads(all);
    this.refreshAll();
    this.toast(`Hunter: ${count.found} firmada kişi bulundu (${count.matched} tanesi hedef unvana uygun)${count.none ? `, ${count.none} firmada bulunamadı` : ''}. Unvanı uymayanları göndermeden önce kontrol edin${data.error ? ` · Durdu: ${data.error}` : ''}`, data.error ? 'error' : 'success');
  },

  // ── Hunter.io ile e-posta bulma ve doğrulama ──
  async hunterEnrich() {
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const targets = store.getLeads().filter(l => l.campaign_id === this.currentCampaign && !l.domain_conflict && !l.sent_at
      && ((!l.email && l.company_domain && l.contact_name && l.contact_surname) || (l.email && l.email_verified !== 'valid' && !l.hunter_checked)))
      .slice(0, 25);
    if (!targets.length) return this.toast('Hunter\'a sorulacak lead yok (e-postası eksik ya da doğrulanmamış lead bulunamadı)', 'info');
    const find = targets.filter(l => !l.email).length;
    if (!confirm(`Hunter.io'ya ${targets.length} lead sorulacak: ${find} e-posta bulma, ${targets.length - find} doğrulama.\n\nBulunan her e-posta ve her doğrulama Hunter kredisi kullanır (bulunamayan e-posta ücretsiz).\n\nDevam edilsin mi?`)) return;
    this.toast('Hunter\'a soruluyor… (doğrulama kişi başı birkaç saniye sürebilir)', 'info');
    let data;
    try {
      const res = await fetch('/api/hunter/enrich', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leads: targets.map(l => ({ id: l.id, email: l.email, company_domain: l.company_domain, contact_name: l.contact_name, contact_surname: l.contact_surname })) }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok && !(data.results && data.results.length)) return this.toast(data.error || 'Hunter isteği başarısız', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const all = store.getLeads();
    const count = { found: 0, valid: 0, invalid: 0, other: 0 };
    for (const r of data.results || []) {
      const l = all.find(x => x.id === r.id);
      if (!l) continue;
      if (r.action === 'found') { l.email = r.email; l.email_source = 'hunter'; l.email_verified = r.email_verified; count.found++; }
      if (r.action === 'verified') { l.email_verified = r.email_verified; l.hunter_checked = true; }
      if (r.action === 'found' || r.action === 'verified') {
        l.hunter_status = r.verification; l.hunter_score = r.score;
        if (r.email_verified === 'valid') count.valid++; else if (r.email_verified === 'invalid') count.invalid++; else count.other++;
        if (l.domain_checked) l.suppressed = this.isSuppressed(l.email);
      }
    }
    store.saveLeads(all);
    this.refreshAll();
    this.toast(`Hunter: ${count.found} e-posta bulundu; ${count.valid} doğrulandı, ${count.invalid} geçersiz, ${count.other} belirsiz (insan kontrolü gerekir)${data.error ? ` · Durdu: ${data.error}` : ''}`, data.error ? 'error' : 'success');
  },

  // ── HubSpot CRM ──
  // Aynı olay (key) bir lead için yalnızca bir kez yazılır; kimlikler lead.crm'de saklanır.
  async crmSync(leadId, { note = null, key = null, deal = null, silent = true } = {}) {
    if (!this._crmConfigured) return false;
    const snap = store.getLeads().find(l => l.id === leadId);
    if (!snap || !snap.email) return false;
    const done = (snap.crm && snap.crm.synced) || [];
    if (key && done.includes(key)) return true;
    const wantDeal = deal && !(snap.crm && snap.crm.deal_id);
    try {
      const res = await fetch('/api/crm/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead: { email: snap.email, company_name: snap.company_name, company_domain: snap.company_domain, contact_name: snap.contact_name,
          contact_surname: snap.contact_surname, title: snap.title }, note, at: new Date().toISOString(), create_deal: wantDeal ? deal : null }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HubSpot hatası (${res.status})`);
      const all = store.getLeads();
      const l = all.find(x => x.id === leadId);
      if (l) {
        const crm = l.crm || { synced: [] };
        crm.contact_id = data.contact_id; crm.company_id = data.company_id || crm.company_id;
        if (data.deal_id) crm.deal_id = data.deal_id;
        if (key) crm.synced = [...(crm.synced || []), key];
        crm.synced_at = new Date().toLocaleString(LOCALE);
        l.crm = crm;
        store.saveLeads(all);
      }
      if (!silent) this.toast(`HubSpot'a aktarıldı${data.deal_id ? ' (fırsat açıldı)' : ''}`);
      return true;
    } catch (e) {
      this.toast(`HubSpot aktarımı başarısız: ${e.message}`, 'error');
      return false;
    }
  },

  async crmSyncManual(id) {
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead || !lead.email) return this.toast('Bu lead\'in e-posta adresi yok; HubSpot kişiyi e-postayla eşler', 'error');
    const ok = await this.crmSync(id, { note: lead.sent_body ? null : `AI Lead Gen'den aktarıldı (${lead.source_channel || 'lead'}).`, key: 'manual', silent: false });
    if (ok) this.openLeadModal(id);
  },

  runDomainCheck() {
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const allLeads = store.getLeads();
    const customers = store.getExistingCustomers();
    const existingDomains = customers.map(c => normalizeDomain(c.domain)).filter(Boolean);
    let conflicts = 0, suppressed = 0, contacted = 0;
    for (const lead of allLeads) {
      if (lead.campaign_id === this.currentCampaign) {
        lead.domain_checked = true;
        lead.suppressed = this.isSuppressed(lead.email);
        // Aynı kişiye başka bir kampanyadan (ya da bu kampanyadaki başka bir kayıttan) zaten yazıldıysa tekrar yazılmaz.
        const key = contactKey(lead);
        const prior = lead.email ? allLeads.find(o => o.id !== lead.id && o.sent_at && contactKey(o) === key) : null;
        lead.already_contacted = prior ? { campaign_id: prior.campaign_id, sent_at: prior.sent_at } : undefined;
        lead.domain_conflict = lead.suppressed || Boolean(prior) || leadConflicts(lead, customers, existingDomains);
        if (lead.domain_conflict) conflicts++;
        if (lead.suppressed) suppressed++;
        if (prior) contacted++;
      }
    }
    store.saveLeads(allLeads);
    const total = allLeads.filter(l => l.campaign_id === this.currentCampaign).length;
    this.toast(`Çakışma Kontrolü: ${total} lead kontrol edildi. ${conflicts} çakışma${suppressed ? ` (${suppressed} tanesi ret listesinde)` : ''}${contacted ? ` (${contacted} kişiye daha önce yazılmış)` : ''}, ${total - conflicts} temiz.`);
    this.updateStep(3, 'done');
    this.refreshAll();
  },

  // ── Emails ──
  selectedEmailIds: new Set(),

  _emailCtx() {
    const icp = this.getCampaignIcp();
    return { pains: parsePainPoints(icp.pain_points), carrier: (icp.current_carrier || '').trim() };
  },

  // `email`: composeEmail sonucu. Yeni mail her zaman yeniden insan onayı bekler.
  _setEmail(lead, pain, carrier, email) {
    lead.scenario_code = pain.code;
    lead.pain_text = pain.code === 'custom' ? pain.text : '';
    lead.pain_assigned = true;
    lead.carrier = carrier || '';
    lead.ai_email_subject = email.subject;
    lead.ai_email_content = email.body;
    lead.followups = email.followups || [];
    lead.email_engine = email.engine;
    lead.email_model = email.model || null;
    lead.status = 'email_ready';
    lead.human_approved = false;
    lead.rejected = false;
  },

  // Mailleri en fazla 4 eşzamanlı üretir. Üretim sürerken ekranda yapılan değişiklikler ezilmesin diye
  // her sonuçta güncel liste okunur; lead gönderildiyse (veya ilk üretimde onaylandıysa) dokunulmaz.
  // plan: [{ id, pain, variant, regen, manual }]
  async _composeMany(plan, carrier, label) {
    if (this._composing) { this.toast('Mail üretimi zaten sürüyor, bitmesini bekleyin', 'error'); return null; }
    this._composing = true;
    const stats = { ai: 0, template: 0, done: 0, errors: [] };
    const status = document.getElementById('compose-status');
    const show = () => {
      status.classList.remove('hidden');
      const pct = plan.length ? Math.round((stats.done / plan.length) * 100) : 0;
      status.innerHTML = `<span class="spin"></span><span>${esc(label)}: ${stats.done} / ${plan.length}</span>`
        + `<span class="sub">${this.aiConfigured ? 'Claude yazıyor; mail başına 10-20 saniye sürebilir. Sayfayı kapatmayın.' : 'Şablonla hazırlanıyor.'}</span>`
        + `<div class="bar"><div style="width:${pct}%"></div></div>`;
    };
    show();
    if (status.scrollIntoView) status.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    try {
      await runPool(plan, 4, async (p) => {
        const snap = store.getLeads().find(l => l.id === p.id);
        if (!snap) return;
        const email = await composeEmail(snap, { code: p.pain.code, painText: p.pain.text, carrier, variant: p.variant });
        const all = store.getLeads();
        const lead = all.find(l => l.id === p.id);
        if (lead && ['candidate', 'email_ready'].includes(lead.status) && (p.regen || !lead.human_approved)) {
          if (p.regen) lead.regen_count = p.variant;
          if (p.manual) lead.scenario_manual = true;
          this._setEmail(lead, p.pain, carrier, email);
          store.saveLeads(all);
          stats[email.engine]++;
          if (email.ai_error) stats.errors.push(email.ai_error);
        }
        stats.done++;
        show();
        this.refreshAll();
      });
    } finally {
      this._composing = false;
      status.classList.add('hidden');
    }
    if (stats.errors.length) this.toast(`${stats.errors.length} mail AI hatası nedeniyle şablonla üretildi; metinleri göndermeden önce gözden geçirin. Hata: ${stats.errors[0]}`, 'error');
    if (stats.ai || stats.errors.length) this.checkAiStatus();
    return stats;
  },

  async generateEmails() {
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const { pains, carrier } = this._emailCtx();
    const allLeads = store.getLeads();
    const checked = allLeads.filter(l => l.campaign_id === this.currentCampaign && l.domain_checked && !l.domain_conflict);
    if (checked.length === 0) return this.toast('Önce "Çakışma Kontrolü Çalıştır" ile temiz leadleri belirleyin', 'error');

    // Onaylanmış veya gönderilmiş mailler korunur; bekleyen/reddedilenler güncel ICP ile yenilenir.
    const open = checked.filter(l => ['candidate', 'email_ready'].includes(l.status) && !l.human_approved && !l.contact_left && !this.isSuppressed(l.email));
    // Gönderilemeyecek maile emek harcanmasın: e-posta adresi olmayan leadler atlanır.
    const noEmail = open.filter(l => !l.email);
    const eligible = open.filter(l => l.email);
    if (eligible.length === 0) {
      return this.toast(noEmail.length
        ? `${noEmail.length} leadin e-posta adresi yok. Lead Pipeline'da "E-posta ekle" ile adresleri girip tekrar deneyin`
        : 'Üretilecek mail yok (onaylanmış veya gönderilmiş mailler korunur)', 'error');
    }

    const plan = eligible.map((lead, i) => lead.ai_email_content
      ? { id: lead.id, pain: pickPain(lead, pains, i), variant: (lead.regen_count || 0) + 1, regen: true }
      : { id: lead.id, pain: pickPain(lead, pains, i), variant: 0 });
    const stats = await this._composeMany(plan, carrier, 'Mailler üretiliyor');
    if (!stats) return;

    const done = store.getLeads().filter(l => plan.some(p => p.id === l.id) && l.ai_email_content);
    const used = [...new Set(done.map(l => this.scenarioLabel(l.scenario_code, l)))].join(', ');
    const hooked = done.filter(l => l.hook).length;
    const n = stats.ai + stats.template;
    // AI hatası varsa _composeMany uyarıyı göstermiştir; başarı iletisi onu ekrandan silmesin.
    if (!stats.errors.length) this.toast(`${n} mail üretildi${stats.ai ? ` (${stats.ai} tanesi Claude ile)` : ' (şablon)'}, ${hooked} tanesinde kaynaklı kanca. Acı noktaları: ${used}${carrier ? ` · Rakip: ${carrier}` : ''}${noEmail.length ? ` · ${noEmail.length} lead e-posta adresi olmadığı için atlandı` : ''}`);
    this.updateStep(4, 'done');
    this.refreshAll();
  },

  loadEmailsTable() {
    const emailLeads = this.leads.filter(l => l.ai_email_content);
    const tbody = document.getElementById('emails-table');
    const empty = document.getElementById('emails-empty');
    const selectable = new Set(emailLeads.filter(l => l.status === 'email_ready').map(l => l.id));
    this.selectedEmailIds = new Set([...this.selectedEmailIds].filter(id => selectable.has(id)));
    if (emailLeads.length === 0) { tbody.innerHTML = ''; empty.classList.remove('hidden'); this.updateSelectionUI(); return; }
    empty.classList.add('hidden');
    tbody.innerHTML = emailLeads.map(l => `
      <tr>
        <td class="checkbox-cell">
          <input type="checkbox" ${this.selectedEmailIds.has(l.id) ? 'checked' : ''} onchange="app.toggleSelect(${l.id}, this.checked)"
           ${l.status !== 'email_ready' ? 'disabled' : ''}>
        </td>
        <td><strong>${esc(l.company_name)}</strong>${this.hookLabel(l)}</td>
        <td>${esc(l.contact_name)} ${esc(l.contact_surname || '')}${this.emailWarning(l)}</td>
        <td>${esc(this.scenarioLabel(l.scenario_code, l))}${l.carrier ? `<div style="font-size:13px;color:var(--text-secondary)">Rakip: ${esc(l.carrier)}</div>` : ''}</td>
        <td data-no-i18n style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(l.ai_email_subject || '-')}</td>
        <td>${l.human_approved ? '<span class="badge badge-clean">Onaylı</span>' : l.rejected ? '<span class="badge badge-conflict">Reddedildi</span>' : '<span class="badge badge-pending">Bekliyor</span>'}</td>
        <td><span class="badge badge-${esc(l.status)}">${this.statusLabel(l.status)}</span>${this.sequenceLabel(l) ? `<div style="font-size:13px;color:var(--text-secondary)">${esc(this.sequenceLabel(l))}</div>` : (l.status === 'email_ready' && (l.followups || []).length && l.followups_enabled !== false ? `<div style="font-size:13px;color:var(--text-secondary)">+${l.followups.length} takip</div>` : '')}</td>
        <td>
          <button class="btn btn-sm btn-outline" onclick="app.openEmailModal(${l.id})">Önizle</button>
          ${l.status === 'email_ready' ? `<button class="btn btn-sm ${l.rejected ? 'btn-primary' : 'btn-outline'}" onclick="app.regenerateLead(${l.id})">Yeniden Üret</button>` : ''}
        </td>
      </tr>
    `).join('');
    this.updateSelectionUI();
  },

  emailWarning(l) {
    if (l.email && l.email_verified === 'valid') {
      return l.email_confirmed_by === 'manual' ? '<div style="font-size:13px;color:var(--text-secondary)">✓ sizin onayınızla doğrulandı</div>' : '';
    }
    const note = !l.email ? 'e-posta adresi yok' : l.email_verified === 'invalid' ? (l.email_note || 'e-posta geçersiz')
      : l.domain_ok ? 'alan adı e-posta alıyor; posta kutusu doğrulanmadı'
      : l.email_source === 'manual' ? 'elle girildi, doğrulanmadı' : 'e-posta doğrulanmadı';
    return `<div style="font-size:13px;color:#b45309">⚠ ${esc(note)}</div>`;
  },

  // ── Seçim ve toplu işlemler ──
  updateSelectionUI() {
    const countEl = document.getElementById('email-selected-count');
    if (countEl) countEl.textContent = `${this.selectedEmailIds.size} seçili`;
    const all = document.getElementById('select-all-emails');
    if (all) {
      const selectable = this.leads.filter(l => l.ai_email_content && l.status === 'email_ready').length;
      all.checked = selectable > 0 && this.selectedEmailIds.size === selectable;
    }
  },

  toggleSelect(id, checked) {
    if (checked) this.selectedEmailIds.add(id); else this.selectedEmailIds.delete(id);
    this.updateSelectionUI();
  },

  toggleAllSelection(checked) {
    this.selectedEmailIds = checked
      ? new Set(this.leads.filter(l => l.ai_email_content && l.status === 'email_ready').map(l => l.id))
      : new Set();
    this.loadEmailsTable();
  },

  _withSelected(fn) {
    if (this.selectedEmailIds.size === 0) { this.toast('Önce listeden e-posta seçin', 'error'); return 0; }
    const allLeads = store.getLeads();
    const targets = allLeads.filter(l => this.selectedEmailIds.has(l.id) && l.status === 'email_ready');
    fn(targets);
    store.saveLeads(allLeads);
    this.selectedEmailIds = new Set();
    this.refreshAll();
    return targets.length;
  },

  bulkApprove() {
    const n = this._withSelected(t => t.forEach(l => { l.human_approved = true; l.rejected = false; }));
    if (n) this.toast(`${n} e-posta toplu onaylandı`);
  },

  bulkReject() {
    const n = this._withSelected(t => t.forEach(l => { l.human_approved = false; l.rejected = true; }));
    if (n) this.toast(`${n} e-posta reddedildi. "Yeniden Üret" ile yeni versiyon oluşturabilirsiniz`, 'error');
  },

  async bulkRegenerate() {
    if (this.selectedEmailIds.size === 0) return this.toast('Önce listeden e-posta seçin', 'error');
    const { pains, carrier } = this._emailCtx();
    const targets = store.getLeads().filter(l => this.selectedEmailIds.has(l.id) && l.status === 'email_ready');
    this.selectedEmailIds = new Set();
    const plan = targets.map((l, i) => ({ id: l.id, pain: pickPain(l, pains, i), variant: (l.regen_count || 0) + 1, regen: true }));
    const stats = await this._composeMany(plan, carrier, 'Yeniden üretiliyor');
    if (stats && !stats.errors.length) this.toast(`${stats.ai + stats.template} e-posta yeniden üretildi`);
  },

  async regenerateLead(id) {
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead || lead.status !== 'email_ready') return;
    const { pains, carrier } = this._emailCtx();
    const stats = await this._composeMany([{ id, pain: pickPain(lead, pains, 0), variant: (lead.regen_count || 0) + 1, regen: true }], carrier, 'Yeniden üretiliyor');
    if (stats && stats.done) this.toast('Yeni e-posta versiyonu üretildi');
  },

  openEmailModal(id) {
    const allLeads = store.getLeads();
    const lead = allLeads.find(l => l.id === id);
    if (!lead) return;
    this.modalLeadId = id;
    document.getElementById('modal-recipient').value = `${lead.contact_name} ${lead.contact_surname || ''} <${lead.email}>`;
    document.getElementById('modal-subject').value = lead.ai_email_subject || '';
    document.getElementById('modal-body-text').value = lead.ai_email_content || 'Henüz AI mail üretilmedi.';
    const h = lead.hook;
    document.getElementById('modal-hook').innerHTML = h
      ? `🎯 <strong>Kanca — ${esc(HOOK_LABEL[h.type] || h.type)}:</strong> ${esc(h.text)}<br><span style="color:var(--text-secondary)">Kanıt: ${esc(h.evidence)} · Kaynak: ${esc(h.source)} · ${esc(h.retrieved_at || '')}</span>`
      : '<span style="color:var(--text-secondary)">Kanca yok: kullanılabilecek bir tetikleyici bulunamadı, mail genel açılışla yazıldı. Lead penceresinden kendi kancanızı yazabilirsiniz.</span>';
    document.getElementById('modal-domain').textContent = lead.sending_domain || activeProfile().sendingDomain;
    document.getElementById('modal-engine').innerHTML = lead.email_engine === 'ai'
      ? `<span class="badge badge-clean">Claude ile yazıldı</span>${lead.email_model ? ` <code>${esc(lead.email_model)}</code>` : ''}`
      : lead.email_engine === 'template' ? '<span class="badge badge-pending">Şablonla yazıldı</span>' : '';
    document.getElementById('modal-footer').textContent = emailFooter() + (this._me && this._me.unsubscribe_link ? `\n${unsubscribeLabel()}  ← çıkış bağlantısı bu kelimeye gömülür` : '');
    const attachNote = this.attachmentSummary(lead.campaign_id);
    document.getElementById('modal-attachments').innerHTML = attachNote ? `📎 <strong>Ekler:</strong> ${esc(attachNote)} <span style="color:var(--text-secondary)">(E-posta Kampanyası sayfasından değişir)</span>` : '';
    document.getElementById('modal-scenario').textContent = lead.carrier ? ` | Rakip: ${lead.carrier}` : '';
    this._fillScenarioSelect(lead);
    this._fillFollowups(lead);
    document.getElementById('email-modal').classList.remove('hidden');
  },

  // Takip mailleri ilk maille birlikte onaylanır; gönderimden sonra yalnızca durum ve "durdur" görünür.
  _fillFollowups(lead) {
    const box = document.getElementById('modal-followups');
    const list = lead.followups || [];
    const editable = lead.status === 'email_ready';
    const on = document.getElementById('modal-followups-on');
    on.checked = list.length > 0 && lead.followups_enabled !== false;
    on.disabled = !editable || !list.length;
    box.innerHTML = list.length ? list.map((f, i) => `
      <div style="margin-top:10px">
        <div style="font-size:13px;color:var(--text-secondary);margin-bottom:4px">Takip ${f.step} · yanıt gelmezse <input type="number" id="modal-followup-day-${i}" min="1" max="60" value="${Number(f.day) || ''}" style="width:64px;padding:2px 6px" ${editable ? '' : 'disabled'}>. gün · ${esc(f.subject)}</div>
        <textarea id="modal-followup-${i}" rows="5" style="font-family:Georgia,serif;line-height:1.6" ${editable ? '' : 'disabled'}>${esc(f.body)}</textarea>
      </div>`).join('')
      : '<div style="font-size:13px;color:var(--text-secondary);margin-top:6px">Bu mail için takip metni yok. "Yeniden Üret" ile takip mailleri de yazılır.</div>';
    const label = this.sequenceLabel(lead);
    const active = (this._sequences[lead.gmail_thread_id] || []).some(s => s.status === 'scheduled');
    document.getElementById('modal-seq-status').innerHTML = label
      ? `<div style="margin-top:8px;font-size:14px"><strong>Durum:</strong> ${esc(label)}${active ? ` <button class="btn btn-outline btn-sm" onclick="app.cancelSequence(${lead.id})">Takibi durdur</button>` : ''}</div>` : '';
  },

  // Seçenekler: profilin tüm senaryoları + ICP'deki özel (anahtar kelimeye uymayan) acı noktaları.
  _scenarioOptions() {
    const opts = Object.entries(activeProfile().scenarioLabels).map(([code, label]) => ({ value: code, code, text: '', label }));
    parsePainPoints(this.getCampaignIcp().pain_points).filter(p => p.code === 'custom').forEach(p => {
      if (!opts.some(o => o.code === 'custom' && o.text === p.text)) opts.push({ value: `custom:${p.text}`, code: 'custom', text: p.text, label: p.text });
    });
    return opts;
  },

  _fillScenarioSelect(lead) {
    const sel = document.getElementById('modal-scenario-select');
    const opts = this._scenarioOptions();
    const current = lead.scenario_code === 'custom' ? `custom:${lead.pain_text || ''}` : lead.scenario_code;
    // Lead'in mevcut özel senaryosu artık ICP'de yoksa da listede görünsün.
    if (lead.scenario_code && !opts.some(o => o.value === current)) {
      opts.push({ value: current, label: this.scenarioLabel(lead.scenario_code, lead) });
    }
    sel.innerHTML = (lead.scenario_code ? '' : '<option value="">Senaryo seçin…</option>') +
      opts.map(o => `<option value="${esc(o.value)}"${o.value === current ? ' selected' : ''}>${esc(o.label)}</option>`).join('');
    // Gönderilmiş/yanıtlanmış mailin senaryosu değiştirilemez.
    sel.disabled = lead.status !== 'email_ready';
  },

  async changeScenarioFromModal(value) {
    if (!this.modalLeadId || !value) return;
    const id = this.modalLeadId;
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead || lead.status !== 'email_ready') return;
    const [code, ...rest] = value.split(':');
    const pain = { code, text: code === 'custom' ? rest.join(':') : '' };
    const stats = await this._composeMany([{ id, pain, variant: (lead.regen_count || 0) + 1, regen: true, manual: true }], this._emailCtx().carrier, 'Mail yeniden yazılıyor');
    if (!stats) return;
    const updated = store.getLeads().find(l => l.id === id);
    this.toast(`Senaryo "${this.scenarioLabel(updated.scenario_code, updated)}" olarak değiştirildi, mail yeniden yazıldı`);
    if (this.modalLeadId === id) this.openEmailModal(id);
  },

  closeModal() {
    document.getElementById('email-modal').classList.add('hidden');
    this.modalLeadId = null;
  },

  async regenerateFromModal() {
    if (!this.modalLeadId) return;
    const id = this.modalLeadId;
    await this.regenerateLead(id);
    if (this.modalLeadId === id) this.openEmailModal(id);
  },

  approveEmail() {
    if (!this.modalLeadId) return;
    const allLeads = store.getLeads();
    const lead = allLeads.find(l => l.id === this.modalLeadId);
    if (lead) {
      lead.human_approved = true;
      lead.rejected = false;
      lead.ai_email_subject = document.getElementById('modal-subject').value;
      lead.ai_email_content = document.getElementById('modal-body-text').value;
      const base = lead.ai_email_subject.replace(/^\s*(re|ynt|yanıt)\s*:\s*/i, '');
      lead.followups = (lead.followups || []).map((f, i) => {
        const el = document.getElementById(`modal-followup-${i}`);
        const dayEl = document.getElementById(`modal-followup-day-${i}`);
        const day = Math.round(Number(dayEl && dayEl.value));
        return { ...f, subject: `Re: ${base}`, body: el ? el.value : f.body, day: day >= 1 && day <= 60 ? day : f.day };
      }).filter(f => f.body.trim()).sort((a, b) => a.day - b.day).map((f, i) => ({ ...f, step: i + 1 }));
      lead.followups_enabled = document.getElementById('modal-followups-on').checked;
      store.saveLeads(allLeads);
      interactionLog.log([interactionLog.event(lead, 'email_approved', { direction: 'internal', subject: lead.ai_email_subject, body: lead.ai_email_content })]);
    }
    this.toast('E-posta onaylandı');
    this.closeModal();
    this.refreshAll();
  },

  rejectEmail() {
    if (!this.modalLeadId) return;
    const allLeads = store.getLeads();
    const lead = allLeads.find(l => l.id === this.modalLeadId);
    if (lead) { lead.human_approved = false; lead.rejected = true; store.saveLeads(allLeads); }
    this.toast('E-posta reddedildi. "Yeniden Üret" ile yeni versiyon oluşturabilirsiniz', 'error');
    this.closeModal();
    this.refreshAll();
  },

  sendEmails() {
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const allLeads = store.getLeads();
    let sentCount = 0;
    const now = new Date().toLocaleString(LOCALE);
    const approved = allLeads.filter(l => l.campaign_id === this.currentCampaign && l.human_approved && l.status === 'email_ready');
    const left = approved.filter(l => l.contact_left);
    if (left.length) this.toast(`${left.length} mail, kişi şirketten ayrıldığı için gönderilmedi`, 'error');
    // Listeden çıkmak isteyenlere hiçbir kampanyada yazılmaz (sunucu da ayrıca kontrol eder).
    const optedOut = approved.filter(l => l.do_not_contact || this.isSuppressed(l.email));
    if (optedOut.length) this.toast(`${optedOut.length} mail, kişi listeden çıkmak istediği için gönderilmedi`, 'error');
    // Adresi olmayan / geçersiz olanlara asla gönderilmez; doğrulanmamış olanlar için onay istenir.
    const blocked = approved.filter(l => !l.email || l.email_verified === 'invalid');
    const unverified = approved.filter(l => l.email && l.email_verified === 'pending');
    let skipUnverified = false;
    if (unverified.length && !confirm(`${unverified.length} mailin e-posta adresi doğrulanmamış (Apollo "doğrulandı" demedi). Bu adreslere de gönderilsin mi?\n\nİptal: bunlar gönderilmez, onaylı olarak bekler.`)) skipUnverified = true;
    if (blocked.length) this.toast(`${blocked.length} mail adres yok/geçersiz olduğu için gönderilmedi`, 'error');
    // Gmail bağlıysa gerçek gönderim; değilse eskisi gibi simülasyon.
    if (this._me && this._me.gmail_connected) {
      return this._sendViaGmail(approved.filter(l => !l.contact_left && !optedOut.includes(l) && !blocked.includes(l) && !(skipUnverified && unverified.includes(l))));
    }
    const sentEvents = [];
    for (const l of approved) {
      if (l.contact_left || optedOut.includes(l) || blocked.includes(l) || (skipUnverified && unverified.includes(l))) continue;
      l.status = 'sent';
      l.sent_at = now;
      sentCount++;
      l.sent_body = withFooter(l.ai_email_content);
      sentEvents.push(interactionLog.event(l, 'email_sent', { direction: 'out', subject: l.ai_email_subject, body: l.sent_body, rep: '' }, now));
    }
    interactionLog.log(sentEvents);
    if (sentCount === 0) return this.toast(approved.length ? 'Gönderilebilecek onaylı mail yok' : 'Onaylanmış mail yok', 'error');
    store.saveLeads(allLeads);
    this.toast(`${sentCount} e-posta gönderildi! Açılma simülasyonu 3 saniye içinde...`, 'info');
    this.updateStep(5, 'done');
    this.refreshAll();

    setTimeout(() => {
      const leads2 = store.getLeads();
      const events = [];
      for (const l of leads2) {
        if (l.campaign_id === this.currentCampaign && l.status === 'sent') {
          const r = Math.random();
          if (r < 0.05) { l.status = 'bounced'; events.push(interactionLog.event(l, 'email_bounced', { direction: 'in', rep: '', source: 'simulation' }, l.sent_at)); }
          else if (r < 0.80) {
            l.status = 'opened'; l.opened_at = new Date().toLocaleString(LOCALE);
            events.push(interactionLog.event(l, 'email_opened', { direction: 'in', rep: '', source: 'simulation' }, l.opened_at));
          }
        }
      }
      store.saveLeads(leads2);
      interactionLog.log(events);
      this.refreshAll();
      this.toast('Açılma simülasyonu tamamlandı');
    }, 3000);
  },

  // Sunucunun takip maillerini ve yanıtları geçmişe doğru firma/kişi altında yazabilmesi için gönderimle giden bilgiler.
  _leadMeta(lead) {
    const e = interactionLog.event(lead, 'email_sent');
    return Object.fromEntries(['company_key', 'company_name', 'company_domain', 'campaign_id', 'campaign_name', 'contact_key',
      'contact_name', 'contact_title', 'contact_email', 'scenario', 'rep'].map(k => [k, e[k]]));
  },

  // Onaylı mailleri bağlı Gmail hesabından tek tek gönderir. Sunucu 24 saatlik limiti ve
  // MAIL_REDIRECT_TO test yönlendirmesini uygular; her başarılı gönderim hemen kaydedilir.
  async _sendViaGmail(list) {
    if (!list.length) return this.toast('Gönderilebilecek onaylı mail yok', 'error');
    if (!activeProfile().company.address) {
      this.navigate('company');
      return this.toast("Gerçek gönderim için Şirket Profili'nde \"Gönderen kimliği\" bölümüne adres girin", 'error');
    }
    const me = this._me;
    const mode = me.mail_redirect_to
      ? `\n\nTEST MODU: Mailler alıcılara değil, ${me.mail_redirect_to} adresine yönlendirilecek.`
      : '\n\nMailler gerçek alıcılara gidecek ve bu işlem geri alınamaz.';
    // Gönderen, giriş yapan hesap değil bağlı gönderim kutusudur (birden çoksa sunucu seçer); onay penceresi onu göstermeli.
    const from = (me.mailboxes || []).length ? me.mailboxes.join(', ') : me.email;
    if (!confirm(`${list.length} e-posta ${from} hesabından gönderilecek (son 24 saatte en fazla ${me.daily_send_limit}).${mode}\n\nDevam edilsin mi?`)) return;
    const senderName = store.getSettings().sender_name;
    // Sunucu yalnızca kendi kaydında onaylı görünen maili gönderir: onaylar önce sunucuya yazılır.
    try { await store._pushRecords(); } catch { return this.toast('Onaylar sunucuya kaydedilemedi; gönderim başlamadı', 'error'); }
    let ok = 0;
    for (const target of list) {
      this.toast(`Gönderiliyor… ${ok + 1} / ${list.length}`, 'info');
      let data;
      try {
        const res = await fetch('/api/gmail/send', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: target.email, subject: target.ai_email_subject, body: withFooter(target.ai_email_content),
            sender_name: senderName, lead_id: target.id, profile_id: store.profileId, meta: this._leadMeta(target),
            attachments: this.attachmentIdsFor(target.campaign_id, 0),
            followups: target.followups_enabled === false ? [] : (target.followups || []).map(f => ({ step: f.step, day: f.day, subject: f.subject, body: withFooter(f.body),
              attachments: this.attachmentIdsFor(target.campaign_id, f.step) })) })
        });
        data = await res.json();
        if (!res.ok) {
          this.toast(data.error || 'Gönderim başarısız', 'error');
          if (/^GMAIL_/.test(data.code || '')) this.loadAccount();
          // Ret listesindeki tek bir alıcı diğerlerini durdurmaz.
          if (data.code === 'SUPPRESSED') { await this.loadSuppression(); continue; }
          // Yakın zamanda yazılmış kişi atlanır; limit ya da bounce freni gönderimi durdurur.
          if (data.code === 'RECENTLY_CONTACTED') continue;
          // Onayı sunucuda görünmeyen ya da onaydan sonra değişmiş mail atlanır.
          if (data.code === 'NOT_APPROVED' || data.code === 'APPROVAL_MISMATCH') continue;
          this.loadDeliverability();
          break;
        }
      } catch {
        this.toast('Sunucuya ulaşılamadı; gönderim durduruldu', 'error');
        break;
      }
      // Her gönderimden sonra güncel listeyi okuyup yazar; arada yapılan değişiklikler ezilmez.
      const all = store.getLeads();
      const l = all.find(x => x.id === target.id);
      const now = new Date().toLocaleString(LOCALE);
      Object.assign(l, {
        status: 'sent', sent_at: now, sent_body: withFooter(target.ai_email_content), gmail_message_id: data.message_id, gmail_thread_id: data.thread_id, sent_from: data.sender || null,
        send_mode: data.redirected_to ? 'gmail_test' : 'gmail'
      });
      if (data.redirected_to) l.redirected_to = data.redirected_to;
      store.saveLeads(all);
      interactionLog.log([interactionLog.event(l, 'email_sent', {
        direction: 'out', subject: l.ai_email_subject, body: l.sent_body, rep: '',
        source: data.redirected_to ? 'gmail_test' : 'gmail',
        note: [data.attachments && data.attachments.length ? `Ek: ${data.attachments.join(', ')}` : '', data.redirected_to ? `Test modu: ${data.redirected_to} adresine yönlendirildi` : ''].filter(Boolean).join(' · ')
      }, now)]);
      ok++;
      if (data.scheduled && data.scheduled.length) await this.loadSequences();
      this.refreshAll();
      if (ok < list.length) await new Promise(r => setTimeout(r, 1500));
    }
    if (ok) {
      this.toast(`${ok} e-posta Gmail'den gönderildi${me.mail_redirect_to ? ' (test modu)' : ''}`);
      this.updateStep(5, 'done');
      this.loadDeliverability();
    }
  },

  // Yanıtlar sunucuda okunur ve sınıflandırılır (Cloud Scheduler saatte bir, tarayıcı açıkken birkaç dakikada bir).
  // Burada henüz uygulanmamış olanlar leadlere işlenir; geçmişe sunucuyla aynı dedupe anahtarıyla yazılır.
  async checkGmailReplies(silent = false) {
    if (!this._me || !this._me.gmail_connected) { if (!silent) this.toast("Önce Gmail'i bağlayın", 'error'); return; }
    if (this._syncing) return;
    this._syncing = true;
    this._lastReplyCheck = Date.now();
    let data;
    try {
      const res = await fetch('/api/inbox/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_id: store.profileId }) });
      data = await res.json();
      if (!res.ok) throw new Error(data.error);
    } catch (e) {
      if (!silent) this.toast(e.message || 'Yanıtlar alınamadı', 'error');
      return;
    } finally { this._syncing = false; }
    await store.pull(); // başka pencerede yapılan değişiklikler önce alınır
    const all = store.getLeads();
    const reps = store.getSalesReps();
    const applied = [];
    let replies = 0, bounces = 0, later = 0;
    for (const r of data.pending) {
      applied.push(r.id);
      // Lead numaraları sıfırlamadan sonra yeniden kullanılır; konuşma kimliği de eşleşmeli.
      const lead = all.find(l => l.id === r.lead_id && (!r.thread_id || l.gmail_thread_id === r.thread_id));
      if (!lead) continue;
      lead.gmail_seen = lead.gmail_seen || [];
      if (lead.gmail_seen.includes(r.message_id)) continue;
      lead.gmail_seen.push(r.message_id);
      const at = new Date(r.received_at).toLocaleString(LOCALE);
      if (r.bounce) {
        lead.status = 'bounced';
        lead.bounce_message_id = r.message_id;
        interactionLog.log([interactionLog.event(lead, 'email_bounced', { direction: 'in', body: r.text, source: 'gmail', rep: '',
          dedupe_key: `${store.profileId}:email_bounced:gmail:${r.message_id}` }, at)]);
        bounces++;
      } else if (r.category === 'handoff_reply') {
        // Devirden sonra gelen yanıt: ilk yanıtın ve atamanın üzerine yazılmaz, devir kaydının altına eklenir.
        lead.handoff = lead.handoff || { rep: (r.extra || {}).rep || lead.assigned_rep || '', rep_email: '', at: '' };
        lead.handoff.later = [...(lead.handoff.later || []), { text: r.text, at, forwarded: Boolean((r.extra || {}).forwarded) }];
        lead.interaction_at = at;
        later++;
      } else {
        const ai = r.engine === 'ai' ? { category: r.category, reason: r.reason, draft_paragraphs: r.draft, follow_up_on: (r.extra || {}).follow_up_on, referral: (r.extra || {}).referral } : null;
        if (this._recordReply(lead, r.text, 'gmail', reps, all, at, ai, { messageId: r.message_id }).counted) replies++;
      }
    }
    store.saveLeads(all);
    // Sunucunun lead kaydına kendisinin işlediği yanıtlar (store.pull ile yukarıda alındı) sayıya eklenir.
    const srv = data.applied || {};
    replies += srv.replies || 0; bounces += srv.bounces || 0; later += srv.later || 0;
    // Sunucunun işlediği yanıtlar arasında "listeden çıkar" olabilir: ret listesi sunucudan tazelenir.
    if (srv.replies) await this.loadSuppression();
    if (applied.length) {
      fetch('/api/inbox/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: applied }) }).catch(() => {});
    }
    const s = data.summary || {};
    if (s.opt_outs) {
      await this.loadSuppression();
      this.toast(`${s.opt_outs} kişi Gmail üzerinden listeden çıkmak istedi; ret listesine eklendi`, 'info');
    }
    if (s.sent) this.toast(`${s.sent} takip maili aynı konuşmadan gönderildi`, 'info');
    if (later) this.toast(`Devredilmiş ${later} konuşmaya müşteriden yeni yanıt geldi; temsilciye iletildi ya da temsilci zaten bilgideydi`, 'info');
    if (s.errors && s.errors.length && !silent) this.toast(`Gmail: ${s.errors[0]}`, 'error');
    await this.loadSequences();
    if (bounces || s.blocked) this.loadDeliverability();
    if (replies || bounces) {
      this.toast(`Gmail: ${replies} yeni yanıt${bounces ? `, ${bounces} ulaşmayan mail` : ''}`);
      if (replies) this.updateStep(6, 'done');
    } else if (!silent && !s.opt_outs && !s.sent) this.toast('Yeni yanıt yok', 'info');
    this.refreshAll();
  },

  // ── Takip dizileri (sunucuda zamanlanır) ──
  _sequences: {},

  async loadSequences() {
    if (!store.serverMode) return;
    try {
      const res = await fetch(`/api/sequences?profile=${encodeURIComponent(store.profileId)}`);
      if (!res.ok) return;
      const data = await res.json();
      const by = {};
      data.steps.forEach(s => { if (s.thread_id) (by[s.thread_id] = by[s.thread_id] || []).push(s); }); // konuşma kimliğine göre
      this._sequences = by;
      this.renderFollowupAlert(data.alert);
    } catch { /* son bilinen durum gösterilir */ }
  },

  // Gönderilemeyen takipler ana sayfada görünür; yoksa kimse fark etmeden bekleyip düşerler.
  renderFollowupAlert(a) {
    const box = document.getElementById('followup-alert');
    if (!box) return;
    const lines = [];
    if (a && a.disconnected_count) {
      lines.push(`<div><strong>⚠ Gmail bağlantısı koptu.</strong> <span>${a.disconnected_count} takip maili bekliyor (kutu: ${esc(a.disconnected.join(', '))}).</span> <span>Kutuyu kenar çubuğundan yeniden bağlayın; takipler kaldığı yerden devam eder. ${a.hold_days} gün içinde bağlanmazsa vakti gelen takipler düşer.</span></div>`);
    }
    if (a && a.stuck_count) {
      lines.push(`<div><strong>⚠ ${a.stuck_count} takip maili gönderilemiyor.</strong> <span>Neden: ${esc(a.stuck_reason || '')}.</span> <span>${a.window_open === false ? 'Gönderim saati gelince yeniden denenir (hafta içi 09:00–18:00, resmî tatiller dışında).' : 'Her saat yeniden denenir.'}</span></div>`);
    }
    box.innerHTML = lines.join('');
    box.classList.toggle('hidden', !lines.length);
  },

  // Kısa durum metni: "Takip 1/2 gönderildi · sonraki 5 Kas" / "Takip durdu: yanıt geldi".
  sequenceLabel(lead) {
    const steps = this._sequences[lead.gmail_thread_id];
    if (!steps || !steps.length) return '';
    const latest = {};
    steps.forEach(s => { latest[s.step] = s; }); // yeniden gönderimde son satır geçerlidir
    const list = Object.values(latest);
    const sent = list.filter(s => s.status === 'sent').length;
    const next = list.find(s => s.status === 'scheduled');
    const stopped = list.find(s => s.status === 'cancelled' || s.status === 'failed');
    const reasons = { reply: 'yanıt geldi', bounce: 'mail ulaşmadı', opt_out: 'listeden çıktı', 'kişi ayrıldı': 'kişi ayrıldı', 'elle durduruldu': 'elle durduruldu' };
    if (next && next.reason) return `Takip ${sent}/${list.length} · bekliyor: ${next.reason}`;
    if (next) return `Takip ${sent}/${list.length} · sonraki ${new Date(next.due_at).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' })}`;
    if (stopped) return `Takip durdu (${stopped.status === 'failed' ? `hata: ${stopped.reason || ''}` : reasons[stopped.reason] || stopped.reason || ''})${sent ? ` · ${sent} gönderildi` : ''}`;
    return `Takip tamamlandı · ${sent}/${list.length}`;
  },

  async cancelSequence(id, reason = 'elle durduruldu', quiet = false) {
    if (!store.serverMode) return;
    if (!quiet && !confirm('Bu kişiye zamanlanmış takip mailleri iptal edilsin mi?')) return;
    try {
      const res = await fetch('/api/sequences/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile_id: store.profileId, lead_id: id, reason, thread_id: (store.getLeads().find(l => l.id === id) || {}).gmail_thread_id }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (!quiet) this.toast(data.cancelled ? `${data.cancelled} takip maili iptal edildi` : 'İptal edilecek takip yok', 'info');
    } catch (e) { if (!quiet) this.toast(e.message || 'Takip durdurulamadı', 'error'); }
    await this.loadSequences();
    this.refreshAll();
    if (!quiet && this.modalLeadId === id) this.openEmailModal(id);
  },

  // ── Ret listesi (listeden çıkanlar) ──
  // Kaynak sunucudaki silinmez etkileşim geçmişidir (opt_out / opt_out_revoked olayları).
  _suppression: [],
  suppressionEntry(email) {
    const e = String(email || '').toLowerCase().trim();
    return (e && this._suppression.find(s => s.email === e)) || null;
  },

  isSuppressed(email) {
    const e = String(email || '').toLowerCase().trim();
    return Boolean(e) && this._suppression.some(s => s.email === e);
  },

  async loadSuppression() {
    if (store.serverMode) {
      try {
        const res = await fetch(`/api/suppression?profile=${encodeURIComponent(store.profileId)}`);
        if (res.ok) this._suppression = (await res.json()).entries || [];
      } catch { /* sunucu yoksa son bilinen liste kullanılır */ }
    }
    const src = OPTOUT_SOURCE;
    // Bağlantıyla çıkış bir yanıt değildir; yine de Yanıt Yönetimi'nde ve lead satırında görünmesi için tablolar yenilenir.
    if (this.leads) { this.renderLeadsTable(); this.loadResponsesTable(); this.loadCallsTable(); }
    const tbody = document.getElementById('suppression-table');
    document.getElementById('suppression-count').textContent = `${this._suppression.length} adres`;
    tbody.innerHTML = this._suppression.length ? this._suppression.map(s => `<tr>
        <td>${esc(s.email)}</td><td>${esc(s.company_name || '-')}</td><td>${esc(src[s.source] || s.source || '-')}${s.note ? `<div style="font-size:13px;color:var(--text-secondary)">${esc(s.note)}</div>` : ''}</td>
        <td>${esc(new Date(s.occurred_at).toLocaleString(LOCALE))}</td>
        <td style="white-space:nowrap"><button class="btn btn-outline btn-sm" onclick="app.revokeSuppression(${jsArg(s.email)})">Geri al</button></td></tr>`).join('')
      : '<tr><td colspan="5" style="color:var(--text-secondary)">Henüz listeden çıkan yok</td></tr>';
  },

  async _logOptOut(lead, source, note, at, key, type = 'opt_out') {
    const email = String(lead.email || '').toLowerCase().trim();
    await interactionLog.log([interactionLog.event(lead, type, {
      direction: type === 'opt_out' ? 'in' : 'internal', contact_email: email, contact_key: 'e:' + email,
      source, note, rep: '', dedupe_key: `${store.profileId}:${type}:${email}:${key}`
    }, at)]);
    await this.loadSuppression();
  },

  async addSuppressionManual() {
    const el = document.getElementById('suppression-input');
    const emails = [...new Set(el.value.split(/[\s,;]+/).map(e => e.trim().toLowerCase()).filter(Boolean))];
    const bad = emails.filter(e => !EMAIL_OK.test(e));
    if (!emails.length) return this.toast('Eklenecek e-posta adresi yazın', 'error');
    if (bad.length) return this.toast(`Geçersiz adres: ${bad.slice(0, 3).join(', ')}`, 'error');
    if (!store.serverMode) return this.toast('Ret listesi sunucuda tutulur; sunucuya ulaşılamıyor', 'error');
    const fresh = emails.filter(e => !this.isSuppressed(e));
    const at = new Date().toLocaleString(LOCALE);
    const leads = store.getLeads();
    const events = fresh.map(email => {
      const lead = leads.find(l => (l.email || '').toLowerCase() === email)
        || { email, company_domain: email.split('@')[1], company_name: email.split('@')[1] };
      return interactionLog.event(lead, 'opt_out', { direction: 'internal', contact_email: email, contact_key: 'e:' + email,
        source: 'manual_list', note: '', rep: '', dedupe_key: `${store.profileId}:opt_out:${email}:manual:${at}` }, at);
    });
    await interactionLog.log(events);
    await this.loadSuppression();
    el.value = '';
    this.toast(`${fresh.length} adres ret listesine eklendi${emails.length > fresh.length ? ` (${emails.length - fresh.length} tanesi zaten listedeydi)` : ''}`);
    this.refreshAll();
  },

  async revokeSuppression(email) {
    if (!confirm(`${email} ret listesinden çıkarılsın mı?\n\nBunu yalnızca kişi listeden çıkmak istemediyse (ör. yanıt yanlış sınıflandırıldıysa) yapın. Kayıt geçmişte kalır.`)) return;
    const lead = store.getLeads().find(l => (l.email || '').toLowerCase() === email)
      || { email, company_domain: email.split('@')[1], company_name: email.split('@')[1] };
    await this._logOptOut(lead, 'manual', 'Elle geri alındı', new Date().toLocaleString(LOCALE), `revoke:${Date.now()}`, 'opt_out_revoked');
    this.toast(`${email} ret listesinden çıkarıldı`, 'info');
    this.refreshAll();
  },

  // Kenar çubuğundaki hesap kutusu: giriş yapan kişi, Gmail bağlantısı, test modu ve çıkış.
  async loadAccount() {
    let me;
    try {
      const res = await fetch('/api/me');
      if (res.status === 401) { location.href = '/login.html'; return; }
      me = await res.json();
    } catch { return; }
    this._me = me;
    // Ret metni "otomatik"se, bağlantı bilgisi geldikten sonra formdaki hazır metin güncellenir (elle yazılana dokunulmaz).
    const optField = document.getElementById('co-optout_text');
    if (optField && [DEFAULT_OPTOUT_TEXT, LINK_OPTOUT_TEXT, ''].includes(optField.value)) optField.value = optoutText();
    const box = document.getElementById('account-box');
    document.getElementById('gmail-replies-btn').classList.toggle('hidden', !me.gmail_connected);
    if (new URLSearchParams(location.search).get('gmail') === 'connected') {
      history.replaceState(null, '', location.pathname);
      this.toast((me.mailboxes || []).length > 1 ? `Kutu bağlandı; mailler artık ${me.mailboxes.length} kutuya dağıtılarak gönderilecek` : "Gmail bağlandı; onaylı mailler artık Gmail'den gönderilecek");
    }
    if (!me.auth_enabled) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.innerHTML = `
      <div class="account-email" title="${esc(me.email || '')}">${esc(me.email || '')}</div>
      ${me.gmail_connected
        ? `<div style="margin-top:4px">Gönderim kutuları (${(me.mailboxes || []).length})</div>
          ${(me.mailboxes || []).map(m => `<div class="account-email" style="font-weight:400" title="${esc(m)}">✓ ${esc(m)} <button class="link-btn" title="Bu kutunun bağlantısını kes" onclick="app.disconnectGmail(${jsArg(m)})">kes</button></div>`).join('')}
          <div><a class="link-btn" href="/auth/gmail/connect" title="Başka bir Gmail hesabını gönderim kutusu olarak ekler; açılan Google ekranında o hesabı seçin">+ Kutu ekle</a></div>`
        : `<div><a class="link-btn" href="/auth/gmail/connect">Gmail'i bağla</a> (gerçek gönderim için)</div>`}
      ${me.mail_redirect_to ? `<div style="color:#b45309">Test modu: gönderimler ${esc(me.mail_redirect_to)} adresine</div>` : ''}
      <div><a class="link-btn" href="/auth/logout">Çıkış yap</a></div>`;
    this.checkMailStatus();
    this.loadDeliverability();
    if (me.gmail_connected) {
      this.checkGmailReplies(true);
      // Açık sekmede 3 dakikada bir ve sekmeye her dönüldüğünde; kapalıyken Cloud Scheduler saatte bir çalıştırır.
      if (!this._syncTimer) {
        this._syncTimer = setInterval(() => { if (!document.hidden) this.checkGmailReplies(true); }, 3 * 60 * 1000);
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && Date.now() - (this._lastReplyCheck || 0) > 60000) this.checkGmailReplies(true);
        });
      }
      const note = document.getElementById('replies-auto-note');
      if (note) note.textContent = ' Gmail yanıtları birkaç dakikada bir kendiliğinden kontrol edilir; bu sayfayı yenilemeniz gerekmez.';
    } else this.loadSequences().then(() => { if (this.leads) this.loadCallsTable(); });
  },

  async disconnectGmail(email) {
    const boxes = (this._me && this._me.mailboxes) || [];
    const target = email || boxes[0];
    if (!target) return;
    if (!confirm(`${target} kutusunun bağlantısı kesilsin mi?\n\nBu kutudan başlamış konuşmaların bekleyen takip mailleri gönderilemez ve o konuşmalara uygulamadan cevap yazılamaz.${boxes.length > 1 ? ' Yeni mailler diğer kutulardan gider.' : ' Başka kutu bağlı olmadığı için gönderimler simülasyona döner.'}`)) return;
    try {
      const res = await fetch('/api/mailboxes/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: target }) });
      if (!res.ok) { const d = await res.json().catch(() => ({})); return this.toast(d.error || 'Bağlantı kesilemedi', 'error'); }
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    await this.loadAccount();
    this.toast(`${target} kutusunun bağlantısı kesildi`, 'info');
  },

  // ── Responses ──
  // Yanıtı sınıflandırır, önceliklendirir ve temsilciye atar. Otomatik (ofis dışı) yanıtlar
  // gerçek yanıt sayılmaz; "listeden çıkar" talepleri kara listeye alınır.
  // Gerçek yanıtı Claude ile sınıflandırır (sunucu); hata veya sınır durumunda null döner ve kurallar kullanılır.
  async _aiClassify(lead, rawText) {
    if (!this.aiConfigured) return null;
    try {
      const res = await fetch('/api/replies/classify', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reply_text: stripOwnFooter(rawText) || rawText, sent_subject: lead.ai_email_subject,
          lead: { company_name: lead.company_name, title: lead.title } }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { this._aiClassifyError = data.error || `HTTP ${res.status}`; return null; }
      return data;
    } catch (e) { this._aiClassifyError = e.message; return null; }
  },

  // ai: _aiClassify sonucu (yoksa kurallar). "Listeden çık" kuralla yakalanırsa AI ne derse desin ret sayılır.
  // opts.messageId: Gmail mesajı; geçmiş kaydı sunucunun yazdığıyla aynı dedupe anahtarını alır.
  _recordReply(lead, rawText, source, reps, allLeads, at, ai = null, opts = {}) {
    const text = stripOwnFooter(rawText) || rawText;
    const now = at || new Date().toLocaleString(LOCALE);
    const dedupe = (type) => (opts.messageId ? { dedupe_key: `${store.profileId}:${type}:gmail:${opts.messageId}` } : {});
    // Kayda işleme (durum, sınıf, temsilci, hatırlatma, yönlendirme) sunucuyla ortak kuraldır; yan etkiler burada yürür.
    const { category, counted, meta } = Rules.applyReply(lead, { text, at: now, source, ai, messageId: opts.messageId, channel: opts.channel },
      { reps, allLeads, rule: activeProfile().company.rep_rule, fallbackName: store.getSettings().sender_name });
    // İçerik dili İngilizceyken simülasyon yanıtı Türkçe metinle sınıflandırılır (kurallar Türkçedir), kayda çevirisi
    // yazılır; eşleşen Türkçe ifadeler çevrilmiş metinde geçmediği için gösterilmez.
    const shown = opts.shownText || text;
    if (opts.shownText) {
      if (lead.auto_reply && !counted) lead.auto_reply.text = shown;
      if (lead.reply && counted) Object.assign(lead.reply, { text: shown, summary: shown.length > 110 ? shown.slice(0, 107) + '…' : shown, matched: [] });
    }
    if (!counted) {
      interactionLog.log([interactionLog.event(lead, 'auto_reply', { direction: 'in', body: shown, source, ...dedupe('auto_reply') }, now)]);
      return { category, counted: false };
    }
    // Elle girilen yanıt da zamanlanmış takipleri durdurur (Gmail yanıtlarını sunucu zaten durdurur).
    if (source === 'manual') this.cancelSequence(lead.id, 'reply', true);
    interactionLog.log([interactionLog.event(lead, 'reply_received', { direction: 'in', body: shown, category: meta.label, source, ...(opts.channel ? { note: `Kanal: ${opts.channel}` } : {}), ...dedupe('reply_received') }, now)]);
    // Gerçek "listeden çıkar" yanıtı kişiyi tüm kampanyalar için ret listesine alır. Simülasyon yanıtları
    // gerçek kişilerin adına uydurulduğu için yalnızca bu leadi işaretler, ret listesine yazılmaz.
    if (source !== 'simulation' && this._crmConfigured) {
      const hot = category === 'interested' || category === 'info';
      // Notu sunucu düşer (firma geçmişindeki her olay HubSpot'a aktarılır); burada yalnızca sıcak yanıtta fırsat açılır.
      if (hot) this.crmSync(lead.id, { key: `deal:${opts.messageId || now}`, deal: `${lead.company_name} — ${activeProfile().company.name || 'AI Lead Gen'}` });
    }
    if (category === 'unsubscribe' && source !== 'simulation' && lead.email) {
      this._logOptOut(lead, source, 'Yanıtta listeden çıkma talebi', now, opts.messageId ? `gmail:${opts.messageId}` : `${lead.id}:${now}`);
    }
    return { category, counted: true };
  },

  simulateResponses() {
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const allLeads = store.getLeads();
    const inCampaign = allLeads.filter(l => l.campaign_id === this.currentCampaign);
    const opened = inCampaign.filter(l => l.status === 'opened');
    if (opened.length === 0) {
      const sent = inCampaign.filter(l => l.status === 'sent').length;
      const msg = sent > 0
        ? 'Gönderilen mailler henüz açılmadı; açılma simülasyonu (3 sn) bitince tekrar deneyin'
        : inCampaign.some(l => l.status === 'replied')
          ? 'Açılmış e-postaların hepsi zaten yanıtlandı'
          : 'Yanıt verecek açılmış e-posta yok. Önce e-postaları onaylayıp gönderin';
      return this.toast(msg, 'error');
    }

    // Açılmış maillerin ~%25'i yanıt verir; en az 1 yanıt garanti edilir. Yanıt metinleri
    // benzetimdir ('simulation' etiketli) ama sınıflandırma gerçek sınıflandırıcıyla yapılır.
    const reps = store.getSalesReps();
    const picked = [...opened].sort(() => Math.random() - 0.5).slice(0, Math.max(1, Math.round(opened.length * 0.25)));
    const counts = {};
    for (const l of picked) {
      const prof = activeProfile();
      const bank = prof.replyBank[pickWeighted(prof.replyWeights)];
      const text = bank[Math.floor(Math.random() * bank.length)](l.contact_name);
      const shownText = CL(text);
      const { category } = this._recordReply(l, text, 'simulation', reps, allLeads, undefined, null, shownText === text ? {} : { shownText });
      counts[category] = (counts[category] || 0) + 1;
    }
    store.saveLeads(allLeads);
    const summary = Object.entries(counts).map(([c, n]) => `${n} ${REPLY_META[c].label.toLocaleLowerCase('tr-TR')}`).join(', ');
    this.toast(`${picked.length} yanıt geldi, sınıflandırıldı ve temsilcilere yönlendirildi (${summary})`);
    this.updateStep(6, 'done');
    this.refreshAll();
  },

  async addManualReply() {
    const id = Number(document.getElementById('manual-reply-lead').value);
    const textEl = document.getElementById('manual-reply-text');
    const text = textEl.value.trim();
    const channel = String((document.getElementById('manual-reply-channel') || {}).value || '').trim();
    if (!id) return this.toast('Önce yanıtın geldiği leadi seçin', 'error');
    if (!text) return this.toast('Yanıt metnini yapıştırın', 'error');
    const snap = store.getLeads().find(l => l.id === id);
    if (!snap) return;
    this._aiClassifyError = null;
    if (this.aiConfigured) this.toast('Yanıt Claude ile sınıflandırılıyor…', 'info');
    const ai = await this._aiClassify(snap, text);
    const allLeads = store.getLeads();
    const lead = allLeads.find(l => l.id === id);
    if (!lead) return;
    const { category, counted } = this._recordReply(lead, text, 'manual', store.getSalesReps(), allLeads, undefined, ai, { channel });
    if (this.aiConfigured && !ai) this.toast(`Claude kullanılamadı, kurallarla sınıflandırıldı: ${this._aiClassifyError}`, 'error');
    store.saveLeads(allLeads);
    textEl.value = '';
    this.toast(counted
      ? `Yanıt "${REPLY_META[category].label}" olarak sınıflandırıldı ve ${lead.assigned_rep} temsilcisine yönlendirildi`
      : 'Otomatik (ofis dışı) yanıt olarak algılandı; gerçek yanıt sayılmadı', counted ? 'success' : 'info');
    if (counted) this.updateStep(6, 'done');
    this.refreshAll();
  },

  populateManualReplySelect() {
    const sel = document.getElementById('manual-reply-lead');
    if (!sel) return;
    const keep = sel.value;
    const eligible = store.getLeads().filter(l => l.campaign_id === this.currentCampaign && ['sent', 'opened', 'replied'].includes(l.status));
    sel.innerHTML = '<option value="">Lead seçin...</option>' + eligible.map(l =>
      `<option value="${l.id}">${esc(l.company_name)} — ${esc(l.contact_name)} ${esc(l.contact_surname || '')}${l.status === 'replied' ? ' (yanıtlandı, güncellenir)' : ''}</option>`).join('');
    if (eligible.some(l => String(l.id) === keep)) sel.value = keep;
  },

  loadResponsesTable() {
    const order = { 'Sıcak': 0, 'Ilık': 1, 'İncele': 2, 'Soğuk': 3, 'Kapat': 4 };
    const metaOf = l => REPLY_META[(l.reply && l.reply.category) || 'unknown'];
    // Günü gelen hatırlatmalar en üstte; sonra önceliğe göre.
    const due = l => { const r = this.reminderInfo(l); return r && r.due ? 0 : 1; };
    const replied = this.leads.filter(l => l.status === 'replied')
      .sort((a, b) => due(a) - due(b) || (order[metaOf(a).priority] ?? 5) - (order[metaOf(b).priority] ?? 5));
    const tbody = document.getElementById('responses-table');
    const empty = document.getElementById('responses-empty');
    this.populateManualReplySelect();
    // Mail gönderilmiş ve sonradan listeden çıkmış kişiler (maildeki bağlantıyla ya da elle): yanıt yazmamış olsalar da
    // burada görünür. "Listeden çıkar" diye yanıt verenler zaten yanıt satırı olarak listelenir.
    const optedOut = this.leads.filter(l => (l.sent_at || ['sent', 'opened', 'replied', 'bounced'].includes(l.status)) && !(l.status === 'replied' && l.reply && l.reply.category === 'unsubscribe') && this.isSuppressed(l.email));
    if (replied.length === 0 && optedOut.length === 0) { tbody.innerHTML = ''; empty.classList.remove('hidden'); return; }
    empty.classList.add('hidden');
    const optRows = optedOut.map(l => {
      const s = this.suppressionEntry(l.email) || {};
      return `
      <tr>
        <td><strong>${esc(l.company_name)}</strong></td>
        <td>${esc(l.contact_name)} ${esc(l.contact_surname || '')}</td>
        <td><span class="badge badge-conflict">Listeden çıktı</span><div style="font-size:13px;color:var(--text-secondary)">${esc(OPTOUT_SOURCE[s.source] || s.source || '')}</div></td>
        <td>Kapat</td>
        <td style="max-width:260px;font-size:14px">Bu adrese bir daha mail gönderilmez; bekleyen takipler iptal edildi.</td>
        <td>-</td>
        <td style="font-size:13px">${s.occurred_at ? esc(new Date(s.occurred_at).toLocaleString(LOCALE)) : '-'}</td>
        <td><span style="font-size:13px;color:var(--text-secondary)">Ret Listesi'nde</span></td>
      </tr>`;
    }).join('');
    tbody.innerHTML = replied.map(l => {
      const meta = metaOf(l);
      const rem = this.reminderInfo(l);
      const extra = `${l.handoff ? `<div style="font-size:13px;color:#047857">✓ ${esc(l.handoff.rep)} temsilcisine devredildi${(l.handoff.later || []).length ? ` · sonrasında ${l.handoff.later.length} yanıt` : ''}</div>` : ''}${l.reply && l.reply.answered_at ? '<div style="font-size:13px;color:#047857">✓ Cevap gönderildi</div>' : ''}${rem ? `<div style="font-size:13px;color:${rem.due ? '#b91c1c;font-weight:600' : 'var(--text-secondary)'}">⏰ <span>${rem.due ? 'Dönüş zamanı:' : 'Hatırlatma:'}</span> ${esc(rem.label)}</div>` : ''}${l.reply && l.reply.referral && !l.reply.referral.added_lead_id ? '<div style="font-size:13px;color:var(--text-secondary)">↪ Başka birine yönlendirdi</div>' : ''}`;
      return `
      <tr>
        <td><strong>${esc(l.company_name)}</strong></td>
        <td>${esc(l.contact_name)} ${esc(l.contact_surname || '')}</td>
        <td><span class="badge ${meta.badge}">${esc(meta.label)}</span>${l.do_not_contact ? ' <span class="badge badge-conflict">Kara liste</span>' : ''}${l.reply && l.reply.source === 'simulation' ? '<div style="font-size:14px;color:var(--text-secondary)">simülasyon</div>' : ''}${l.reply && l.reply.channel ? `<div style="font-size:13px;color:var(--text-secondary)">${esc(l.reply.channel)} üzerinden</div>` : ''}${extra}</td>
        <td>${esc(meta.priority)}</td>
        <td data-no-i18n style="max-width:260px;font-size:14px">${esc(l.reply ? l.reply.summary : '-')}</td>
        <td><strong>${esc(l.assigned_rep || '-')}</strong>${l.assign_reason ? `<div style="font-size:13px;color:var(--text-secondary)">${esc(l.assign_reason)}</div>` : ''}</td>
        <td style="font-size:13px">${esc(l.interaction_at || '-')}</td>
        <td><button class="btn btn-sm btn-outline" onclick="app.openReplyModal(${l.id})">Detay</button></td>
      </tr>`;
    }).join('') + optRows;
  },

  openReplyModal(id) {
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead) return;
    const r = lead.reply;
    const meta = REPLY_META[(r && r.category) || 'unknown'];
    const box = 'white-space:pre-wrap;padding:10px 12px;border-radius:6px;background:#f1f5f9;line-height:1.6';
    const draft = !r ? '' : (r.ai_draft && r.ai_draft.length ? wrapReplyDraft(lead, r.ai_draft) : replyDraft(lead, r.category));
    this._replyAttach = new Set(); // pencere her açıldığında ek seçimi sıfırlanır
    const ref = r && r.referral;
    const refLead = ref && ref.added_lead_id ? store.getLeads().find(l => l.id === ref.added_lead_id) : null;
    const rem = this.reminderInfo(lead);
    // Gerçek Gmail konuşması varsa ve kişi listeden çıkmadıysa cevap buradan gönderilebilir.
    const canSend = Boolean(lead.gmail_thread_id && this._me && this._me.gmail_connected && r && r.source !== 'simulation' && !lead.do_not_contact);
    const reps = store.getSalesReps();
    const repRow = reps.find(p => p.name === lead.assigned_rep);
    const ho = lead.handoff;
    // Devretme: tanıştırma maili müşteriye aynı konuşmadan gider, temsilci bilgidedir (CC).
    const handoffHtml = ho
      ? `<h4 style="margin:12px 0 6px">Temsilciye devredildi <span class="badge badge-clean">${esc(ho.at)}</span></h4>
        <div style="${box};background:#ecfdf5;margin-bottom:12px"><strong>${esc(ho.rep)}</strong> &lt;${esc(ho.rep_email)}&gt; bilgiye eklendi; sonraki yazışmayı temsilci yürütür.\n\n${esc(ho.body || '')}</div>
        ${(ho.later || []).map(x => `<h4 style="margin:0 0 6px">Devir sonrası müşteri yanıtı <span class="badge badge-pending">${esc(x.at)}</span> <span style="font-weight:400;font-size:13px;color:var(--text-secondary)">${x.forwarded ? 'temsilciye iletildi' : 'temsilci bilgideydi'}</span></h4><div style="${box};background:#fffbeb;margin-bottom:12px">${esc(x.text)}</div>`).join('')}`
      : !(r && lead.assigned_rep) ? ''
      : `<div style="margin-top:16px;padding-top:12px;border-top:1px solid var(--border)">
        <button class="btn btn-outline btn-sm" onclick="app.openHandoff(${lead.id})">Temsilciye devret (tanıştırma maili)</button>
        <span style="font-size:14px;color:var(--text-secondary)"> Müşteriye ${esc(lead.assigned_rep)} ile tanıştıran bir mail gider; temsilci bilgiye (CC) eklenir.</span>
        <div id="handoff-box" class="hidden" style="margin-top:10px">
          ${!canSend ? `<p class="notice-warn">Devretmek için gerçek bir Gmail konuşması gerekir${lead.do_not_contact ? ' ve kişi listeden çıkmamış olmalı' : ' (Gmail bağlı olmalı; simülasyon yanıtları devredilemez)'}.</p>`
            : !(repRow && EMAIL_OK.test(repRow.email || '')) ? `<p class="notice-warn">${esc(lead.assigned_rep)} için Şirket Profili'ndeki temsilci listesinde geçerli bir e-posta adresi yok. Önce onu ekleyin ya da yukarıdan başka bir temsilci seçin.</p>`
            : `<textarea id="handoff-draft" rows="8" style="width:100%;font-family:inherit;line-height:1.6">${esc(this.handoffDraft(lead))}</textarea>
              <div style="margin-top:8px;display:flex;gap:12px;align-items:center;flex-wrap:wrap"><button class="btn btn-success btn-sm" onclick="app.sendHandoff(${lead.id})">Düzenledim, tanıştırma mailini gönder</button>
              <span style="font-size:14px;color:var(--text-secondary)">Alıcı: ${esc(lead.email)} · Bilgi (CC): ${esc(repRow.email)}. Temsilciye ayrıca kısa bir özet gider; bekleyen takip mailleri iptal edilir.</span></div>`}
        </div></div>`;
    document.getElementById('reply-modal-title').textContent = `${lead.company_name} — ${meta.label}`;
    document.getElementById('reply-modal-body').innerHTML = `
      <p style="margin-bottom:12px"><span class="badge ${meta.badge}">${esc(meta.label)}</span> Öncelik: <strong>${esc(meta.priority)}</strong> · Temsilci: ${reps.length && !lead.handoff
        ? `<select style="width:auto;display:inline-block;padding:2px 6px" title="Otomatik atanan temsilciyi değiştirin" onchange="app.changeRep(${lead.id}, this.value)">${reps.map(p => `<option value="${esc(p.name)}"${p.name === lead.assigned_rep ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>`
        : `<strong>${esc(lead.assigned_rep || '-')}</strong>`}${r && r.source === 'simulation' ? ' · <em>simülasyon yanıtı</em>' : ''}${lead.assign_reason ? `<br><span style="color:var(--text-secondary)">Atama gerekçesi: ${esc(lead.assign_reason)}</span>` : ''}</p>
      <p style="margin-bottom:12px"><strong>Önerilen aksiyon:</strong> ${esc(meta.action)}${r && r.engine === 'ai' && r.reason
        ? `<br><span style="color:var(--text-secondary)">Sınıflandırma gerekçesi (Claude): ${esc(r.reason)}</span>`
        : r && r.matched.length ? `<br><span style="color:var(--text-secondary)">Sınıflandırma gerekçesi — eşleşen ifadeler: ${r.matched.map(m => `"${esc(m)}"`).join(', ')}</span>` : ''}</p>
      <h4 style="margin:0 0 6px">AI tarafından gönderilen orijinal mail</h4>
      <div data-no-i18n style="${box};margin-bottom:12px"><strong>${esc(lead.ai_email_subject || '-')}</strong>\n\n${esc(lead.ai_email_content || '-')}</div>
      <h4 style="margin:0 0 6px">Müşterinin yanıtı</h4>
      <div style="${box};background:#fffbeb;margin-bottom:12px">${esc(r ? r.text : '-')}</div>
      ${ref ? `<div style="padding:10px 12px;border-radius:6px;background:#eff6ff;margin-bottom:12px;line-height:1.6">↪ <strong>Yönlendirilen kişi:</strong> ${esc([ref.name, ref.title].filter(Boolean).join(' · ') || '-')}${ref.email ? ` &lt;${esc(ref.email)}&gt;` : ' (e-posta verilmemiş)'}
        ${ref.added_lead_id ? ` <span class="badge badge-clean">Lead olarak eklendi</span>${refLead && refLead.ai_email_content
            ? ` <button class="btn btn-outline btn-sm" onclick="app.openReferralDraft(${refLead.id})">${refLead.status === 'email_ready' ? (refLead.human_approved ? 'Onaylı mail taslağını aç' : 'Mail taslağını aç ve onayla') : 'Gönderilen maili aç'}</button>`
            : refLead && !refLead.email ? ' <span style="color:var(--text-secondary)">e-posta adresi yok; Lead Pipeline\'dan ekleyin</span>'
            : refLead ? ' <span style="color:var(--text-secondary)">mail taslağı yok; E-posta Kampanyası\'ndan üretin</span>' : ''}`
          : ` <button class="btn btn-outline btn-sm" onclick="app.addReferralLead(${lead.id})">Aday lead olarak ekle ve mail taslağı hazırla</button>`}</div>` : ''}
      ${r ? `<p style="margin-bottom:12px">⏰ <strong>Hatırlatma:</strong> ${rem ? `${esc(rem.label)}${rem.due ? ' <span class="badge badge-conflict">günü geldi</span>' : ''}${r.remind_default ? ' <span style="color:var(--text-secondary)">(yanıtta tarih yok; 90 gün varsayıldı)</span>' : ''}` : 'yok'}
        <button class="link-btn" onclick="app.setReminder(${lead.id})">${rem ? 'değiştir' : 'ekle'}</button></p>` : ''}
      ${r && r.answered_at ? `<h4 style="margin:0 0 6px">Gönderilen cevap <span class="badge badge-clean">${esc(r.answered_at)}</span></h4><div style="${box};background:#ecfdf5;margin-bottom:12px">${esc(r.answered_body || '')}</div>` : ''}
      ${draft && !(r && r.answered_at) ? `<h4 style="margin:0 0 6px">Temsilci için cevap taslağı${r.ai_draft && r.ai_draft.length ? ' <span class="badge badge-clean">Claude ile yazıldı</span>' : ''}</h4>
        <textarea id="reply-draft" rows="7" style="width:100%;font-family:inherit;line-height:1.6">${esc(draft)}</textarea>
        <div style="margin-top:8px;display:flex;gap:12px;align-items:center;flex-wrap:wrap"><button class="btn btn-outline btn-sm" onclick="app.copyDraft()">Taslağı Kopyala</button>
        ${canSend ? `<button class="btn btn-success btn-sm" onclick="app.sendReply(${lead.id})">Düzenledim, Gmail'den gönder</button>` : ''}
        ${canSend && this._files.length ? `<div style="flex-basis:100%;font-size:14px">📎 Cevaba eklenecek dosyalar: ${this._files.map(f => `<label style="margin-right:12px;white-space:nowrap"><input type="checkbox" style="width:auto" onchange="app.toggleReplyAttachment(${f.id}, this.checked)"> ${esc(f.name)}</label>`).join('')}</div>` : ''}
        <span style="font-size:14px;color:var(--text-secondary)">${canSend ? 'Cevap siz göndermeden gitmez; aynı konuşmaya yanıt olarak gider.' : 'AI bu taslağı müşteriye göndermez; temsilci inceleyip kendisi gönderir.'}</span></div>` : ''}
      ${handoffHtml}`;
    document.getElementById('reply-modal').classList.remove('hidden');
  },

  async copyDraft() {
    const el = document.getElementById('reply-draft');
    try { await navigator.clipboard.writeText(el.value); this.toast('Taslak kopyalandı'); }
    catch { el.select(); this.toast('Kopyalanamadı; metin seçildi, Ctrl/Cmd+C ile kopyalayın', 'error'); }
  },

  // ── Ek dosyalar (sunum, vaka analizi…) ──
  // Dosyalar sunucuda saklanır (kitaplık). Hangi dosyanın hangi maile ekleneceği kampanyaya kaydedilir:
  // campaign.attachments = { dosyaKimliği: adım } (0: ilk mail, 1: 1. takip, 2: 2. takip). Gönderimde o adımın ekleri gider.
  _files: [],
  _replyAttach: new Set(),

  async loadAttachments() {
    if (!store.serverMode) return;
    try {
      const res = await fetch(`/api/attachments?profile=${encodeURIComponent(store.profileId)}`);
      if (res.ok) this._files = (await res.json()).files || [];
    } catch { /* son bilinen liste kalır */ }
    this.renderAttachments();
  },

  _campaignAttachments(campaignId) {
    const c = store.getCampaigns().find(x => x.id === campaignId);
    return (c && c.attachments) || {};
  },
  // Bu kampanyada verilen adıma (0: ilk mail) eklenecek, hâlâ kitaplıkta duran dosyaların kimlikleri.
  attachmentIdsFor(campaignId, step) {
    const map = this._campaignAttachments(campaignId);
    return this._files.filter(f => Number(map[f.id]) === Number(step) && map[f.id] !== undefined && map[f.id] !== '').map(f => f.id);
  },
  attachmentSummary(campaignId) {
    const label = step => (step === 0 ? 'ilk mail' : `${step}. takip`);
    return [0, 1, 2].map(step => { const names = this.attachmentIdsFor(campaignId, step).map(id => this._files.find(f => f.id === id).name); return names.length ? `${label(step)}: ${names.join(', ')}` : ''; })
      .filter(Boolean).join(' · ');
  },

  renderAttachments() {
    const box = document.getElementById('attachments-box');
    if (!box) return;
    if (!this._files.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    const days = followupDays();
    const map = this._campaignAttachments(this.currentCampaign);
    const size = n => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
    const options = [['', 'Eklenmesin'], ['0', 'İlk mail'], ...days.map((d, i) => [String(i + 1), `${i + 1}. takip (${d}. gün)`])];
    box.innerHTML = `<div style="font-weight:600;margin-bottom:6px">📎 Ekler</div>
      <table style="margin-bottom:6px"><tbody>${this._files.map(f => {
        const cur = map[f.id] === undefined ? '' : String(map[f.id]);
        return `<tr><td>${esc(f.name)}</td><td style="white-space:nowrap;color:var(--text-secondary)">${size(f.size)}</td>
          <td><select style="width:auto" ${this.currentCampaign ? '' : 'disabled'} onchange="app.setAttachmentStep(${f.id}, this.value)">${options.map(([v, l]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></td>
          <td><button class="link-btn" onclick="app.deleteAttachment(${f.id})">sil</button></td></tr>`;
      }).join('')}</tbody></table>
      <div style="font-size:13px;color:var(--text-secondary)">${this.currentCampaign ? 'Seçim bu kampanya için geçerlidir ve henüz gönderilmemiş maillere uygulanır.' : 'Hangi maile ekleneceğini seçmek için bir kampanya seçin.'} İlk soğuk maile dosya eklemek spam filtrelerine takılma olasılığını artırır; sunumu takip mailine eklemek ya da yanıt geldikten sonra cevapla göndermek daha güvenlidir.</div>`;
  },

  uploadAttachment(input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    if (!store.serverMode) return this.toast('Dosyalar sunucuda saklanır; sunucuya ulaşılamıyor', 'error');
    if (file.size > 5 * 1024 * 1024) return this.toast('Dosya 5 MB sınırını aşıyor', 'error');
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const res = await fetch('/api/attachments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile_id: store.profileId, name: file.name, data_base64: String(reader.result).split(',')[1] || '' }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return this.toast(data.error || 'Dosya yüklenemedi', 'error');
        await this.loadAttachments();
        this.toast(`"${data.file.name}" yüklendi. Aşağıdaki listeden hangi maile ekleneceğini seçin`);
      } catch { this.toast('Sunucuya ulaşılamadı', 'error'); }
    };
    reader.readAsDataURL(file);
  },

  setAttachmentStep(fileId, value) {
    if (!this.currentCampaign) return this.toast('Önce bir kampanya seçin', 'error');
    const campaigns = store.getCampaigns();
    const c = campaigns.find(x => x.id === this.currentCampaign);
    if (!c) return;
    c.attachments = { ...(c.attachments || {}) };
    if (value === '' || value === null) delete c.attachments[fileId]; else c.attachments[fileId] = Number(value);
    store.saveCampaigns(campaigns);
    this.renderAttachments();
  },

  async deleteAttachment(id) {
    const f = this._files.find(x => x.id === id);
    if (!f || !confirm(`"${f.name}" silinsin mi? Henüz gönderilmemiş maillere eklenmez.`)) return;
    try {
      const res = await fetch(`/api/attachments/${id}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'Dosya silinemedi', 'error');
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const campaigns = store.getCampaigns();
    campaigns.forEach(c => { if (c.attachments && c.attachments[id] !== undefined) { c.attachments = { ...c.attachments }; delete c.attachments[id]; } });
    store.saveCampaigns(campaigns);
    await this.loadAttachments();
  },

  toggleReplyAttachment(id, on) {
    if (on) this._replyAttach.add(id); else this._replyAttach.delete(id);
  },

  // ── Arama listesi: mail dizisi bitmiş, yanıt vermemiş kişiler ──
  // Kimin listeye gireceği ve sonucun kayda nasıl işleneceği rules.js'tedir (callList, applyCall). Uygulama aramaz;
  // sonuç lead'in durumunu ve mail metriklerini değiştirmez, firma geçmişine `call_logged` olarak yazılır.
  loadCallsTable() {
    const tbody = document.getElementById('calls-table');
    if (!tbody) return;
    const { mode, todo, done } = Rules.callList(this.leads, { sequences: this._sequences, isSuppressed: e => this.isSuppressed(e) });
    const when = iso => iso ? new Date(iso).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    const canWrite = this.aiConfigured && store.serverMode && !store.demo;
    document.getElementById('calls-count').textContent = todo.length ? String(todo.length) : '';
    document.getElementById('calls-note').textContent = mode === 'sim' && (todo.length || done.length) ? 'Simülasyon: bu kişilere gerçekte mail gönderilmedi.' : '';
    document.getElementById('calls-empty').classList.toggle('hidden', todo.length > 0);
    // Tablo her yenilemede baştan çizilir (yanıt kontrolü birkaç dakikada bir çalışır): seçilmiş sonuç korunur ve
    // liste boş bir seçenekle başlar, yoksa yenilemeden sonra "Sonucu kaydet" ilk seçeneği (toplantı) kaydederdi.
    const chosen = {};
    for (const { lead: l } of todo) { const el = document.getElementById(`call-outcome-${l.id}`); if (el && Rules.CALL_OUTCOMES[el.value]) chosen[l.id] = el.value; }
    const options = id => '<option value="">Sonuç seçin…</option>' + Object.entries(Rules.CALL_OUTCOMES)
      .map(([k, v]) => `<option value="${k}"${chosen[id] === k ? ' selected' : ''}>${esc(v.label)}</option>`).join('');
    const fact = (label, value) => value ? `<div style="font-size:13.5px"><span style="color:var(--text-secondary)">${label}</span> <span data-no-i18n>${esc(value)}</span></div>` : '';
    tbody.innerHTML = todo.map(({ lead: l, last, calls, stopped, due, later }) => {
      const b = l.call_brief;
      const tel = String(l.phone || '').replace(/[^\d+]/g, '');
      const lastMeta = last && Rules.CALL_OUTCOMES[last.outcome];
      return `
      <tr>
        <td><strong data-no-i18n>${esc(l.company_name)}</strong>${stopped ? '<div style="font-size:13px;color:var(--text-secondary)">Takip dizisi yarıda durduruldu</div>' : ''}</td>
        <td><span data-no-i18n>${esc(l.contact_name || '')} ${esc(l.contact_surname || '')}</span><div style="font-size:13px;color:var(--text-secondary)" data-no-i18n>${esc(l.title || '')}</div></td>
        <td style="white-space:nowrap">${l.phone
          ? `<a href="tel:${esc(tel)}" data-no-i18n>${esc(l.phone)}</a><div><button class="link-btn" onclick="app.editLeadPhone(${l.id})">Değiştir</button></div>`
          : `<button class="link-btn" onclick="app.editLeadPhone(${l.id})">Numara ekle</button>`}</td>
        <td style="max-width:380px">
          ${fact('Mail konusu:', l.ai_email_subject)}${fact('Kanca:', l.hook && l.hook.text)}${fact('Vurgulanan sorun:', l.pain_text)}
          ${b ? `<div style="margin-top:8px;font-size:13.5px" data-no-i18n>
            <div><strong>${esc(b.opening)}</strong></div>
            ${(b.questions || []).length ? `<ul style="margin:6px 0 6px 18px">${b.questions.map(q => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}
            ${b.objection ? `<div><em>${esc(b.objection)}</em> → ${esc(b.response || '')}</div>` : ''}
          </div>` : ''}
          ${canWrite ? `<div style="margin-top:6px"><button class="link-btn" onclick="app.writeCallBrief(${l.id})">${b ? 'Konuşma notunu yeniden yaz' : 'Konuşma notu yaz (Claude)'}</button></div>` : ''}
        </td>
        <td style="font-size:13.5px">${last
          ? `<span class="badge ${lastMeta ? lastMeta.badge : 'badge-pending'}">${esc(lastMeta ? lastMeta.label : last.outcome)}</span>
             <div style="color:var(--text-secondary)">${esc(when(last.at))} · ${calls} arama</div>
             ${last.callback_at ? `<div>${due ? '<span class="badge badge-conflict">Bugün aranacak</span>' : `Tekrar aranacak: ${esc(when(last.callback_at + 'T12:00:00'))}`}</div>` : ''}
             ${last.note ? `<div data-no-i18n>${esc(last.note)}</div>` : ''}`
          : '<span style="color:var(--text-secondary)">Henüz aranmadı</span>'}</td>
        <td style="white-space:nowrap">
          <select id="call-outcome-${l.id}" class="form-control" style="min-width:170px">${options(l.id)}</select>
          <div style="margin-top:6px"><button class="btn btn-sm btn-outline" onclick="app.promptCall(${l.id})">Sonucu kaydet</button></div>
        </td>
      </tr>`;
    }).join('');
    document.getElementById('calls-done-wrap').classList.toggle('hidden', done.length === 0);
    document.getElementById('calls-done').innerHTML = done.map(({ lead: l, last }) => {
      const meta = Rules.CALL_OUTCOMES[last.outcome] || { badge: 'badge-pending', label: last.outcome };
      return `<li><strong data-no-i18n>${esc(l.company_name)}</strong> · <span data-no-i18n>${esc(l.contact_name || '')} ${esc(l.contact_surname || '')}</span>
        <span class="badge ${meta.badge}">${esc(meta.label)}</span> <span style="color:var(--text-secondary)">${esc(when(last.at))}</span>${last.note ? ` · <span data-no-i18n>${esc(last.note)}</span>` : ''}</li>`;
    }).join('');
  },

  // Seçilen sonucu, isteğe bağlı notu ve "tekrar aranacak" için tarihi sorar.
  promptCall(id) {
    const sel = document.getElementById(`call-outcome-${id}`);
    const outcome = (sel && sel.value) || '';
    if (!Rules.CALL_OUTCOMES[outcome]) return this.toast('Önce arama sonucunu seçin', 'error');
    let callbackAt = null;
    if (outcome === 'callback') {
      const text = prompt('Ne zaman tekrar aransın? (GG.AA.YYYY)\n\nBoş bırakırsanız tarih kaydedilmez.', '');
      if (text === null) return;
      if (text.trim()) {
        const m = text.trim().match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
        callbackAt = m && `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
        if (!callbackAt || !Rules.validDay(callbackAt)) return this.toast('Tarih GG.AA.YYYY biçiminde olmalı', 'error');
      }
    }
    const note = prompt('Görüşme notu (isteğe bağlı):', '');
    if (note === null) return;
    this.logCall(id, outcome, note, callbackAt);
  },

  logCall(id, outcome, note, callbackAt) {
    const all = store.getLeads();
    const lead = all.find(l => l.id === id);
    if (!lead) return;
    const r = Rules.applyCall(lead, { outcome, note, callback_at: callbackAt });
    if (!r) return this.toast('Geçersiz arama sonucu', 'error');
    store.saveLeads(all);
    this.refreshAll();
    this.toast(`Arama kaydedildi: ${r.label}`);
    // Simülasyonla "gönderilmiş" lead'in araması da simülasyon sayılır: CRM'e gerçek kayıt gibi aktarılmaz.
    interactionLog.log([interactionLog.event(lead, 'call_logged', { direction: 'out', category: r.label, note: r.note, ...(lead.send_mode ? {} : { source: 'simulation' }) })]);
  },

  editLeadPhone(id) {
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead) return;
    const text = prompt('Telefon numarası:\n\nBoş bırakırsanız numara silinir.', lead.phone || '');
    if (text === null) return;
    if (!this.saveLeadPhone(id, text)) this.toast('Telefon yalnızca rakam, boşluk ve + ( ) - içerebilir', 'error');
  },

  // Yalnızca rakam, boşluk ve + ( ) - . kabul edilir; numara `tel:` bağlantısına ve CSV'ye girer.
  saveLeadPhone(id, text) {
    const value = String(text || '').trim();
    if (value && !/^\+?[\d\s().-]{6,25}$/.test(value)) return false;
    const all = store.getLeads();
    const lead = all.find(l => l.id === id);
    if (!lead) return false;
    lead.phone = value || null;
    store.saveLeads(all);
    this.refreshAll();
    return true;
  },

  // Konuşma notunu Claude yazar (sunucu); modele kişi adı, e-posta, telefon ve mail gövdesi gitmez. Not lead kaydında saklanır.
  async writeCallBrief(id) {
    const lead = store.getLeads().find(l => l.id === id);
    if (!lead || !this.aiConfigured || !store.serverMode || store.demo) return;
    // Kancadaki özel adlar ve kişinin kendi adı, soyadı, adresi maskelenir: konu ve kanca kullanıcı tarafından düzenlenebilir.
    const own = [['[[KISI_EPOSTA]]', lead.email], ['[[KISI_AD_SOYAD]]', `${lead.contact_name || ''} ${lead.contact_surname || ''}`.trim()],
      ['[[KISI_SOYAD]]', lead.contact_surname], ['[[KISI_AD]]', lead.contact_name]].filter(([, v]) => String(v || '').trim().length >= 3);
    const priv = [...Object.entries((lead.hook && lead.hook.private) || {}), ...own];
    const mask = t => priv.reduce((s, [token, name]) => String(s).split(name).join(token), t);
    const unmask = t => priv.reduce((s, [token, name]) => String(s).split(token).join(name), String(t || ''));
    const steps = this._sequences[lead.gmail_thread_id] || [];
    const first = Rules.parseWhen(lead.sent_at);
    this.toast('Konuşma notu Claude ile yazılıyor…', 'info');
    try {
      const res = await fetch('/api/calls/brief', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead: { company_name: lead.company_name, sector: trSector(lead.sector), city: lead.city, title: lead.title,
          subject: mask(lead.ai_email_subject || ''), hook: lead.hook ? mask(lead.hook.text || '') : '', pain: mask(lead.pain_text || ''),
          mails: 1 + (steps.length ? new Set(steps.filter(s => s.status === 'sent').map(s => s.step)).size : lead.followups_enabled === false ? 0 : (lead.followups || []).length),
          days: first === null ? 0 : Math.max(0, Math.floor((Date.now() - first) / 86400000)) } }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Sunucu hatası (${res.status})`);
      const all = store.getLeads(); // beklerken yapılan değişiklikler ezilmesin
      const l = all.find(x => x.id === id);
      if (!l) return;
      l.call_brief = { opening: unmask(data.opening), questions: (data.questions || []).map(unmask), objection: unmask(data.objection), response: unmask(data.response),
        model: data.model || null, at: new Date().toISOString() };
      store.saveLeads(all);
      this.refreshAll();
      this.toast('Konuşma notu yazıldı');
      this.checkAiStatus();
    } catch (e) {
      this.toast(`Konuşma notu yazılamadı: ${e.message}`, 'error');
    }
  },

  // ── Yanıt döngüsü: hatırlatma, yönlendirilen kişi, cevabı uygulamadan gönderme ──
  // "Daha sonra" diyenlere ne zaman dönüleceği. Claude yanıttaki tarihi çıkarır; yoksa 90 gün varsayılır.
  reminderInfo(lead) {
    const at = lead.reply && lead.reply.remind_at;
    if (!at || (lead.reply && lead.reply.answered_at && lead.reply.category !== 'later')) return null;
    const due = at <= new Date().toISOString().slice(0, 10);
    return { at, due, label: new Date(at + 'T12:00:00').toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' }) };
  },

  setReminder(id) {
    const all = store.getLeads();
    const lead = all.find(l => l.id === id);
    if (!lead || !lead.reply) return;
    const text = prompt('Bu kişiye ne zaman dönülsün? (GG.AA.YYYY)\n\nBoş bırakırsanız hatırlatma kaldırılır.', lead.reply.remind_at ? lead.reply.remind_at.split('-').reverse().join('.') : '');
    if (text === null) return;
    if (!text.trim()) { delete lead.reply.remind_at; }
    else {
      const m = text.trim().match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
      const iso = m && `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
      if (!iso || isNaN(new Date(iso))) return this.toast('Tarih GG.AA.YYYY biçiminde olmalı', 'error');
      lead.reply.remind_at = iso;
      lead.reply.remind_default = false;
    }
    store.saveLeads(all);
    this.refreshAll();
    this.openReplyModal(id);
  },

  // Yanıtta işaret edilen kişiyi aynı kampanyaya aday lead olarak ekler. Kanca gerçek bir olgudur: yönlendirmenin kendisi.
  async addReferralLead(id) {
    const all = store.getLeads();
    const from = all.find(l => l.id === id);
    const ref = from && from.reply && from.reply.referral;
    if (!ref) return;
    const email = (ref.email || '').toLowerCase();
    if (email && all.some(l => (l.email || '').toLowerCase() === email)) return this.toast(`${email} zaten pipeline'da`, 'error');
    if (email && this.isSuppressed(email)) return this.toast(`${email} ret listesinde; eklenmedi`, 'error');
    const parts = String(ref.name || '').trim().split(/\s+/).filter(Boolean);
    const surname = parts.length > 1 ? parts.pop() : '';
    const referrer = [from.contact_name, from.contact_surname].filter(Boolean).join(' ');
    const lead = {
      id: store.nextId(all), campaign_id: from.campaign_id, company_name: from.company_name, company_domain: from.company_domain, sector: from.sector,
      employee_count: from.employee_count || null, city: from.city, address: from.address, contact_name: parts.join(' '), contact_surname: surname,
      title: ref.title || '', email: email || null, email_verified: 'pending', email_source: email ? 'referral' : null, phone: null, linkedin_url: null,
      source_channel: 'Yönlendirme', data_source: 'referral', referred_by: from.id, signals: null, status: 'candidate',
      // Yönlendiren kişinin adı Claude'a gitmez: istekte [[YONLENDIREN]] ile değiştirilir, dönen metinde geri konur.
      hook: referrer ? { ...this._customHook(`${referrer} bu konuda sizinle görüşmemi önerdi.`, 'Gelen yanıttaki yönlendirme'), private: { '[[YONLENDIREN]]': referrer } } : null,
      human_approved: false, domain_checked: false, domain_conflict: false, sending_domain: activeProfile().sendingDomain,
      created_at: new Date().toLocaleString(LOCALE), ai_email_subject: null, ai_email_content: null, sent_at: null, opened_at: null, interaction_at: null, assigned_rep: null, notes: null
    };
    // Çakışma kontrolü bu kayıt için hemen yapılır; temizse mail taslağı da hazırlanır (yine onay bekler).
    const customers = store.getExistingCustomers();
    lead.domain_checked = true;
    lead.suppressed = this.isSuppressed(lead.email);
    lead.domain_conflict = lead.suppressed || leadConflicts(lead, customers);
    from.reply.referral = { ...ref, added_lead_id: lead.id };
    all.push(lead);
    store.saveLeads(all);
    this.refreshAll();
    if (email && !lead.domain_conflict) {
      const { pains, carrier } = this._emailCtx();
      await this._composeMany([{ id: lead.id, pain: pickPain(lead, pains, 0), variant: 0 }], carrier, 'Yönlendirilen kişi için mail yazılıyor');
    }
    this.openReplyModal(id);
    const made = store.getLeads().find(l => l.id === lead.id);
    this.toast(made && made.ai_email_content ? `${ref.name || email} eklendi ve mail taslağı hazırlandı; taslağı açıp onaylayın`
      : !email ? `${ref.name} aday lead olarak eklendi; e-posta adresi yok, Lead Pipeline'dan ekleyin`
      : `${ref.name || email} eklendi ama mevcut müşteri listesiyle çakışıyor; mail üretilmedi`, made && made.ai_email_content ? 'success' : 'info');
  },

  // Yanıt penceresinden yönlendirilen kişinin mail taslağına geçiş.
  openReferralDraft(leadId) {
    document.getElementById('reply-modal').classList.add('hidden');
    this.openEmailModal(leadId);
  },

  // Otomatik atanan temsilciyi elle değiştirir (yalnızca Şirket Profili'ndeki listeden; devirden sonra değişmez).
  changeRep(id, name) {
    const all = store.getLeads();
    const lead = all.find(l => l.id === id);
    const target = store.getSalesReps().find(p => p.name === name);
    if (!lead || !target || lead.handoff || lead.assigned_rep === target.name) return;
    const from = lead.assigned_rep || '-';
    lead.assigned_rep = target.name;
    lead.assign_reason = 'Elle atandı';
    store.saveLeads(all);
    interactionLog.log([interactionLog.event(lead, 'rep_changed', { rep: target.name, note: `${from} → ${target.name}` })]);
    this.refreshAll();
    const modal = document.getElementById('reply-modal');
    if (modal && !modal.classList.contains('hidden')) this.openReplyModal(id);
    this.toast(`Temsilci ${target.name} olarak değiştirildi`);
  },

  // Tanıştırma maili taslağı: yer tutucu içermez, kullanıcı düzenleyip onaylar.
  handoffDraft(lead) {
    const who = [lead.contact_name, lead.contact_surname].filter(Boolean).join(' ').trim();
    const me = store.getSettings().sender_name || '';
    return CL(`${who ? `Sayın ${who},` : 'Merhaba,'}

İlginiz için teşekkür ederim. Sizi, konuyla bundan sonra ilgilenecek olan ekip arkadaşım ${lead.assigned_rep} ile tanıştırmak isterim; kendisi bu e-postada bilgidedir.

${lead.assigned_rep} kısa süre içinde sizinle iletişime geçecek. Dilerseniz bu e-postayı "tümünü yanıtla" ile yanıtlayarak doğrudan kendisine de yazabilirsiniz.

Saygılarımla,
${me}`.trim());
  },

  openHandoff(id) {
    const box = document.getElementById('handoff-box');
    if (box) box.classList.remove('hidden');
  },

  // Onaylanan tanıştırma mailini gönderir. Müşterinin ve temsilcinin adresini sunucu belirler.
  async sendHandoff(id) {
    const lead = store.getLeads().find(l => l.id === id);
    const el = document.getElementById('handoff-draft');
    if (!lead || !lead.gmail_thread_id || !el) return;
    if (lead.handoff) return this.toast(`Bu lead zaten ${lead.handoff.rep} temsilcisine devredildi`, 'error');
    const body = el.value.trim();
    if (!body) return this.toast('Tanıştırma metni boş', 'error');
    const ph = body.match(/\[[^\]\n]{1,40}\]/);
    if (ph) return this.toast(`Metinde doldurulmamış bir yer tutucu var: ${ph[0]}. Yerine gerçek bilgiyi yazın ya da o kısmı silin.`, 'error');
    const me = this._me || {};
    if (!confirm(`Tanıştırma maili ${me.mail_redirect_to ? `TEST MODUNDA ${me.mail_redirect_to} adresine` : `${lead.email} adresine, ${lead.assigned_rep} bilgide olacak şekilde`} aynı konuşmadan gönderilecek. Gerçek gönderim geri alınamaz.\n\nGönderilsin mi?`)) return;
    let data;
    try {
      const res = await fetch('/api/gmail/handoff', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ thread_id: lead.gmail_thread_id, body, rep: lead.assigned_rep, sender_name: store.getSettings().sender_name, meta: this._leadMeta(lead) }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok) { if (/^GMAIL_/.test(data.code || '')) this.loadAccount(); return this.toast(data.error || 'Tanıştırma maili gönderilemedi', 'error'); }
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const all = store.getLeads();
    const l = all.find(x => x.id === id);
    l.handoff = { rep: data.rep, rep_email: data.rep_email, at: new Date().toLocaleString(LOCALE), body };
    store.saveLeads(all);
    await this.loadSequences();
    await this.refreshHistoryCompanies();
    this.refreshAll();
    this.openReplyModal(id);
    this.toast(`${data.rep} temsilcisine devredildi${data.redirected_to ? ' (test modu)' : ''}${data.rep_notified ? '' : '; temsilciye özet gönderilemedi, kendisine haber verin'}`, data.rep_notified ? 'success' : 'info');
  },

  // Temsilcinin onayladığı cevabı aynı Gmail konuşmasına gönderir. Alıcıyı sunucu belirler (konuşmanın asıl alıcısı).
  async sendReply(id) {
    const lead = store.getLeads().find(l => l.id === id);
    const el = document.getElementById('reply-draft');
    if (!lead || !lead.gmail_thread_id || !el) return;
    const body = el.value.trim();
    if (!body) return this.toast('Cevap metni boş', 'error');
    // Doldurulmamış yer tutucu varken cevap gönderilmez (sunucu da reddeder); ilk yer tutucu taslakta seçilir.
    const ph = body.match(/\[[^\]\n]{1,40}\]/);
    if (ph) {
      const at = el.value.indexOf(ph[0]);
      if (el.focus) el.focus();
      if (at >= 0 && el.setSelectionRange) el.setSelectionRange(at, at + ph[0].length);
      return this.toast(`Cevapta doldurulmamış bir yer tutucu var: ${ph[0]}. Yerine gerçek bilgiyi yazın ya da o kısmı silin; sonra gönderin.`, 'error');
    }
    const me = this._me || {};
    if (!confirm(`Bu cevap ${me.mail_redirect_to ? `TEST MODUNDA ${me.mail_redirect_to} adresine` : `${lead.email} adresine`} aynı konuşmadan gönderilecek. Gerçek gönderim geri alınamaz.\n\nGönderilsin mi?`)) return;
    let data;
    try {
      const res = await fetch('/api/gmail/reply', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ thread_id: lead.gmail_thread_id, body, sender_name: store.getSettings().sender_name, meta: this._leadMeta(lead),
          attachments: [...this._replyAttach] }) });
      data = await res.json().catch(() => ({}));
      if (!res.ok) { if (/^GMAIL_/.test(data.code || '')) this.loadAccount(); return this.toast(data.error || 'Cevap gönderilemedi', 'error'); }
    } catch { return this.toast('Sunucuya ulaşılamadı', 'error'); }
    const all = store.getLeads();
    const l = all.find(x => x.id === id);
    l.reply.answered_at = new Date().toLocaleString(LOCALE);
    l.reply.answered_body = body;
    store.saveLeads(all);
    await this.loadSequences();
    await this.refreshHistoryCompanies();
    this.refreshAll();
    this.openReplyModal(id);
    this.toast(`Cevap gönderildi${data.redirected_to ? ' (test modu)' : ''}`);
  },

  // ── Gönderen itibarı: ısınma limiti, bounce freni, alan adı kayıtları ──
  async loadDeliverability() {
    const box = document.getElementById('deliverability-box');
    if (!box || !store.serverMode) return;
    let d;
    try { const res = await fetch('/api/deliverability'); if (!res.ok) return; d = await res.json(); } catch { return; }
    this._deliverability = d;
    if (!d.connected) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const b = d.bounce;
    const boxes = d.mailboxes || [];
    // Birden fazla kutu: her kutunun limiti, ısınması ve bounce freni ayrı gösterilir.
    if (boxes.length > 1) {
      const paused = boxes.filter(m => m.bounce.paused);
      box.innerHTML = `<div style="margin-bottom:6px">${boxes.length} gönderim kutusu · son 24 saatte toplam <strong>${d.used_24h} / ${d.limit}</strong> mail. İlk mailler kutulara dağıtılır; takip ve cevaplar konuşmanın başladığı kutudan gider.${d.test_mode ? ' Test modu açık: mailler alıcılara gitmiyor.' : ''}</div>
        ${boxes.map(m => `<div style="margin:2px 0">${m.bounce.paused ? '<span style="color:#b91c1c;font-weight:600">⚠ durduruldu</span>' : m.used_24h >= m.limit ? '<span style="color:#b45309">limit doldu</span>' : '✓'} <strong>${esc(m.sender)}</strong>: ${m.used_24h} / ${m.limit}${m.warmup ? ` · ısınma ${m.warmup.day}. gün (sonra ${m.warmup.full_limit})` : ''}${m.bounce.sent ? ` · ulaşmayan %${m.bounce.rate} (${m.bounce.bounced}/${m.bounce.sent})` : ''}${m.bounce.paused ? ` <button class="btn btn-outline btn-sm" style="margin-left:6px" onclick="app.resumeSending(${jsArg(m.sender)})">Listeyi düzelttim, devam et</button>` : ''}</div>`).join('')}
        ${paused.length ? `<div style="color:#b91c1c;margin-top:6px">${paused.length === boxes.length ? 'Bütün kutular durduruldu: gönderim yapılamaz.' : 'Durdurulan kutudan yeni mail ve takip gitmez; diğer kutular göndermeye devam eder.'} Adresleri doğrulayın, geçersizleri çıkarın, sonra devam ettirin.</div>` : ''}
        <div style="margin-top:4px"><button class="link-btn" onclick="app.checkSenderDns()">Alan adı kayıtlarını kontrol et</button></div>
        <div id="dns-result" style="margin-top:6px"></div>`;
      return;
    }
    const lines = [`Son 24 saatte <strong>${d.used_24h} / ${d.limit}</strong> mail gönderildi${d.warmup ? ` — ısınma dönemi, ${d.warmup.day}. gün (7. günden sonra limit ${d.warmup.full_limit})` : ''}.`];
    if (b.sent) lines.push(`Son ${b.window_days} günde ${b.sent} konuşmanın ${b.bounced} tanesi ulaşmadı (%${b.rate}; fren eşiği %${b.threshold}).`);
    if (d.test_mode) lines.push('Test modu açık: mailler alıcılara gitmiyor.');
    box.innerHTML = `${b.paused ? `<div style="color:#b91c1c;font-weight:600;margin-bottom:6px">⚠ Gönderim durduruldu: ulaşmayan mail oranı çok yüksek. Adresleri doğrulayın (ör. Hunter), geçersizleri çıkarın, sonra devam ettirin.
        <button class="btn btn-outline btn-sm" style="margin-left:8px" onclick="app.resumeSending()">Listeyi düzelttim, devam et</button></div>` : ''}
      <div>${lines.join(' ')} <button class="link-btn" onclick="app.checkSenderDns()">Alan adı kayıtlarını kontrol et</button></div>
      <div id="dns-result" style="margin-top:6px"></div>`;
  },

  async resumeSending(sender) {
    if (!confirm(`${sender ? `${sender} kutusu için b` : 'B'}ounce freni kaldırılsın mı?\n\nOran bu andan sonraki gönderimlerle yeniden hesaplanır. Geçersiz adresleri temizlemeden devam ederseniz hesabın itibarı zarar görebilir.`)) return;
    try { await fetch('/api/deliverability/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sender ? { sender } : {}) }); } catch { /* aşağıda yeniden okunur */ }
    await this.loadDeliverability();
    this.toast('Gönderim yeniden açıldı', 'info');
  },

  async checkSenderDns() {
    const out = document.getElementById('dns-result');
    out.textContent = 'Kontrol ediliyor…';
    let d;
    try { const res = await fetch('/api/deliverability/dns'); d = await res.json(); if (!res.ok) throw new Error(d.error); }
    catch (e) { out.textContent = e.message || 'Kontrol edilemedi'; return; }
    if (d.personal) { out.innerHTML = `<span style="color:#b45309">${esc(d.note)}</span>`; return; }
    out.innerHTML = [['SPF', d.spf], ['DKIM', d.dkim], ['DMARC', d.dmarc]].map(([name, r]) =>
      `<div>${r.ok ? '✓' : '<span style="color:#b91c1c">✗</span>'} <strong>${name}</strong> (${esc(d.domain)}): ${esc(r.note)}</div>`).join('');
  },

  // ── Aday Havuzu: satın alma potansiyeline göre skorlanmış kurumsal adaylar ve satış ekibinin kararları ──
  // Veri ve ölçütler sunucudan gelir (/api/potential); burada yalnızca gösterilir. Aday açıldığı andan karara kadar
  // geçen süre ölçülür ("aday başına süre" ölçütü).
  // ── Kampanya Ajanı ──
  // Ajan sunucuda adım adım ilerler; döngüyü bu sayfa sürer (her adım bir model turu ve araç çağrılarıdır).
  // Sonuç bir öneri listesidir: pipeline'a ekleme ve mail onayı kullanıcıdadır.
  _agentRun: null,
  _agentRuns: [],
  _agentInfo: null,
  _agentPicked: new Set(),
  _agentLooping: false,
  _agentMemory: null,

  // Kampanya hafızası: sunucu, kullanıcının içe aktarma kararlarından ve notundan türetir.
  async loadAgentMemory() {
    this._agentMemory = null;
    if (!store.serverMode || !this.currentCampaign) return this.renderAgentMemory();
    try {
      const res = await fetch(`/api/agent/memory?profile=${encodeURIComponent(store.profileId)}&campaign_id=${encodeURIComponent(this.currentCampaign)}`);
      if (res.ok) this._agentMemory = { campaign: this.currentCampaign, ...(await res.json()).memory };
    } catch { /* kart gizli kalır */ }
    this.renderAgentMemory();
  },

  async _agentMemoryWrite(method, path, body) {
    if (store.demo) return this.toast('Demo modunda hafıza kaydedilmez', 'info');
    if (!this.currentCampaign) return;
    try {
      const res = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_id: store.profileId, campaign_id: this.currentCampaign, ...body }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return this.toast(data.error || 'Hafıza kaydedilemedi', 'error');
      this._agentMemory = { campaign: this.currentCampaign, ...data.memory };
      this.renderAgentMemory();
      return true;
    } catch { this.toast('Sunucuya ulaşılamadı', 'error'); }
  },

  async saveAgentMemoryNote() {
    if (await this._agentMemoryWrite('PUT', '/api/agent/memory', { note: document.getElementById('agent-memory-note').value })) this.toast('Not kaydedildi; ajan sonraki çalıştırmada görecek');
  },

  async clearAgentMemory() {
    if (!confirm('Ajanın bu kampanyadaki hafızası temizlensin mi?\n\nNotunuz silinir ve önceki kararlarınız ajana artık gösterilmez. Çalıştırma kayıtları ve pipeline\'daki leadler silinmez.')) return;
    if (await this._agentMemoryWrite('POST', '/api/agent/memory/clear', {})) this.toast('Hafıza temizlendi');
  },

  renderAgentMemory() {
    const card = document.getElementById('agent-memory-card');
    const m = this._agentMemory;
    card.classList.toggle('hidden', !m);
    if (!m) return;
    const note = document.getElementById('agent-memory-note');
    if (document.activeElement !== note) note.value = m.note || '';
    for (const id of ['agent-memory-note', 'agent-memory-save', 'agent-memory-clear']) document.getElementById(id).disabled = Boolean(store.demo);
    const names = (list) => list.map(x => esc(x.name)).join(', ');
    document.getElementById('agent-memory-runs').innerHTML = m.runs.length ? m.runs.map(r => `<div style="padding:8px 0;border-top:1px solid var(--border);line-height:1.6">
        <div><strong>${esc(r.goal)}</strong> <span style="font-size:13px;color:var(--text-secondary)">${esc(new Date(r.at).toLocaleDateString(LOCALE))}</span></div>
        ${r.focuses.length ? `<div style="font-size:13px;color:var(--text-secondary)">Araştırma odakları: ${r.focuses.map(f => `${esc(f.focus || 'odak verilmedi')} (${f.found} firma)`).join(' · ')}</div>` : ''}
        <div>Eklediğiniz: ${r.accepted.length ? names(r.accepted) : '—'}</div>
        <div>Eklemediğiniz: ${r.rejected.length ? names(r.rejected) : '—'}</div></div>`).join('')
      : '<div style="color:var(--text-secondary)">Henüz karar yok. Ajanın bir listesini pipeline\'a eklediğinizde seçtikleriniz ve seçmedikleriniz burada görünür.</div>';
  },

  async loadAgentPage() {
    if (!this._agentMemory || this._agentMemory.campaign !== this.currentCampaign) this.loadAgentMemory();
    if (!store.serverMode || this._agentLooping) return this.renderAgent();
    try {
      const res = await fetch(`/api/agent/runs?profile=${encodeURIComponent(store.profileId)}`);
      if (res.ok) {
        const data = await res.json();
        this._agentRuns = data.runs || [];
        this._agentInfo = { configured: data.configured, supported: data.supported, contacts: data.contacts };
        const current = this._agentRun && this._agentRuns.find(r => r.id === this._agentRun.id);
        if (current) this._agentRun = { ...current, imported_at: current.imported_at || this._agentRun.imported_at };
        else if (!this._agentRun && this._agentRuns.length) this._setAgentRun(this._agentRuns[0]);
      }
    } catch { /* sayfa eldeki veriyle çizilir */ }
    this.renderAgent();
  },

  _setAgentRun(run) {
    const fresh = !this._agentRun || this._agentRun.id !== run.id || (this._agentRun.status === 'running' && run.status !== 'running');
    this._agentRun = run;
    // Kaynağı doğrulanmış firmalar seçili gelir; doğrulanmayanı kullanıcı kaynağa bakıp kendisi seçer.
    if (fresh && run.result) this._agentPicked = new Set(run.result.leads.filter(l => l.company.source_verified).map(l => l.ref));
  },

  async _agentCall(path, body) {
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { if (data.code !== 'AGENT_BUSY') this.toast(data.error || 'Ajan isteği başarısız', 'error'); return null; }
      return data.run;
    } catch { this.toast('Sunucuya ulaşılamadı', 'error'); return null; }
  },

  async startAgent() {
    if (store.demo) return this.toast('Demo modunda ajan çalıştırılamaz; aşağıda kaydedilmiş bir çalıştırmayı inceleyebilirsiniz', 'info');
    if (!this.currentCampaign) return this.toast('Önce bir kampanya seçin ya da oluşturun; ajan o kampanyanın ICP\'sini kullanır', 'error');
    const goal = document.getElementById('agent-goal').value.trim();
    if (goal.length < 10) return this.toast('Ajanın hedefini bir cümleyle yazın', 'error');
    const target = Number(document.getElementById('agent-target').value) || 8;
    if (!confirm(`Ajan yaklaşık ${target} firma için çalışacak.\n\nEn fazla 2 web araştırması (her biri bir-iki dakika sürer ve Claude kullanımı olarak ücretlendirilir) ve en fazla ${Math.min(30, target * 2)} firmada kişi araması (firma başına bir Hunter kredisi) yapar.\n\nMail gönderilmez. Devam edilsin mi?`)) return;
    const run = await this._agentCall('/api/agent/runs', { profile_id: store.profileId, campaign_id: this.currentCampaign, goal, target, icp: this.getCampaignIcp() });
    if (!run) return;
    this._setAgentRun(run);
    await this._agentLoop();
  },

  async resumeAgent() {
    if (this._agentRun && this._agentRun.status === 'running') await this._agentLoop();
  },

  async _agentLoop() {
    if (this._agentLooping) return;
    this._agentLooping = true;
    this.renderAgent();
    try {
      for (let i = 0; i < 40 && this._agentRun && this._agentRun.status === 'running'; i++) {
        const run = await this._agentCall(`/api/agent/runs/${this._agentRun.id}/step`);
        if (!run) break;
        this._setAgentRun(run);
        this.renderAgent();
      }
    } finally { this._agentLooping = false; }
    const run = this._agentRun;
    if (run && run.status === 'done') this.toast(`Ajan bitirdi: ${run.result.leads.length} firma önerdi. Listeyi inceleyip pipeline'a ekleyin`);
    if (run && run.status === 'failed') this.toast(`Ajan durdu: ${run.error}`, 'error');
    await this.loadAgentPage();
  },

  async stopAgent() {
    if (!this._agentRun || this._agentRun.status !== 'running') return;
    const run = await this._agentCall(`/api/agent/runs/${this._agentRun.id}/stop`);
    if (run) { this._agentRun = { ...this._agentRun, status: run.status }; this.renderAgent(); this.toast('Ajan durduruluyor; süren adım bitince duracak', 'info'); }
  },

  openAgentRun(id) {
    const run = this._agentRuns.find(r => r.id === id);
    if (!run || this._agentLooping) return;
    this._agentRun = null;
    this._setAgentRun(run);
    this.renderAgent();
  },

  toggleAgentPick(ref, checked) {
    if (checked) this._agentPicked.add(ref); else this._agentPicked.delete(ref);
    this.renderAgent();
  },

  // Seçilen firmaları kişileriyle pipeline'a ekler, çakışma kontrolünü çalıştırır ve mailleri üretir.
  // Mailler "onay bekliyor" durumunda kalır; gönderim yine E-posta Kampanyası sayfasından, onayla yapılır.
  async importAgentResult() {
    const run = this._agentRun;
    if (!run || !run.result) return;
    if (run.imported_at) return this.toast('Bu çalıştırmanın sonucu daha önce pipeline\'a eklendi', 'info');
    const picked = run.result.leads.filter(l => this._agentPicked.has(l.ref));
    if (!picked.length) return this.toast('Eklemek için en az bir firma seçin', 'error');
    if (run.campaign_id && store.getCampaigns().some(c => c.id === run.campaign_id)) this.currentCampaign = run.campaign_id;
    if (!this.currentCampaign) return this.toast('Kampanya seçin', 'error');
    const employees = t => { const m = String(t || '').replace(/[.,](?=\d{3})/g, '').match(/\d+/); return m ? Number(m[0]) : null; };
    const leads = picked.map(({ company: c, contact: k, reason }) => ({
      company_name: c.name, company_domain: c.domain || '', sector: c.sector || '', city: c.city || '', address: c.city || '', employee_count: employees(c.employee_estimate),
      contact_name: k ? k.contact_name || '' : '', contact_surname: k ? k.contact_surname || '' : '', title: k ? k.title || '' : '', email: k ? k.email : null, phone: null,
      email_verified: k ? k.email_verified || 'pending' : 'pending', email_source: k ? 'hunter' : null, hunter_status: k ? k.hunter_status : undefined, hunter_checked: Boolean(k),
      contact_checked: Boolean(k), contact_title_match: k ? k.title_match : undefined, linkedin_url: k ? k.linkedin_url || null : null,
      source_channel: k ? 'Kampanya ajanı + Hunter' : 'Kampanya ajanı', data_source: 'agent', hook: null, signals: null,
      research: { why_fit: reason || c.why_fit, signal: c.signal, source_url: c.source_url, source_verified: c.source_verified, found_at: new Date().toISOString().slice(0, 10) }
    }));
    const ids = new Set(this._addApolloLeads(leads).map(l => l.id));
    run.imported_at = new Date().toISOString();
    if (!store.demo) { await this._agentCall(`/api/agent/runs/${run.id}/imported`, { picked: [...this._agentPicked] }); this.loadAgentMemory(); }
    this.runDomainCheck();
    // Yalnızca yeni eklenen leadlere mail yazılır; kampanyada bekleyen diğer taslaklara dokunulmaz.
    const { pains, carrier } = this._emailCtx();
    const plan = store.getLeads().filter(l => ids.has(l.id) && l.email && l.domain_checked && !l.domain_conflict && !this.isSuppressed(l.email))
      .map((lead, i) => ({ id: lead.id, pain: pickPain(lead, pains, i), variant: 0 }));
    const stats = plan.length ? await this._composeMany(plan, carrier, 'Mailler üretiliyor') : null;
    const withEmail = stats ? stats.ai + stats.template : 0;
    if (withEmail) this.updateStep(4, 'done');
    this.refreshAll();
    const noContact = leads.filter(l => !l.email).length;
    this.toast(`${leads.length} firma pipeline'a eklendi${withEmail ? `; ${withEmail} mail üretildi ve onayınızı bekliyor` : ''}${noContact ? `. ${noContact} firmada kişi yok: Lead Pipeline'da elle ekleyin` : ''}`);
    this.navigate(withEmail ? 'emails' : 'pipeline');
  },

  renderAgent() {
    const run = this._agentRun;
    const info = this._agentInfo;
    const note = document.getElementById('agent-note');
    const warn = store.demo ? 'Demo modunda ajan çalıştırılamaz (dış servise bağlanılmaz). Aşağıdaki çalıştırma bir canlandırmadır: ajanın kendi kodu çalıştı, ama modelin kararları ve firmalar örnek veridir. Adımlarını inceleyebilir, sonucunu pipeline\'a ekleyebilirsiniz.'
      : !store.serverMode ? 'Ajan için sunucu bağlantısı gerekir.'
      : info && !info.configured ? 'Ajan için Claude yapılandırılmalı (ANTHROPIC_API_KEY).'
      : info && !info.supported ? 'Kampanya ajanı Gemini sağlayıcısında henüz desteklenmiyor.'
      : info && !info.contacts ? 'Hunter anahtarı yok: ajan firmaları bulur ama kişi arayamaz; kişileri elle eklersiniz.' : '';
    note.textContent = warn;
    note.classList.toggle('hidden', !warn);
    const running = Boolean(run && run.status === 'running');
    document.getElementById('agent-start').disabled = this._agentLooping || running;
    document.getElementById('agent-stop').classList.toggle('hidden', !(this._agentLooping && running));
    document.getElementById('agent-resume').classList.toggle('hidden', !(running && !this._agentLooping));
    document.getElementById('agent-run-card').classList.toggle('hidden', !run);
    document.getElementById('agent-history-card').classList.toggle('hidden', this._agentRuns.length < 2);
    const status = { running: ['Çalışıyor', 'badge-pending'], done: ['Tamamlandı', 'badge-clean'], stopped: ['Durduruldu', 'badge-conflict'], failed: ['Hata', 'badge-conflict'] };
    document.getElementById('agent-history').innerHTML = this._agentRuns.map(r => `<div style="display:flex;gap:10px;align-items:center;padding:6px 0;border-bottom:1px solid var(--border)">
      <span class="badge ${(status[r.status] || status.failed)[1]}">${(status[r.status] || status.failed)[0]}</span>
      <span style="flex:1">${esc(r.goal)}</span><span style="font-size:13px;color:var(--text-secondary)">${esc(new Date(r.created_at).toLocaleString(LOCALE))}</span>
      <button class="btn btn-sm btn-outline" onclick="app.openAgentRun(${r.id})">Aç</button></div>`).join('');
    if (!run) return;
    const [label, badge] = status[run.status] || status.failed;
    document.getElementById('agent-run-title').textContent = run.goal;
    document.getElementById('agent-run-status').innerHTML = `<span class="badge ${badge}">${label}</span>`;
    document.getElementById('agent-budget').textContent = `Bütçe: ${run.used.turns}/${run.limits.turns} adım · ${run.used.research}/${run.limits.research} araştırma · ${run.used.hunter}/${run.limits.hunter} kişi araması`
      + (running && this._agentLooping ? ' · Ajan çalışıyor; araştırma adımı bir-iki dakika sürebilir…' : '') + (run.error ? ` · ${run.error}` : '');
    const icon = { note: '💭', tool: '🔧', final: '✅' };
    document.getElementById('agent-steps').innerHTML = run.steps.length ? run.steps.map(s => `<div style="display:flex;gap:10px;padding:8px 0;border-bottom:1px solid var(--border)">
        <span>${icon[s.type] || '•'}</span>
        <div style="flex:1;line-height:1.5;${s.failed ? 'color:#b45309' : ''}${s.type === 'note' ? 'color:var(--text-secondary)' : ''}">${esc(s.text)}</div>
        <span style="font-size:12px;color:var(--text-secondary);white-space:nowrap">${esc(new Date(s.at).toLocaleTimeString(LOCALE))}</span></div>`).join('')
      : '<div class="note">Ajan başlıyor…</div>';
    const result = document.getElementById('agent-result');
    if (!run.result) { result.innerHTML = ''; return; }
    const rows = run.result.leads;
    const imported = Boolean(run.imported_at);
    result.innerHTML = !rows.length ? '<div class="note">Ajan önerecek firma bulamadı. Hedefi ya da kampanyanın ICP\'sini değiştirip yeniden deneyin.</div>' : `
      <div class="table-wrap"><table>
        <thead><tr><th></th><th>Firma</th><th>Ajanın gerekçesi</th><th>Kişi</th><th>Kaynak</th></tr></thead>
        <tbody>${rows.map(l => `<tr>
          <td class="checkbox-cell"><input type="checkbox" ${this._agentPicked.has(l.ref) ? 'checked' : ''} ${imported ? 'disabled' : ''} onchange="app.toggleAgentPick(${jsArg(l.ref)}, this.checked)"></td>
          <td><strong>${esc(l.company.name)}</strong><div style="font-size:13px;color:var(--text-secondary)">${esc([l.company.sector, l.company.city, l.company.employee_estimate && `${l.company.employee_estimate} çalışan`].filter(Boolean).join(' · '))}</div>
            ${l.company.domain ? `<div style="font-family:ui-monospace,Menlo,monospace;font-size:13px;color:var(--text-secondary)">${esc(l.company.domain)}</div>` : ''}
            ${l.company.domain_source === 'hunter' ? '<div style="font-size:13px;color:#b45309">⚠ alan adı şirket adından bulundu; doğru firma mı, kontrol edin</div>' : ''}</td>
          <td style="max-width:320px">${esc(l.reason)}${l.company.signal ? `<div style="font-size:13px;color:var(--text-secondary)">Gelişme: ${esc(l.company.signal)}</div>` : ''}</td>
          <td>${l.contact ? `${esc(l.contact.contact_name)} ${esc(l.contact.contact_surname || '')}<div style="font-size:13px;color:var(--text-secondary)">${esc(l.contact.title || 'unvan yok')}</div>
              <div style="font-size:13px;${l.contact.title_match ? 'color:var(--text-secondary)">hedef unvana uygun' : 'color:#b45309">⚠ unvan hedefle uyuşmuyor'}${l.contact.email_verified === 'valid' ? '' : ' · adres doğrulanmadı'}</div>`
            : '<span style="color:#b45309">Kişi bulunamadı; elle eklenmeli</span>'}</td>
          <td>${/^https?:\/\//i.test(l.company.source_url || '') ? `<a href="${esc(l.company.source_url)}" target="_blank" rel="noopener noreferrer">kaynak</a>` : '—'}${l.company.source_verified ? '' : '<div style="font-size:13px;color:#b45309">⚠ doğrulanmadı</div>'}</td>
        </tr>`).join('')}</tbody></table></div>
      <div style="display:flex;gap:12px;align-items:center;margin-top:12px;flex-wrap:wrap">
        <button class="btn btn-primary" ${imported ? 'disabled' : ''} onclick="app.importAgentResult()">${imported ? 'Pipeline\'a eklendi' : `Seçilen ${this._agentPicked.size} firmayı pipeline'a ekle ve mailleri hazırla`}</button>
        <span class="note" style="margin:0">Mailler onayınızı bekler; siz onaylamadan hiçbiri gönderilmez.</span>
      </div>`;
  },

  _prospects: null,
  _prospectFilter: 'all',
  _prospectOpen: null,
  _prospectOpenedAt: 0,

  async loadProspectsPage() {
    if (!store.serverMode) return;
    try {
      const res = await fetch(`/api/potential?profile=${encodeURIComponent(store.profileId)}`);
      if (!res.ok) return;
      this._prospects = await res.json();
    } catch { return; }
    this.renderProspects();
  },

  async _prospectCall(method, path, body) {
    if (store.demo) return this._prospectLocal(path, body);
    try {
      const res = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_id: store.profileId, ...body }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { this.toast(data.error || 'İşlem başarısız', 'error'); return false; }
      this._prospects = data;
      this.renderProspects();
      return true;
    } catch { this.toast('Sunucuya ulaşılamadı', 'error'); return false; }
  },

  // Demo modu: karar ve karşılaştırma tabanı yalnızca bu tarayıcıdaki kopyaya işlenir.
  async _prospectLocal(path, body) {
    const d = this._prospects;
    if (!d) return false;
    if (path.endsWith('/demo')) { this.toast('Demo modunda adaylar hazır gelir; yeniden üretilemez', 'info'); return false; }
    if (path.endsWith('/feedback')) {
      const row = d.rows.find(r => r.id === body.id);
      if (!row) return false;
      row.feedback = body.verdict ? { verdict: body.verdict, reason: body.verdict === 'not_worth' ? body.reason || null : null, seconds: body.seconds || null, at: new Date().toISOString() } : null;
    } else if (path.endsWith('/baseline')) {
      const rate = body.acceptance_percent === '' || body.acceptance_percent == null ? null : Number(body.acceptance_percent) / 100;
      const mins = body.minutes_per_prospect === '' || body.minutes_per_prospect == null ? null : Number(body.minutes_per_prospect);
      if ((rate != null && !(rate >= 0 && rate <= 1)) || (mins != null && !(mins > 0 && mins <= 1440))) { this.toast('Kabul oranı 0–100, süre 0–1440 dakika arasında olmalı', 'error'); return false; }
      d.run = { ...(d.run || {}), baseline: rate == null && mins == null ? null : { acceptance_rate: rate, minutes_per_prospect: mins } };
    }
    try {
      const res = await fetch('/api/potential/metrics', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile_id: store.profileId, baseline: d.run && d.run.baseline,
          rows: d.rows.map(r => ({ priority: r.priority, rep: r.rep, segment: r.segment, expected_annual: r.expected_annual, feedback: r.feedback })) }) });
      if (res.ok) d.metrics = (await res.json()).metrics;
    } catch { /* ölçütler bir sonraki kararda yeniden hesaplanır */ }
    this.renderProspects();
    return true;
  },

  async seedProspects() {
    const has = this._prospects && this._prospects.rows.length;
    if (has && !confirm('Mevcut adaylar ve verilen kararlar silinip sentetik veriden yeniden üretilecek. Devam edilsin mi?')) return;
    this.toast('Sentetik adaylar üretiliyor…', 'info');
    if (await this._prospectCall('POST', '/api/potential/demo', { seed: 1 + Math.floor(Math.random() * 999) })) this.toast('Adaylar üretildi (sentetik veri)');
  },

  setProspectFilter(f) { this._prospectFilter = f; this._prospectOpen = null; this.renderProspects(); },

  toggleProspect(id) {
    this._prospectOpen = this._prospectOpen === id ? null : id;
    this._prospectOpenedAt = Date.now();
    this.renderProspects();
  },

  async decideProspect(id, verdict) {
    const el = document.getElementById('prospect-reason');
    const reason = verdict === 'not_worth' && el ? el.value : null;
    const seconds = this._prospectOpen === id && verdict ? Math.round((Date.now() - this._prospectOpenedAt) / 1000) : null;
    if (await this._prospectCall('POST', '/api/potential/feedback', { id, verdict, reason, seconds }) && verdict) this._prospectOpen = null, this.renderProspects();
  },

  async saveProspectBaseline() {
    const ok = await this._prospectCall('PUT', '/api/potential/baseline', {
      acceptance_percent: document.getElementById('prospects-base-rate').value, minutes_per_prospect: document.getElementById('prospects-base-min').value });
    if (ok) this.toast('Karşılaştırma tabanı kaydedildi');
  },

  renderProspects() {
    const d = this._prospects;
    const tbody = document.getElementById('prospects-table');
    if (!d || !tbody) return;
    const m = d.metrics, run = d.run;
    const pct = x => (x == null ? '—' : `%${Math.round(x * 100)}`);
    const tl = n => `₺${Math.round(n || 0).toLocaleString(LOCALE)}`;
    const note = document.getElementById('prospects-note');
    note.classList.toggle('hidden', !(run && run.source === 'synthetic'));
    note.textContent = run && run.source === 'synthetic'
      ? `Sentetik veri: buradaki işletmeler, skorlar ve hacimler uydurmadır; akışı göstermek içindir, gerçek bir şirketin sonucu değildir. (${(run.cities || []).join(', ')}; ${run.trained_on_customers} sentetik müşteriden öğrenildi; ${run.scored} aday skorlandı, en yüksek ${run.kept} tanesi gösteriliyor.)` : '';
    document.getElementById('prospects-export').href = `/api/potential/export.csv?profile=${encodeURIComponent(store.profileId)}`;
    const secs = m.median_seconds;
    const cmp = m.comparison || {};
    const card = (v, k, sub) => `<div><div class="v">${v}</div><div class="k">${k}</div>${sub ? `<div class="k">${sub}</div>` : ''}</div>`;
    document.getElementById('prospects-metrics').innerHTML = [
      card(m.total, 'Aday', `${m.decided} karar verildi (${pct(m.coverage)})`),
      card(pct(m.acceptance_rate), 'Kabul oranı', cmp.baseline_acceptance_rate != null ? `bugünkü yöntem: ${pct(cmp.baseline_acceptance_rate)}` : m.decided ? `${m.worth} görüşmeye değer` : 'henüz karar yok'),
      card(pct(m.overlap_rate), 'Çakışma oranı', m.discovery ? `${m.discovery.found} sonuçtan ${m.discovery.existing_customers} tanesi zaten müşteriydi, elendi` : ''),
      card(secs == null ? '—' : secs < 90 ? `${Math.round(secs)} sn` : `${(secs / 60).toFixed(1)} dk`, 'Aday başına süre', cmp.baseline_minutes != null ? `bugünkü yöntem: ${cmp.baseline_minutes} dk` : secs == null ? 'karar verildikçe ölçülür' : `${m.timed} karar üzerinden (ortanca)`)
    ].join('');
    const pr = ['A', 'B', 'C'].filter(k => m.by_priority[k]).map(k => { const g = m.by_priority[k]; return `<strong>${k}</strong>: ${g.total} aday, kabul ${pct(g.acceptance_rate)}${g.decided ? ` (${g.worth}/${g.decided})` : ''}`; }).join(' · ');
    const sep = m.score_separates == null ? 'Skorun işe yarayıp yaramadığını söylemek için A ve C önceliklerinin her birinde en az 10 karar gerekir.'
      : m.score_separates ? 'A önceliğinin kabul oranı C\'den yüksek: skor satış ekibinin kararıyla aynı yönde.' : 'A önceliğinin kabul oranı C\'den yüksek değil: skor satış ekibinin kararını yansıtmıyor, gözden geçirilmeli.';
    const why = Object.entries(m.not_worth_reasons).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${esc(k)} ${n}`).join(', ');
    document.getElementById('prospects-breakdown').innerHTML = m.total ? `${pr}<br>${esc(sep)}${why ? `<br>"Değmez" gerekçeleri: ${why}` : ''}${m.worth ? `<br>Görüşmeye değer bulunan adayların beklenen yıllık hacmi: ${tl(m.expected_annual_worth)} (hepsi müşteri olursa).` : ''}` : '';
    if (run && run.baseline) {
      const br = document.getElementById('prospects-base-rate'), bm = document.getElementById('prospects-base-min');
      if (document.activeElement !== br && run.baseline.acceptance_rate != null) br.value = Math.round(run.baseline.acceptance_rate * 100);
      if (document.activeElement !== bm && run.baseline.minutes_per_prospect != null) bm.value = run.baseline.minutes_per_prospect;
    }
    const f = this._prospectFilter;
    const filters = [['all', 'Tümü'], ['A', 'A'], ['B', 'B'], ['C', 'C'], ['undecided', 'Karar bekleyen'], ['worth', 'Görüşmeye değer']];
    document.getElementById('prospects-filters').innerHTML = filters.map(([k, label]) =>
      `<button class="btn btn-sm btn-outline filter-btn${f === k ? ' active' : ''}" onclick="app.setProspectFilter(${jsArg(k)})">${label}</button>`).join('');
    const rows = d.rows.map((r, i) => ({ ...r, rank: i + 1 })).filter(r => f === 'all' ? true : f === 'undecided' ? !r.feedback : f === 'worth' ? r.feedback && r.feedback.verdict === 'worth' : r.priority === f);
    document.getElementById('prospects-empty').classList.toggle('hidden', d.rows.length > 0);
    const shown = rows.slice(0, 150);
    const badge = { A: 'badge-clean', B: 'badge-sent', C: 'badge-pending' };
    tbody.innerHTML = shown.map(r => {
      const fb = r.feedback;
      const verdict = !fb ? '<span style="color:var(--text-secondary)">bekliyor</span>'
        : fb.verdict === 'worth' ? '<span class="badge badge-clean">Görüşmeye değer</span>' : `<span class="badge badge-conflict">Değmez</span>${fb.reason ? `<div style="font-size:13px;color:var(--text-secondary)">${esc(fb.reason)}</div>` : ''}`;
      const open = this._prospectOpen === r.id;
      const detail = !open ? '' : `<tr><td colspan="8" style="background:var(--surface-2)">
        <div style="padding:6px 4px 10px;line-height:1.6">
          <div style="margin-bottom:8px"><strong>Neden bu skor?</strong> Hacim ${r.volume_score}${r.fit_score == null ? '' : ` · uyum ${r.fit_score}`} · güven ${esc(r.confidence)} · beklenen aylık ${tl(r.expected_monthly)}</div>
          <ul style="margin:0 0 10px 18px">${(r.reasons || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          <div style="font-size:13px;color:var(--text-secondary);margin-bottom:10px">Atama: ${esc(r.rep_reason || '')}${(r.sources || []).length ? ` · Kaynak: ${r.sources.map(x => esc(x.name)).join(', ')}` : ''}</div>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-success btn-sm" onclick="app.decideProspect(${r.id}, 'worth')">Görüşmeye değer</button>
            <select id="prospect-reason" style="width:auto"><option value="">Gerekçe (isteğe bağlı)</option>${(d.reasons || []).map(x => `<option>${esc(x)}</option>`).join('')}</select>
            <button class="btn btn-outline btn-sm" onclick="app.decideProspect(${r.id}, 'not_worth')">Değmez</button>
            ${fb ? `<button class="link-btn" onclick="app.decideProspect(${r.id}, null)">kararı geri al</button>` : ''}
          </div>
        </div></td></tr>`;
      return `<tr style="cursor:pointer" onclick="app.toggleProspect(${r.id})">
        <td>${r.rank}</td>
        <td><strong>${esc(r.name)}</strong><div style="font-size:13px;color:var(--text-secondary)">${esc(r.city)}${r.capacity ? ` · büyüklük ${Number(r.capacity).toLocaleString(LOCALE)}` : ''}${r.chain ? ' · zincir' : ''}</div></td>
        <td>${esc(r.segment)}</td>
        <td><span class="badge ${badge[r.priority] || 'badge-pending'}">${esc(r.priority)}</span></td>
        <td><strong>${r.score}</strong></td>
        <td>${tl(r.expected_annual)}</td>
        <td>${esc(r.rep || '-')}</td>
        <td>${verdict}</td>
      </tr>${detail}`;
    }).join('') + (rows.length > shown.length ? `<tr><td colspan="8" style="color:var(--text-secondary)">${rows.length - shown.length} aday daha var; süzgeçle daraltın ya da CSV indirin.</td></tr>` : '');
  },

  // ── Asistan ── (sunucu: assistant.js)
  // Dar kapsamlı sohbet: uygulamanın verisini okur, yazamaz. Model yalnızca kod görür (l1, c2…); adlar burada,
  // sunucunun yalnızca tarayıcıya verdiği karşılıklarla (`refs`) yerine konur. Tek değişiklik yolu fırsat önerisidir:
  // kullanıcı karttaki düğmeye basarsa fırsatı mevcut CRM yolu (crmSync → /api/crm/sync) açar. Modelin yazdığı metin
  // ve bütün adlar ekrana yalnızca esc() ile girer; modelin metninden bağlantı üretilmez.
  ASSISTANT_STARTERS: ['Kampanya ne durumda, çeyrek hedefine göre neredeyiz?', 'Bugün kimi aramalıyım?', 'Olumlu yanıt verenler için CRM\'de fırsat önerir misin?'],
  _assistantChat: null, _assistantChats: [], _assistantInfo: null, _assistantBusy: false, _assistantConfirming: false, _assistantShown: [],

  async loadAssistantPage() {
    if (!store.serverMode || this._assistantBusy) return this.renderAssistant();
    try {
      const res = await fetch(`/api/assistant/chats?profile=${encodeURIComponent(store.profileId)}`);
      if (res.ok) {
        const data = await res.json();
        this._assistantChats = data.chats || [];
        this._assistantInfo = { configured: data.configured, supported: data.supported, crm: data.crm, daily: data.daily };
        const current = this._assistantChat && this._assistantChats.find(c => c.id === this._assistantChat.id);
        if (current) this._assistantChat = current;
      }
    } catch { /* sayfa eldeki veriyle çizilir */ }
    this.renderAssistant();
  },

  async _assistantCall(path, body) {
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { if (data.code !== 'ASSISTANT_BUSY' && data.code !== 'PROPOSAL_STATE') this.toast(data.error || 'Asistan isteği başarısız', 'error'); return null; }
      return data.chat;
    } catch { this.toast('Sunucuya ulaşılamadı', 'error'); return null; }
  },

  // Demoda yazılan soru modele gitmez: hazır soruların kayıtlı yanıtları gösterilir (bkz. scripts/build-demo-seed.js).
  async assistantAsk(text) {
    if (store.demo) return this.toast('Demo modunda soru yazılamaz; yukarıdaki hazır sorulardan birini seçin', 'info');
    if (this._assistantBusy) return;
    const input = document.getElementById('assistant-input');
    const question = String(text == null ? input.value : text).trim();
    if (!question) return this.toast('Bir soru yazın', 'error');
    const max = 1000;   // sunucudaki sınırla aynı (assistant.js → limits().question_chars)
    if (question.length > max) return this.toast(`Soru en fazla ${max} karakter olabilir`, 'error');
    const chat = this._assistantChat;
    const next = chat ? await this._assistantCall(`/api/assistant/chats/${chat.id}/message`, { text: question })
      : await this._assistantCall('/api/assistant/chats', { profile_id: store.profileId, campaign_id: this.currentCampaign, text: question });
    if (!next) return;
    if (text == null) input.value = '';
    this._assistantChat = next;
    await this._assistantLoop();
  },

  // Hazır soru: demoda kayıtlı yanıtı açar, gerçek kurulumda soruyu arayüz diliyle sorar.
  assistantStarter(i) {
    if (!store.demo) return this.assistantAsk(typeof I18N !== 'undefined' ? I18N.tr(this.ASSISTANT_STARTERS[i]) : this.ASSISTANT_STARTERS[i]);
    this._assistantShown = [...this._assistantShown.filter(x => x !== i), i];
    this.renderAssistant();
  },

  async assistantResume() {
    if (this._assistantChat && this._assistantChat.status === 'running') await this._assistantLoop();
  },

  async _assistantLoop() {
    if (this._assistantBusy) return;
    this._assistantBusy = true;
    this.renderAssistant();
    try {
      for (let i = 0; i < 15 && this._assistantChat && this._assistantChat.status === 'running'; i++) {
        const chat = await this._assistantCall(`/api/assistant/chats/${this._assistantChat.id}/step`);
        if (!chat) break;
        this._assistantChat = chat;
        this.renderAssistant();
      }
    } finally { this._assistantBusy = false; }
    await this.loadAssistantPage();
  },

  assistantNew() {
    if (this._assistantBusy) return;
    this._assistantChat = null;
    this._assistantShown = [];
    this.renderAssistant();
  },

  assistantOpen(id) {
    const chat = this._assistantChats.find(c => c.id === id);
    if (!chat || this._assistantBusy) return;
    this._assistantChat = chat;
    this.renderAssistant();
  },

  // Fırsatı açan tek yol: kullanıcı karttaki düğmeye basar. Önce öneri sunucuda üstlenilir (iki pencere aynı anda
  // basarsa yalnızca biri devam eder), sonra fırsat mevcut CRM yolundan açılır ve sonucu kayda bakılarak bildirilir:
  // lead kaydında fırsat kimliği yoksa "açıldı" denmez.
  async assistantConfirm(pid) {
    const chat = this._assistantChat;
    if (!chat || this._assistantBusy || this._assistantConfirming) return;
    if (store.demo) return this.toast('Demo modunda CRM\'e yazılmaz', 'info');
    const proposal = chat.turns.flatMap(t => t.proposals || []).find(p => p.id === pid && p.status === 'pending');
    if (!proposal) return;
    const ref = (chat.refs || {})[proposal.person] || {};
    const lead = store.getLeads().find(l => l.id === ref.lead_id);
    // Öneri hazırlandıktan sonra kayıt değişmiş olabilir; sunucunun öneride uyguladığı denetimler burada yinelenir.
    const problem = !lead ? 'kişi kayıtlarda bulunamadı' : !this._crmConfigured ? 'HubSpot bağlı değil' : !EMAIL_OK.test(lead.email || '') ? 'kişinin geçerli bir e-posta adresi yok'
      : lead.crm && lead.crm.deal_id ? 'bu kişi için CRM\'de zaten bir fırsat var' : lead.do_not_contact || this.isSuppressed(lead.email) ? 'kişi ret listesinde'
      : lead.status === 'bounced' ? 'bu adrese giden mail geri döndü' : '';
    this._assistantConfirming = true;
    try {
      const claimed = await this._assistantCall(`/api/assistant/chats/${chat.id}/proposals/${encodeURIComponent(pid)}`, { outcome: 'confirming' });
      if (!claimed) { this.toast('Bu öneri başka bir pencerede karara bağlanmış', 'info'); return await this.loadAssistantPage(); }
      this._assistantChat = claimed;
      let opened = false;
      if (problem) this.toast(`Fırsat açılmadı: ${problem}`, 'error');
      else {
        await this.crmSync(lead.id, { deal: `${lead.company_name} — ${activeProfile().company.name || 'AI Lead Gen'}`, key: `assistant:${chat.id}:${pid}` });
        const after = store.getLeads().find(l => l.id === lead.id);
        opened = Boolean(after && after.crm && after.crm.deal_id);
        if (opened) this.toast('HubSpot\'ta fırsat açıldı');
      }
      const done = await this._assistantCall(`/api/assistant/chats/${chat.id}/proposals/${encodeURIComponent(pid)}`, { outcome: opened ? 'opened' : 'failed' });
      if (done) this._assistantChat = done;
    } finally { this._assistantConfirming = false; this.renderAssistant(); }
  },

  async assistantDismiss(pid) {
    const chat = this._assistantChat;
    if (!chat || this._assistantBusy || this._assistantConfirming || store.demo) return;
    const done = await this._assistantCall(`/api/assistant/chats/${chat.id}/proposals/${encodeURIComponent(pid)}`, { outcome: 'dismissed' });
    if (done) this._assistantChat = done;
    else await this.loadAssistantPage();
    this.renderAssistant();
  },

  // Çizilecek sohbet. Demoda kayıtlı sohbetin yalnızca ziyaretçinin açtığı soruları gösterilir.
  _assistantView() {
    if (!store.demo) return this._assistantChat;
    const recorded = this._assistantChats[0];
    if (!recorded) return null;
    return { ...recorded, turns: this._assistantShown.flatMap(i => recorded.turns.slice(i * 2, i * 2 + 2)) };
  },

  // Kodun ekrandaki karşılığı. Adlar dış veridir: yalnızca esc() ile girer.
  _asstRef(chat, code) {
    const ref = (chat.refs || {})[code];
    if (!ref) return `<span class="assistant-ref-missing" data-no-i18n>${esc(code)}</span>`;
    if (code[0] !== 'l') return `<span class="assistant-ref" data-no-i18n>${esc(ref.name || ref.email || ref.word || code)}</span>`;
    if (ref.missing) return '<span class="assistant-ref-missing">silinmiş kayıt</span>';
    const text = esc(ref.name || ref.company || code);
    return store.getLeads().some(l => l.id === ref.lead_id)
      ? `<a href="#" class="assistant-ref" data-no-i18n title="${esc(ref.company)}" onclick="app.openLeadModal(${Number(ref.lead_id)});return false">${text}</a>`
      : `<span class="assistant-ref" data-no-i18n title="${esc(ref.company)}">${text}</span>`;
  },

  // Kodun yerine konan adın düz metni (ek uyumu için; ekrana yalnızca _asstRef basar). Adı bilinmeyen kodda boştur.
  _asstName(chat, code) {
    const ref = (chat.refs || {})[code];
    if (!ref || (code[0] === 'l' && ref.missing)) return '';
    return String((code[0] === 'l' ? ref.name || ref.company : ref.name || ref.email || ref.word) || '');
  },

  // Modelin yazdığı metin: önce HTML için etkisizleştirilir, sonra tek geçişte kodlar adla değiştirilir (yerine konan
  // metin yeniden taranmaz). Bilinmeyen kod olduğu gibi kalır. Koda kesme işaretiyle eklenen ek (esc() sonrası &#39;
  // ya da ’) ada uydurulur: model adı görmediği için "[[r1]]'e" yazar, ekranda "Mert Uçar'a" çıkar.
  _asstText(chat, text) {
    const html = esc(text).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');
    return html.replace(/(?:\[\[\s*([A-Za-z]\d{1,5})\s*\]\]|(?<![\p{L}\p{N}\[])([lcdbrt]\d{1,5})(?![\p{L}\p{N}\]]))(?:(&#39;|’)(\p{Ll}{1,5})(?![\p{L}\p{N}]))?/gu, (m, bracketed, bare, mark, suffix) => {
      const code = bracketed ? bracketed.toLowerCase() : bare;
      if (!bracketed && !(chat.refs || {})[code]) return m;
      const ref = this._asstRef(chat, code);
      return suffix ? `${ref}${mark}${esc(trSuffixFor(this._asstName(chat, code), suffix))}` : ref;
    });
  },

  _asstTable(head, rows) {
    return `<div class="table-container"><table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c == null || c === '' ? '—' : c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  },
  _asstDay(d) { const n = Date.parse(`${d}T12:00:00Z`); return d && Number.isFinite(n) ? esc(new Date(n).toLocaleDateString(LOCALE)) : ''; },
  _asstPct(v) { return v == null ? '—' : `%${Number(v).toLocaleString(LOCALE)}`; },
  _asstNum(v) { return v == null ? '—' : esc(Number(v).toLocaleString(LOCALE)); },
  // Etiket ve değer ayrı düğümlerde durur: çeviri katmanı her metin düğümünü sözlükte ayrı arar.
  _asstFacts(list) { return `<div class="assistant-facts">${list.filter(Boolean).map(([k, v]) => `<span><span>${k}</span>: <b>${v}</b></span>`).join('')}</div>`; },

  // Asistanın okuduğu veri: araç sonucu, modelin gördüğü hâliyle (kodlu), burada adlarla tabloya dökülür. Sayılar
  // sunucunun hesapladığı sayılardır; modelin metnine güvenmeden buradan doğrulanır.
  _asstEvidence(chat, e) {
    const r = e.result || {};
    const ref = code => (code ? this._asstRef(chat, code) : '');
    const yes = v => (v ? 'Evet' : 'Hayır');
    const data = v => (v ? `<span data-no-i18n>${esc(v)}</span>` : '');   // kullanıcı verisi: çevrilmez
    const cls = k => (k && REPLY_META[k] ? REPLY_META[k].label : data(k));
    const call = k => (k && Rules.CALL_OUTCOMES[k] ? Rules.CALL_OUTCOMES[k].label : data(k));
    const more = r.truncated ? `<div class="note" style="margin:6px 0 0">İlk ${Number(r.shown)} satır gösteriliyor (toplam ${Number(r.total)}).</div>` : '';
    const titles = { campaign_overview: 'Kampanya durumu ve huni', list_replies: 'Yanıtlar', scheduled_followups: 'Zamanlanmış takipler', call_list: 'Arama listesi',
      weekly_digest: 'Haftalık özet ve çeyrek hedefi', crm_deals: 'CRM fırsatları', find_leads: 'Leadler', sending_status: 'Gönderim kutuları' };
    let body = '';
    if (e.tool === 'campaign_overview') {
      body = this._asstTable(['Aşama', 'Sayı', 'Bir öncekine oran'], (r.funnel || []).map(s => [esc(s.label), this._asstNum(s.count), s.rate_pct == null ? '' : this._asstPct(s.rate_pct)]))
        + this._asstFacts([['Ulaşma oranı', this._asstPct(r.delivery_rate_pct)], ['Yanıt oranı', this._asstPct(r.reply_rate_pct)], ['Olumlu yanıt oranı', this._asstPct(r.positive_rate_pct)],
          ['Onay bekleyen mail', this._asstNum(r.waiting_approval)], ['Devredilen', this._asstNum(r.handed_off)], ['Geri dönen', this._asstNum(r.bounced)]])
        + (Object.keys(r.replies_by_class || {}).length ? this._asstFacts(Object.entries(r.replies_by_class).map(([k, n]) => [cls(k), this._asstNum(n)])) : '');
    } else if (e.tool === 'list_replies') {
      body = (r.rows || []).length ? this._asstTable(['Kişi', 'Firma', 'Sınıf', 'Tarih', 'Temsilci', 'Devredildi', 'CRM fırsatı'],
        r.rows.map(x => [ref(x.person), ref(x.company), cls(x.category), this._asstDay(x.received), ref(x.assigned_rep), yes(x.handed_off), yes(x.has_deal)])) + more
        : '<div class="note">Bu süzgeçte yanıt yok.</div>';
    } else if (e.tool === 'scheduled_followups') {
      const st = { scheduled: 'Bekliyor', sent: 'Gitti', cancelled: 'İptal edildi', failed: 'Gönderilemedi' };
      const why = { reply: 'yanıt geldi', bounce: 'mail ulaşmadı', opt_out: 'listeden çıktı', handoff: 'temsilciye devredildi' };
      body = this._asstFacts([...Object.entries(r.by_status || {}).map(([k, n]) => [st[k] || data(k), this._asstNum(n)]), r.next_due ? ['Sıradaki gönderim', this._asstDay(r.next_due)] : null])
        + ((r.rows || []).length ? this._asstTable(['Kişi', 'Firma', 'Adım', 'Gönderim günü', 'Durum', 'Gerekçe'],
          r.rows.map(x => [ref(x.person), ref(x.company), this._asstNum(x.step), this._asstDay(x.due), st[x.status] || data(x.status), x.reason ? (why[x.reason] || data(x.reason)) : ''])) + more
          : `<div class="note">${r.total ? 'Bu süzgeçte takip yok.' : 'Zamanlanmış takip yok. Simülasyonla gönderimde takip zamanlanmaz.'}</div>`);
    } else if (e.tool === 'call_list') {
      body = this._asstFacts([['Aranacak', this._asstNum(r.to_call)], ['Günü gelen geri arama', this._asstNum(r.callbacks_due)], ['Sonuçlanan', this._asstNum(r.concluded)]])
        + ((r.rows || []).length ? this._asstTable(['Kişi', 'Firma', 'Unvan', 'Telefon', 'Arama sayısı', 'Son sonuç', 'Geri arama'],
          r.rows.map(x => [ref(x.person), ref(x.company), data(x.title), x.has_phone ? 'Kayıtlı' : 'Yok', this._asstNum(x.calls), call(x.last_outcome), x.callback_on ? this._asstDay(x.callback_on) : ''])) + more : '')
        + ((r.concluded_rows || []).length ? this._asstTable(['Kişi', 'Firma', 'Sonuç', 'Tarih'], r.concluded_rows.map(x => [ref(x.person), ref(x.company), call(x.outcome), this._asstDay(x.on)])) : '');
    } else if (e.tool === 'weekly_digest') {
      const q = r.quarter || {}, w = r.last_7_days || {}, g = r.goal;
      const status = Rules.GOAL_STATUS_TEXT;
      body = this._asstTable(['Dönem', 'Gönderim', 'Yanıt', 'Olumlu yanıt'], [['Son 7 gün', this._asstNum(w.sent), this._asstNum(w.replied), this._asstNum(w.positive)],
        [`${Number(q.year)} yılı ${Number(q.number)}. çeyrek`, this._asstNum(q.sent), this._asstNum(q.replied), this._asstNum(q.positive)]])
        + (g ? this._asstFacts([['Hedef', this._asstNum(g.target)], [g.metric === 'meeting' ? 'Toplantı' : 'Olumlu yanıt', this._asstNum(g.actual)], ['Hedefe oran', this._asstPct(g.pct)],
          ['Çeyrek sonu tahmini', this._asstNum(g.projected_at_quarter_end)], ['Durum', status[g.status] || data(g.status)]]) : '<div class="note">Çeyrek hedefi tanımlı değil.</div>')
        + ((r.recommendations || []).length ? `<ul style="margin:6px 0 0 18px">${r.recommendations.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` : '')
        + '<div class="note" style="margin:6px 0 0">Haftalık özet seçili kampanyayı değil bütün kampanyaları kapsar.</div>';
    } else if (e.tool === 'crm_deals') {
      body = r.status !== 'ok' ? `<div class="note">${r.status === 'not_configured' ? 'CRM (HubSpot) bağlı değil.' : 'CRM okunamadı.'}</div>`
        : this._asstFacts([['Açık fırsat', this._asstNum(r.open.count)], ['Açık fırsat tutarı', this._asstNum(r.open.amount)], ['Son 7 günde kazanılan', this._asstNum(r.won_last_7_days.count)],
          ['Son 7 günde kaybedilen', this._asstNum(r.lost_last_7_days.count)], ['Bu çeyrekte toplantı', this._asstNum(r.meetings_this_quarter)]])
          + ((r.stages || []).length ? this._asstTable(['Aşama', 'Fırsat sayısı', 'Tutar'], r.stages.map(x => [data(x.stage), this._asstNum(x.count), this._asstNum(x.amount)])) : '')
          + ((r.stale.top || []).length ? this._asstTable(['Hareketsiz fırsat', 'Aşama', 'Hareketsiz gün'], r.stale.top.map(x => [ref(x.deal), data(x.stage), this._asstNum(x.idle_days)])) : '');
    } else if (e.tool === 'find_leads') {
      body = (r.rows || []).length ? this._asstTable(['Kişi', 'Firma', 'Sektör', 'Durum', 'Yanıt', 'CRM fırsatı', 'Ret listesi'],
        r.rows.map(x => [ref(x.person), ref(x.company), data(x.sector), this.statusLabel(x.status) + (x.send === 'simulation' ? ' <span>(simülasyon)</span>' : ''), cls(x.reply_class), yes(x.has_deal), yes(x.on_optout_list)])) + more
        : '<div class="note">Eşleşen lead yok.</div>';
    } else if (e.tool === 'sending_status') {
      body = (r.mailboxes || []).length ? this._asstTable(['Kutu', 'Günlük limit', 'Son 24 saat', 'Bugün kalan', 'Isınma günü', 'Ulaşmayan oranı', 'Durum'],
        r.mailboxes.map(x => [ref(x.mailbox), this._asstNum(x.daily_limit), this._asstNum(x.used_last_24h), this._asstNum(x.remaining_today), x.warmup_day == null ? '' : this._asstNum(x.warmup_day),
          x.bounce.sent ? this._asstPct(x.bounce.rate_pct) : '', x.paused_by_bounce_rate ? 'Durduruldu' : 'Etkin']))
          + (r.remaining_today_total == null ? '' : `<div class="note" style="margin:6px 0 0">Durdurulmamış kutularda bugün kalan toplam: ${Number(r.remaining_today_total)}</div>`)
        : '<div class="note">Bağlı gönderim kutusu yok; gönderimler simülasyondur.</div>';
    } else body = `<pre data-no-i18n style="white-space:pre-wrap;font-size:12px">${esc(JSON.stringify(r, null, 1).slice(0, 2000))}</pre>`;
    return `<h4>${titles[e.tool] || data(e.tool)}${r.simulated ? ' <span class="badge badge-pending">Simülasyon</span>' : ''}</h4>${body}`;
  },

  // Fırsat önerisi kartı: modelin gerekçesi ile kayıtlardan kodun çıkardığı bilgiler ayrı durur.
  _asstProposal(chat, p, live) {
    const badge = { pending: ['Onay bekliyor', 'badge-pending'], confirming: ['Onaylandı, sonucu bildirilmedi', 'badge-pending'], opened: ['Fırsat açıldı', 'badge-clean'],
      dismissed: ['Vazgeçildi', 'badge-conflict'], failed: ['Açılamadı', 'badge-conflict'] }[p.status] || ['—', 'badge-pending'];
    const ref = (chat.refs || {})[p.person] || {};
    const f = p.facts || {};
    const data = v => `<span data-no-i18n>${esc(v)}</span>`;
    const on = d => (d ? ` <span>(${this._asstDay(d)})</span>` : '');
    const facts = [f.reply ? ['Yanıt', `${REPLY_META[f.reply.category] ? REPLY_META[f.reply.category].label : data(f.reply.category)}${on(f.reply.on)}`] : null,
      f.call ? ['Son arama', `${Rules.CALL_OUTCOMES[f.call.outcome] ? Rules.CALL_OUTCOMES[f.call.outcome].label : data(f.call.outcome)}${on(f.call.on)}`] : null,
      ['Durum', this.statusLabel(f.status)], f.handed_off ? ['Temsilciye devredildi', 'Evet'] : null];
    const canAct = live && p.status === 'pending' && !store.demo;
    return `<div class="assistant-proposal">
      <div><strong>Öneri: CRM'de fırsat aç</strong> <span class="badge ${badge[1]}">${badge[0]}</span></div>
      <div>${this._asstRef(chat, p.person)}${p.company ? ` · ${this._asstRef(chat, p.company)}` : ''}</div>
      <div>Fırsat adı: <span data-no-i18n>${esc(`${ref.company || ''} — ${activeProfile().company.name || 'AI Lead Gen'}`)}</span></div>
      <div>Asistanın gerekçesi: <span data-no-i18n>${this._asstText(chat, p.reason)}</span></div>
      ${this._asstFacts(facts)}
      ${canAct ? `<div style="margin-top:8px;display:flex;gap:8px"><button class="btn btn-sm btn-primary" ${this._assistantBusy || this._assistantConfirming ? 'disabled' : ''} onclick="app.assistantConfirm(${jsArg(p.id)})">CRM'de fırsat aç</button>
        <button class="btn btn-sm btn-outline" ${this._assistantBusy || this._assistantConfirming ? 'disabled' : ''} onclick="app.assistantDismiss(${jsArg(p.id)})">Vazgeç</button></div>
        <div class="note" style="margin:8px 0 0">Onaylarsanız uygulama HubSpot'ta firmayı ve kişiyi (yoksa) oluşturur ve bu adla bir fırsat açar. Onaylamadan CRM'e hiçbir şey yazılmaz.</div>` : ''}
      ${p.status === 'confirming' ? '<div class="note" style="margin:8px 0 0">Onay verildi ama sonuç kaydedilemedi. Fırsatın açılıp açılmadığını kişinin kaydından ya da HubSpot\'tan kontrol edin; ikinci bir fırsat açılmasın diye düğme kapatıldı.</div>' : ''}
    </div>`;
  },

  renderAssistant() {
    const thread = document.getElementById('assistant-thread');
    if (!thread) return;
    const info = this._assistantInfo, chat = this._assistantView(), live = this._assistantChat;
    const note = document.getElementById('assistant-note');
    const warn = store.demo ? 'Demo modunda asistana soru yazılamaz (model çağrısı yapılmaz). Hazır soruların yanıtları bir canlandırmadır: asistanın araçları örnek veride gerçekten çalıştı ve tablolar o sonuçlardır; yanıt metinlerini ise model değil, bu demo için biz yazdık. Örnek verideki gönderimler ve yanıtlar simülasyondur.'
      : !store.serverMode ? 'Asistan için sunucu bağlantısı gerekir.'
      : info && !info.configured ? 'Asistan için Claude yapılandırılmalı (ANTHROPIC_API_KEY).'
      : info && !info.supported ? 'Asistan Gemini sağlayıcısında henüz desteklenmiyor.' : '';
    note.textContent = warn;
    note.classList.toggle('hidden', !warn);
    const usable = store.serverMode && !store.demo && Boolean(info && info.configured && info.supported);
    const running = Boolean(live && live.status === 'running');
    document.getElementById('assistant-input').disabled = !usable || this._assistantBusy || running;
    document.getElementById('assistant-send').disabled = !usable || this._assistantBusy || running;
    document.getElementById('assistant-new').disabled = this._assistantBusy;
    document.getElementById('assistant-resume').classList.toggle('hidden', !(running && !this._assistantBusy));
    document.getElementById('assistant-starters').innerHTML = (usable || store.demo) ? this.ASSISTANT_STARTERS.map((q, i) =>
      `<button class="btn btn-sm btn-outline" ${this._assistantBusy || running ? 'disabled' : ''} onclick="app.assistantStarter(${i})">${esc(q)}</button>`).join('') : '';
    const campaign = chat && chat.campaign_id != null ? store.getCampaigns().find(c => c.id === chat.campaign_id) : null;
    document.getElementById('assistant-scope').innerHTML = !chat ? ''
      : `<span>Kapsam:</span> ${chat.campaign_id == null ? '<span>bütün kampanyalar</span>' : campaign ? `<span data-no-i18n>${esc(campaign.name)}</span>` : '<span>silinmiş bir kampanya</span>'}`
        + (!store.demo && chat.campaign_id !== (this.currentCampaign || null) ? ' · <span>Seçili kampanya farklı; onun için yeni bir sohbet başlatın.</span>' : '');
    const usage = document.getElementById('assistant-usage');
    usage.textContent = live && !store.demo ? [`Bu sohbette ${live.used.questions}/${live.limits.questions} soru`,
      `Harcanan token: ${(live.used.tokens.input + live.used.tokens.output).toLocaleString(LOCALE)}/${live.limits.tokens.toLocaleString(LOCALE)}`,
      info && info.daily ? `Bugün ${info.daily.used}/${info.daily.limit} model turu` : ''].filter(Boolean).join(' · ') : '';

    // Uygulamanın reddettiği öneriler: gerekçe sunucudaki denetimin kodudur (assistant.js → propose_deal).
    const why = { unknown: 'asistan bilinmeyen bir kişi kodu kullandı', limit: 'bir soruda en fazla üç fırsat önerilebilir', duplicate: 'bu kişi için onay bekleyen bir öneri zaten var',
      has_deal: 'bu kişi için CRM\'de zaten bir fırsat var', no_email: 'kişinin geçerli bir e-posta adresi yok', opt_out: 'kişi ret listesinde', bounced: 'bu adrese giden mail geri döndü',
      simulated: 'yalnızca simülasyon gönderimi var; gerçek olmayan veriyle CRM\'de fırsat açılmaz', crm_off: 'HubSpot bağlı değil', not_run: 'araç çalıştırılmadı' };
    const kinds = { person: 'kişi kodu', rep: 'temsilci kodu', company: 'firma kodu', term: 'gizli sözcük', ambiguous: 'birden çok kişiyle eşleşti', unknown_person: 'kişi adı', email: 'e-posta', phone: 'telefon' };
    const turns = chat ? chat.turns : [];
    const lastAnswer = turns.map(t => t.role).lastIndexOf('assistant');
    thread.innerHTML = turns.map((t, i) => {
      if (t.role === 'user') {
        return `<div class="assistant-turn assistant-user"><div class="assistant-who">Siz</div><div data-no-i18n>${esc(t.text).replace(/\n/g, '<br>')}</div>
          ${(t.masked || []).length ? `<div class="assistant-masked"><span>Modele gitmeyenler:</span> ${t.masked.map(m => `<span data-no-i18n>${esc(m.text)}</span> (<span>${kinds[m.kind] || 'gizlendi'}</span>)`).join(' · ')}</div>` : ''}</div>`;
      }
      const evidence = t.evidence || [];
      return `<div class="assistant-turn"><div class="assistant-who">Asistan${store.demo ? ' <span class="badge badge-pending">Canlandırma</span>' : ''}${t.sim ? ' <span class="badge badge-pending">Simülasyon verisi: gerçek gönderim sonucu değildir</span>' : ''}</div>
        ${t.error ? `<div class="notice-warn" style="margin:0 0 8px">${esc(t.error)}</div>` : ''}
        ${t.text ? `<div data-no-i18n>${this._asstText(chat, t.text)}</div>` : ''}
        ${(t.proposals || []).map(p => this._asstProposal(chat, p, Boolean(live && live.id === chat.id))).join('')}
        ${(t.rejected || []).map(r => `<div class="assistant-masked"><span>Asistan bir fırsat önermek istedi, uygulama reddetti:</span> ${r.person ? `${this._asstRef(chat, r.person)} — ` : ''}<span>${why[r.why] || why.not_run}</span></div>`).join('')}
        ${evidence.length ? `<details class="assistant-evidence" ${i === lastAnswer ? 'open' : ''}><summary>Asistanın okuduğu veri (soru anındaki durum)</summary>${evidence.map(e => this._asstEvidence(chat, e)).join('')}</details>` : ''}
      </div>`;
    }).join('')
      + (running ? `<div class="assistant-turn"><div class="assistant-who">Asistan</div><div class="note" style="margin:0"><span>${this._assistantBusy ? 'Veriyi okuyor…' : 'Yanıt yarıda kaldı. "Yanıtı tamamla" ile sürdürebilirsiniz.'}</span>${live.pending && live.pending.tools.length ? ` <span>(${live.pending.tools.length} araç çağrıldı)</span>` : ''}</div></div>` : '')
      + (!turns.length && (usable || store.demo) ? '<div class="note" style="margin:0 0 6px">Hazır sorulardan birini seçin ya da kendi sorunuzu yazın.</div>' : '');

    const history = store.demo ? [] : this._assistantChats.filter(c => c.turns.length && (!live || c.id !== live.id));
    document.getElementById('assistant-history-card').classList.toggle('hidden', !history.length);
    document.getElementById('assistant-history').innerHTML = history.map(c => `<div style="display:flex;gap:10px;align-items:center;padding:6px 0;border-bottom:1px solid var(--border)">
      <span style="flex:1" data-no-i18n>${esc(c.title || '—')}</span><span style="font-size:13px;color:var(--text-secondary)">${esc(new Date(c.created_at).toLocaleString(LOCALE))}</span>
      <button class="btn btn-sm btn-outline" onclick="app.assistantOpen(${Number(c.id)})">Aç</button></div>`).join('');
  },

  // ── Dashboard ──
  // Gönderim metrikleri. Gmail'den gerçek gönderim varsa yalnızca gerçek gönderimler ve gerçek yanıtlar sayılır
  // (simülasyon karışmaz); açılma ölçülmez (takip pikseli yok). Gerçek gönderim yoksa simülasyon değerleri döner.
  // Metriklerin sayıldığı gönderim havuzu; kural sunucuyla ortaktır (rules.js → sendPool).
  _sendPool(leads) { return Rules.sendPool(leads); },

  // Sayma kuralı sunucuyla ortaktır (rules.js → sendMetrics): asistan da aynı işlevi kullanır.
  sendMetrics(leads) { return Rules.sendMetrics(leads); },

  // ── Yanıtlardan öğrenme (ICP önerisi) ──
  // Öneri sunucuda hesaplanır (gerçek gönderim varsa Claude'un yorumuyla); sunucu yoksa ya da demodaysa aynı kurallar
  // tarayıcıda çalışır. Hiçbir şey kendiliğinden kaydedilmez: seçilen öneri forma yazılır, ICP'yi kullanıcı kaydeder.
  async learnFromReplies() {
    // Kampanya seçiliyse o kampanyanın leadleri kampanyanın kendi ICP'siyle karşılaştırılır (sunucudaki kuralla aynı).
    const campaign = store.getCampaigns().find(c => c.id === this.currentCampaign);
    const local = () => {
      const icp = (campaign && campaign.icp) || store.getICP();
      const table = Rules.replyOutcomes(campaign ? store.getLeads().filter(l => l.campaign_id === campaign.id) : store.getLeads(), icp);
      return { table, icp: { sector: icp.sector || '', target_titles: icp.target_titles || '' }, campaign_id: campaign ? campaign.id : null, suggestions: Rules.icpSuggestions(table), ai: null, ai_skipped: 'local' };
    };
    let data;
    if (store.demo || !store.serverMode) data = local();
    else {
      const btn = document.getElementById('icp-learn-btn');
      btn.disabled = true;
      try {
        const r = await fetch('/api/icp/learn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_id: store.profileId, campaign_id: campaign ? campaign.id : null }) });
        data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Sunucu hatası');
      } catch (e) {
        this.toast(`Sunucudan öneri alınamadı, tarayıcıda hesaplandı: ${e.message}`, 'error');
        data = local();
      } finally { btn.disabled = false; }
    }
    this._learn = data;
    this._learnPicked = new Set();
    this.renderLearn();
  },

  // Claude'un önerileri önce gelir; aynı öneri kural tabanlı listede de varsa bir kez gösterilir.
  _learnList() {
    const d = this._learn;
    if (!d) return [];
    const ai = ((d.ai && d.ai.suggestions) || []).map(s => ({ ...s, by: 'ai' }));
    const seen = new Set(ai.map(s => s.id));
    return [...ai, ...(d.suggestions || []).filter(s => !seen.has(s.id)).map(s => ({ ...s, by: 'rule' }))];
  },

  toggleLearnPick(id, on) {
    const want = on === undefined ? !this._learnPicked.has(id) : Boolean(on);
    if (want) this._learnPicked.add(id); else this._learnPicked.delete(id);
  },

  renderLearn() {
    const box = document.getElementById('icp-learn');
    const d = this._learn;
    if (!box || !d) return;
    const t = d.table.total;
    if (!t.delivered) { box.innerHTML = '<p style="margin:12px 0 0;color:var(--text-secondary)">Henüz ulaşan mail yok; öneri çıkarmak için gönderim sonuçları gerekir.</p>'; return; }
    const counts = e => `${e.delivered} ulaşan mail, ${e.replied} yanıt, ${e.positive} olumlu, ${e.negative} olumsuz`;
    const skipped = { simulation: 'Claude yalnızca gerçek gönderim sonuçlarıyla çağrılır; aşağıdaki öneriler kural tabanlıdır.',
      small: 'Claude\'un yorumu için daha fazla gönderim gerekir; aşağıdaki öneriler kural tabanlıdır.',
      limit: 'Günlük AI sınırı dolduğu için Claude çağrılmadı; aşağıdaki öneriler kural tabanlıdır.',
      error: 'Claude kullanılamadı; aşağıdaki öneriler kural tabanlıdır.' }[d.ai_skipped] || '';
    const list = this._learnList();
    const FIELD = { sector: 'Sektör', target_titles: 'Unvan' };
    const rows = list.map(s => `<label style="display:flex;gap:10px;align-items:flex-start;margin:10px 0;font-weight:400">
        <input type="checkbox" style="width:auto;margin-top:3px" ${this._learnPicked.has(s.id) ? 'checked' : ''} onchange="app.toggleLearnPick(${jsArg(s.id)}, this.checked)">
        <span><span class="badge ${s.action === 'add' ? 'badge-clean' : 'badge-conflict'}">${s.action === 'add' ? 'ICP\'ye ekle' : 'ICP\'den çıkar'}</span>
          <strong><span>${FIELD[s.field]}</span>: <span data-no-i18n>${esc(s.value)}</span></strong>
          <span class="badge badge-pending">${s.by === 'ai' ? 'Claude' : 'Kural'}</span><br>
          <span style="font-size:13px;color:var(--text-secondary)">${counts(s.evidence)}</span>
          ${s.by === 'ai' && s.reason ? `<br><span data-no-i18n>${esc(s.reason)}</span>` : `<br><span>${s.action === 'add' ? 'ICP\'de yok ama olumlu yanıt alıyor.' : 'ICP\'de var ama olumlu yanıt almadı.'}</span>`}
        </span></label>`).join('');
    const basis = d.icp ? `<p style="margin:4px 0;font-size:13px;color:var(--text-secondary)"><span>${d.campaign_id ? 'Seçili kampanyanın ICP\'siyle karşılaştırıldı' : 'Kayıtlı ICP ile karşılaştırıldı'}</span> — <span>Sektör</span>: <span data-no-i18n>${esc(d.icp.sector || '-')}</span>; <span>Unvan</span>: <span data-no-i18n>${esc(d.icp.target_titles || '-')}</span></p>` : '';
    box.innerHTML = `<p style="margin:12px 0 4px"><strong>${counts(t)}</strong></p>${basis}
      ${d.table.mode === 'sim' ? '<p class="notice-warn" style="margin:8px 0">Bu sonuçlar simülasyondur; öneriler gerçek performansı göstermez.</p>' : ''}
      ${d.ai && d.ai.summary ? `<p style="margin:8px 0"><strong>Claude\'un yorumu</strong><br><span data-no-i18n>${esc(d.ai.summary)}</span></p>` : ''}
      ${skipped ? `<p style="margin:8px 0;color:var(--text-secondary)">${skipped}</p>` : ''}
      ${rows || '<p style="margin:8px 0;color:var(--text-secondary)">Tablodan net bir öneri çıkmadı: ICP\'deki gruplar olumlu yanıt alıyor ya da örnek henüz küçük.</p>'}
      ${rows ? `<p style="margin:6px 0;font-size:13px;color:var(--text-secondary)">Ulaşan maili ${d.table.min_sample} adetten az olan gruplar için öneri çıkarılmaz.</p>
      <button type="button" class="btn btn-primary btn-sm" onclick="app.applyLearnSuggestions()">Seçilenleri forma yaz</button>` : ''}`;
  },

  applyLearnSuggestions() {
    const picked = this._learnList().filter(s => this._learnPicked.has(s.id));
    if (!picked.length) return this.toast('Önce en az bir öneri seçin', 'error');
    const sector = document.getElementById('icp-sector'), titles = document.getElementById('icp-titles');
    // Form boşsa (ör. kampanyanın ICP'si forma yüklenmemişse) karşılaştırılan ICP temel alınır; yoksa öneri tek başına
    // yazılır ve kampanyanın diğer sektör ve unvanları kaybolurdu.
    const compared = this._learn.icp || {};
    const out = Rules.applyIcpSuggestions({ sector: sector.value.trim() || compared.sector || '', target_titles: titles.value.trim() || compared.target_titles || '' }, picked);
    sector.value = out.sector;
    titles.value = out.target_titles;
    this.toast('Seçilen öneriler forma yazıldı. Kalıcı olması için ICP\'yi kaydedin', 'info');
  },

  // ── Haftalık özet (Dashboard kartı) ──
  // Hedefe göre gidişat, haftanın sayıları ve öneriler. Sayılar Rules.weeklyDigest'ten gelir (sunucudaki mail ile aynı
  // işlev); CRM özeti yalnızca sunucudan gelir. Demoda "bugün" örnek verideki son hareketin tarihidir, yoksa örnek
  // veri eskidikçe kart boşalırdı.
  async renderDigest() {
    const box = document.getElementById('digest-body');
    if (!box) return;
    const leads = store.getLeads();
    const last = Math.max(0, ...leads.flatMap(l => [l.sent_at, l.reply && l.reply.received_at]).map(v => Rules.parseWhen(v)).filter(n => n !== null));
    const draw = d => { this._digest = d; box.innerHTML = this._digestHtml(d); };
    draw(Rules.weeklyDigest({ leads, company: activeProfile().company, icp: store.getICP(), crm: null, now: store.demo && last ? last : Date.now() }));
    const live = store.serverMode && !store.demo;
    const btn = document.getElementById('digest-send-btn');
    if (btn) btn.classList.toggle('hidden', !live);
    if (!live) return;
    try {
      const r = await fetch(`/api/digest?profile_id=${encodeURIComponent(store.profileId)}`);
      if (r.ok) draw(await r.json());
    } catch { /* yerel hesap ekranda kalır */ }
  },

  _digestHtml(d) {
    const q = d.quarter, g = d.goal, c = d.crm;
    const muted = 'style="margin:6px 0;color:var(--text-secondary)"';
    const METRIC = { positive: 'Olumlu yanıt', meeting: 'Toplantı' };
    const STATUS = g && {
      reached: 'Hedefe ulaşıldı.',
      on_track: `Bu hızla çeyrek sonunda yaklaşık ${g.projected}: hedef tutuyor.`,
      behind: `Bu hızla çeyrek sonunda yaklaşık ${g.projected}: hedefin gerisinde.`,
      early: 'Çeyrek yeni başladı; tahmin için erken.',
      unknown: 'Toplantı sayısı CRM\'den okunur: HubSpot bağlı değil ya da toplantı aşaması bulunamadı.'
    }[g.status];
    const bar = g && g.actual !== null ? `<div style="height:8px;border-radius:4px;background:var(--border);margin:6px 0;overflow:hidden"><div style="height:100%;width:${Math.min(100, g.pct)}%;background:${g.status === 'behind' ? '#d97706' : '#059669'}"></div></div>` : '';
    const goal = g
      ? `<p style="margin:8px 0 0"><strong><span>${METRIC[g.metric]}</span>: ${g.actual === null ? '-' : g.actual} / ${g.target}</strong></p>${bar}<p ${muted}>${STATUS}</p>`
      : `<p ${muted}>Çeyrek hedefi tanımlı değil; Şirket Profili'nden ekleyebilirsiniz.</p>`;
    const num = n => Math.round(n).toLocaleString(LOCALE);
    let crm = '';
    if (c && c.status === 'ok') {
      const open = `Açık fırsat: ${c.open.count} (toplam ${num(c.open.amount)})`;
      const stale = `${c.stale.days} gündür hareketsiz fırsat: ${c.stale.count}`;
      const closed = `Son 7 günde kazanılan: ${c.won_week.count}, kaybedilen: ${c.lost_week.count}`;
      const cut = `Yalnızca en son değişen ${c.total} fırsat okundu.`;
      crm = `<p style="margin:12px 0 4px"><strong>CRM (HubSpot)</strong></p>
        <p style="margin:4px 0">${open}</p>
        ${c.stages.length ? `<p ${muted} data-no-i18n>${c.stages.map(s => `${esc(s.label)} ${s.count}`).join(' · ')}</p>` : ''}
        ${c.stale.count ? `<p style="margin:4px 0"><span>${stale}</span> <span data-no-i18n style="color:var(--text-secondary)">${c.stale.top.map(s => esc(s.name)).join(', ')}</span></p>` : ''}
        <p style="margin:4px 0">${closed}</p>
        ${c.truncated ? `<p ${muted}>${cut}</p>` : ''}`;
    } else if (c && c.status === 'error') crm = `<p ${muted}><span>CRM okunamadı:</span> <span data-no-i18n>${esc(c.error)}</span></p>`;
    else if (c && c.status === 'not_configured') crm = `<p ${muted}>CRM bağlı değil; fırsatlar özete girmiyor.</p>`;
    const recs = d.recs.length ? `<p style="margin:12px 0 4px"><strong>Öneriler</strong></p><ul style="margin:0;padding-left:20px">${d.recs.map(r => `<li>${r.text}</li>`).join('')}</ul>` : '';
    const head = `${q.year} yılı ${q.n}. çeyrek · çeyreğin %${q.elapsed_pct} kadarı geçti`;
    const week = `Son 7 gün: ${d.week.sent} gönderim, ${d.week.replied} yanıt, ${d.week.positive} olumlu yanıt`;
    const quarter = `Bu çeyrek: ${q.sent} gönderim, ${q.replied} yanıt, ${q.positive} olumlu yanıt`;
    return `<p ${muted}>${head}</p>
      ${goal}
      <p style="margin:10px 0 4px">${week}</p>
      <p style="margin:4px 0">${quarter}</p>
      ${d.mode === 'sim' ? '<p class="notice-warn" style="margin:8px 0">Bu sayılar simülasyondur; gerçek gönderim sonucu değildir.</p>' : ''}
      ${crm}${recs}`;
  },

  async sendDigestNow() {
    const btn = document.getElementById('digest-send-btn');
    btn.disabled = true;
    try {
      const r = await fetch('/api/digest/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Sunucu hatası');
      this.toast('Haftalık özet bildirim adresine gönderildi', 'success');
    } catch (e) { this.toast(`Özet gönderilemedi: ${e.message}`, 'error'); } finally { btn.disabled = false; }
  },

  // ── Rehberli tur ──
  tourActive() { return Number.isInteger(this._tour); },
  startTour() { this._tour = 0; this._renderTour(); },
  tourNext() {
    if (!this.tourActive()) return;
    if (this._tour >= TOUR_STEPS.length - 1) return this.endTour();
    this._tour++;
    this._renderTour();
  },
  tourPrev() {
    if (!this.tourActive() || this._tour === 0) return;
    this._tour--;
    this._renderTour();
  },
  endTour() {
    this._tour = null;
    try { localStorage.setItem('tour_seen', '1'); } catch { /* depolama kapalıysa tur her açılışta başlar */ }
    document.querySelectorAll('.tour-target').forEach(el => el.classList.remove('tour-target'));
    document.getElementById('tour-panel').classList.add('hidden');
  },
  // Demoda ilk açılışta tur kendiliğinden başlar; ziyaretçi kapatmasa da bir sonraki açılışta yeniden çıkmaz.
  maybeStartTour() {
    let seen = null;
    try { seen = localStorage.getItem('tour_seen'); } catch { seen = '1'; }
    if (!store.demo || seen) return false;
    try { localStorage.setItem('tour_seen', '1'); } catch { /* yok sayılır */ }
    this.startTour();
    return true;
  },
  _renderTour() {
    const step = TOUR_STEPS[this._tour];
    if (this.currentPage !== step.page) this.navigate(step.page);
    document.querySelectorAll('.tour-target').forEach(el => el.classList.remove('tour-target'));
    // Aynı seçiciye uyan gizli bir kart olabilir (ör. kapalı ayrıntı kartı); görünen ilk eşleşme vurgulanır.
    const target = [...document.querySelectorAll(step.target)].find(el => el.offsetParent !== null);
    if (target) {
      target.classList.add('tour-target');
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    document.getElementById('tour-count').textContent = `${this._tour + 1} / ${TOUR_STEPS.length}`;
    document.getElementById('tour-title').textContent = step.title;
    document.getElementById('tour-text').textContent = step.text;
    document.getElementById('tour-prev').disabled = this._tour === 0;
    document.getElementById('tour-next').textContent = this._tour === TOUR_STEPS.length - 1 ? 'Bitir' : 'İleri';
    document.getElementById('tour-panel').classList.remove('hidden');
  },

  // Kampanya hunisi: her aşamanın oranı bir önceki aşamaya göredir. Gönderimden sonraki aşamalar sendMetrics ile
  // aynı havuzdan sayılır. Devir aşaması yalnızca devredilmiş lead varsa eklenir (simülasyonda devir olmaz).
  funnel(leads) { return Rules.funnel(leads); },

  // "Ne işe yarıyor": ulaşan maillerin yanıt oranı, seçilen boyuta göre. Az gönderimli satırın oranı yanıltıcıdır;
  // MIN_SAMPLE'ın altındaki satır `small` işaretlenir ve ekranda öyle gösterilir.
  BREAKDOWN_DIMS: { hook: 'Kanca', sector: 'Sektör', title: 'Unvan', engine: 'Mail motoru', sender: 'Gönderim kutusu' },
  BREAKDOWN_MIN_SAMPLE: 5,
  replyBreakdown(leads, dim) {
    const { mode, pool, isReply, isPositive } = this._sendPool(leads);
    const none = 'Belirtilmemiş';
    const keyOf = {
      hook: l => (l.hook ? HOOK_LABEL[l.hook.type] || 'Diğer kanca' : 'Kanca yok'),
      sector: l => String(l.sector || '').trim() || none,
      title: l => String(l.title || '').trim() || none,
      engine: l => (l.email_engine === 'ai' ? 'Claude ile yazılan' : 'Şablon'),
      sender: l => String(l.sent_from || '').trim() || none
    }[dim] || (() => none);
    const groups = new Map();
    for (const l of pool) {
      if (l.status === 'bounced') continue;
      const label = keyOf(l);
      const g = groups.get(label) || { label, delivered: 0, replied: 0, positive: 0 };
      g.delivered++;
      if (isReply(l)) g.replied++;
      if (isPositive(l)) g.positive++;
      groups.set(label, g);
    }
    const min = this.BREAKDOWN_MIN_SAMPLE;
    const rows = [...groups.values()].map(g => ({ ...g, replyRate: Math.round(g.replied / g.delivered * 1000) / 10, small: g.delivered < min }))
      .sort((a, b) => b.delivered - a.delivered || a.label.localeCompare(b.label, 'tr'));
    return { mode, dim, minSample: min, rows };
  },

  setBreakdownDim(dim) { this._breakdownDim = dim; this.renderInsights(); },

  renderInsights() {
    const box = document.getElementById('funnel-stages');
    if (!box) return;
    const leads = this.getFilteredLeads();
    const f = this.funnel(leads);
    const rate = v => (v == null ? '' : `%${v.toLocaleString(LOCALE)}`);
    box.innerHTML = f.stages.map((s, i) =>
      `${i ? `<div class="f-arrow">${rate(s.rate)}</div>` : ''}<div class="f-stage"><div class="v">${s.count}</div><div class="k">${s.label}</div></div>`).join('');
    document.getElementById('funnel-note').textContent = f.mode === 'none' ? 'Henüz gönderim yok; huni ilk gönderimden sonra dolar.'
      : f.mode === 'sim' ? 'Okların üzerindeki oran bir önceki aşamaya göredir. Gönderim ve yanıtlar simülasyondur; gerçek performansı göstermez.'
        : 'Okların üzerindeki oran bir önceki aşamaya göredir.';

    const dim = this.BREAKDOWN_DIMS[this._breakdownDim] ? this._breakdownDim : 'hook';
    document.getElementById('breakdown-dims').innerHTML = Object.entries(this.BREAKDOWN_DIMS).map(([k, label]) =>
      `<button class="chip${k === dim ? ' chip-primary' : ''}" onclick="app.setBreakdownDim(${jsArg(k)})">${label}</button>`).join('');
    const b = this.replyBreakdown(leads, dim);
    const top = Math.max(1, ...b.rows.map(r => r.replyRate));
    document.getElementById('breakdown-table').innerHTML = b.rows.length ? b.rows.map(r => `<tr${r.small ? ' style="color:var(--text-secondary)"' : ''}>
        <td><strong>${esc(r.label)}</strong></td>
        <td>${r.delivered}</td>
        <td>${r.replied}</td>
        <td>${r.positive}</td>
        <td style="min-width:150px"><div style="display:flex;align-items:center;gap:8px"><span style="min-width:48px">${rate(r.replyRate)}</span><div class="progress-bar" style="flex:1;margin:0"><div class="progress-fill blue" style="width:${Math.round(r.replyRate / top * 100)}%${r.small ? ';opacity:.35' : ''}"></div></div></div></td>
        <td>${r.small ? '<span class="badge badge-pending">Örnek küçük</span>' : ''}</td>
      </tr>`).join('') : '<tr><td colspan="6" style="color:var(--text-secondary)">Henüz ulaşan mail yok.</td></tr>';
    document.getElementById('breakdown-note').innerHTML = !b.rows.length ? ''
      : `<span>${`Oran, ulaşan maillere göre yanıt oranıdır. Ulaşan maili ${b.minSample} adetten az olan satırda oran yorumlanmamalıdır.`}</span>${b.mode === 'sim' ? ' <span>Bu değerler simülasyondur.</span>' : ''}`;
  },

  loadDashboard() {
    this.renderInsights();
    this.renderDigest();
    const leads = this.getFilteredLeads();
    const m = this.sendMetrics(leads);
    const f = v => (v == null ? '-' : `%${v.toLocaleString(LOCALE)}`);
    document.getElementById('kpi-total').textContent = leads.length;
    document.getElementById('kpi-sent').textContent = m.sent;
    document.getElementById('kpi-delivery').textContent = f(m.deliveryRate);
    document.getElementById('kpi-reply').textContent = f(m.replyRate);
    document.getElementById('kpi-bounce').textContent = m.bounced;
    // Gerçek gönderimde açılma ölçülmediği için bu kart olumlu yanıtı gösterir.
    const real = m.mode === 'real';
    document.getElementById('lbl-open').textContent = real ? 'Olumlu Yanıt' : 'Açılma Oranı (simülasyon)';
    document.getElementById('kpi-open').textContent = real ? `${m.positive}${m.positiveRate != null ? ` · ${f(m.positiveRate)}` : ''}` : f(m.openRate);
    document.getElementById('sub-open').textContent = real ? 'İlgili + bilgi/teklif isteyen yanıtlar' : 'Gerçek gönderimde ölçülmez';
    document.getElementById('bar-delivery').style.width = `${Math.min(m.deliveryRate || 0, 100)}%`;
    document.getElementById('bar-open').style.width = `${Math.min((real ? m.positiveRate : m.openRate) || 0, 100)}%`;
    document.getElementById('bar-reply').style.width = `${Math.min((m.replyRate || 0) * 10, 100)}%`;
    document.getElementById('kpi-note').innerHTML = real
      ? `ℹ Değerler <strong>Gmail'den yapılan gerçek gönderimlerden</strong> ve gelen gerçek yanıtlardan hesaplanır; simülasyon dahil değildir. Açılma oranı ölçülmez (takip pikseli teslim edilebilirliği düşürür ve Apple Mail'de güvenilir değildir).${m.test ? ' <strong>Test modu:</strong> mailler gerçek alıcılara değil test adresine gitti, yanıtlar test yanıtıdır.' : ''}`
      : m.mode === 'sim'
        ? 'ℹ Gönderim, açılma ve yanıt değerleri <strong>simülasyondur</strong> (Gmail bağlı değil); gerçek performansı göstermez.'
        : 'ℹ Henüz gönderim yok. Gmail bağlıyken onaylanan mailler gerçekten gönderilir ve buradaki değerler gerçek gönderimlerden hesaplanır.';
  },

  // ── Reports ──
  loadReportsTable() {
    const tbody = document.getElementById('report-table');
    tbody.innerHTML = this.leads.map(l => `
      <tr>
        <td><strong>${esc(l.company_name)}</strong></td>
        <td style="font-family:monospace;font-size:13px">${esc(l.company_domain || '-')}</td>
        <td>${esc(l.sector || '-')} / ${esc(l.employee_count ? `${l.employee_count} çalışan` : (l.shipment_potential || '-'))}</td>
        <td>${esc(l.address || '-')}, ${esc(l.city || '-')}</td>
        <td>${esc(l.contact_name)} ${esc(l.contact_surname || '')}</td>
        <td>${esc(l.title || '-')}</td>
        <td style="font-size:13px">${esc(l.email || '-')}</td>
        <td><span class="badge badge-${esc(l.email_verified)}">${l.email_verified === 'valid' ? 'Geçerli' : l.email_verified === 'invalid' ? 'Geçersiz' : 'Bekliyor'}</span></td>
        <td>${esc(l.source_channel || '-')}</td>
        <td style="font-size:13px">${esc(l.sending_domain || '-')}</td>
        <td>${esc(this.scenarioLabel(l.scenario_code, l))}</td>
        <td data-no-i18n style="max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(l.ai_email_subject || '-')}</td>
        <td><span class="badge badge-${esc(l.status)}">${this.statusLabel(l.status)}</span></td>
        <td style="font-size:13px">${esc(l.sent_at || '-')}</td>
        <td style="font-size:13px">${esc(l.interaction_at || '-')}</td>
        <td>${esc(l.assigned_rep || '-')}</td>
      </tr>
    `).join('');
    this.loadCriteriaTable();
    this.renderCalculator();
  },

  // ── Kampanya karşılaştırması ──
  campaignStats(c, allLeads) {
    const leads = allLeads.filter(l => l.campaign_id === c.id);
    const icp = c.icp || store.getICP();
    const n = leads.length;
    const scores = leads.map(l => scoreLead(l, icp).score);
    const apollo = leads.filter(l => l.data_source === 'apollo');
    const m = this.sendMetrics(leads);
    return {
      c, icp, n,
      avgScore: n ? Math.round(scores.reduce((a, b) => a + b, 0) / n) : null,
      // Kanca yalnızca Apollo leadlerinde aranabilir; örnek veriyle dolu kampanyada oran gösterilmez.
      hookRate: apollo.length ? Math.round(apollo.filter(l => l.hook).length / apollo.length * 100) : null,
      verifiedRate: n ? Math.round(leads.filter(l => l.email && l.email_verified === 'valid').length / n * 100) : null,
      checked: leads.some(l => l.domain_checked),
      conflicts: leads.filter(l => l.domain_conflict).length,
      mails: leads.filter(l => l.ai_email_content).length,
      approved: leads.filter(l => l.human_approved).length,
      sent: m.sent, sendMode: m.mode,
      replyRate: m.replyRate,
      hot: m.positive
    };
  },

  loadCampaignsPage() {
    const tbody = document.getElementById('cmp-table');
    if (!tbody) return;
    const campaigns = store.getCampaigns();
    const allLeads = store.getLeads();
    const empty = document.getElementById('cmp-empty');
    const insights = document.getElementById('cmp-insights');
    if (!campaigns.length) { tbody.innerHTML = ''; insights.innerHTML = ''; empty.classList.remove('hidden'); return; }
    empty.classList.add('hidden');

    const stats = campaigns.map(c => this.campaignStats(c, allLeads));
    const multi = stats.length > 1;
    // Sütundaki en yüksek değer (en az iki kampanyada değer varsa) vurgulanır.
    const best = key => {
      const vals = stats.map(x => x[key]).filter(v => v !== null && v !== undefined);
      return multi && vals.length > 1 ? Math.max(...vals) : null;
    };
    const B = { avgScore: best('avgScore'), hookRate: best('hookRate'), verifiedRate: best('verifiedRate'), replyRate: best('replyRate'), hot: best('hot') };
    const cell = (key, v, fmt) => (v === null || v === undefined ? '-' : (B[key] !== null && v === B[key] && v > 0 ? `<span class="best">${fmt(v)}</span>` : fmt(v)));
    const pct = v => `%${v.toLocaleString(LOCALE)}`;
    const id = v => v.toLocaleString(LOCALE);
    const pains = icp => parsePainPoints(icp.pain_points).map(p => this.scenarioLabel(p.code, { pain_text: p.text })).join(', ');

    tbody.innerHTML = stats.map(x => `
      <tr class="${x.c.id === this.currentCampaign ? 'cmp-current' : ''}">
        <td><button class="link-btn" style="font-size:15px;font-weight:600;text-align:left" title="Kampanyayı aç" onclick="app.openCampaign(${x.c.id})">${esc(x.c.name)} →</button>
          <div style="font-size:13px;color:var(--text-secondary)">${esc(x.icp.sector || 'Tüm sektörler')} · ${esc(x.icp.location || '-')}${x.icp.current_carrier ? ` · Rakip: ${esc(x.icp.current_carrier)}` : ''}</div>
          <div style="font-size:13px;color:var(--text-secondary)">Acı noktaları: ${esc(pains(x.icp) || '-')}</div></td>
        <td>${x.n}</td>
        <td>${x.avgScore === null ? '-' : `<span class="badge ${scoreBadge(x.avgScore)}" style="font-size:13.5px">${cell('avgScore', x.avgScore, id)}</span>`}</td>
        <td>${cell('hookRate', x.hookRate, pct)}</td>
        <td>${cell('verifiedRate', x.verifiedRate, pct)}</td>
        <td>${x.checked ? x.conflicts : '<span style="color:var(--text-secondary)">kontrol edilmedi</span>'}</td>
        <td>${x.mails} / ${x.approved}</td>
        <td class="sim-col">${x.sent ? `${x.sent} gönderim → ${cell('replyRate', x.replyRate, pct)} yanıt<div style="font-size:13px">${cell('hot', x.hot, id)} sıcak yanıt${x.sendMode === 'sim' ? ' · <em>simülasyon</em>' : ''}</div>` : '-'}</td>
      </tr>`).join('');

    // Gerçek veriye dayalı öne çıkanlar (simülasyon değerleri kullanılmaz).
    const top = (key, label, fmt, sub) => {
      const cand = stats.filter(x => x[key] !== null && x[key] !== undefined);
      if (!cand.length) return '';
      const w = cand.reduce((a, b) => (b[key] > a[key] ? b : a));
      return `<div class="cmp-insight"><div class="k">${label}</div><div class="v">${esc(w.c.name)}</div><div class="s">${sub(w)} ${fmt(w[key])}</div></div>`;
    };
    const totalLeads = stats.reduce((a, x) => a + x.n, 0);
    insights.innerHTML = `
      <div class="cmp-insight"><div class="k">Kampanya / lead</div><div class="v">${stats.length} kampanya</div><div class="s">${totalLeads.toLocaleString(LOCALE)} lead toplam</div></div>
      ${top('avgScore', 'En yüksek ICP uyumu', id, () => 'ortalama skor')}
      ${top('hookRate', 'En çok kaynaklı kanca', pct, () => 'Apollo leadlerinde')}
      ${top('verifiedRate', 'En ulaşılabilir liste', pct, () => 'doğrulanmış e-posta')}
      ${multi ? '' : '<div class="cmp-insight"><div class="k">Karşılaştırma</div><div class="v">İkinci kampanya</div><div class="s">Farklı bir ICP ile ikinci kampanyayı açınca en iyiler burada vurgulanır</div></div>'}`;
  },

  openCampaign(id) {
    this.currentCampaign = id;
    document.getElementById('campaign-selector').value = id;
    this.navigate('pipeline');
  },

  // ── Fırsat hesaplayıcı (varsayımlara dayalı, ekranda değiştirilebilir) ──
  calc: null,

  _calcDefaults() {
    const prof = activeProfile();
    const c = prof.calc;
    const icp = this.getCampaignIcp();
    const leads = this.getFilteredLeads().length;
    const vol = icp.shipment_min && icp.shipment_max ? Math.round((icp.shipment_min + icp.shipment_max) / 2 / 50) * 50 : 550;
    return {
      leads: leads >= 10 ? leads : 100,
      delivery: prof.kpi.delivery || 95,
      reply: prof.kpi.reply || 2.5,
      meeting: c.meeting,
      win: c.win,
      volume: vol,
      value: c.valueDefault,
      minutes: c.manualMinutes
    };
  },

  resetCalculator() {
    this.calc = this._calcDefaults();
    this.renderCalculator(true);
  },

  renderCalculator(force) {
    const box = document.getElementById('calc-inputs');
    if (!box) return;
    if (!this.calc) this.calc = this._calcDefaults();
    const c = activeProfile().calc;
    const fields = [
      ['leads', 'Lead sayısı', 10, 2000, 10, v => v],
      ['delivery', 'Ulaşma oranı (%)', 50, 100, 1, v => `%${v.toLocaleString(LOCALE)}`],
      ['reply', 'Yanıt oranı (%)', 0.5, 15, 0.5, v => `%${v.toLocaleString(LOCALE)}`],
      ['meeting', 'Yanıt → toplantı (%)', 5, 100, 5, v => `%${v.toLocaleString(LOCALE)}`],
      ['win', 'Toplantı → müşteri (%)', 5, 100, 5, v => `%${v.toLocaleString(LOCALE)}`],
      ...(c.mode === 'volume' ? [['volume', 'Müşteri başı aylık gönderi', 50, 5000, 50, v => v.toLocaleString(LOCALE)]] : []),
      ['value', c.valueLabel, c.valueMin, c.valueMax, c.valueStep, v => v.toLocaleString(LOCALE)],
      ['minutes', 'Lead başı manuel hazırlık (dk) — varsayım', 5, 60, 5, v => `${v} dakika`]
    ];
    if (force || !box.dataset.ready || box.dataset.profile !== activeProfile().id) {
      box.innerHTML = fields.map(([k, label, min, max, step]) => `
        <div class="calc-row">
          <label for="calc-${k}"><span>${esc(label)}</span><b id="calc-${k}-v"></b></label>
          <input type="range" id="calc-${k}" min="${min}" max="${max}" step="${step}" value="${this.calc[k]}" oninput="app.calc['${k}']=Number(this.value);app.updateCalculator()">
        </div>`).join('');
      box.dataset.ready = '1';
      box.dataset.profile = activeProfile().id;
    }
    this._calcFields = fields;
    this.updateCalculator();
  },

  updateCalculator() {
    const v = this.calc, c = activeProfile().calc;
    (this._calcFields || []).forEach(([k, , , , , f]) => { const el = document.getElementById(`calc-${k}-v`); if (el) el.textContent = f(v[k]); });
    const reached = v.leads * v.delivery / 100;
    const replies = reached * v.reply / 100;
    const meetings = replies * v.meeting / 100;
    const customers = meetings * v.win / 100;
    const yearlyPerCustomer = c.mode === 'volume' ? v.volume * v.value * 12 : v.value;
    const revenue = customers * yearlyPerCustomer;
    const leadsPerCustomer = customers > 0 ? Math.ceil(v.leads / customers) : null;
    const hours = v.leads * v.minutes / 60;
    const num = n => n.toLocaleString(LOCALE, { maximumFractionDigits: n < 10 ? 1 : 0 });
    const money = n => new Intl.NumberFormat('tr-TR', { style: 'currency', currency: c.currency, maximumFractionDigits: 0 }).format(n);

    document.getElementById('calc-stats').innerHTML = `
      <div class="calc-stat hero"><div class="v">${money(revenue)}</div><div class="k">Beklenen yıllık ciro (${num(customers)} yeni müşteri × ${money(yearlyPerCustomer)})</div></div>
      <div class="calc-stat"><div class="v">${num(meetings)}</div><div class="k">Beklenen toplantı</div></div>
      <div class="calc-stat"><div class="v">${leadsPerCustomer ? leadsPerCustomer.toLocaleString(LOCALE) : '-'}</div><div class="k">1 yeni müşteri için gereken lead</div></div>
      <div class="calc-stat"><div class="v">${num(hours)} saat</div><div class="k">Satış ekibinin araştırma ve yazımdan kazandığı süre</div></div>`;

    const stages = [['Lead', v.leads], ['Ulaşılan', reached], ['Yanıt', replies], ['Toplantı', meetings], ['Yeni müşteri', customers]];
    const rates = [v.delivery, v.reply, v.meeting, v.win];
    document.getElementById('calc-funnel').innerHTML = stages.map(([k, n], i) =>
      `${i ? `<div class="f-arrow">%${rates[i - 1].toLocaleString(LOCALE)}</div>` : ''}<div class="f-stage"><div class="v">${num(n)}</div><div class="k">${k}</div></div>`).join('');
  },

  loadCriteriaTable() {
    const leads = this.getFilteredLeads();
    const m = this.sendMetrics(leads);
    const sim = m.mode === 'sim' ? ' (simülasyon)' : '';
    const k = activeProfile().kpi;
    const criteria = [
      { metric: `E-Posta Ulaşma Oranı${sim}`, target: k.delivery, actual: m.deliveryRate || 0 },
      m.mode === 'sim'
        ? { metric: 'E-Posta Açma Oranı (simülasyon)', target: 0, actual: m.openRate || 0 }
        : { metric: 'Olumlu Yanıt Oranı (ilgili + bilgi isteyen)', target: 0, actual: m.positiveRate || 0 },
      { metric: `E-Posta'ya Cevap Oranı${sim}`, target: k.reply, actual: m.replyRate || 0 },
      { metric: 'Kişiye özel mail (Claude ile yazılan)', target: 0, actual: leads.filter(l => l.ai_email_content).length ? Math.round(leads.filter(l => l.email_engine === 'ai').length / leads.filter(l => l.ai_email_content).length * 100) : 0 },
    ];
    document.getElementById('criteria-table').innerHTML = criteria.map(c => {
      const met = c.target ? c.actual >= c.target : true;
      return `<tr>
        <td><strong>${c.metric}</strong></td>
        <td>${c.target ? `%${c.target}+` : 'Hedef yok'}</td>
        <td>${c.actual > 0 ? `%${c.actual}` : '-'}</td>
        <td>${c.actual > 0 ? (!c.target ? '<span class="badge badge-pending">Bilgi</span>' : met ? '<span class="badge badge-clean">Hedefe Ulaştı</span>' : '<span class="badge badge-conflict">Altında</span>') : '<span class="badge badge-pending">Bekleniyor</span>'}</td>
      </tr>`;
    }).join('');
  },

  // Rapor CSV'sinin metni. Hücreler sunucudaki dışa aktarımla aynı işlevden geçer (formül koruması).
  reportCsv() {
    const headers = ['Firma Adı','Domain','Sektör','Firma Büyüklüğü','Adres','Şehir','Kişi Adı','Kişi Soyadı','Unvan','E-posta','Telefon','E-posta Doğrulama','Kaynak','Gönderim Domain','Senaryo','Mail Konusu','Durum','Gönderim Zamanı','Etkileşim Zamanı','Temsilci'];
    const rows = this.leads.map(l => [
      l.company_name, l.company_domain, l.sector, l.employee_count ? `${l.employee_count} çalışan` : (l.shipment_potential || ""), l.address, l.city,
      l.contact_name, l.contact_surname, l.title, l.email, l.phone, l.email_verified,
      l.source_channel, l.sending_domain, l.scenario_code, l.ai_email_subject,
      l.status, l.sent_at, l.interaction_at, l.assigned_rep
    ]);
    return [headers, ...rows].map(r => r.map(v => Rules.csvCell(v || '')).join(',')).join('\n');
  },
  exportReport() {
    if (this.leads.length === 0) return this.toast('Rapor verisi yok', 'error');
    const csv = this.reportCsv();
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `lead-gen-rapor-${new Date().toISOString().slice(0,10)}.csv`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
    this.toast('Rapor CSV olarak indirildi');
  },

  resetAllData() {
    if (!confirm('ICP, tüm kampanyalar ve tüm leadler (Apollo\'dan çekilenler dahil) kalıcı olarak silinecek. Firma Geçmişi (gönderilen mailler ve yanıtlar) silinmez, korunur. Devam edilsin mi?\n\nİpucu: Önce Raporlar sayfasından CSV indirebilirsiniz.')) return;
    store.resetAll();
  },

  // ── Helpers ──
  statusLabel(s) {
    return { candidate:'Aday', email_ready:'Mail Hazır', sent:'Gönderildi', opened:'Görüntülendi', replied:'Yanıt Alındı', bounced:'Bounced' }[s] || esc(s);
  },
  scenarioLabel(code, lead) {
    if (code === 'custom') return lead && lead.pain_text ? lead.pain_text : 'Acı noktası';
    return activeProfile().scenarioLabels[code] || code || '-';
  },
  updateStep(num, state) {
    const step = document.querySelector(`.step[data-step="${num}"]`);
    if (step) { step.classList.remove('active','done'); step.classList.add(state); }
    const next = document.querySelector(`.step[data-step="${num + 1}"]`);
    if (next && state === 'done') { next.classList.remove('done'); next.classList.add('active'); }
  }
};

// ── Metin yardımcıları ──

// ── Lead uyum skoru ──
// ICP'ye göre 0-100. Verisi olmayan ölçüt (ör. örnek leadlerde çalışan sayısı) puanlamaya
// katılmaz, kalan ölçütler 100'e ölçeklenir. Her ölçüt için gerekçe döner.
const EXCLUDE_SYN = { gida: ['gida', 'food', 'beverage', 'restaurant'], ilac: ['ilac', 'pharma', 'drug', 'biotech'], saglik: ['saglik', 'health', 'hospital', 'medical'],
  'menkul kiymet': ['securities', 'capital markets', 'investment banking', 'brokerage'], 'aracı kurum': ['securities', 'brokerage'], 'araci kurum': ['securities', 'brokerage'] };
const ROLE_WORDS = ['mudur', 'mudurlugu', 'yoneticisi', 'yonetici', 'sorumlusu', 'direktoru', 'yardimcisi', 'uzmani'];
const STEM_SYN = { operasyon: ['operasyon', 'operation'], lojistik: ['lojistik', 'logistic'], tedarik: ['tedarik', 'supply'], satin: ['satin', 'purchas', 'procure'], depo: ['depo', 'warehouse'], genel: ['genel', 'general'] };

function scoreLead(lead, icp) {
  const prof = activeProfile();
  const W = prof.scoreWeights;
  const items = [];
  // frac: 0..1 oranında karşılanma; puan = frac × profilin ağırlığı. Ağırlığı 0 olan ölçüt atlanır.
  const add = (key, label, frac, ok, note) => {
    if (!W[key]) return;
    items.push({ label, points: Math.round(frac * W[key]), max: W[key], ok, note });
  };
  const sectorFold = fold(lead.sector);

  const sectorTerms = String(icp.sector || '').split(',').map(t => t.trim()).filter(Boolean);
  if (sectorTerms.length) {
    const hit = sectorTerms.find(t => (SECTOR_SYN[fold(t)] || [fold(t)]).some(w => sectorFold.includes(w)));
    add('sector', 'Sektör', hit ? 1 : 0, !!hit, hit ? `"${lead.sector}" ICP sektörü "${hit}" ile uyumlu` : `"${lead.sector || '-'}" ICP sektörleriyle (${sectorTerms.join(', ')}) eşleşmiyor`);
  }

  const min = icp.employee_min || 0, max = icp.employee_max || Infinity;
  if (lead.employee_count && (icp.employee_min || icp.employee_max)) {
    const n = lead.employee_count;
    const range = `${icp.employee_min || '-'}–${icp.employee_max || '-'}`;
    if (n >= min && n <= max) add('size', 'Çalışan sayısı', 1, true, `${n} çalışan, ICP aralığında (${range})`);
    else if (n >= min / 2 && n <= max * 2) add('size', 'Çalışan sayısı', 0.4, false, `${n} çalışan, ICP aralığının (${range}) biraz dışında`);
    else add('size', 'Çalışan sayısı', 0, false, `${n} çalışan, ICP aralığından (${range}) uzak`);
  }

  const targets = String(icp.target_titles || '').split(',').map(t => t.trim()).filter(Boolean);
  if (targets.length) {
    const t = fold(lead.title);
    const syn = prof.titleSyn || {};
    const exact = targets.find(x => t.includes(fold(x)) || (syn[fold(x)] || []).some(w => t.includes(w)));
    const stems = [...new Set(targets.flatMap(x => fold(x).split(/\s+/)).filter(w => w.length >= 4 && !ROLE_WORDS.includes(w)))];
    const stemHit = stems.some(st => (STEM_SYN[st] || [st]).some(w => t.includes(w)));
    const roleHit = /mudur|yonetici|direktor|manager|director|head|vp|chief|lead|cto|cio|cdo|ciso/.test(t);
    if (exact) add('title', 'Unvan', 1, true, `"${lead.title}" hedef unvanla uyumlu (${exact})`);
    else if (stemHit && roleHit) add('title', 'Unvan', 0.8, true, `"${lead.title}" hedef alanla ve karar verici seviyesiyle uyumlu`);
    else if (stemHit || roleHit) add('title', 'Unvan', 0.48, false, `"${lead.title || '-'}" kısmen uyumlu (${stemHit ? 'alan uyuyor, seviye belirsiz' : 'seviye uyuyor, alan farklı'})`);
    else add('title', 'Unvan', 0, false, `"${lead.title || '-'}" hedef unvanlarla uyumsuz`);
  }

  const loc = fold(icp.location), hay = fold(`${lead.city || ''} ${lead.address || ''}`);
  if (loc && hay.trim()) {
    const ok = hay.includes(loc);
    add('location', 'Lokasyon', ok ? 1 : 0, ok, ok ? `${lead.city || lead.address} ICP lokasyonuyla (${icp.location}) uyumlu` : `${lead.city || lead.address} ICP lokasyonu (${icp.location}) dışında`);
  }

  // Zamanlama / sinyal: Apollo sinyali (yeni görev, büyüme…) varsa şimdi yazmak için bir neden vardır.
  if (lead.signals) {
    // Skor yalnızca Apollo sinyaline bakar; kullanıcının kendi notu skoru etkilemez.
    const sigHook = lead.hook && lead.hook.type === 'custom' ? lead.hook_auto : lead.hook;
    const type = sigHook && sigHook.type;
    const frac = { new_role: 1, growth: 0.67, locations: 0.47, ecommerce: 0.33 }[type] || 0;
    const level = !type ? 'YOK' : (type === 'new_role' || type === 'growth') ? 'YÜKSEK' : 'ORTA';
    add('signal', 'Sinyal', frac, frac >= 0.67, type ? `${level} — ${HOOK_LABEL[type]}: ${sigHook.evidence}` : 'YOK — şimdi yazmayı gerektiren belirgin bir sinyal yok');
  }

  if (lead.email && lead.email_verified === 'valid') add('email', 'E-posta', 1, true, 'Doğrulanmış e-posta adresi');
  else if (lead.email && lead.email_verified === 'pending') add('email', 'E-posta', 0.4, false, 'E-posta adresi var ama doğrulanmadı');
  else add('email', 'E-posta', 0, false, lead.email ? 'E-posta geçersiz' : 'E-posta adresi yok');

  const totalMax = items.reduce((a, i) => a + i.max, 0) || 1;
  let score = Math.round(items.reduce((a, i) => a + i.points, 0) / totalMax * 100);

  const excl = String(icp.excluded_sectors || '').split(',').map(t => t.trim()).filter(Boolean)
    .find(t => (EXCLUDE_SYN[fold(t)] || [fold(t)]).some(w => sectorFold.includes(w)));
  if (excl) { score = Math.min(score, 20); items.push({ label: 'Dışlama', points: 0, max: 0, ok: false, note: `"${lead.sector}" dışlanan sektör "${excl}" kapsamında, skor 20 ile sınırlandı` }); }
  return { score, items, excluded: !!excl };
}

const HOOK_LABEL = { new_role: 'Yeni göreve başlama', growth: 'Çalışan artışı', locations: 'Çok lokasyonlu yapı', ecommerce: 'E-ticaret faaliyeti', custom: 'Sizin notunuz' };

function scoreBadge(score) {
  return score >= 75 ? 'badge-clean' : score >= 50 ? 'badge-sent' : 'badge-conflict';
}

// ── Yanıt sınıflandırma (kural tabanlı, Türkçe) ──
// Öncelik sırası önemlidir: "ilgilenmiyoruz" gibi olumsuzlar "ilgilen…" olumlularından önce yakalanır.



function pickWeighted(weights) {
  let r = Math.random() * weights.reduce((a, w) => a + w[1], 0);
  for (const [k, w] of weights) { if ((r -= w) < 0) return k; }
  return weights[0][0];
}

// Claude'un yazdığı cevap gövdesine hitap ve temsilci imzası eklenir (müşteriye otomatik gönderilmez).
function wrapReplyDraft(lead, paragraphs) {
  const formal = activeProfile().company.tone !== 'samimi';
  const fullName = [lead.contact_name, lead.contact_surname].filter(Boolean).join(' ');
  const hello = CL(formal ? `Sayın ${fullName || 'Yetkili'},` : `Merhaba ${lead.contact_name || ''},`.replace(' ,', ','));
  return `${hello}\n\n${paragraphs.join('\n\n')}\n\n${CL(formal ? 'Saygılarımla,' : 'İyi çalışmalar,')}\n${store.getSettings().sender_name || lead.assigned_rep || ''}`;
}

// Temsilci için cevap taslağı: müşteriye otomatik GÖNDERİLMEZ.
function replyDraft(lead, category) {
  const who = `Sayın ${[lead.contact_name, lead.contact_surname].filter(Boolean).join(' ')},`;
  const c = lead.company_name;
  const body = {
    interested: `İlginiz için teşekkür ederiz. ${c} için ${activeProfile().meeting} yapmak üzere şu zamanları önerebilirim: [gün/saat 1] veya [gün/saat 2]. Hangisi size uygun?`,
    info: `İlginiz için teşekkür ederiz. ${c} için hazırladığımız fiyat ve kapsam özetini ekte paylaşıyorum. Sorularınız için kısa bir görüşme ayarlayabiliriz.`,
    later: `Dönüşünüz için teşekkürler, anlıyorum. [Belirtilen dönem] civarında tekrar iletişime geçeceğim; o zamana kadar ihtiyaç olursa yanınızdayız.`,
    wrong_person: `Yönlendirmeniz için teşekkürler. İlgili arkadaşınızın adını ve e-posta adresini paylaşabilir misiniz? Ona doğrudan yazmak isteriz.`,
    not_interested: `Geri dönüşünüz için teşekkür ederiz. İleride ihtiyaç duyarsanız yanınızdayız, iyi çalışmalar dileriz.`,
    unsubscribe: `Talebiniz alınmıştır, bir daha iletişime geçilmeyecektir. Rahatsızlık için özür dileriz.`
  }[category];
  return body ? CL(`${who}\n\n${body}\n\nSaygılarımla,\n${store.getSettings().sender_name || lead.assigned_rep || ''}`) : '';
}

// Bölgeye göre temsilci; bilinmiyorsa en az yanıt yüklü temsilci.
// Temsilciyi ve ekranda gösterilecek tek satırlık gerekçeyi döner.

// Önce domain; domain eşleşmezse şirket adı (yazım farkları ve iştirakler dahil) kontrol edilir.
function leadConflicts(lead, customers, existingDomains = customers.map(c => normalizeDomain(c.domain)).filter(Boolean)) {
  const byDomain = Boolean(lead.company_domain) && existingDomains.includes(normalizeDomain(lead.company_domain));
  return byDomain || customers.some(c => companyNamesMatch(lead.company_name, c.company_name));
}

// "Koton" / "Koton Mağazacılık A.Ş." gibi yazım farklarını ve "Örnek Holding" / "Örnek Holding Teknoloji" gibi
// iştirakleri aynı firma sayar: normalize edilmiş adlar eşitse ya da biri diğerinin "kelime sınırlı" öneki ise (en az 5 karakter).
const COMPANY_STOPWORDS = new Set(['ltd', 'şti', 'sti', 'san', 'tic', 've', 'inc', 'llc', 'anonim', 'şirketi', 'limited', 'co', 'corp', 'as', 'aş', 'group', 'grup', 'holding']);
function normalizeCompanyName(name) {
  return String(name || '').toLocaleLowerCase('tr-TR').replace(/[.,'’"()&\-]/g, ' ').split(/\s+/)
    .filter(t => t.length > 1 && !COMPANY_STOPWORDS.has(t)).join(' ');
}
function companyNamesMatch(a, b) {
  const x = normalizeCompanyName(a), y = normalizeCompanyName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 5 && long.startsWith(short + ' ');
}

function normalizeDomain(v) {
  return String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[\/?#\s]/)[0];
}

// Tırnaklı alan, virgül ve noktalı virgül ayraçlarını destekleyen küçük CSV ayrıştırıcı.
function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some(c => c.trim() !== '')) rows.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some(c => c.trim() !== '')) rows.push(row);
  return rows;
}

// Dış kaynaklı her metin (Apollo, CSV, gelen mailler, Claude çıktısı) HTML'e yalnızca bu işlevlerle girer.
// esc: metin ve nitelik değeri için; tırnaklar da etkisizleştirilir, yoksa title="…" gibi bir niteliğin içinden
// çıkıp yeni nitelik (ör. onmouseover) eklenebilir.
function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// jsArg: onclick="app.f(${jsArg(x)})" gibi satır içi işleyicilere değer geçirmek için. Tarayıcı niteliği önce
// HTML olarak çözer, sonra JavaScript olarak çalıştırır; bu yüzden esc tek başına yetmez (&#39; yeniden ' olur).
// Değer önce JSON metnine çevrilir (JavaScript için güvenli), sonra HTML için etkisizleştirilir.
function jsArg(value) {
  return esc(JSON.stringify(String(value ?? '')));
}
// E-posta adresi: yalnızca harf, rakam ve . _ % + - karakterleri. Tırnak, parantez, boşluk içeren adresler
// teknik olarak geçerli olabilse de kabul edilmez (sunucudaki desenle aynı).
const EMAIL_OK = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

document.addEventListener('DOMContentLoaded', async () => { await store.sync(); app.init(); app.maybeStartTour(); });
window.addEventListener('pagehide', () => store.flush());
