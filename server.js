'use strict';

/* ============================================================
 * degrabackend — бэкенд премии «Деградач · 2026»
 * Ноль внешних зависимостей: только встроенные модули Node.
 * Контракт публичного API: docs/BACKEND_SPEC.md репозитория сайта.
 * ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { Store } = require('./lib/store');
const { validateLoginWidget } = require('./lib/telegram');
const { slugify, uniqueSlug, readBody, parseCookies, sendJson, makeRateLimiter, isIsoDate } = require('./lib/util');
const pg = require('./lib/pg');
const { startBot, stopBot, APPLY_CATEGORIES } = require('./lib/bot');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || crypto.randomBytes(12).toString('hex');
const INTERNAL_VOTE_TOKEN = process.env.INTERNAL_VOTE_TOKEN || null; // для бота (вариант A спеки)
const BOT_TOKEN = process.env.BOT_TOKEN || null;                     // для initData (вариант B спеки)
const CORS_ORIGINS = (process.env.CORS_ORIGINS ||
  'https://2026.degradach.ru,http://localhost:8000,http://localhost:3000,http://127.0.0.1:8000,http://127.0.0.1:8899')
  .split(',').map((s) => s.trim()).filter(Boolean);

/* Индивидуальные логины жюри: JURY_LOGINS="pepegovich:пароль1,vinylrus:пароль2".
 * Каждому — своя сессия и своё имя в журнале действий (кто одобрил заявку).
 * Если не задан — жюри входит единым ADMIN_PASSWORD как раньше (актор «admin»). */
const JURY_LOGINS = (process.env.JURY_LOGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean)
  .map((pair) => {
    const i = pair.indexOf(':');
    return i > 0 ? { name: pair.slice(0, i), password: pair.slice(i + 1) } : null;
  }).filter(Boolean);

const store = new Store();
const rate = makeRateLimiter();
const sessions = new Map(); // token -> { name, expires (ms) }

const STAGES = ['applications', 'moderation', 'voting', 'results'];
const SESSION_TTL = 12 * 3600 * 1000;

/* ---------- сессии админки ---------- */

function createSession(name) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { name: name || 'admin', expires: Date.now() + SESSION_TTL });
  return token;
}
function sessionOk(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.deg_admin;
  if (!token || !sessions.has(token)) return false;
  if (Date.now() > sessions.get(token).expires) { sessions.delete(token); return false; }
  return true;
}
/** Имя члена жюри для журнала действий (из сессии). */
function sessionName(req) {
  const token = parseCookies(req.headers.cookie).deg_admin;
  return (token && sessions.get(token) && sessions.get(token).name) || 'admin';
}
function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
}

/* ---------- CORS ---------- */

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Internal-Token');
    res.setHeader('Access-Control-Max-Age', '86400');
    return true;
  }
  return false;
}

/* ---------- Telegram Login Widget: имя бота ---------- */

/* Кэш ответа getMe: чтобы /api/state не ходил в Telegram на каждый запрос. */
let botUsernameCache = null; // { username, ts }

async function fetchBotUsername() {
  if (botUsernameCache && Date.now() - botUsernameCache.ts < 3600e3) {
    return botUsernameCache.username;
  }
  if (!BOT_TOKEN) return null;
  return new Promise((resolve) => {
    const req = require('https').request({
      hostname: 'api.telegram.org',
      path: '/bot' + BOT_TOKEN + '/getMe',
      method: 'GET',
      timeout: 4000
    }, (r) => {
      let raw = '';
      r.on('data', (c) => { raw += c; });
      r.on('end', () => {
        try {
          const body = JSON.parse(raw);
          if (body && body.ok && body.result && body.result.username) {
            botUsernameCache = { username: body.result.username, ts: Date.now() };
            resolve(body.result.username);
          } else resolve(null);
        } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

/* ---------- статика (админка) ---------- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2'
};

function serveStatic(req, res, baseDir, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(baseDir, rel));
  if (!file.startsWith(baseDir + path.sep) && file !== path.join(baseDir, 'index.html')) {
    return sendJson(res, 403, { error: 'forbidden' });
  }
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(data);
  });
}

/* ---------- обработчики публичного API ---------- */

async function apiState(req, res) {
  const stage = store.stage();
  const botUsername = await fetchBotUsername();
  sendJson(res, 200, {
    stage,
    votingOpensAt: store.db.dates.votingStart,
    votingClosesAt: store.db.dates.votingEnd,
    /* Полное расписание стадий: сайт рисует календарь и заглушку «Скоро что-то
     * будет…» по этим датам — жюри меняет расписание в панели, сайт следует. */
    dates: {
      applicationsEnd: store.db.dates.applicationsEnd,
      moderationEnd: store.db.dates.moderationEnd,
      votingStart: store.db.dates.votingStart,
      votingEnd: store.db.dates.votingEnd
    },
    telegramBot: BOT_TOKEN ? (botUsername || null) : null,
    resultsAvailable: !!store.db.results
  }, { 'Cache-Control': 'public, max-age=30' });
}

function apiCategories(req, res) {
  sendJson(res, 200, store.publicCategories(), { 'Cache-Control': 'public, max-age=60' });
}

function apiResults(req, res) {
  if (!store.db.results) return sendJson(res, 404, { error: 'results not published yet' });
  sendJson(res, 200, store.db.results, { 'Cache-Control': 'public, max-age=300' });
}

async function apiVote(req, res, body) {
  if (store.stage() !== 'voting') {
    return sendJson(res, 403, { error: 'voting is not active', stage: store.stage() });
  }
  if (!rate('vote:' + clientIp(req), 30, 60000)) {
    return sendJson(res, 429, { error: 'too many requests' });
  }

  let voterId = null;
  let actor = null;

  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ') && BOT_TOKEN) {
    // Основной путь: Telegram Login Widget со страницы сайта.
    // В теле приходят поля виджета (id, first_name, auth_date, hash, …).
    const user = validateLoginWidget(body && body.telegram, BOT_TOKEN);
    if (!user) return sendJson(res, 401, { error: 'invalid telegram login data' });
    voterId = user.id;
    actor = 'tg:' + voterId;
  } else if (req.headers['x-internal-token'] && INTERNAL_VOTE_TOKEN) {
    // Служебный путь (если жюри решит принимать голоса ботом):
    if (req.headers['x-internal-token'] !== INTERNAL_VOTE_TOKEN) {
      return sendJson(res, 401, { error: 'invalid internal token' });
    }
    if (!Number.isFinite(Number(body && body.voterId))) {
      return sendJson(res, 400, { error: 'voterId required for internal voting' });
    }
    voterId = Number(body.voterId);
    actor = 'bot:' + voterId;
  } else {
    return sendJson(res, 503, { error: 'voting auth is not configured (BOT_TOKEN / INTERNAL_VOTE_TOKEN)' });
  }

  // --- валидация бюллетеня ---
  const votesArr = body && body.votes;
  if (!Array.isArray(votesArr) || votesArr.length === 0) {
    return sendJson(res, 400, { error: 'ballot must be a non-empty votes array' });
  }
  const ballot = {};
  for (const v of votesArr) {
    if (!v || typeof v.categoryId !== 'string' || typeof v.nomineeId !== 'string') {
      return sendJson(res, 400, { error: 'each vote needs categoryId and nomineeId' });
    }
    if (ballot[v.categoryId]) return sendJson(res, 400, { error: 'duplicate category: ' + v.categoryId });
    const cat = store.category(v.categoryId);
    if (!cat) return sendJson(res, 400, { error: 'unknown category: ' + v.categoryId });
    if (!store.nominee(v.categoryId, v.nomineeId)) {
      return sendJson(res, 400, { error: `unknown nominee ${v.nomineeId} in ${v.categoryId}` });
    }
    ballot[v.categoryId] = v.nomineeId;
  }
  // обязательны все категории, где есть номинанты (спека, п. 4.3)
  for (const c of store.db.categories) {
    if (c.nominees.length > 0 && !ballot[c.id]) {
      return sendJson(res, 400, { error: 'missing category in ballot: ' + c.id });
    }
  }

  if (store.hasVoted(voterId)) {
    return sendJson(res, 409, { error: 'this voter has already voted' });
  }

  await store.addBallot(voterId, ballot);
  await store.audit(actor, 'vote_accepted', { received: Object.keys(ballot).length });
  sendJson(res, 201, { ok: true, received: Object.keys(ballot).length });
}

async function apiApplications(req, res, body) {
  if (store.stage() === 'results') return sendJson(res, 403, { error: 'applications are closed' });
  if (!rate('app:' + clientIp(req), 5, 60000)) return sendJson(res, 429, { error: 'too many requests' });

  const categoryId = body && body.categoryId;
  const name = (body && body.name || '').trim();
  const link = (body && body.link || '').trim() || null;
  const comment = (body && body.comment || '').trim() || null;

  if (!store.category(categoryId)) return sendJson(res, 400, { error: 'unknown category' });
  if (name.length < 2 || name.length > 80) return sendJson(res, 400, { error: 'name must be 2–80 chars' });
  if (link && !/^https?:\/\/.{3,500}$/.test(link)) return sendJson(res, 400, { error: 'link must be http(s) url' });
  if (comment && comment.length > 500) return sendJson(res, 400, { error: 'comment too long' });

  store.db.appCounter += 1;
  const app = {
    id: store.db.appCounter,
    categoryId, name, link, comment,
    status: 'pending',
    createdAt: new Date().toISOString()
  };
  store.db.applications.push(app);
  await store.save();
  await store.audit('public', 'application_submitted', { id: app.id, categoryId, name });
  sendJson(res, 201, { ok: true, id: app.id });
}

/* ---------- обработчики админ-API ---------- */

async function adminLogin(req, res, body) {
  if (!rate('login:' + clientIp(req), 5, 60000)) return sendJson(res, 429, { error: 'too many attempts' });

  /* индивидуальный логин жюри (JURY_LOGINS) или единый пароль (ADMIN_PASSWORD) */
  let name = null;
  if (body && typeof body.login === 'string' && typeof body.password === 'string') {
    const jury = JURY_LOGINS.find((j) => j.name === body.login.trim());
    if (jury && jury.password === body.password) name = jury.name;
  }
  if (!name) {
    if (!body || typeof body.password !== 'string' || body.password !== ADMIN_PASSWORD) {
      return sendJson(res, 401, { error: 'неверный логин или пароль' });
    }
    name = 'admin';
  }

  const token = createSession(name);
  await store.audit(name, 'login', { ip: clientIp(req), mode: name === 'admin' ? 'общий пароль' : 'жюри' });
  sendJson(res, 200, { ok: true, name }, {
    'Set-Cookie': `deg_admin=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}`
  });
}

function adminLogout(req, res) {
  const token = parseCookies(req.headers.cookie).deg_admin;
  if (token) sessions.delete(token);
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'deg_admin=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
}

async function adminOverview(req, res) {
  const t = store.tally();
  const totalVotes = Object.values(t.counts).reduce((s, m) => s + Object.values(m).reduce((x, y) => x + y, 0), 0);

  /* заявки: postgres (бот) или db.json (резерв) */
  let applications = 0;
  let applicationsPending = 0;
  let storage = 'json';
  if (pg.pool) {
    try {
      const all = await pg.listApplications();
      applications = all.length;
      applicationsPending = all.filter((a) => a.status === 'pending').length;
      storage = 'sql';
    } catch (e) { storage = 'sql-down'; }
  } else {
    applications = store.db.applications.length;
    applicationsPending = store.db.applications.filter((a) => a.status === 'pending').length;
  }

  sendJson(res, 200, {
    stage: store.stage(),
    autoStage: store.autoStage(),
    stageOverride: store.db.stageOverride,
    dates: store.db.dates,
    voteUrl: store.db.voteUrl,
    source: store.db.source,
    year: store.db.year,
    jury: sessionName(req),
    storage,
    counts: {
      categories: store.db.categories.length,
      nominees: store.db.categories.reduce((s, c) => s + c.nominees.length, 0),
      applications,
      applicationsPending,
      voters: t.voters,
      votes: totalVotes
    },
    resultsPublished: !!store.db.results,
    voteAuthConfigured: !!(BOT_TOKEN || INTERNAL_VOTE_TOKEN)
  });
}

async function adminUpdateState(req, res, body) {
  if (!body || typeof body !== 'object') return sendJson(res, 400, { error: 'bad body' });
  const changes = {};
  if ('stageOverride' in body) {
    if (body.stageOverride !== null && !STAGES.includes(body.stageOverride)) {
      return sendJson(res, 400, { error: 'stage must be one of ' + STAGES.join('|') + ' or null' });
    }
    store.db.stageOverride = body.stageOverride;
    changes.stageOverride = body.stageOverride;
  }
  if (body.dates && typeof body.dates === 'object') {
    for (const k of ['applicationsEnd', 'moderationEnd', 'votingStart', 'votingEnd']) {
      if (k in body.dates) {
        if (!isIsoDate(body.dates[k])) return sendJson(res, 400, { error: 'dates.' + k + ' must be ISO 8601' });
        store.db.dates[k] = body.dates[k];
        changes['dates.' + k] = body.dates[k];
      }
    }
  }
  if ('voteUrl' in body) {
    if (body.voteUrl !== null && !/^https?:\/\/.{3,300}$/.test(String(body.voteUrl))) {
      return sendJson(res, 400, { error: 'voteUrl must be http(s) or null' });
    }
    store.db.voteUrl = body.voteUrl || null;
    changes.voteUrl = store.db.voteUrl;
  }
  if ('source' in body) {
    if (!['demo', 'jury'].includes(body.source)) return sendJson(res, 400, { error: 'source: demo|jury' });
    store.db.source = body.source;
    changes.source = body.source;
  }
  await store.save();
  await store.audit(sessionName(req), 'state_changed', changes);
  sendJson(res, 200, { ok: true, stage: store.stage() });
}

async function adminApplications(req, res) {
  if (!pg.pool) {
    /* резерв: без DATABASE_URL работаем со старым db.json-списком */
    const status = new URL(req.url, 'http://x').searchParams.get('status');
    const list = store.db.applications
      .filter((a) => !status || a.status === status)
      .sort((a, b) => b.id - a.id);
    return sendJson(res, 200, { applications: list, storage: 'json' });
  }
  try {
    const status = new URL(req.url, 'http://x').searchParams.get('status');
    const list = await pg.listApplications(status || null);
    return sendJson(res, 200, { applications: list, storage: 'sql' });
  } catch (e) {
    return sendJson(res, 503, { error: 'хранилище заявок недоступно: ' + e.message });
  }
}

async function adminAppAction(req, res, id, action, body) {
  const actor = sessionName(req);

  if (pg.pool) {
    /* --- заявки бота: postgres --- */
    let app = null;
    try { app = await pg.getApplication(id); } catch (e) { return sendJson(res, 503, { error: 'хранилище заявок недоступно' }); }
    if (!app) return sendJson(res, 404, { error: 'application not found' });

    if (action === 'reject') {
      await pg.updateApplication(id, { status: 'rejected' });
      await store.audit(actor, 'application_rejected', { id, name: app.name });
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'delete') {
      try { await pg.pool.query(`DELETE FROM ${pg.tableName()} WHERE id = $1`, [id]); } catch (e) { return sendJson(res, 503, { error: 'хранилище заявок недоступно' }); }
      await store.audit(actor, 'application_deleted', { id, name: app.name });
      return sendJson(res, 200, { ok: true });
    }

    /* approve: заявка становится номинантом своей категории, примеры работ — с ней */
    const cat = store.category(app.categoryId);
    if (!cat) return sendJson(res, 400, { error: 'категория больше не существует: ' + app.categoryId });
    const nomId = uniqueSlug(slugify(app.name), store.allNomineeIds());
    cat.nominees.push({
      id: nomId,
      name: app.name,
      note: app.comment ? app.comment.slice(0, 100) : null,
      links: app.links && app.links.length ? app.links : null, /* примеры работ с заявки */
      position: cat.nominees.length + 1,
      fromApplication: app.id
    });
    await pg.updateApplication(id, { status: 'approved', nominee_slug: nomId });
    await store.save();
    await store.audit(actor, 'application_approved', { id, name: app.name, nomineeId: nomId, categoryId: cat.id });
    return sendJson(res, 200, { ok: true, nomineeId: nomId });
  }

  /* --- резервный путь db.json --- */
  const app = store.db.applications.find((a) => a.id === id);
  if (!app) return sendJson(res, 404, { error: 'application not found' });

  if (action === 'reject') {
    app.status = 'rejected';
    await store.save();
    await store.audit(actor, 'application_rejected', { id, name: app.name });
    return sendJson(res, 200, { ok: true });
  }

  if (action === 'delete') {
    store.db.applications = store.db.applications.filter((a) => a.id !== id);
    await store.save();
    await store.audit(actor, 'application_deleted', { id, name: app.name });
    return sendJson(res, 200, { ok: true });
  }

  // approve: заявка становится номинантом своей категории
  const cat = store.category(app.categoryId);
  if (!cat) return sendJson(res, 400, { error: 'category no longer exists: ' + app.categoryId });
  const nomId = uniqueSlug(slugify(app.name), store.allNomineeIds());
  cat.nominees.push({
    id: nomId,
    name: app.name,
    note: app.comment ? app.comment.slice(0, 100) : null,
    links: app.links && app.links.length ? app.links : null,
    position: cat.nominees.length + 1,
    fromApplication: app.id
  });
  app.status = 'approved';
  app.nomineeId = nomId;
  await store.save();
  await store.audit(actor, 'application_approved', { id, name: app.name, nomineeId: nomId, categoryId: cat.id });
  sendJson(res, 200, { ok: true, nomineeId: nomId });
}

async function adminCategoryCreate(req, res, body) {
  const title = (body && body.title || '').trim();
  if (title.length < 2 || title.length > 100) return sendJson(res, 400, { error: 'title must be 2–100 chars' });
  const id = uniqueSlug(slugify(body.id || title), store.db.categories.map((c) => c.id));
  if (!/^[a-z0-9-]+$/.test(id)) return sendJson(res, 400, { error: 'id must be [a-z0-9-]+' });
  store.db.categories.push({
    id, title,
    note: (body.note || '').trim() || null,
    position: store.db.categories.length + 1,
    nominees: []
  });
  await store.save();
  await store.audit(sessionName(req), 'category_created', { id, title });
  sendJson(res, 201, { ok: true, id });
}

async function adminCategoryUpdate(req, res, id, body) {
  const cat = store.category(id);
  if (!cat) return sendJson(res, 404, { error: 'category not found' });
  if (body.title !== undefined) {
    const t = String(body.title).trim();
    if (t.length < 2 || t.length > 100) return sendJson(res, 400, { error: 'title must be 2–100 chars' });
    cat.title = t;
  }
  if (body.note !== undefined) cat.note = String(body.note).trim() || null;
  await store.save();
  await store.audit(sessionName(req), 'category_updated', { id });
  sendJson(res, 200, { ok: true });
}

async function adminCategoryDelete(req, res, id) {
  const before = store.db.categories.length;
  store.db.categories = store.db.categories.filter((c) => c.id !== id);
  if (store.db.categories.length === before) return sendJson(res, 404, { error: 'category not found' });
  store.db.applications.forEach((a) => { if (a.categoryId === id && a.status === 'pending') a.status = 'rejected'; });
  await store.save();
  await store.audit(sessionName(req), 'category_deleted', { id });
  sendJson(res, 200, { ok: true });
}

async function adminNomineeCreate(req, res, catId, body) {
  const cat = store.category(catId);
  if (!cat) return sendJson(res, 404, { error: 'category not found' });
  const name = (body && body.name || '').trim();
  if (name.length < 2 || name.length > 120) return sendJson(res, 400, { error: 'name must be 2–120 chars' });
  const id = uniqueSlug(slugify(body.id || name), store.allNomineeIds());
  cat.nominees.push({
    id, name,
    note: (body.note || '').trim() || null,
    position: cat.nominees.length + 1
  });
  await store.save();
  await store.audit(sessionName(req), 'nominee_created', { categoryId: catId, id, name });
  sendJson(res, 201, { ok: true, id });
}

async function adminNomineeUpdate(req, res, catId, nomId, body) {
  const nom = store.nominee(catId, nomId);
  if (!nom) return sendJson(res, 404, { error: 'nominee not found' });
  if (body.name !== undefined) {
    const n = String(body.name).trim();
    if (n.length < 2 || n.length > 120) return sendJson(res, 400, { error: 'name must be 2–120 chars' });
    nom.name = n;
  }
  if (body.note !== undefined) nom.note = String(body.note).trim() || null;
  await store.save();
  await store.audit(sessionName(req), 'nominee_updated', { categoryId: catId, id: nomId });
  sendJson(res, 200, { ok: true });
}

async function adminNomineeDelete(req, res, catId, nomId) {
  const cat = store.category(catId);
  if (!cat) return sendJson(res, 404, { error: 'category not found' });
  const before = cat.nominees.length;
  cat.nominees = cat.nominees.filter((n) => n.id !== nomId);
  if (cat.nominees.length === before) return sendJson(res, 404, { error: 'nominee not found' });
  await store.save();
  await store.audit(sessionName(req), 'nominee_deleted', { categoryId: catId, id: nomId });
  sendJson(res, 200, { ok: true });
}

async function adminReorder(req, res, body) {
  if (!body || !Array.isArray(body.ids)) return sendJson(res, 400, { error: 'ids array required' });
  body.ids.forEach((id, i) => {
    const cat = store.category(id);
    if (cat) cat.position = i + 1;
  });
  await store.save();
  await store.audit(sessionName(req), 'categories_reordered', { ids: body.ids });
  sendJson(res, 200, { ok: true });
}

async function adminNomineeReorder(req, res, catId, body) {
  const cat = store.category(catId);
  if (!cat) return sendJson(res, 404, { error: 'category not found' });
  if (!body || !Array.isArray(body.ids)) return sendJson(res, 400, { error: 'ids array required' });
  body.ids.forEach((id, i) => {
    const n = cat.nominees.find((x) => x.id === id);
    if (n) n.position = i + 1;
  });
  await store.save();
  await store.audit(sessionName(req), 'nominees_reordered', { categoryId: catId, ids: body.ids });
  sendJson(res, 200, { ok: true });
}

function adminTallies(req, res) {
  const t = store.tally();
  const categories = [...store.db.categories].sort((a, b) => a.position - b.position).map((c) => ({
    id: c.id,
    title: c.title,
    nominees: c.nominees.map((n) => ({ id: n.id, name: n.name, votes: (t.counts[c.id] || {})[n.id] || 0 }))
  }));
  sendJson(res, 200, { voters: t.voters, categories });
}

async function adminFinalize(req, res, body) {
  const override = (body && typeof body.winners === 'object' && body.winners) || null;
  const computed = store.computeResults(override);
  const ties = computed.filter((c) => c.tie).map((c) => ({ id: c.id, title: c.title }));
  if (ties.length && !override) {
    return sendJson(res, 409, { error: 'ties detected', ties });
  }
  store.db.results = {
    year: store.db.year,
    publishedAt: new Date().toISOString(),
    categories: computed.map((c) => ({
      id: c.id, title: c.title,
      winner: c.winner, runnersUp: c.runnersUp
    }))
  };
  store.db.stageOverride = 'results';
  await store.save();
  await store.audit(sessionName(req), 'results_finalized', { categories: computed.length });
  sendJson(res, 200, { ok: true, tiesResolved: !!override });
}

function adminExport(req, res) {
  sendJson(res, 200, {
    exportedAt: new Date().toISOString(),
    ballots: store.exportBallots()
  }, { 'Content-Disposition': 'attachment; filename="degradach-votes.json"' });
}

/* ---------- роутер ---------- */

async function handleApi(req, res, pathname) {
  const method = req.method;
  let body = null;
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    try {
      const raw = await readBody(req);
      if (raw.length) body = JSON.parse(raw.toString('utf8'));
    } catch (e) {
      return sendJson(res, 400, { error: 'invalid JSON body' });
    }
  }

  const seg = pathname.split('/').filter(Boolean); // ['api', ...]

  // --- публичные ---
  if (method === 'GET' && pathname === '/health') {
    const pgState = await pg.ping();
    return sendJson(res, 200, { ok: true, storage: pgState.mode, storageOk: pgState.ok });
  }
  if (method === 'GET' && pathname === '/api/state') return apiState(req, res);
  if (method === 'GET' && pathname === '/api/categories') return apiCategories(req, res);
  if (method === 'GET' && pathname === '/api/results') return apiResults(req, res);
  if (method === 'POST' && pathname === '/api/vote') return apiVote(req, res, body);
  if (method === 'POST' && pathname === '/api/applications') return apiApplications(req, res, body);

  // --- админские ---
  const isAdmin = seg[0] === 'api' && seg[1] === 'admin';
  if (isAdmin) {
    if (method === 'POST' && pathname === '/api/admin/login') return adminLogin(req, res, body);
    if (!sessionOk(req)) return sendJson(res, 401, { error: 'unauthorized' });

    if (method === 'POST' && pathname === '/api/admin/logout') return adminLogout(req, res);
    if (method === 'GET' && pathname === '/api/admin/overview') return adminOverview(req, res);
    if (method === 'PUT' && pathname === '/api/admin/state') return adminUpdateState(req, res, body);
    if (method === 'GET' && pathname === '/api/admin/applications') return adminApplications(req, res);
    if (method === 'GET' && pathname === '/api/admin/tallies') return adminTallies(req, res);
    if (method === 'GET' && pathname === '/api/admin/audit') return sendJson(res, 200, { entries: store.readAudit(300) });
    if (method === 'GET' && pathname === '/api/admin/export') return adminExport(req, res);
    if (method === 'POST' && pathname === '/api/admin/finalize') return adminFinalize(req, res, body);
    if (method === 'PUT' && pathname === '/api/admin/order') return adminReorder(req, res, body);

    if (method === 'POST' && pathname === '/api/admin/categories') return adminCategoryCreate(req, res, body);

    // /api/admin/categories/:id[/nominees/:nid[/order]]
    if (seg[2] === 'categories' && seg.length >= 4) {
      const catId = decodeURIComponent(seg[3]);
      if (seg.length === 4) {
        if (method === 'PUT') return adminCategoryUpdate(req, res, catId, body);
        if (method === 'DELETE') return adminCategoryDelete(req, res, catId);
      } else if (seg[4] === 'nominees' && seg.length === 6) {
        const nomId = decodeURIComponent(seg[5]);
        if (method === 'PUT') return adminNomineeUpdate(req, res, catId, nomId, body);
        if (method === 'DELETE') return adminNomineeDelete(req, res, catId, nomId);
      } else if (seg[4] === 'nominees' && seg.length === 5 && method === 'POST') {
        return adminNomineeCreate(req, res, catId, body);
      } else if (seg[4] === 'order' && method === 'PUT' && seg.length === 5) {
        return adminNomineeReorder(req, res, catId, body);
      }
    }

    // /api/admin/applications/:id/approve|reject|delete
    if (seg[2] === 'applications' && seg.length === 5 && method === 'POST' && ['approve', 'reject'].includes(seg[4])) {
      return adminAppAction(req, res, Number(seg[3]), seg[4], body);
    }
    if (seg[2] === 'applications' && seg.length === 4 && method === 'DELETE') {
      return adminAppAction(req, res, Number(seg[3]), 'delete', body);
    }
    if (seg[2] === 'applications' && seg.length === 3 && method === 'POST') {
      // ручное добавление заявки жюри
      return apiApplicationsAsAdmin(req, res, body);
    }
  }

  sendJson(res, 404, { error: 'not found', path: pathname });
}

/* заявка от жюри — без публичных ограничений, сразу pending */
async function apiApplicationsAsAdmin(req, res, body) {
  const categoryId = body && body.categoryId;
  const name = (body && body.name || '').trim();
  if (!store.category(categoryId)) return sendJson(res, 400, { error: 'unknown category' });
  if (name.length < 2 || name.length > 80) return sendJson(res, 400, { error: 'name must be 2–80 chars' });
  store.db.appCounter += 1;
  const app = {
    id: store.db.appCounter, categoryId, name,
    link: (body.link || '').trim() || null,
    comment: (body.comment || '').trim() || null,
    status: 'pending', createdAt: new Date().toISOString()
  };
  store.db.applications.push(app);
  await store.save();
  await store.audit(sessionName(req), 'application_added', { id: app.id, name });
  sendJson(res, 201, { ok: true, id: app.id });
}

/* ---------- HTTP-сервер ---------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  try {
    if (pathname.startsWith('/api') || pathname === '/health') {
      if (req.method === 'OPTIONS') {
        applyCors(req, res);
        res.writeHead(204);
        return res.end();
      }
      applyCors(req, res);
      return await handleApi(req, res, pathname);
    }

    if (pathname === '/' || pathname === '/index.html') {
      return sendJson(res, 200, {
        ok: true,
        service: 'degrabackend',
        year: store.db.year,
        endpoints: ['/health', '/api/state', '/api/categories', '/api/results', '/admin']
      });
    }

    if (pathname === '/admin' || pathname.startsWith('/admin/')) {
      if (pathname === '/admin') {
        res.writeHead(301, { Location: '/admin/' });
        return res.end();
      }
      return serveStatic(req, res, path.join(__dirname, 'admin'), pathname.slice('/admin'.length) || '/');
    }

    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[error]', req.method, pathname, e.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
  }
});

server.on('error', (e) => {
  console.error('не удалось занять порт ' + PORT + ': ' + e.code);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`degrabackend слушает http://${HOST}:${PORT}`);
  console.log(`каталог данных: ${store.dir}`);
  if (pg.pool) console.log(`хранилище заявок: PostgreSQL, таблица ${pg.tableName()}`);
  else console.log('хранилище заявок: db.json (DATABASE_URL не задан)');
  if (!process.env.ADMIN_PASSWORD && !JURY_LOGINS.length) {
    console.log(`ВНИМАНИЕ: ADMIN_PASSWORD не задан, сгенерирован разовый пароль: ${ADMIN_PASSWORD}`);
  }
  if (!BOT_TOKEN && !INTERNAL_VOTE_TOKEN) {
    console.log('ВНИМАНИЕ: не заданы BOT_TOKEN / INTERNAL_VOTE_TOKEN — приём голосов отключён (503).');
  }

  /* бот приёма заявок: тот же BOT_TOKEN, что у Login Widget */
  startBot({
    store,
    audit: (actor, action, payload) => store.audit(actor, action, payload),
    stageNow: () => store.stage()
  });
});

/* аккуратное закрытие */
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('получен ' + sig + ', останавливаемся…');
    stopBot();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
