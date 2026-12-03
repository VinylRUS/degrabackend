'use strict';

/* Валидация Telegram WebApp initData (вариант B из docs/BACKEND_SPEC.md, п. 5).
 *
 * secret_key    = HMAC_SHA256(key="WebAppData", msg=BOT_TOKEN)
 * expected_hash = HMAC_SHA256(key=secret_key, msg=data_check_string)
 *
 * data_check_string — все поля initData, кроме hash, отсортированные по ключу,
 * склеенные через \n.
 */

const crypto = require('crypto');

const MAX_AGE_SEC = 24 * 3600; // initData старше суток не принимаем

/**
 * Проверить подпись initData. Возвращает объект пользователя Telegram
 * { id, first_name, last_name?, username? } или null, если подпись невалидна.
 */
function validateInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  let params;
  try {
    params = new URLSearchParams(String(initData));
  } catch {
    return null;
  }
  const hash = params.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
  params.delete('hash');

  const pairs = [...params.entries()]
    .filter(([k]) => k !== 'signature')
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secret).update(pairs).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = Number(params.get('auth_date') || 0);
  if (authDate && Date.now() / 1000 - authDate > MAX_AGE_SEC) return null;

  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { /* ignore */ }
  if (!user || !Number.isFinite(user.id)) return null;
  return user;
}

module.exports = { validateInitData };
