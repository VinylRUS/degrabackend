'use strict';

/* Хранилище без внешних зависимостей.
 *
 * Каталог данных (DATA_DIR -> /app/data на Bothost, где он переживает деплой):
 *   db.json      — состояние, категории, номинанты, заявки, итоги (атомарная запись);
 *   votes.ndjson — бюллетени, по одному в строке, только дописываются (append-only);
 *   audit.ndjson — журнал действий, тоже append-only.
 *
 * Голоса специально не лежат в db.json: запись бюллетеня — это один fs.appendFile,
 * без перезаписи всего файла, поэтому нагрузка голосования безопасна.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_DATES = {
  applicationsEnd: '2026-12-09T23:59:59+03:00',
  moderationEnd: '2026-12-10T19:59:59+03:00',
  votingStart: '2026-12-10T20:00:00+03:00',
  votingEnd: '2026-12-31T23:59:59+03:00'
};

function pickDataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  // Bothost: персистентный каталог /app/data
  try { if (fs.statSync('/app/data').isDirectory()) return '/app/data'; } catch { /* not bothost */ }
  return path.join(__dirname, '..', 'data');
}

class Store {
  constructor() {
    this.dir = pickDataDir();
    fs.mkdirSync(this.dir, { recursive: true });
    this.dbFile = path.join(this.dir, 'db.json');
    this.votesFile = path.join(this.dir, 'votes.ndjson');
    this.auditFile = path.join(this.dir, 'audit.ndjson');
    /** voterId -> { ts, votes: { categoryId: nomineeId } } */
    this.ballots = new Map();
    this._saveChain = Promise.resolve();
    this.db = this._loadDb();
    this._loadVotes();
  }

  /* ---------- загрузка ---------- */

  _loadDb() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.dbFile, 'utf8'));
      if (raw && raw.version === 1) {
        raw.dates = Object.assign({}, DEFAULT_DATES, raw.dates);
        if (!Array.isArray(raw.applications)) raw.applications = [];
        return raw;
      }
    } catch { /* нет файла или битый — поднимаем с сида */ }
    return this._defaultDb();
  }

  _defaultDb() {
    let seed = null;
    try { seed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'seed.json'), 'utf8')); } catch { /* сид обязателен */ }
    const categories = ((seed && seed.categories) || []).map((c, i) => ({
      id: c.id,
      title: c.title,
      note: c.note || null,
      position: i + 1,
      nominees: (c.nominees || []).map((n, j) => ({
        id: n.id,
        name: n.name,
        note: n.note || null,
        position: j + 1
      }))
    }));
    return {
      version: 1,
      year: (seed && seed.year) || 2026,
      source: (seed && seed.source) || 'demo',
      updatedAt: new Date().toISOString(),
      stageOverride: null,             // null = стадия считается по датам автоматически
      dates: { ...DEFAULT_DATES },
      voteUrl: null,
      categories,
      applications: [],
      appCounter: 0,
      results: null
    };
  }

  _loadVotes() {
    let raw;
    try { raw = fs.readFileSync(this.votesFile, 'utf8'); } catch { return; }
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const b = JSON.parse(s);
        if (b && Number.isFinite(b.voter) && b.votes) this.ballots.set(b.voter, { ts: b.ts, votes: b.votes });
      } catch { /* повреждённая строка — пропускаем, голос не теряем из памяти других */ }
    }
  }

  /* ---------- сохранение ---------- */

  /** Сериализованная атомарная запись db.json (tmp + rename). */
  save() {
    this.db.updatedAt = new Date().toISOString();
    const run = () => new Promise((resolve, reject) => {
      const tmp = this.dbFile + '.tmp';
      fs.writeFile(tmp, JSON.stringify(this.db, null, 2), (err) => {
        if (err) return reject(err);
        fs.rename(tmp, this.dbFile, (err2) => (err2 ? reject(err2) : resolve()));
      });
    });
    this._saveChain = this._saveChain.then(run, run);
    return this._saveChain;
  }

  /* ---------- голоса ---------- */

  hasVoted(voterId) { return this.ballots.has(Number(voterId)); }

  /** Записать бюллетень (append-only). votes: { categoryId: nomineeId } */
  async addBallot(voterId, votes) {
    const voter = Number(voterId);
    const rec = { ts: new Date().toISOString(), voter, votes };
    await fs.promises.appendFile(this.votesFile, JSON.stringify(rec) + '\n', 'utf8');
    this.ballots.set(voter, { ts: rec.ts, votes });
  }

  /** Живой подсчёт: { voters, counts: { categoryId: { nomineeId: n } } } */
  tally() {
    const counts = {};
    for (const b of this.ballots.values()) {
      for (const [cat, nom] of Object.entries(b.votes)) {
        if (!counts[cat]) counts[cat] = {};
        counts[cat][nom] = (counts[cat][nom] || 0) + 1;
      }
    }
    return { voters: this.ballots.size, counts };
  }

  exportBallots() {
    return [...this.ballots.entries()].map(([voter, b]) => ({ voter, ts: b.ts, votes: b.votes }));
  }

  /* ---------- журнал ---------- */

  async audit(actor, action, payload) {
    const rec = { ts: new Date().toISOString(), actor, action, payload: payload || null };
    try { await fs.promises.appendFile(this.auditFile, JSON.stringify(rec) + '\n', 'utf8'); } catch { /* журнал не должен ронять запрос */ }
  }

  readAudit(limit = 200) {
    let raw;
    try { raw = fs.readFileSync(this.auditFile, 'utf8'); } catch { return []; }
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-limit).reverse().map((s) => {
      try { return JSON.parse(s); } catch { return null; }
    }).filter(Boolean);
  }

  /* ---------- категории и номинанты ---------- */

  category(id) { return this.db.categories.find((c) => c.id === id) || null; }
  nominee(catId, nomId) {
    const c = this.category(catId);
    return c ? c.nominees.find((n) => n.id === nomId) || null : null;
  }
  allNomineeIds() {
    const set = new Set();
    for (const c of this.db.categories) for (const n of c.nominees) set.add(n.id);
    return set;
  }

  /** Публичный формат /api/categories (структура = data/nominees.json сайта). */
  publicCategories() {
    const cats = [...this.db.categories]
      .sort((a, b) => a.position - b.position)
      .map((c) => ({
        id: c.id,
        title: c.title,
        note: c.note || undefined,
        nominees: [...c.nominees]
          .sort((a, b) => a.position - b.position)
          .map((n) => ({
            id: n.id,
            name: n.name,
            note: n.note || undefined,
            /* примеры работ из заявки (жюри видит вклад номинанта на сайте) */
            links: (n.links && n.links.length) ? n.links.slice(0, 3) : undefined
          }))
      }));
    return { year: this.db.year, updated: this.db.updatedAt, source: this.db.source, categories: cats };
  }

  /* ---------- стадии ---------- */

  stage() {
    if (this.db.stageOverride) return this.db.stageOverride;
    const now = Date.now();
    const d = this.db.dates;
    if (now < Date.parse(d.applicationsEnd)) return 'applications';
    if (now < Date.parse(d.moderationEnd)) return 'moderation';
    if (now < Date.parse(d.votingEnd)) return 'voting';
    return 'results';
  }

  autoStage() {
    const saved = this.db.stageOverride;
    this.db.stageOverride = null;
    const auto = this.stage();
    this.db.stageOverride = saved;
    return auto;
  }

  /** Подвести итоги по текущим голосам. winnersOverride — разрешение ничьих жюри. */
  computeResults(winnersOverride) {
    const t = this.tally();
    const out = [];
    for (const c of [...this.db.categories].sort((a, b) => a.position - b.position)) {
      const counts = t.counts[c.id] || {};
      const rows = c.nominees
        .map((n) => ({ id: n.id, name: n.name, votes: counts[n.id] || 0 }))
        .sort((a, b) => b.votes - a.votes);
      const top = rows[0] ? rows[0].votes : 0;
      const tied = rows.filter((r) => r.votes === top && top > 0);
      let winner = rows[0] || null;
      if (tied.length > 1) {
        const pick = winnersOverride && winnersOverride[c.id];
        winner = rows.find((r) => r.id === pick) || null;
      }
      out.push({
        id: c.id,
        title: c.title,
        winner: winner ? { id: winner.id, name: winner.name, votes: winner.votes } : null,
        runnersUp: rows.slice(1, 4).map((r) => ({ id: r.id, name: r.name, votes: r.votes })),
        tie: tied.length > 1
      });
    }
    return out;
  }
}

module.exports = { Store, DEFAULT_DATES };
