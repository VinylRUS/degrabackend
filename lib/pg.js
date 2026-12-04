'use strict';

/* PostgreSQL-хранилище заявок.
 *
 * Заявки от сообщества — единственная часть данных с непредсказуемой
 * нагрузкой (придёт бот), поэтому они живут в отдельной базе Bothost
 * (переменная DATABASE_URL), а не в db.json.
 *
 * Таблица с префиксом года: 2026_applications — на случай премии в
 * следующем году (2027_* и т.д. не пересекаются).
 *
 * Если DATABASE_URL не задан или база недоступна — сервер продолжает
 * работать (голосование и панель не зависят от заявок), а заявки
 * временно складываются в db.json как раньше. Это резерв, не основной путь.
 */

const { Pool } = require('pg');

const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30000,
  statement_timeout: 5000
}) : null;

/** Таблица этого года: 2026_applications. */
function tableName() {
  const year = Number(process.env.PRIZE_YEAR) || new Date().getFullYear();
  /* имя начинается с цифры — SQL-идентификатор обязан быть в двойных кавычках */
  return '"' + year + '_applications"';
}

/** Человекочитаемое имя таблицы (без SQL-кавычек) — для логов и панели. */
function tableLabel() {
  const year = Number(process.env.PRIZE_YEAR) || new Date().getFullYear();
  return year + '_applications';
}

let migrated = false;

/** Создать таблицу, если её нет (idempotent, один раз на процесс). */
async function ensureSchema() {
  if (!pool) return;
  if (migrated) return;
  const t = tableName();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${t} (
      id            SERIAL PRIMARY KEY,
      telegram_id   BIGINT      NOT NULL UNIQUE,
      telegram_name TEXT        NOT NULL,
      telegram_username TEXT,
      category_id   TEXT        NOT NULL,
      nominee_name  TEXT        NOT NULL,
      links         TEXT        NOT NULL DEFAULT '[]',
      comment       TEXT,
      status        TEXT        NOT NULL DEFAULT 'pending',
      nominee_slug  TEXT,
      queue_acked   BOOLEAN     NOT NULL DEFAULT TRUE,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  /* имя индекса тоже начинается с цифры — квочим весь идентификатор */
  /* имя индекса тоже начинается с цифры — весь идентификатор в двойных кавычках,
   * поэтому собираем его отдельной квоченной строкой, а не дописываем суффикс к ${t} */
  const idx = tableLabel() + '_status_idx';
  await pool.query(`CREATE INDEX IF NOT EXISTS "${idx}" ON ${t} (status)`);
  migrated = true;
}

/** Доступна ли база (для /health и подсказок в панели). */
async function ping() {
  if (!pool) return { ok: false, mode: 'json' };
  try {
    await pool.query('SELECT 1');
    return { ok: true, mode: 'sql' };
  } catch (e) {
    return { ok: false, mode: 'sql', error: e.message };
  }
}

/* ---------- операции с заявками ---------- */

/** Все заявки (для панели), опционально по статусу. */
async function listApplications(status) {
  await ensureSchema();
  const q = `SELECT id, telegram_id, telegram_name, telegram_username,
                    category_id, nominee_name, links, comment, status,
                    nominee_slug, queue_acked, created_at
             FROM ${tableName()}` + (status ? ' WHERE status = $1' : '') + ' ORDER BY id DESC LIMIT 1000';
  const r = status ? await pool.query(q, [status]) : await pool.query(q);
  return r.rows.map(rowToApp);
}

function rowToApp(r) {
  let links = [];
  try { links = JSON.parse(r.links || '[]'); } catch { /* битый json — пусто */ }
  return {
    id: r.id,
    from: {
      telegramId: String(r.telegram_id),
      name: r.telegram_name,
      username: r.telegram_username || null
    },
    categoryId: r.category_id,
    name: r.nominee_name,
    links,
    comment: r.comment || null,
    status: r.status,
    nomineeId: r.nominee_slug || null,
    queueAcked: r.queue_acked !== false,
    createdAt: r.created_at.toISOString()
  };
}

/** Количество неразобранных заявок (для «очереди» в боте и панели). */
async function pendingCount() {
  await ensureSchema();
  const r = await pool.query(`SELECT count(*)::int AS n FROM ${tableName()} WHERE status = 'pending'`);
  return r.rows[0].n;
}

/** Позиция заявки в очереди неразобранных (1 = самая старая). */
async function queuePosition(id) {
  await ensureSchema();
  const r = await pool.query(
    `SELECT count(*)::int + 1 AS pos FROM ${tableName()} WHERE status = 'pending' AND id < $1`,
    [id]
  );
  return r.rows[0].pos;
}

/** Уже есть заявка от этого telegram_id? */
async function hasApplication(telegramId) {
  await ensureSchema();
  const r = await pool.query(`SELECT 1 FROM ${tableName()} WHERE telegram_id = $1 LIMIT 1`, [Number(telegramId)]);
  return r.rowCount > 0;
}

/** Ссылка на уже поданную заявку (для ответа бота «вы уже в очереди»). */
async function getOwnApplication(telegramId) {
  await ensureSchema();
  const r = await pool.query(`SELECT id, status, category_id, nominee_name FROM ${tableName()} WHERE telegram_id = $1 LIMIT 1`, [Number(telegramId)]);
  return r.rows[0] ? r.rows[0] : null;
}

/**
 * Создать заявку. Кидает ошибку с полем code, чтобы бот/маршрутизатор
 * могли понять причину:
 *   409 duplicate — от этого аккаунта заявка уже есть
 *   429 rate     — сработал антиспам-лимит
 *   503 db       — база недоступна
 */
async function createApplication(app) {
  await ensureSchema();
  const r = await pool.query(
    `INSERT INTO ${tableName()}
       (telegram_id, telegram_name, telegram_username, category_id, nominee_name, links, comment)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      Number(app.telegramId),
      app.telegramName,
      app.telegramUsername || null,
      app.categoryId,
      app.nomineeName,
      JSON.stringify(app.links || []),
      app.comment || null
    ]
  );
  return r.rows[0].id;
}

/** Сменить статус (approve/reject) и/или записать slug номинанта. */
async function updateApplication(id, fields) {
  await ensureSchema();
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    vals.push(v);
    sets.push(k + ' = $' + vals.length);
  }
  if (!sets.length) return;
  vals.push(id);
  await pool.query(`UPDATE ${tableName()} SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
}

/** Одна заявка по id (панель: approve/reject). */
async function getApplication(id) {
  await ensureSchema();
  const r = await pool.query(`SELECT * FROM ${tableName()} WHERE id = $1 LIMIT 1`, [Number(id)]);
  return r.rows[0] ? rowToApp(r.rows[0]) : null;
}

module.exports = {
  pool,
  tableName,
  tableLabel,
  ensureSchema,
  ping,
  listApplications,
  pendingCount,
  queuePosition,
  hasApplication,
  getOwnApplication,
  createApplication,
  updateApplication,
  getApplication
};
