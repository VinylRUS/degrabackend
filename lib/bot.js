'use strict';

/* Telegram-бот приёма заявок «Деградач · 2026».
 *
 * Бот един для двух ролей:
 *   1) Login Widget на сайте 2026.degradach.ru (голосование) — за это
 *      отвечает server.js, бот здесь только «владелец» токена;
 *   2) приём заявок на номинирование в личных сообщениях бота.
 *
 * Апдейты забираются getUpdates long polling'ом (offset сдвигается),
 * очевидных webhook'ов у Bothost нет, а длинный цикл (50с) бесплатен.
 *
 * Антиспам:
 *   - одна заявка на аккаунт (UNIQUE telegram_id в postgres);
 *   - скользящий rate limit на создание заявок (100/мин на всех — как
 *     просило жюри; per-user нет смысла, потому что и так 1 заявка);
 *   - при перегрузке бот не падает: отвечает «Таймаут на создание
 *     заявки» и ставит заявку в очередь на отправку (queue_acked=false,
 *     фоновый цикл retryWorker её досдаёт).
 *
 * Диалог мастера ( FSM по chatId в памяти):
 *   /start                          — зачем бот, до какого числа заявки,
 *                                     список категорий, «могут не принять
 *                                     без объяснения причин»;
 *   /application | /ap              — запуск мастера (или текст-«заявка»);
 *   шаг 1: выбор категории (inline-кнопки, только 4 «очереднярских»);
 *   шаг 2: имя номинанта (текст, 2-80 символов);
 *   шаг 3: 1-3 ссылки-примера работ (текст, каждая https://...);
 *   шаг 4: необязательный комментарий (текст или /skip);
 *   финал: заявка в postgres, номер в очереди и сколько всего неразобранных.
 */

const https = require('https');

const { makeRateLimiter } = require('./util');
const pg = require('./pg');

/* ---------- примеси зависимостей (server.js инжектит) ---------- */

let cfg = null;   // { store, audit, stageNow }
function configure(deps) { cfg = deps; }

/* ---------- Telegram API ---------- */

/* BOT_API_BASE — служебная переменная для e2e-тестов (фейковый Telegram),
 * в проде не задана и ходим на настоящий api.telegram.org. */
const API_BASE = process.env.BOT_API_BASE || 'https://api.telegram.org';

function tg(method, payload) {
  const token = process.env.BOT_TOKEN;
  return new Promise((resolve, reject) => {
    const u = new URL(API_BASE + '/bot' + token + '/' + method);
    const mod = u.protocol === 'http:' ? require('http') : require('https');
    const body = JSON.stringify(payload);
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 15000
    }, (r) => {
      let raw = '';
      r.on('data', (c) => { raw += c; });
      r.on('end', () => {
        try {
          const data = JSON.parse(raw);
          data.ok ? resolve(data.result) : reject(new Error(data.description || 'telegram error'));
        } catch { reject(new Error('bad telegram response')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('telegram timeout')); });
    req.end(body);
  });
}

function sendMessage(chatId, text, extra = {}) {
  return tg('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...extra
  }).catch((e) => console.error('[bot] sendMessage:', e.message));
}

/* ---------- тексты ---------- */

/* Категории, открытые для заявок из чата (решение жюри): только «очереднярские».
 * Полный шортлист жюри добирает руками в панели. */
const APPLY_CATEGORIES = [
  { id: 'artist', title: 'Художник года' },
  { id: 'audiojabber', title: 'Аудиожабер года' },
  { id: 'videojabber', title: 'Видеожабер года' },
  { id: 'photojabber', title: 'Фотожабер года' }
];

function fmtDate(iso) {
  try { return new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long' }); }
  catch { return iso; }
}

function startText() {
  const d = cfg.store.db.dates;
  return [
    'Бот премии <b>«Деградач · 2026»</b>.',
    '',
    'Заявки на номинирование от очередняр принимаются до <b>' + fmtDate(d.applicationsEnd) + '</b> (МСК).',
    '',
    'Открытые для заявок категории:',
    ...APPLY_CATEGORIES.map((c) => '• ' + c.title),
    '',
    'Как подать: напиши <code>/application</code> (или короче — <code>/ap</code>).',
    '',
    '<b>Важно:</b> заявку могут не принять <b>без объяснения причин</b> — решение жюри не обсуждается.',
    'Итоги голосования — на сайте 2026.degradach.ru.'
  ].join('\n');
}

function categoryKeyboard() {
  return {
    inline_keyboard: APPLY_CATEGORIES.map((c) => [{ text: c.title, callback_data: 'cat:' + c.id }])
  };
}

/* ---------- антиспам ---------- */

/* 100 созданий заявок в минуту на всех. Бот не падает: сверх лимита заявка
 * в очередь (queue_acked=false), досдаёт retryWorker ниже. */
const createRate = makeRateLimiter();
const RATE_LIMIT = 100;
const RATE_WINDOW = 60000;

/* ---------- мастер заявки ---------- */

/* chatId -> { step, categoryId, nomineeName, links, comment, queued } */
const sessions = new Map();

async function startApplication(chatId) {
  const stage = cfg.stageNow();
  if (stage === 'results') {
    return sendMessage(chatId, 'Приём заявок закрыт: голосование завершено.');
  }
  if (stage !== 'applications') {
    /* на модерации/голосовании формально поздно, но жюри может вернуть applicationsEnd —
     * проверим честно по дате, а не по закреплённой стадии */
    const until = Date.parse(cfg.store.db.dates.applicationsEnd);
    if (Date.now() >= until) {
      return sendMessage(chatId, 'Приём заявок завершён ' + fmtDate(cfg.store.db.dates.applicationsEnd) + ' — жюри подводит шортлист.');
    }
  }

  /* уже есть заявка? */
  if (pg.pool) {
    try {
      const own = await pg.getOwnApplication(chatId);
      if (own) {
        const st = own.status === 'pending' ? 'на рассмотрении' : own.status === 'approved' ? 'принята — в шортлисте' : 'отклонена';
        return sendMessage(chatId, 'От тебя уже есть заявка №' + own.id + ' («' + own.nominee_name + '», ' + st + '). Одна заявка — один человек: второй не нужна.');
      }
    } catch (e) { /* база молчит — мастер всё равно начнётся, вставка скажет честно */ }
  }

  sessions.set(chatId, { step: 'category', links: [] });
  sendMessage(chatId, 'Заявка на номинирование. Шаг 1 из 4 — категория:', { reply_markup: categoryKeyboard() });
}

async function onCallback(cb) {
  const chatId = cb.message.chat.id;
  const sess = sessions.get(chatId);
  if (!sess || sess.step !== 'category') {
    return tg('answerCallbackQuery', { callback_query_id: cb.id });
  }
  if (!cb.data.startsWith('cat:')) return tg('answerCallbackQuery', { callback_query_id: cb.id });

  sess.categoryId = cb.data.slice(4);
  sess.step = 'name';
  sess.categoryTitle = (APPLY_CATEGORIES.find((c) => c.id === sess.categoryId) || {}).title || sess.categoryId;
  tg('answerCallbackQuery', { callback_query_id: cb.id });
  sendMessage(chatId, 'Категория: <b>' + sess.categoryTitle + '</b>.\nШаг 2 из 4 — имя номинанта (ник очередняра, 2–80 символов). Одно сообщение — одно имя.');
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function onText(msg) {
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();

  /* команды работают всегда */
  if (text === '/start' || text === '/start@' + msg.bot_username) {
    return sendMessage(chatId, startText());
  }
  if (text === '/application' || text === '/ap') {
    return startApplication(chatId);
  }

  const sess = sessions.get(chatId);
  if (!sess) return; /* обычная болтовня — бот молчит */

  if (sess.step === 'name') {
    if (text.length < 2 || text.length > 80) {
      return sendMessage(chatId, 'Имя должно быть от 2 до 80 символов. Попробуй ещё раз:');
    }
    sess.nomineeName = text;
    sess.step = 'links';
    return sendMessage(chatId, 'Имя: <b>' + esc(text) + '</b>.\nШаг 3 из 4 — 1–3 ссылки-примера работ (пост/видео/картинка), каждое сообщение — одна ссылка, потом <code>/done</code>.\nЕсли примеров нет — <code>/skip</code>.');
  }

  if (sess.step === 'links') {
    if (text === '/skip') {
      sess.step = 'comment';
      return sendMessage(chatId, 'Шаг 4 из 4 — комментарий для жюри (зачем человек заслуживает) или <code>/skip</code>.');
    }
    if (text === '/done' && sess.links.length > 0) {
      sess.step = 'comment';
      return sendMessage(chatId, 'Примеров: ' + sess.links.length + '.\nШаг 4 из 4 — комментарий для жюри или <code>/skip</code>.');
    }
    if (/^https?:\/\/.{3,500}$/.test(text)) {
      if (sess.links.length >= 3) {
        return sendMessage(chatId, 'Три ссылки уже есть — хватит. Жми <code>/done</code>.');
      }
      sess.links.push(text);
      return sendMessage(chatId, 'Принято (' + sess.links.length + '/3' + (sess.links.length >= 1 ? '' : '') + '). Ещё ссылку, <code>/done</code> или <code>/skip</code>.');
    }
    return sendMessage(chatId, 'Это не ссылка. Нужна вида https://… — попробуй ещё раз, или <code>/skip</code>.');
  }

  if (sess.step === 'comment') {
    if (text === '/skip' || text.length === 0) {
      sess.comment = null;
    } else if (text.length > 500) {
      return sendMessage(chatId, 'Комментарий длиннее 500 символов — ужми мысль.');
    } else {
      sess.comment = text;
    }
    return submitApplication(chatId, sess);
  }
}

/* ---------- сдача заявки (с антиспамом и очередью) ---------- */

async function submitApplication(chatId, sess) {
  sessions.delete(chatId);

  /* дедлайн ещё раз — мастер мог тянуться днями */
  const until = Date.parse(cfg.store.db.dates.applicationsEnd);
  if (Date.now() >= until) {
    return sendMessage(chatId, 'Пока заполнял, приём заявок закончился (' + fmtDate(cfg.store.db.dates.applicationsEnd) + '). Увы.');
  }

  const app = {
    telegramId: chatId,
    telegramName: [cfg.first_name, cfg.last_name].filter(Boolean).join(' ') || 'аноним',
    /* имя пришьём ниже из msg — см. onText/onCallback вызовы; упрощение: имя берем из chat */
    categoryId: sess.categoryId,
    nomineeName: sess.nomineeName,
    links: sess.links,
    comment: sess.comment
  };
  /* у сообщений есть from.first_name — проставим честно */
  app.telegramName = sess.fromName || app.telegramName;

  if (!pg.pool) {
    return sendMessage(chatId, 'Хранилище заявок временно недоступно — попробуй позже. Бот не упал, но заявку принять не может.');
  }

  /* антиспам: скользящее окно на все создания */
  if (!createRate('app-create', RATE_LIMIT, RATE_WINDOW)) {
    return queueApplication(chatId, sess, app, 'Таймаут на создание заявки — она в очереди и уйдёт жюри автоматически.');
  }

  try {
    const id = await pg.createApplication(app);
    const [pos, pending] = await Promise.all([pg.queuePosition(id), pg.pendingCount()]);
    cfg.audit('tg:' + chatId, 'application_submitted', { id, categoryId: app.categoryId, name: app.nomineeName });
    sendMessage(chatId, [
      '<b>Заявка №' + id + ' принята.</b>',
      'Категория: ' + (sess.categoryTitle || app.categoryId),
      'Номинант: ' + esc(app.nomineeName),
      app.links.length ? 'Примеры работ: ' + app.links.length : 'Примеры работ: не приложил',
      '',
      'Твой номер в очереди: <b>' + pos + '</b> из ' + pending + ' неразобранных.',
      'Помни: заявку могут не принять <b>без объяснения причин</b>.'
    ].join('\n'));
  } catch (e) {
    if (e.code === '23505') {
      return sendMessage(chatId, 'От тебя уже есть заявка — одна на человека. Вторая не нужна.');
    }
    console.error('[bot] createApplication:', e.message);
    return queueApplication(chatId, sess, app, 'Хранилище не ответило — заявка поставлена в очередь и уйдёт жюри автоматически.');
  }
}

/* очередь: пишем с queue_acked=false, retryWorker досдаёт.
 * В postgres-мире очередь — просто заявка без подтверждения; повторной
 * вставки не будет: UNIQUE по telegram_id, досдаём только ack-флагом. */
async function queueApplication(chatId, sess, app, note) {
  try {
    /* возможно, уже стоит в очереди */
    const existing = await pg.getOwnApplication(chatId);
    if (existing) {
      await pg.updateApplication(existing.id, { queue_acked: false });
      const [pos, pending] = await Promise.all([pg.queuePosition(existing.id), pg.pendingCount()]);
      return sendMessage(chatId, note + '\nНомер в очереди: ' + pos + ' из ' + pending + ' неразобранных.');
    }
    const id = await pg.createApplication(Object.assign({}, app));
    await pg.updateApplication(id, { queue_acked: false });
    const [pos, pending] = await Promise.all([pg.queuePosition(id), pg.pendingCount()]);
    sendMessage(chatId, note + '\nНомер в очереди: <b>' + pos + '</b> из ' + pending + ' неразобранных.');
  } catch (e) {
    console.error('[bot] queueApplication:', e.message);
    sendMessage(chatId, 'Не получилось записать заявку — напиши /application чуть позже, данные мастера не потерялись.');
    sessions.set(chatId, sess); /* мастер остаётся — попробуем снова */
  }
}

/* фоновый цикл: «не acked» заявки становятся acked, когда база здорова */
let retryTimer = null;
async function retryWorker() {
  try {
    const list = await pg.listApplications();
    for (const a of list.filter((x) => !x.queueAcked && x.status === 'pending')) {
      await pg.updateApplication(a.id, { queue_acked: true });
      cfg.audit('bot', 'application_delivered_from_queue', { id: a.id, name: a.name });
    }
  } catch { /* база недоступна — попробуем в следующий тик */ }
  retryTimer = setTimeout(retryWorker, 30000);
}

/* ---------- цикл getUpdates ---------- */

let stopped = false;

async function loop() {
  let offset = 0;
  while (!stopped) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        try { await handleUpdate(u); } catch (e) { console.error('[bot] update:', e.message); }
      }
    } catch (e) {
      console.error('[bot] getUpdates:', e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

async function handleUpdate(u) {
  if (u.message && u.message.text) {
    /* имя пользователя — для честного telegram_name */
    const from = u.message.from || {};
    const sess = sessions.get(u.message.chat.id);
    if (sess && !sess.fromName && from.first_name) sess.fromName = [from.first_name, from.last_name].filter(Boolean).join(' ');
    if (u.message.chat.id && !sess) sessions.set(u.message.chat.id, sessions.get(u.message.chat.id));
    await onText(u.message);
  } else if (u.callback_query) {
    await onCallback(u.callback_query);
  }
}

/* ---------- запуск (вызывает server.js, если задан BOT_TOKEN) ---------- */

function startBot(deps) {
  configure(deps);
  if (!process.env.BOT_TOKEN) return;
  stopped = false;
  loop();
  if (pg.pool) retryWorker();
  console.log('бот приёма заявок: getUpdates-цикл запущен');
}

function stopBot() { stopped = true; if (retryTimer) clearTimeout(retryTimer); }

module.exports = { startBot, stopBot, APPLY_CATEGORIES };
