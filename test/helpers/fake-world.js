// Test sunucusuna `node -r` ile yüklenir: global.fetch'i sahte bir dış dünyayla değiştirir.
// Google OAuth, Gmail API, Claude API, Apollo, Lusha, Hunter ve HubSpot bellekte taklit edilir; tanınmayan
// her dış adres hata verir, böylece testler gerçek servise çıkamaz ve kredi harcayamaz.
// Test süreci durumu IPC ile okur/değiştirir (bkz. helpers/server.js → world()).
const GMAIL_SCOPES = 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly';
const b64u = (s) => Buffer.from(s, 'utf8').toString('base64url');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });

const state = {
  unexpected: [],
  dns: {},
  mx: {},
  gmail: { messages: [], revoked: [], failSend: null, failThreads: [], cutThreads: false, failSearch: null, seq: 0 },
  ai: { calls: [], next: [], research: { pauseFirst: false, results: [], text: '', companies: [] }, site: { results: [], text: '', profile: {} }, csvMapping: {}, agent: [], assistant: [], delay: 0, icpLearn: { summary: '', suggestions: [] }, thinking: {}, thinkingSeq: 0 },
  apollo: { people: [], matches: {}, calls: [], fail: null },
  lusha: { calls: [], responses: {}, fail: null },
  hunter: { calls: [], finder: {}, verifier: {}, domains: {}, companies: {}, fail: null },
  hubspot: { calls: [], companies: [], contacts: [], notes: [], deals: [], fail: null, seq: 100,
    pipelines: [{ id: 'default', label: 'Sales Pipeline', stages: [
      ['appointmentscheduled', 'Appointment Scheduled', '0.2'], ['qualifiedtobuy', 'Qualified To Buy', '0.4'], ['presentationscheduled', 'Presentation Scheduled', '0.6'],
      ['contractsent', 'Contract Sent', '0.9'], ['closedwon', 'Closed Won', '1.0'], ['closedlost', 'Closed Lost', '0.0']
    ].map(([id, label, probability], i) => ({ id, label, displayOrder: i, metadata: { isClosed: String(i > 3), probability } })) }] }
};

// ── Google OAuth ──
// Yetki kodu "eposta" ya da "eposta|noscope|norefresh" biçimindedir (test bunu /auth/callback'e kendisi verir).
function googleToken(params) {
  if (params.get('grant_type') === 'refresh_token') {
    const email = String(params.get('refresh_token')).replace(/^rt:/, '');
    if (state.gmail.revoked.includes(email)) return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
    return json({ access_token: `at:${email}`, expires_in: 3600 });
  }
  const [email, ...flags] = String(params.get('code')).split('|');
  if (flags.includes('badcode')) return json({ error: 'invalid_grant', error_description: 'Bad Request' }, 400);
  const payload = { aud: flags.includes('wrongaud') ? 'baska-uygulama' : process.env.GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600,
    email, email_verified: !flags.includes('unverified'), name: 'Test Kullanıcı' };
  return json({
    id_token: `h.${b64u(JSON.stringify(payload))}.s`, access_token: `at:${email}`, expires_in: 3600,
    scope: `openid email profile${flags.includes('noscope') ? '' : ` ${GMAIL_SCOPES}`}`,
    ...(flags.includes('norefresh') ? {} : { refresh_token: `rt:${email}` })
  });
}

// ── Gmail API ──
const decodeHeader = (v) => String(v).replace(/=\?UTF-8\?B\?([^?]+)\?=/gi, (_, b) => Buffer.from(b, 'base64').toString('utf8'));
// Gönderilen ham maili çözer: üst başlıklar, düz metin gövde, (varsa) biçimli gövde ve ekler.
// Çok parçalı (multipart/alternative, multipart/mixed) yapılar iç içe olabilir.
function parseEntity(raw) {
  const i = raw.indexOf('\r\n\r\n');
  const headers = raw.slice(0, i).split('\r\n').map((l) => { const k = l.indexOf(':'); return { name: l.slice(0, k), value: decodeHeader(l.slice(k + 1).trim()) }; });
  const body = raw.slice(i + 4);
  const type = (headers.find((h) => h.name.toLowerCase() === 'content-type') || {}).value || '';
  const boundary = (type.match(/boundary="([^"]+)"/) || [])[1];
  if (boundary) return { headers, type, parts: body.split(`--${boundary}`).slice(1, -1).map((part) => parseEntity(part.replace(/^\r\n/, '').replace(/\r\n$/, ''))) };
  return { headers, type, content: Buffer.from(body.replace(/\r\n/g, ''), 'base64') };
}
function parseMime(raw) {
  const top = parseEntity(Buffer.from(raw, 'base64url').toString('utf8'));
  const leaves = [];
  (function walk(e) { if (e.parts) e.parts.forEach(walk); else leaves.push(e); })(top);
  const disposition = (e) => (e.headers.find((h) => h.name.toLowerCase() === 'content-disposition') || {}).value || '';
  const text = leaves.find((e) => /^text\/plain/.test(e.type) && !disposition(e));
  const html = leaves.find((e) => /^text\/html/.test(e.type) && !disposition(e));
  const attachments = leaves.filter((e) => /^attachment/.test(disposition(e))).map((e) => ({
    filename: decodeURIComponent((disposition(e).match(/filename\*=UTF-8''([^;]+)/) || [])[1] || ''), mime: e.type.split(';')[0], size: e.content.length,
    sha: require('node:crypto').createHash('sha1').update(e.content).digest('hex')
  }));
  return { headers: top.headers, text: text ? text.content.toString('utf8') : '', sentHtml: html ? html.content.toString('utf8') : null, attachments };
}
const hdr = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value || '';
const apiMessage = (m, full) => ({
  id: m.id, threadId: m.threadId, labelIds: m.labelIds, internalDate: String(m.internalDate), snippet: m.text.slice(0, 80),
  payload: full
    ? (m.html ? { mimeType: 'multipart/alternative', headers: m.headers, parts: [{ mimeType: 'text/html', body: { data: b64u(m.html) } }] }
      : { mimeType: 'text/plain', headers: m.headers, body: { data: b64u(m.text) } })
    : { headers: m.headers }
});

function gmailApi(url, init) {
  const account = String((init.headers && init.headers.Authorization) || '').replace(/^Bearer at:/, '');
  if (!account || state.gmail.revoked.includes(account)) return json({ error: { message: 'Invalid Credentials' } }, 401);
  const path = url.pathname.replace('/gmail/v1/users/me', '');
  const mine = state.gmail.messages.filter((m) => m.account === account);
  if (path === '/messages/send' && init.method === 'POST') {
    // failSend: bir sonraki gönderim hata verir. `delivered` ise mail yine de gider, yalnızca yanıtı kaybolur.
    if (state.gmail.failSend && !state.gmail.failSend.delivered) { const f = state.gmail.failSend; state.gmail.failSend = null; return json({ error: { message: f.message || 'Backend Error' } }, f.status || 500); }
    const body = JSON.parse(init.body);
    const { headers, text, sentHtml, attachments } = parseMime(body.raw);
    const n = ++state.gmail.seq;
    const m = { account, id: `m${n}`, threadId: body.threadId || `t${n}`, labelIds: ['SENT'], internalDate: Date.now() + n,
      headers: [...headers, { name: 'Message-ID', value: `<m${n}@mail.test>` }], text, sentHtml, attachments, requestedThreadId: body.threadId || null };
    state.gmail.messages.push(m);
    if (state.gmail.failSend) { const f = state.gmail.failSend; state.gmail.failSend = null; return json({ error: { message: f.message || 'Backend Error' } }, f.status || 500); }
    return json({ id: m.id, threadId: m.threadId });
  }
  let match;
  if ((match = path.match(/^\/messages\/([^/]+)$/))) {
    const m = mine.find((x) => x.id === decodeURIComponent(match[1]));
    return m ? json(apiMessage(m, false)) : json({ error: { message: 'Not Found' } }, 404);
  }
  if ((match = path.match(/^\/threads\/([^/]+)$/))) {
    // failThreads: okunamayan konuşmalar ('*' hepsi).
    if (state.gmail.failThreads.some((x) => x === '*' || x === decodeURIComponent(match[1]))) return json({ error: { message: 'Backend Error' } }, 503);
    // cutThreads: yanıt 200 döner ama gövdesi yarıda kesilir.
    if (state.gmail.cutThreads) return new Response('{"id": "', { status: 200, headers: { 'Content-Type': 'application/json' } });
    const msgs = mine.filter((x) => x.threadId === decodeURIComponent(match[1])).sort((a, b) => a.internalDate - b.internalDate);
    return msgs.length ? json({ id: match[1], messages: msgs.map((m) => apiMessage(m, true)) }) : json({ error: { message: 'Not Found' } }, 404);
  }
  if (path === '/messages') {
    if (state.gmail.failSearch) return json({ error: { message: 'Backend Error' } }, state.gmail.failSearch);
    // Yalnızca uygulamanın yaptığı arama desteklenir: sorgudaki konulardan birini içeren, bizden olmayan mailler.
    // Gerçek Gmail gibi gevşek eşleşir (konunun içinde geçmesi yeter); tam eşleşmeyi uygulama kendisi denetler.
    const phrases = [...String(url.searchParams.get('q') || '').matchAll(/subject:"([^"]+)"/g)].map((x) => x[1].toLowerCase());
    const hits = mine.filter((m) => !m.labelIds.includes('SENT') && phrases.some((p) => String(hdr(m, 'Subject') || '').toLowerCase().includes(p)));
    return json({ messages: hits.map((m) => ({ id: m.id, threadId: m.threadId })) });
  }
  return json({ error: { message: `Sahte Gmail: desteklenmeyen yol ${path}` } }, 400);
}

// Gelen kutusuna (bir konuşmaya ya da konuşma dışına) mesaj düşürür.
function gmailIncoming({ account, threadId, from, subject = 'Re:', text = '', html = null, cc = null }) {
  const n = ++state.gmail.seq;
  const m = { account, id: `in${n}`, threadId: threadId || `tin${n}`, labelIds: ['INBOX'], internalDate: Date.now() + n,
    headers: [{ name: 'From', value: from }, { name: 'To', value: account }, ...(cc ? [{ name: 'Cc', value: cc }] : []), { name: 'Subject', value: subject }, { name: 'Message-ID', value: `<in${n}@musteri.test>` }], text, html };
  state.gmail.messages.push(m);
  return m.id;
}

// ── Claude API ──
// Kuyrukta (ai.next) yanıt varsa o kullanılır: { status, error } hata, { output } özel çıktı.
// ── Vertex AI: Claude (rawPredict) ve Gemini (generateContent) ──
// İkisi de aşağıdaki sahte Claude'un ürettiği çıktıyı kullanır; böylece sağlayıcı değişince aynı istemin aynı sonucu
// verdiği sınanır. Kimlik: Authorization: Bearer <GOOGLE_ACCESS_TOKEN>.
async function vertexAi(url, init) {
  const headers = new Headers(init.headers || {});
  const auth = headers.get('authorization') || '';
  const m = url.pathname.match(/^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/(anthropic|google)\/models\/([^/:]+):(\w+)$/);
  if (!m) { state.unexpected.push(String(url)); throw new Error(`Testte beklenmeyen Vertex yolu: ${url.pathname}`); }
  const [, project, location, publisher, model, method] = m;
  const meta = { project, location, auth, host: url.hostname };
  if (auth !== 'Bearer sahte-google-token') return json({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }, 401);
  const body = JSON.parse(init.body);
  if (publisher === 'anthropic') {
    if (method !== 'rawPredict') throw new Error(`Beklenmeyen Vertex Claude yöntemi: ${method}`);
    return anthropic({ body: JSON.stringify({ ...body, model: decodeURIComponent(model) }) }, { via: 'vertex_claude', ...meta, anthropic_version: body.anthropic_version, sent_model_in_body: 'model' in body });
  }
  if (method !== 'generateContent') throw new Error(`Beklenmeyen Gemini yöntemi: ${method}`);
  const res = await anthropic({ body: JSON.stringify({ model: decodeURIComponent(model), system: body.systemInstruction.parts.map((x) => x.text).join(''),
    messages: [{ role: 'user', content: body.contents.map((c) => c.parts.map((x) => x.text).join('')).join('\n') }] }) },
  { via: 'gemini', ...meta, generationConfig: body.generationConfig });
  const out = await res.json();
  if (!res.ok) return json({ error: { code: res.status, message: out.error.message, status: 'ERROR' } }, res.status);
  const finishReason = { end_turn: 'STOP', max_tokens: 'MAX_TOKENS', refusal: 'SAFETY' }[out.stop_reason] || 'STOP';
  return json({ candidates: [{ content: { role: 'model', parts: finishReason === 'STOP' ? [{ text: out.content.map((b) => b.text).join('') }] : [] }, finishReason }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: out.model });
}

// Düşünme blokları. Gerçek API (Claude Opus 5.5 ve sonrası) bir düşünme bloğunu üretildiği andaki konuşmaya bağlar:
// sistem istemi, araç listesi ve bloktan önceki bütün mesajlar. Öncesi değişmiş bir blok geri gönderilirse istek
// 400 ile reddedilir (gerçek denemede asistanın aynı sohbetteki ikinci sorusu böyle reddedildi: önceki sorunun araç
// sonucu kısaltılmıştı). Sahte model bloğu yalnızca senaryo adımı `thinking: true` taşıyorsa üretir.
const prefixOf = (body, upTo) => require('node:crypto').createHash('sha1')
  .update(JSON.stringify([body.system, [...(body.tools || [])].sort((a, b) => String(a.name).localeCompare(String(b.name))), body.messages.slice(0, upTo)])).digest('hex');
function thinkingBlock(body) {
  const signature = `sig-${++state.ai.thinkingSeq}`;
  state.ai.thinking[signature] = prefixOf(body, body.messages.length);
  return { type: 'thinking', thinking: '', signature };
}
function checkThinking(body) {
  for (let i = 0; i < (body.messages || []).length; i++) {
    const m = body.messages[i];
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (let k = 0; k < m.content.length; k++) {
      if (m.content[k].type !== 'thinking' || state.ai.thinking[m.content[k].signature] === prefixOf(body, i)) continue;
      return json({ type: 'error', error: { type: 'invalid_request_error',
        message: `messages.${i}.content.${k}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block".` } }, 400);
    }
  }
  return null;
}

function anthropic(init, via = { via: 'anthropic' }) {
  try { return anthropicReply(init, via); }
  catch (e) { if (e.response) return e.response; throw e; }
}
function anthropicReply(init, via) {
  const body = JSON.parse(init.body);
  const user = body.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  const isReply = String(body.system).includes('sınıflandırıyor');
  const searching = (body.tools || []).some((t) => /^web_search_/.test(t.type));
  const agentic = (body.tools || []).some((t) => t.name === 'research_companies');
  const assisting = (body.tools || []).some((t) => t.name === 'propose_deal');
  const sys = String(body.system);
  const kind = agentic ? 'agent' : assisting ? 'assistant' : searching ? (sys.includes('web sitesini inceleyen') ? 'site' : 'research') : sys.includes('web sitesi incelemesindeki') ? 'site_extract'
    : sys.includes('pazar araştırması metnindeki') ? 'research_extract'
    : String(body.system).includes('sütunlarını eşleştiriyorsun') ? 'csv' : sys.includes('yanıt sonuçlarını inceleyen') ? 'icp_learn'
    : sys.includes('telefon konuşma notu hazırlıyorsun') ? 'call_brief' : isReply ? 'reply' : 'email';
  state.ai.calls.push({ kind, model: body.model, system: String(body.system), user, tools: body.tools || null, turns: body.messages.length,
    betas: init.headers ? new Headers(init.headers).get('anthropic-beta') : null, fallbacks: body.fallbacks === undefined ? null : body.fallbacks, output_config: body.output_config || null,
    tool_choice: body.tool_choice || null, max_tokens: body.max_tokens || null, ...via });
  const unbound = checkThinking(body);
  if (unbound) return unbound;
  const reply = (content, extra = {}) => json({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_details: null,
    content, usage: { input_tokens: 1, output_tokens: 1 }, ...extra });
  if (kind === 'agent') return reply(...agentTurn(body));
  if (kind === 'assistant') return reply(...assistantTurn(body));
  if (kind === 'research') {
    // state.ai.research: { pauseFirst, results: [{ url, title }], text }. İlk turda "pause_turn" ile yarım kalabilir.
    const r = state.ai.research;
    const search = [
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'sahte arama' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: r.results.map((x) => ({ type: 'web_search_result', url: x.url, title: x.title || '', encrypted_content: 'x' })) }
    ];
    if (r.pauseFirst && body.messages.length === 1) {
      return reply(search, { stop_reason: 'pause_turn', usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 1 } } });
    }
    return reply([...(r.pauseFirst ? [] : search), { type: 'text', text: r.text }], { usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: r.pauseFirst ? 1 : 2 } } });
  }
  if (kind === 'site') {
    const r = state.ai.site;
    return reply([{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'sahte arama' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: r.results.map((x) => ({ type: 'web_search_result', url: x.url, title: x.title || '', encrypted_content: 'x' })) },
      { type: 'text', text: r.text }], { usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 2 } } });
  }
  if (kind === 'site_extract') return reply([{ type: 'text', text: JSON.stringify(state.ai.site.profile) }]);
  if (kind === 'research_extract') return reply([{ type: 'text', text: JSON.stringify({ companies: state.ai.research.companies }) }]);
  if (kind === 'csv') return reply([{ type: 'text', text: JSON.stringify(state.ai.csvMapping) }]);
  const next = state.ai.next.shift();
  if (next && next.status) return json({ type: 'error', error: { type: next.type || 'api_error', message: next.error || 'hata' } }, next.status);
  let out = next && next.output;
  if (!out && kind === 'icp_learn') out = state.ai.icpLearn;
  if (!out && kind === 'call_brief') out = { opening: 'Sahte açılış cümlesi.', questions: ['Birinci soru?', 'İkinci soru?'], objection: 'Zamanımız yok.', response: 'Kısa tutacağım.' };
  if (!out && isReply) {
    out = /görüş|toplantı|demo/i.test(user) ? { category: 'interested', reason: 'Görüşme istiyor.', draft_paragraphs: ['Teşekkürler, [gün/saat] uygun mu?'] }
      : /fiyat|teklif/i.test(user) ? { category: 'info', reason: 'Fiyat bilgisi istiyor.', draft_paragraphs: ['[fiyat bilgisi] ekte.'] }
      : /ofis dışı/i.test(user) ? { category: 'ooo', reason: 'Otomatik yanıt.', draft_paragraphs: [] }
      : /ocak ayında/i.test(user) ? { category: 'later', reason: 'Ocakta dönülmesini istiyor.', draft_paragraphs: ['Ocakta yazacağım.'], follow_up_on: `${new Date().getFullYear() + 1}-01-04` }
      : /yönlendiriyorum/i.test(user) ? { category: 'wrong_person', reason: 'Başka birine yönlendiriyor.', draft_paragraphs: ['Teşekkürler.'], referral: { name: 'Deniz Arı', title: 'Satın Alma Müdürü', email: 'Deniz.Ari@firma1.example' } }
      : { category: 'unknown', reason: 'Belirsiz.', draft_paragraphs: [] };
  }
  if (isReply) out = { follow_up_on: '', referral: { name: '', title: '', email: '' }, ...out };
  // Kancada yer tutucu varsa (yönlendiren kişinin adı gizlenmiş) gerçek model gibi onu metinde korur.
  if (!out && user.includes('[[YONLENDIREN]]')) {
    out = { subject: 'Kısa bir not', paragraphs: ['[[YONLENDIREN]] bu konuda sizinle görüşmemi önerdi.', 'Uygun musunuz?'], followups: [{ paragraphs: ['[[YONLENDIREN]] ile yazışmamızın devamı olarak yazıyorum.'] }, { paragraphs: ['Son not.'] }] };
  }
  if (!out) out = { subject: 'Sahte konu', paragraphs: ['Birinci paragraf.', 'Kısa bir görüşme için uygun musunuz?'], followups: [{ paragraphs: ['Takip bir.'] }, { paragraphs: ['Takip iki.'] }] };
  return json({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model, stop_reason: (next && next.stop_reason) || 'end_turn', stop_details: null,
    content: [{ type: 'text', text: JSON.stringify(out) }], usage: { input_tokens: 1, output_tokens: 1 } });
}

// Kampanya ajanı: state.ai.agent sırasındaki adımlar oynatılır ({ text, tools: [{ name, input }] } ya da
// { status, error } ya da { stop_reason }). Sıra boşsa basit bir ajan gibi davranır: önce araştırır, sonra bulduğu
// firmalarda kişi arar, sonunda kişisi bulunanları seçip bitirir. Araç sonuçlarını konuşmadan okur.
function agentTurn(body) {
  const calls = [], results = {};
  for (const m of body.messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type === 'tool_use') calls.push(b);
      if (b.type === 'tool_result') { try { results[b.tool_use_id] = JSON.parse(b.content); } catch { results[b.tool_use_id] = { error: String(b.content) }; } }
    }
  }
  const use = (tools, text) => [[...(text ? [{ type: 'text', text }] : []),
    ...tools.map((t, i) => ({ type: 'tool_use', id: `toolu_${calls.length + i + 1}`, name: t.name, input: t.input }))], { stop_reason: 'tool_use' }];
  const next = state.ai.agent.shift();
  if (next && next.status) throw Object.assign(new Error('agent'), { response: json({ type: 'error', error: { type: 'api_error', message: next.error || 'hata' } }, next.status) });
  if (next && next.stop_reason) return [[{ type: 'text', text: next.text || '' }], { stop_reason: next.stop_reason }];
  if (next) return next.tools ? use(next.tools, next.text) : [[{ type: 'text', text: next.text || '' }], {}];
  const of = (name) => calls.filter((c) => c.name === name).map((c) => results[c.id] || {});
  const found = of('research_companies').flatMap((r) => r.companies || []);
  if (!calls.some((c) => c.name === 'research_companies')) return use([{ name: 'research_companies', input: { focus: '', count: 5 } }], 'Önce hedefe uyan firmaları araştırıyorum.');
  if (!calls.some((c) => c.name === 'find_contacts')) return use([{ name: 'find_contacts', input: { companies: found.map((c) => c.ref), titles: '' } }], 'Bulunan firmalarda karar vericiyi arıyorum.');
  const withContact = of('find_contacts').flatMap((r) => r.contacts || []).filter((c) => c.found).map((c) => c.ref);
  return use([{ name: 'finish', input: { summary: `${withContact.length} firma hazır.`, picks: withContact.map((ref) => ({ ref, reason: 'Hedefe uygun, kişi bulundu.' })) } }]);
}

// Asistan: state.ai.assistant sırasındaki adımlar oynatılır (ajanla aynı biçim: { text, tools: [{ name, input }] },
// { status, error }, { stop_reason, text }). `tool_choice: none` gelen turda gerçek model gibi yalnızca metin döner.
// Adım `thinking: true` taşıyorsa yanıt bir düşünme bloğuyla başlar (bkz. thinkingBlock).
// Sıra boşsa basit bir asistan gibi davranır: soruya göre bir okuma aracı çağırır, sonra kısa bir metinle yanıtlar;
// "fırsat aç" denirse önce yanıtları okur, sonra fırsatı olmayan ilk olumlu yanıt için öneri hazırlar.
function assistantTurn(body) {
  const calls = [], results = {};
  let question = '', sinceQuestion = [];
  for (const m of body.messages) {
    if (typeof m.content === 'string') { if (m.role === 'user') { question = m.content; sinceQuestion = []; } continue; }
    for (const b of m.content) {
      if (b.type === 'text' && m.role === 'user') { question = b.text; sinceQuestion = []; }
      if (b.type === 'tool_use') { calls.push(b); sinceQuestion.push(b); }
      if (b.type === 'tool_result') { try { results[b.tool_use_id] = JSON.parse(b.content); } catch { results[b.tool_use_id] = { error: String(b.content) }; } }
    }
  }
  const forced = body.tool_choice && body.tool_choice.type === 'none';
  const next = state.ai.assistant.shift();
  const lead = next && next.thinking ? [thinkingBlock(body)] : [];
  const text = (t, extra = {}) => [[...lead, { type: 'text', text: t }], extra];
  const use = (tools, note) => [[...lead, ...(note ? [{ type: 'text', text: note }] : []),
    ...tools.map((t, i) => ({ type: 'tool_use', id: `toolu_${calls.length + i + 1}`, name: t.name, input: t.input || {} }))], { stop_reason: 'tool_use' }];
  if (next && next.status) throw Object.assign(new Error('assistant'), { response: json({ type: 'error', error: { type: next.type || 'api_error', message: next.error || 'hata' } }, next.status) });
  if (next && next.stop_reason) return text(next.text || '', { stop_reason: next.stop_reason });
  if (next) return next.tools && !forced ? use(next.tools, next.text) : text(next.text || 'Araçsız son yanıt.');
  if (forced) return text('Araçsız son yanıt.');
  const q = question.toLocaleLowerCase('tr-TR');
  const done = (name) => sinceQuestion.filter((c) => c.name === name).map((c) => results[c.id] || {});
  if (/fırsat (aç|öner)|(open|propose) (a |crm )?deals?/.test(q)) {
    if (!done('list_replies').length) return use([{ name: 'list_replies', input: { category: 'positive' } }]);
    if (!done('propose_deal').length) {
      const row = (done('list_replies')[0].rows || []).find((r) => !r.has_deal);
      if (row) return use([{ name: 'propose_deal', input: { person: row.person, reason: 'Olumlu yanıt verdi; fırsat henüz açılmamış.' } }]);
      return text('Sahte model: fırsatı olmayan olumlu yanıt yok.');
    }
    const out = done('propose_deal')[0];
    return text(out.error ? `Sahte model: öneri hazırlanamadı. ${out.error}` : `Sahte model: [[${out.person}]] için fırsat önerisi hazırladım; onay sizde.`);
  }
  if (sinceQuestion.length) return text(`Sahte model yanıtı (gerçek Claude değil). Okunan araç: ${sinceQuestion.map((c) => c.name).join(', ')}.`);
  const tool = /yanıt|repl/.test(q) ? 'list_replies' : /ara(ma|y)|call/.test(q) ? 'call_list' : /hedef|çeyrek|goal|quarter/.test(q) ? 'weekly_digest'
    : /crm|fırsat|deal/.test(q) ? 'crm_deals' : /takip|follow/.test(q) ? 'scheduled_followups' : /kutu|limit|mailbox|bounce/.test(q) ? 'sending_status'
    : /lead|firma|compan/.test(q) ? 'find_leads' : 'campaign_overview';
  return use([{ name: tool, input: {} }]);
}

// ── Apollo ──
function apolloApi(url, init) {
  const body = init.body ? JSON.parse(init.body) : {};
  const path = url.pathname.replace('/api/v1', '');
  state.apollo.calls.push({ path, body });
  if (state.apollo.fail) return json({ error: state.apollo.fail.error || 'Apollo hata' }, state.apollo.fail.status || 500);
  if (path === '/mixed_people/api_search') {
    const per = body.per_page || 10, start = ((body.page || 1) - 1) * per;
    return json({ people: state.apollo.people.slice(start, start + per) });
  }
  // Kimlikle (arama sonrası) ya da e-posta / LinkedIn / "Ad Soyad" ile (Apollo dışı leadler) eşleşir.
  if (path === '/people/bulk_match') {
    return json({ matches: body.details.map((d) => state.apollo.matches[d.id || d.email || d.linkedin_url || `${d.first_name} ${d.last_name}`] || null) });
  }
  return json({ error: `Sahte Apollo: desteklenmeyen yol ${path}` }, 400);
}

// ── Lusha ──
function lushaApi(url, init) {
  const body = JSON.parse(init.body);
  const path = url.pathname.replace('/v3', '');
  state.lusha.calls.push({ path, body });
  if (state.lusha.fail) return json({ message: 'hata' }, state.lusha.fail.status || 500);
  return json(state.lusha.responses[path] || { results: [], billing: { creditsCharged: 0 } });
}

// ── Hunter ──
function hunterApi(url) {
  const path = url.pathname.replace('/v2', '');
  const q = Object.fromEntries(url.searchParams);
  state.hunter.calls.push({ path, query: q });
  if (state.hunter.fail) return json({ errors: [{ details: 'hata' }] }, state.hunter.fail.status || 500);
  // Alan adı yerine şirket adıyla arama: Hunter bulduğu alan adını ve kuruluş adını da döndürür.
  if (path === '/domain-search' && !q.domain) return json({ data: state.hunter.companies[q.company] || { emails: [] } });
  if (path === '/domain-search') {
    const d = state.hunter.domains[q.domain] || { emails: [] };
    // Gerçek Hunter gibi: en fazla `limit` kişi döner; bölüm süzgeci verilirse yalnızca o bölümdekiler.
    const emails = (d.emails || []).filter((e) => !q.department || e.department === q.department).slice(0, Number(q.limit) || 10);
    return json({ data: { ...d, emails } });
  }
  if (path === '/email-finder') return json({ data: state.hunter.finder[`${q.first_name} ${q.last_name}@${q.domain}`] || { email: null } });
  if (path === '/email-verifier') return json({ data: state.hunter.verifier[q.email] || { status: 'unknown' } });
  return json({ errors: [{ details: `Sahte Hunter: ${path}` }] }, 400);
}

// ── HubSpot ──
function hubspotApi(url, init) {
  const hs = state.hubspot;
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(init.body) : null;
  const path = url.pathname;
  hs.calls.push({ method, path, body });
  if (hs.fail) return json({ message: 'hata' }, hs.fail.status || 500);
  const create = (list) => { const o = { id: String(++hs.seq), properties: body.properties, associations: body.associations || [] }; list.push(o); return json(o, 201); };
  let match;
  if (path === '/crm/v3/objects/deals/search') {
    const key = (d) => String((d.properties || {}).hs_lastmodifieddate || '');
    const hits = [...hs.deals].sort((a, b) => key(b).localeCompare(key(a)));
    const start = Number(body.after) || 0, limit = body.limit || 10;
    const next = start + limit < hits.length ? { paging: { next: { after: String(start + limit) } } } : {};
    return json({ total: hits.length, results: hits.slice(start, start + limit), ...next });
  }
  if (path === '/crm/v3/pipelines/deals' && method === 'GET') return json({ results: hs.pipelines });
  // Tek filtreli arama (domain ya da lifecyclestage) ve "after" ile sayfalama.
  if (path === '/crm/v3/objects/companies/search') {
    const f = body.filterGroups[0].filters[0];
    // searchLag: gerçek HubSpot gibi, yeni açılan kayıt aramada hemen görünmez.
    const hits = hs.searchLag ? [] : hs.companies.filter((c) => c.properties[f.propertyName] === f.value);
    const start = Number(body.after) || 0, limit = body.limit || 10;
    const next = start + limit < hits.length ? { paging: { next: { after: String(start + limit) } } } : {};
    return json({ results: hits.slice(start, start + limit), ...next });
  }
  if (path === '/crm/v3/objects/companies' && method === 'POST') return create(hs.companies);
  if (path === '/crm/v3/objects/contacts' && method === 'POST') return create(hs.contacts);
  if (path === '/crm/v3/objects/notes' && method === 'POST') return create(hs.notes);
  if (path === '/crm/v3/objects/deals' && method === 'POST') {
    // Gerçek HubSpot, hatta olmayan aşamayı bu iletiyle reddeder.
    const pipe = hs.pipelines.find((p) => p.id === body.properties.pipeline) || hs.pipelines[0];
    const ids = pipe.stages.map((x) => String(x.id));
    if (!ids.includes(String(body.properties.dealstage))) return json({ message: `Property values were not valid: [{"isValid":false,"message":"${body.properties.dealstage} is not a valid pipeline stage ID. Valid options are: pipelineId=${pipe.id} : [${ids.join(', ')}]"}]` }, 400);
    return create(hs.deals);
  }
  if ((match = path.match(/^\/crm\/v3\/objects\/contacts\/([^/]+)$/))) {
    const key = decodeURIComponent(match[1]);
    const c = hs.contacts.find((x) => (url.searchParams.get('idProperty') === 'email' ? x.properties.email === key : x.id === key));
    if (!c) return json({ message: 'not found' }, 404);
    if (method === 'PATCH') Object.assign(c.properties, body.properties);
    return json(c);
  }
  if (/^\/crm\/v3\/objects\/contacts\/[^/]+\/associations\//.test(path) && method === 'PUT') return json({});
  return json({ message: `Sahte HubSpot: ${method} ${path}` }, 400);
}

// ── DNS (SPF / DKIM / DMARC kontrolü) ──
// state.dns: { 'alan.adi': ['v=spf1 …'], '_dmarc.alan.adi': [...] }. Kayıt yoksa gerçek DNS gibi hata verir.
require('node:dns').promises.resolveTxt = async (name) => {
  if (!state.dns[name]) throw Object.assign(new Error(`queryTxt ENODATA ${name}`), { code: 'ENODATA' });
  return state.dns[name].map((t) => [t]);
};

// state.mx: { 'alan.adi': true } → e-posta alıyor; listede olmayan alan adı kayıt yok hatası verir; 'timeout' zaman aşımı.
require('node:dns').promises.resolveMx = async (name) => {
  if (state.mx[name] === 'timeout') throw Object.assign(new Error('queryMx ETIMEOUT'), { code: 'ETIMEOUT' });
  if (!state.mx[name]) throw Object.assign(new Error(`queryMx ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
  return [{ exchange: `mx.${name}`, priority: 10 }];
};

const realFetch = global.fetch;
global.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (['127.0.0.1', 'localhost'].includes(url.hostname)) return realFetch(input, init);
  if (url.hostname === 'oauth2.googleapis.com') return googleToken(new URLSearchParams(String(init.body)));
  if (url.hostname === 'gmail.googleapis.com') return gmailApi(url, init);
  if (url.hostname === 'api.anthropic.com') {
    if (state.ai.delay) await new Promise((r) => setTimeout(r, state.ai.delay));
    return anthropic(init);
  }
  if (url.hostname === 'aiplatform.googleapis.com' || url.hostname.endsWith('-aiplatform.googleapis.com')) return vertexAi(url, init);
  if (url.hostname === 'api.apollo.io') return apolloApi(url, init);
  if (url.hostname === 'api.lusha.com') return lushaApi(url, init);
  if (url.hostname === 'api.hunter.io') return hunterApi(url);
  if (url.hostname === 'api.hubapi.com') return hubspotApi(url, init);
  state.unexpected.push(String(url));
  throw new Error(`Testte beklenmeyen dış istek: ${url}`);
};

// ── Test süreciyle haberleşme ──
const at = (path) => path.split('.').reduce((o, k) => o[k], state);
const ops = {
  get: (path) => (path ? at(path) : state),
  set: (path, value) => { const keys = path.split('.'); const last = keys.pop(); keys.reduce((o, k) => o[k], state)[last] = value; return true; },
  push: (path, value) => { at(path).push(value); return true; },
  gmailIncoming
};
process.on('message', (msg) => {
  if (!msg || !msg.op) return;
  try { process.send({ id: msg.id, result: ops[msg.op](...(msg.args || [])) ?? null }); }
  catch (e) { process.send({ id: msg.id, error: e.message }); }
});
