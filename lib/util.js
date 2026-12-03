'use strict';

/* Утилиты: транслит-слаги, JSON-тело, куки, rate limit, ответы. */

const RU = {
  а:'a', б:'b', в:'v', г:'g', д:'d', е:'e', ё:'e', ж:'zh', з:'z', и:'i', й:'y',
  к:'k', л:'l', м:'m', н:'n', о:'o', п:'p', р:'r', с:'s', т:'t', у:'u', ф:'f',
  х:'h', ц:'ts', ч:'ch', ш:'sh', щ:'sch', ъ:'', ы:'y', ь:'', э:'e', ю:'yu', я:'ya'
};

/** slug из русского/латинского текста: «Стример года» -> streamer-goda */
function slugify(text) {
  const s = String(text || '').toLowerCase().split('').map(ch => (RU[ch] !== undefined ? RU[ch] : ch)).join('');
  const slug = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return slug || 'n';
}

/** slug, не конфликтующий с existing (Set/Array) */
function uniqueSlug(base, existing) {
  const set = existing instanceof Set ? existing : new Set(existing);
  if (!set.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const cand = `${base}-${i}`;
    if (!set.has(cand)) return cand;
  }
  return `${base}-${Date.now()}`;
}

/** Прочитать тело запроса (ограничение limit байт). */
function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Разобрать Cookie-заголовок. */
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Отправить JSON. */
function sendJson(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, headers));
  res.end(body);
}

/** Скользящий rate limit: не более limit событий за windowMs на ключ. */
function makeRateLimiter() {
  const buckets = new Map(); // key -> number[]
  return function allow(key, limit, windowMs) {
    const now = Date.now();
    let arr = buckets.get(key);
    if (!arr) { arr = []; buckets.set(key, arr); }
    while (arr.length && now - arr[0] > windowMs) arr.shift();
    if (arr.length >= limit) return false;
    arr.push(now);
    return true;
  };
}

/** Валидация ISO-даты со временем. */
function isIsoDate(v) {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v);
}

module.exports = { slugify, uniqueSlug, readBody, parseCookies, sendJson, makeRateLimiter, isIsoDate };
