/* Служебная панель «Деградач · 2026». Ничего не хранит в браузере,
 * кроме сессионной куки (HttpOnly). Все данные — через /api/admin/*. */

'use strict';

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => [...(el || document).querySelectorAll(s)];

/* ---------- api ---------- */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...opts
  });
  let data = null;
  try { data = await res.json(); } catch { /* пустое тело */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || ('HTTP ' + res.status));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ---------- утилиты ---------- */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(msg, isError) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('toast--error', !!isError);
  el.hidden = false;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.hidden = true; }, 3600);
}

function msk(iso) {
  try {
    return new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
  } catch { return iso; }
}

/* datetime-local <-> ISO с МСК (+03:00) */
const toInput = (iso) => (iso || '').slice(0, 16);
const fromInput = (v) => (v ? v + ':00+03:00' : null);

const STAGE_LABELS = {
  applications: 'Приём заявок',
  moderation: 'Модерация жюри',
  voting: 'Голосование',
  results: 'Итоги'
};

/* ---------- состояние ---------- */

let appFilter = 'pending';
let lastTallies = null;

/* ---------- вход ---------- */

async function boot() {
  $('#now-date').textContent = new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric' });
  try {
    await api('/api/admin/overview');
    showApp();
  } catch {
    showLogin();
  }
}

function showLogin() {
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#login-password').focus();
}

function showApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  switchTab('overview');
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#login-error');
  err.hidden = true;
  try {
    await api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({
        login: $('#login-name').value.trim() || undefined,
        password: $('#login-password').value
      })
    });
    $('#login-password').value = '';
    showApp();
  } catch (ex) {
    err.textContent = ex.status === 401 ? 'Логин или пароль не приняты.' : ('Ошибка: ' + ex.message);
    err.hidden = false;
  }
});

$('#logout').addEventListener('click', async () => {
  try { await api('/api/admin/logout', { method: 'POST' }); } catch { /* неважно */ }
  location.reload();
});

/* ---------- вкладки ---------- */

function switchTab(name) {
  $$('.tabs__btn[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.view').forEach((v) => { v.hidden = v.id !== 'view-' + name; });
  stopTallyAuto();
  if (name === 'overview') loadOverview();
  if (name === 'applications') loadApplications();
  if (name === 'categories') loadCategories();
  if (name === 'tallies') { loadTallies(); startTallyAuto(); }
  if (name === 'results') loadResults();
  if (name === 'audit') loadAudit();
}

$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.tabs__btn[data-tab]');
  if (b) switchTab(b.dataset.tab);
});

/* ---------- обзор ---------- */

async function loadOverview() {
  let ov;
  try { ov = await api('/api/admin/overview'); } catch (e) { return toast(e.message, true); }

  $('#now-date').textContent = ov.jury
    ? new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric' }) + ' · жюри: ' + ov.jury
    : $('#now-date').textContent;

  const cards = [
    { label: 'Стадия', value: STAGE_LABELS[ov.stage] || ov.stage, red: ov.stage !== ov.autoStage, note: ov.stage !== ov.autoStage ? 'закреплена вручную' : 'по календарю' },
    { label: 'Заявки', value: ov.counts.applicationsPending, note: `новых из ${ov.counts.applications}` },
    { label: 'Номинации', value: ov.counts.categories, note: ov.counts.nominees + ' номинантов' },
    { label: 'Избиратели', value: ov.counts.voters, note: ov.counts.votes + ' голосов' }
  ];
  $('#ov-cards').innerHTML = cards.map((c) => `
    <div class="card">
      <div class="card__label">${esc(c.label)}</div>
      <div class="card__value${c.red ? ' card__value--red' : ''}">${esc(c.value)}</div>
      <div class="card__note">${esc(c.note)}</div>
    </div>`).join('');

  $('#ov-stage-hint').textContent = ov.stageOverride
    ? `Сейчас стадия закреплена вручную. Автоматическая стадия по календарю: «${STAGE_LABELS[ov.autoStage]}».`
    : 'Стадия переключается автоматически по датам календаря; клик по штампу закрепляет её вручную.';

  $('#ov-stages').innerHTML = Object.entries(STAGE_LABELS).map(([id, label]) => `
    <button class="stage-btn${ov.stage === id ? ' active' : ''}" data-stage="${id}">${esc(label)}</button>
  `).join('');

  $('#ov-stage-auto').hidden = !ov.stageOverride;

  $('#date-applicationsEnd').value = toInput(ov.dates.applicationsEnd);
  $('#date-moderationEnd').value = toInput(ov.dates.moderationEnd);
  $('#date-votingStart').value = toInput(ov.dates.votingStart);
  $('#date-votingEnd').value = toInput(ov.dates.votingEnd);
  $$('input[name="source"]').forEach((r) => { r.checked = r.value === ov.source; });

  $('#ov-auth-hint').innerHTML = ov.voteAuthConfigured
    ? 'Приём голосов настроен (BOT_TOKEN задан). Вход избирателей — через Telegram на сайте 2026.degradach.ru.'
    : 'Приём голосов <b>не настроен</b>: задайте переменную окружения BOT_TOKEN — иначе /api/vote отвечает 503.';

  /* хранилище заявок: postgres (бот) */
  if (ov.storage === 'sql') {
    $('#ov-auth-hint').innerHTML += ' Заявки хранятся в PostgreSQL, подаются ботом: /start → /application.';
  } else {
    $('#ov-auth-hint').innerHTML += ' <b>PostgreSQL недоступен</b> — заявки временно не поступают, проверьте DATABASE_URL.';
  }

  /* бейджи на вкладках */
  const bApps = $('#badge-apps');
  bApps.textContent = ov.counts.applicationsPending;
  bApps.hidden = !(ov.counts.applicationsPending > 0);
  const bVoters = $('#badge-voters');
  bVoters.textContent = ov.counts.voters;
  bVoters.hidden = !(ov.counts.voters > 0);
}

$('#ov-stages').addEventListener('click', async (e) => {
  const b = e.target.closest('.stage-btn');
  if (!b) return;
  try {
    await api('/api/admin/state', { method: 'PUT', body: JSON.stringify({ stageOverride: b.dataset.stage }) });
    toast('Стадия закреплена: ' + STAGE_LABELS[b.dataset.stage]);
    loadOverview();
  } catch (ex) { toast(ex.message, true); }
});

$('#ov-stage-auto').addEventListener('click', async () => {
  try {
    await api('/api/admin/state', { method: 'PUT', body: JSON.stringify({ stageOverride: null }) });
    toast('Стадия снова считается по календарю');
    loadOverview();
  } catch (ex) { toast(ex.message, true); }
});

$('#dates-save').addEventListener('click', async () => {
  const dates = {
    applicationsEnd: fromInput($('#date-applicationsEnd').value),
    moderationEnd: fromInput($('#date-moderationEnd').value),
    votingStart: fromInput($('#date-votingStart').value),
    votingEnd: fromInput($('#date-votingEnd').value)
  };
  if (Object.values(dates).some((v) => !v)) return toast('Заполните все четыре даты', true);
  try {
    await api('/api/admin/state', { method: 'PUT', body: JSON.stringify({ dates }) });
    toast('Календарь сохранён');
  } catch (ex) { toast(ex.message, true); }
});

$('#meta-save').addEventListener('click', async () => {
  const source = ($$('input[name="source"]').find((r) => r.checked) || {}).value || 'demo';
  try {
    await api('/api/admin/state', {
      method: 'PUT',
      body: JSON.stringify({ source })
    });
    toast('Сохранено');
    loadOverview();
  } catch (ex) { toast(ex.message, true); }
});

/* ---------- заявки ---------- */

async function loadApplications() {
  let data;
  try { data = await api('/api/admin/applications' + (appFilter ? '?status=' + appFilter : '')); }
  catch (e) { return toast(e.message, true); }

  const catTitle = {};
  try {
    const cats = await api('/api/categories');
    cats.categories.forEach((c) => { catTitle[c.id] = c.title; });
  } catch { /* без названий тоже ок */ }

  const list = $('#app-list');
  if (!data.applications.length) {
    $('#app-summary').textContent = '';
    list.innerHTML = '<p class="empty">Здесь пока пусто — как в чате в 6 утра.</p>';
    return;
  }

  const sum = $(`#app-summary`);
  if (appFilter) {
    sum.textContent = 'Показаны заявки со статусом «' +
      (appFilter === 'pending' ? 'на рассмотрении' : appFilter === 'approved' ? 'одобрены' : 'отклонены') +
      '»: ' + data.applications.length + '.';
  } else {
    sum.textContent = 'Всего заявок: ' + data.applications.length + '.';
  }

  list.innerHTML = data.applications.map((a) => `
    <article class="app app--${a.status}">
      <div>
        <div class="app__name">${esc(a.name)}
          <span class="status-stamp status-stamp--${a.status}">${a.status === 'pending' ? 'на рассмотрении' : a.status === 'approved' ? 'в шортлисте' : 'отклонена'}</span>
          ${a.queueAcked === false ? '<span class="status-stamp status-stamp--queued">из очереди</span>' : ''}
        </div>
        <div class="app__meta">
          №${a.id} · ${esc(catTitle[a.categoryId] || a.categoryId)} · ${msk(a.createdAt)}
          ${a.from ? ` · подал: ${esc(a.from.name || '')}${a.from.username ? ' (@' + esc(a.from.username) + ')' : ''}` : ''}
        </div>
        ${(a.links && a.links.length) ? `<div class="app__links">Примеры работ: ${a.links.map((l) =>
          `<a href="${esc(l)}" target="_blank" rel="noopener">${esc(shortUrl(l))}</a>`).join(' · ')}</div>` : ''}
        ${a.comment ? `<div class="app__comment">«${esc(a.comment)}»</div>` : ''}
      </div>
      <div class="app__actions">
        ${a.status === 'pending' ? `
          <button class="mini-btn" data-act="approve" data-id="${a.id}">В шортлист</button>
          <button class="mini-btn mini-btn--danger" data-act="reject" data-id="${a.id}">Отклонить</button>` : ''}
        <button class="mini-btn mini-btn--danger" data-act="delete" data-id="${a.id}">Удалить</button>
      </div>
    </article>`).join('');
}

function shortUrl(u) {
  const s = String(u || '');
  return s.length > 40 ? s.slice(0, 38) + '…' : s;
}

$('#app-filters').addEventListener('click', (e) => {
  const b = e.target.closest('.chip-btn');
  if (!b) return;
  appFilter = b.dataset.status;
  $$('#app-filters .chip-btn').forEach((x) => x.classList.toggle('active', x === b));
  loadApplications();
});

$('#app-refresh').addEventListener('click', loadApplications);

$('#app-list').addEventListener('click', async (e) => {
  const b = e.target.closest('.mini-btn');
  if (!b) return;
  const id = b.dataset.id;
  const act = b.dataset.act;
  try {
    if (act === 'delete') await api(`/api/admin/applications/${id}`, { method: 'DELETE' });
    else await api(`/api/admin/applications/${id}/${act}`, { method: 'POST', body: '{}' });
    toast(act === 'approve' ? 'Заявка стала номинантом' : act === 'reject' ? 'Заявка отклонена' : 'Заявка удалена');
    loadApplications();
  } catch (ex) { toast(ex.message, true); }
});

/* ---------- номинации ---------- */

async function loadCategories() {
  let data;
  try { data = await api('/api/categories'); } catch (e) { return toast(e.message, true); }

  const wrap = $('#cat-list');
  if (!data.categories.length) {
    wrap.innerHTML = '<p class="empty">Номинаций нет. Добавьте первую выше.</p>';
    return;
  }

  wrap.innerHTML = data.categories.map((c, ci) => `
    <section class="cat" data-id="${esc(c.id)}">
      <div class="cat__head">
        <span class="cat__pos">${String(ci + 1).padStart(2, '0')}</span>
        <div class="cat__main">
          <div class="grid-2">
            <label class="field"><span class="field__label">Название · id: <code>${esc(c.id)}</code></span>
              <input class="field__input cat-title" value="${esc(c.title)}"></label>
            <label class="field"><span class="field__label">Подпись</span>
              <input class="field__input cat-note" value="${esc(c.note || '')}"></label>
          </div>
        </div>
        <div class="cat__tools">
          <button class="mini-btn" data-act="cat-up">↑</button>
          <button class="mini-btn" data-act="cat-down">↓</button>
          <button class="mini-btn" data-act="cat-save">Сохранить</button>
          <button class="mini-btn mini-btn--danger" data-act="cat-del">Удалить</button>
        </div>
      </div>
      <div class="nom-list">
        ${c.nominees.map((n, ni) => `
          <div class="nom" data-id="${esc(n.id)}">
            <span class="nom__idx">${ni + 1}.</span>
            <label class="field" style="margin:0"><span class="field__label">Имя</span>
              <input class="field__input nom-name" value="${esc(n.name)}"></label>
            <label class="field" style="margin:0"><span class="field__label">Пояснение</span>
              <input class="field__input nom-note" value="${esc(n.note || '')}"></label>
            <div class="cat__tools">
              <button class="mini-btn" data-act="nom-up">↑</button>
              <button class="mini-btn" data-act="nom-down">↓</button>
              <button class="mini-btn" data-act="nom-save">✓</button>
              <button class="mini-btn mini-btn--danger" data-act="nom-del">✕</button>
            </div>
          </div>`).join('')}
      </div>
      <div class="row" style="margin-top:12px">
        <label class="field field--grow" style="margin:0"><span class="field__label">Новый номинант — имя</span>
          <input class="field__input nom-new-name" placeholder="kiberded"></label>
        <label class="field field--grow" style="margin:0"><span class="field__label">Пояснение</span>
          <input class="field__input nom-new-note" placeholder="марафон 40 часов без сна"></label>
        <button class="stamp-btn" data-act="nom-add">Добавить</button>
      </div>
    </section>`).join('');
}

$('#cat-new-add').addEventListener('click', async () => {
  const title = $('#cat-new-title').value.trim();
  if (!title) return toast('Введите название', true);
  try {
    await api('/api/admin/categories', {
      method: 'POST',
      body: JSON.stringify({ title, note: $('#cat-new-note').value.trim() })
    });
    $('#cat-new-title').value = '';
    $('#cat-new-note').value = '';
    toast('Номинация добавлена');
    loadCategories();
  } catch (ex) { toast(ex.message, true); }
});

function moveInList(ids, id, delta) {
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return ids;
  const copy = [...ids];
  [copy[i], copy[j]] = [copy[j], copy[i]];
  return copy;
}

$('#cat-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const catEl = btn.closest('.cat');
  const catId = catEl.dataset.id;
  const act = btn.dataset.act;

  try {
    if (act === 'cat-save') {
      await api(`/api/admin/categories/${encodeURIComponent(catId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          title: $('.cat-title', catEl).value,
          note: $('.cat-note', catEl).value
        })
      });
      toast('Номинация сохранена');
      return;
    }
    if (act === 'cat-del') {
      if (!confirm('Удалить номинацию «' + catId + '» вместе с номинантами?')) return;
      await api(`/api/admin/categories/${encodeURIComponent(catId)}`, { method: 'DELETE' });
      toast('Номинация удалена');
      loadCategories();
      return;
    }
    if (act === 'cat-up' || act === 'cat-down') {
      const ids = $$('#cat-list .cat').map((c) => c.dataset.id);
      await api('/api/admin/order', {
        method: 'PUT',
        body: JSON.stringify({ ids: moveInList(ids, catId, act === 'cat-up' ? -1 : 1) })
      });
      loadCategories();
      return;
    }

    const nomEl = btn.closest('.nom');
    const nomId = nomEl ? nomEl.dataset.id : null;
    const nomIds = $$('.nom', catEl).map((n) => n.dataset.id);

    if (act === 'nom-save' && nomEl) {
      await api(`/api/admin/categories/${encodeURIComponent(catId)}/nominees/${encodeURIComponent(nomId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: $('.nom-name', nomEl).value,
          note: $('.nom-note', nomEl).value
        })
      });
      toast('Номинант сохранён');
      return;
    }
    if (act === 'nom-del' && nomEl) {
      if (!confirm('Удалить номинанта из шортлиста?')) return;
      await api(`/api/admin/categories/${encodeURIComponent(catId)}/nominees/${encodeURIComponent(nomId)}`, { method: 'DELETE' });
      toast('Номинант удалён');
      loadCategories();
      return;
    }
    if (act === 'nom-up' || act === 'nom-down') {
      await api(`/api/admin/categories/${encodeURIComponent(catId)}/order`, {
        method: 'PUT',
        body: JSON.stringify({ ids: moveInList(nomIds, nomId, act === 'nom-up' ? -1 : 1) })
      });
      loadCategories();
      return;
    }
    if (act === 'nom-add') {
      const name = $('.nom-new-name', catEl).value.trim();
      if (!name) return toast('Введите имя номинанта', true);
      await api(`/api/admin/categories/${encodeURIComponent(catId)}/nominees`, {
        method: 'POST',
        body: JSON.stringify({ name, note: $('.nom-new-note', catEl).value.trim() })
      });
      toast('Номинант добавлен');
      loadCategories();
      return;
    }
  } catch (ex) { toast(ex.message, true); }
});

/* ---------- голоса ---------- */

function renderTallies(data, target) {
  target.innerHTML = data.categories.map((c) => {
    const total = c.nominees.reduce((s, n) => s + n.votes, 0);
    const max = Math.max(1, ...c.nominees.map((n) => n.votes));
    const leaders = c.nominees.filter((n) => n.votes === max && n.votes > 0);
    const tie = leaders.length > 1;
    const rows = c.nominees.map((n) => {
      const pct = total ? Math.round(n.votes / total * 100) : 0;
      const isLead = n.votes === max && n.votes > 0;
      return `
      <div class="bar-row${isLead ? ' bar-row--leader' : ''}">
        <span class="bar-row__name">${esc(n.name)}${isLead ? `<span class="bar-row__lead">${tie ? 'ничья' : 'лидер'}</span>` : ''}</span>
        <span class="bar-row__bar"><span class="bar-row__fill" style="width:${Math.round(n.votes / max * 100)}%"></span></span>
        <span class="bar-row__num">${n.votes}</span>
        <span class="bar-row__pct">${pct}%</span>
      </div>`;
    }).join('');
    return `<div class="tally-cat${tie ? ' tally-cat--tie' : ''}">
      <h3 class="tally-cat__title">${esc(c.title)}${tie ? ' <span class="tie-flag">⚠ ничья</span>' : ''} <small>· ${esc(c.id)}</small></h3>${rows}</div>`;
  }).join('');
}

function renderDash(data) {
  const totalVotes = data.categories.reduce((s, c) => s + c.nominees.reduce((x, n) => x + n.votes, 0), 0);
  const withNominees = data.categories.filter((c) => c.nominees.length);
  const ties = withNominees.filter((c) => {
    const max = Math.max(0, ...c.nominees.map((n) => n.votes));
    return max > 0 && c.nominees.filter((n) => n.votes === max).length > 1;
  });
  const cards = [
    { label: 'Бюллетени', value: data.voters, note: 'избирателей отдало голос' },
    { label: 'Голоса', value: totalVotes, note: 'по всем категориям' },
    { label: 'Категории', value: withNominees.length, note: 'с номинантами' },
    { label: 'Ничьи', value: ties.length, red: ties.length > 0, note: ties.length ? 'решить перед итогами' : 'не обнаружено' }
  ];
  $('#dash-cards').innerHTML = cards.map((c) => `
    <div class="card">
      <div class="card__label">${esc(c.label)}</div>
      <div class="card__value${c.red ? ' card__value--red' : ''}">${esc(c.value)}</div>
      <div class="card__note">${esc(c.note)}</div>
    </div>`).join('');
}

async function loadTallies() {
  try {
    const data = await api('/api/admin/tallies');
    lastTallies = data;
    const upd = new Date().toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow' });
    $('#tally-voters').textContent = `Бюллетеней подано: ${data.voters} · обновлено в ${upd} (МСК) · авто-обновление каждые 20 с.`;
    renderDash(data);
    renderTallies(data, $('#tally-list'));
    const bVoters = $('#badge-voters');
    bVoters.textContent = data.voters;
    bVoters.hidden = !(data.voters > 0);
  } catch (e) { toast(e.message, true); }
}

/* авто-обновление дашборда, пока открыта вкладка «Голоса» */
let tallyTimer = null;
function startTallyAuto() {
  stopTallyAuto();
  if ($('#tally-auto').checked) tallyTimer = setInterval(loadTallies, 20000);
}
function stopTallyAuto() {
  if (tallyTimer) { clearInterval(tallyTimer); tallyTimer = null; }
}

$('#tally-auto').addEventListener('change', startTallyAuto);
$('#tally-refresh').addEventListener('click', loadTallies);
$('#export-btn').addEventListener('click', () => {
  window.open('/api/admin/export', '_blank');
});

/* ---------- итоги ---------- */

async function loadResults() {
  let ov;
  try { ov = await api('/api/admin/overview'); } catch (e) { return toast(e.message, true); }
  $('#results-publish').hidden = !!ov.resultsPublished;
  $('#results-published').hidden = !ov.resultsPublished;
  if (!ov.resultsPublished) {
    $('#results-preview-out').innerHTML = '';
    $('#results-ties').innerHTML = '';
    $('#results-finalize').hidden = true;
  } else {
    renderPublished();
  }
}

async function renderPublished() {
  let res;
  try { res = await api('/api/results'); } catch (e) { return toast(e.message, true); }
  $('#results-final-out').innerHTML = res.categories.map((c) => `
    <div class="winner-row">
      <span class="winner-row__cat">${esc(c.title)}</span>
      <span class="winner-row__name">${esc(c.winner ? c.winner.name : '—')}</span>
      <span class="winner-row__votes">${c.winner ? c.winner.votes : 0} гол.</span>
    </div>`).join('') + `<p class="hint">Опубликовано: ${msk(res.publishedAt)} (МСК)</p>`;
}

$('#results-preview').addEventListener('click', async () => {
  if (!lastTallies) {
    try { lastTallies = await api('/api/admin/tallies'); } catch (e) { return toast(e.message, true); }
  }
  renderTallies(lastTallies, $('#results-preview-out'));

  // ничьи: два и более лидера с одинаковым числом голосов > 0
  const ties = lastTallies.categories.filter((c) => {
    const max = Math.max(0, ...c.nominees.map((n) => n.votes));
    return max > 0 && c.nominees.filter((n) => n.votes === max).length > 1;
  });

  const box = $('#results-ties');
  if (ties.length) {
    box.innerHTML = '<div class="tie-box"><div class="tie-box__title">Ничья — выберите победителя</div>' +
      ties.map((c) => {
        const max = Math.max(...c.nominees.map((n) => n.votes));
        const opts = c.nominees.filter((n) => n.votes === max)
          .map((n) => `<option value="${esc(n.id)}">${esc(n.name)} — ${n.votes}</option>`).join('');
        return `<label class="field"><span class="field__label">${esc(c.title)}</span>
          <select data-tie-cat="${esc(c.id)}">${opts}</select></label>`;
      }).join('') + '</div>';
  } else {
    box.innerHTML = '<p class="hint">Ничьих нет — можно публиковать.</p>';
  }
  $('#results-finalize').hidden = false;
});

$('#results-finalize').addEventListener('click', async () => {
  const winners = {};
  $$('select[data-tie-cat]').forEach((s) => { winners[s.dataset.tieCat] = s.value; });
  if (!Object.keys(winners).length && $('#results-ties select')) {
    return toast('Разрешите ничьи — выберите победителей', true);
  }
  if (!confirm('Опубликовать итоги? Стадия переключится на «Итоги», сайт покажет победителей.')) return;
  try {
    await api('/api/admin/finalize', {
      method: 'POST',
      body: JSON.stringify(Object.keys(winners).length ? { winners } : {})
    });
    toast('Итоги опубликованы');
    loadResults();
  } catch (ex) {
    if (ex.status === 409 && ex.data && ex.data.ties) {
      toast('Обнаружена ничья — обновите предпросмотр и выберите победителей', true);
      $('#results-preview').click();
    } else toast(ex.message, true);
  }
});

/* ---------- журнал ---------- */

async function loadAudit() {
  let data;
  try { data = await api('/api/admin/audit'); } catch (e) { return toast(e.message, true); }
  const tb = $('#audit-table tbody');
  tb.innerHTML = data.entries.length ? data.entries.map((a) => `
    <tr>
      <td class="mono">${msk(a.ts)}</td>
      <td class="mono">${esc(a.actor)}</td>
      <td class="mono">${esc(a.action)}</td>
      <td class="wrap-any mono">${esc(JSON.stringify(a.payload))}</td>
    </tr>`).join('') : '<tr><td colspan="4" class="empty">Журнал пуст.</td></tr>';
}

$('#audit-refresh').addEventListener('click', loadAudit);

/* ---------- поехали ---------- */

boot();
