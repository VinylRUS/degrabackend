#!/usr/bin/env node
/* Смоук-тест degrabackend: полный цикл премии.
 * Запускать при уже поднятом сервере:
 *   ADMIN_PASSWORD=test123 BOT_TOKEN=7000000001:TEST_TOKEN_abcdef node server.js
 *   BASE=http://localhost:3000 ADMIN_PASSWORD=test123 BOT_TOKEN='7000000001:TEST_TOKEN_abcdef' node scripts/smoke.js
 */
'use strict';

const crypto = require('crypto');
const BASE = process.env.BASE || 'http://localhost:3000';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'test123';
const BOT_TOKEN = process.env.BOT_TOKEN || '7000000001:TEST_TOKEN_abcdef';

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}

async function req(method, path, { body, headers } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch { /* пусто */ }
  return { status: res.status, data, cookies: res.headers.get('set-cookie') || '' };
}

/** Правильный initData, как его подписывает Telegram */
function makeInitData(user, botToken) {
  const params = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: 'AAF' + Math.random().toString(36).slice(2, 12),
    user: JSON.stringify(user)
  };
  const dcs = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.hash = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  return new URLSearchParams(params).toString();
}

(async () => {
  console.log('1. здоровье и состояния');
  {
    const r = await req('GET', '/health');
    check('health 200', r.status === 200 && r.data.ok === true);
  }

  console.log('2. заявки (публичные)');
  let appId;
  {
    const bad = await req('POST', '/api/applications', { body: { categoryId: 'нет-такой', name: 'X' } });
    check('заявка с неизвестной категорией -> 400', bad.status === 400);
    const ok = await req('POST', '/api/applications', {
      body: { categoryId: 'streamer', name: 'test_candidate', link: 'https://t.me/test_candidate',
              comment: 'стримит каждый божий день' }
    });
    check('валидная заявка -> 201', ok.status === 201 && ok.data.ok, ok);
    appId = ok.data.id;
  }

  console.log('3. админка: вход');
  let cookie = '';
  {
    const bad = await req('POST', '/api/admin/login', { body: { password: 'неверно' } });
    check('неверный пароль -> 401', bad.status === 401);
    const ok = await req('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } });
    check('верный пароль -> 200 + cookie', ok.status === 200 && /deg_admin=/.test(ok.cookies));
    cookie = (ok.cookies.match(/deg_admin=[^;]+/) || [''])[0];
    const noAuth = await req('GET', '/api/admin/overview');
    check('overview без сессии -> 401', noAuth.status === 401);
    const auth2 = { Cookie: cookie };
    const ov = await req('GET', '/api/admin/overview', { headers: auth2 });
    check('overview с сессией -> 200', ov.status === 200 && ov.data.counts.applicationsPending === 1, ov.data.counts);
  }
  const auth = { Cookie: cookie };

  console.log('4. заявки: модерация');
  {
    const list = await req('GET', '/api/admin/applications?status=pending', { headers: auth });
    check('в списке 1 pending', list.data.applications.length === 1);
    const apr = await req('POST', `/api/admin/applications/${appId}/approve`, { headers: auth, body: {} });
    check('approve -> 200, nominee создан', apr.status === 200 && apr.data.nomineeId, apr);
    const cats = await req('GET', '/api/categories');
    const streamer = cats.data.categories.find((c) => c.id === 'streamer');
    check('новый номинант появился в шортлисте', streamer.nominees.some((n) => n.id === apr.data.nomineeId));
  }

  console.log('5. включаем голосование вручную');
  {
    const r = await req('PUT', '/api/admin/state', { headers: auth, body: { stageOverride: 'voting', voteUrl: 'https://example.com/vote', source: 'jury' } });
    check('state обновлён', r.status === 200, r);
    const st = await req('GET', '/api/state');
    check('stage=voting, voteUrl отдаётся', st.data.stage === 'voting' && st.data.voteUrl === 'https://example.com/vote', st.data);
  }

  console.log('6. голосование');
  {
    const cats = (await req('GET', '/api/categories')).data.categories;
    const ballot = cats.map((c) => ({ categoryId: c.id, nomineeId: c.nominees[0].id }));

    const badSig = await req('POST', '/api/vote', {
      headers: { Authorization: 'Bearer ' + makeInitData({ id: 111, first_name: 'A' }, 'не-тот-токен') },
      body: { votes: ballot }
    });
    check('подпись другим токеном -> 401', badSig.status === 401, badSig);

    const partial = await req('POST', '/api/vote', {
      headers: { Authorization: 'Bearer ' + makeInitData({ id: 111, first_name: 'A' }, BOT_TOKEN) },
      body: { votes: ballot.slice(0, 3) }
    });
    check('неполный бюллетень -> 400', partial.status === 400, partial);

    const dupe = await req('POST', '/api/vote', {
      headers: { Authorization: 'Bearer ' + makeInitData({ id: 111, first_name: 'A' }, BOT_TOKEN) },
      body: { votes: [...ballot, ...ballot.slice(0, 1)] }
    });
    check('дубликат категории -> 400', dupe.status === 400, dupe);

    const unknown = await req('POST', '/api/vote', {
      headers: { Authorization: 'Bearer ' + makeInitData({ id: 111, first_name: 'A' }, BOT_TOKEN) },
      body: { votes: [{ categoryId: 'streamer', nomineeId: 'нет-такого' }] }
    });
    check('неизвестный номинант -> 400', unknown.status === 400, unknown);

    const picks = [
      (c) => c.nominees[0].id,
      (c) => c.nominees[0].id,
      (c) => c.nominees[0].id,
      (c) => c.nominees[1].id,
      (c) => c.nominees[1].id,
      (c) => (c.nominees[2] ? c.nominees[2].id : c.nominees[0].id)
    ];
    for (let i = 0; i < picks.length; i++) {
      const id = 1000 + i;
      const r = await req('POST', '/api/vote', {
        headers: { Authorization: 'Bearer ' + makeInitData({ id, first_name: 'V' + i, username: 'voter' + i }, BOT_TOKEN) },
        body: { votes: cats.map((c) => ({ categoryId: c.id, nomineeId: picks[i](c) })) }
      });
      check(`голос избирателя ${id} -> 201`, r.status === 201 && r.data.received === cats.length, r);
    }

    const again = await req('POST', '/api/vote', {
      headers: { Authorization: 'Bearer ' + makeInitData({ id: 1000, first_name: 'V0' }, BOT_TOKEN) },
      body: { votes: ballot }
    });
    check('повторный голос -> 409', again.status === 409, again);
  }

  console.log('7. подсчёт (только админ)');
  {
    const noAuth = await req('GET', '/api/admin/tallies');
    check('tallies без сессии -> 401', noAuth.status === 401);
    const t = await req('GET', '/api/admin/tallies', { headers: auth });
    check('voters=6', t.data.voters === 6, t.data.voters);
    const streamer = t.data.categories.find((c) => c.id === 'streamer');
    const s1 = streamer.nominees.find((n) => n.id === 'streamer-1');
    check('streamer-1 набрал 3 голоса', s1 && s1.votes === 3, streamer);
    const res = await req('GET', '/api/results');
    check('results до публикации -> 404', res.status === 404);
  }

  console.log('8. публикация итогов');
  {
    const fin = await req('POST', '/api/admin/finalize', { headers: auth, body: {} });
    check('finalize -> 200', fin.status === 200, fin);
    const st = await req('GET', '/api/state');
    check('stage=results автоматически', st.data.stage === 'results' && st.data.resultsAvailable === true, st.data);
    const res = await req('GET', '/api/results');
    const streamer = res.data.categories.find((c) => c.id === 'streamer');
    check('победитель streamer-1 с 3 голосами', streamer.winner && streamer.winner.id === 'streamer-1' && streamer.winner.votes === 3, streamer.winner);
  }

  console.log('9. голосование после итогов закрыто');
  {
    const r = await req('POST', '/api/vote', {
      headers: { Authorization: 'Bearer ' + makeInitData({ id: 9999, first_name: 'Late' }, BOT_TOKEN) },
      body: { votes: [{ categoryId: 'streamer', nomineeId: 'streamer-1' }] }
    });
    check('голос после публикации -> 403', r.status === 403, r);
  }

  console.log('10. журнал и экспорт');
  {
    const a = await req('GET', '/api/admin/audit', { headers: auth });
    check('в журнале есть голоса и модерация',
      a.data.entries.some((e) => e.action === 'vote_accepted') &&
      a.data.entries.some((e) => e.action === 'application_approved'));
    const e = await req('GET', '/api/admin/export', { headers: auth });
    check('экспорт: 6 бюллетеней', e.data.ballots && e.data.ballots.length === 6, e.data.ballots && e.data.ballots.length);
  }

  console.log('\nИтого: ' + passed + ' ок, ' + failed + ' провалено');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('ТЕСТ УПАЛ:', e); process.exit(1); });
