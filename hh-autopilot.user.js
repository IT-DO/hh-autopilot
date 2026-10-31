// ==UserScript==
// @name         HH Автопилот — автоотклики на hh.ru
// @namespace    hh-autopilot
// @version      1.3.0
// @description  Откликается на вакансии из ваших поисков hh.ru: фильтры, выбор резюме по ключевым словам, шаблоны писем, лимиты, журнал.
// @match        https://hh.ru/*
// @match        https://*.hh.ru/*
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * Один файл — два способа установки:
 *   1) Tampermonkey / Violentmonkey — как userscript;
 *   2) Chrome / Edge / Яндекс Браузер — «Загрузить распакованное расширение» (папка с manifest.json).
 *
 * Как работает:
 *   - вакансии берутся из данных, которые hh.ru встраивает в страницу поиска
 *     (<template id="HH-Lux-InitialState">), — все ваши фильтры из ссылки сохраняются;
 *   - отклик уходит тем же запросом, что и кнопка «Откликнуться» на сайте
 *     (POST /applicant/vacancy_response/popup), из вашей вкладки и с вашей сессией;
 *   - ничего не отправляется на сторонние серверы: настройки и журнал хранятся в браузере.
 */
(function () {
  'use strict';

  const root = document.documentElement;
  if (window.top !== window.self || !root || root.hasAttribute('data-hh-autopilot')) return;
  if (!/(^|\.)hh\.ru$/i.test(location.hostname) || /^(api|chatik|i|img\d*)\./i.test(location.hostname)) return;
  root.setAttribute('data-hh-autopilot', '1');

  // ───────────────────────── константы ─────────────────────────
  const VERSION = '1.3.0';
  const NS = 'hhap:';
  const TAB_ID = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const DAY = 864e5;
  const HISTORY_MAX = 5000;             // сколько записей журнала хранить
  const LOCK_TTL = 45e3;                // через сколько «зависшая» вкладка теряет право работать
  const MAX_PAGES_PER_SEARCH = 20;      // hh.ru отдаёт не больше 2000 вакансий на один поиск (20 × 100)
  const FINAL_STATUSES = ['sent', 'already', 'test', 'letter', 'rejected', 'unknown'];

  const STATUS = {
    queue:    { icon: '⏳', label: 'в очереди',              color: '#64748b' },
    skip:     { icon: '⤼',  label: 'пропуск',                color: '#94a3b8' },
    sent:     { icon: '✅', label: 'отклик отправлен',       color: '#16a34a' },
    dry:      { icon: '👁', label: 'пробно, не отправлено',  color: '#7c3aed' },
    already:  { icon: '☑️', label: 'уже откликались',        color: '#0891b2' },
    test:     { icon: '📝', label: 'нужен тест',             color: '#d97706' },
    letter:   { icon: '✉️', label: 'нужно письмо',           color: '#d97706' },
    rejected: { icon: '⛔', label: 'hh.ru отказал',          color: '#dc2626' },
    unknown:  { icon: '❔', label: 'неясный ответ hh.ru',    color: '#dc2626' },
    error:    { icon: '⚠️', label: 'ошибка',                 color: '#dc2626' },
  };

  const DEFAULT_LETTER = [
    '{Здравствуйте|Добрый день}!',
    '',
    'Меня заинтересовала вакансия «{вакансия}» в компании {компания}. Мой опыт и навыки соответствуют требованиям — подробности в резюме.',
    '',
    'С удовольствием обсужу детали на собеседовании. {Спасибо за внимание!|Благодарю за уделённое время!}',
  ].join('\n');

  const DEFAULTS = {
    searches: '',              // ссылки на поиски hh.ru, по одной на строку
    resumes: [],               // [{hash, title, status, enabled, keywords, letter}]
    defaultResume: '',
    letterMode: 'always',      // always | required | never
    letter: DEFAULT_LETTER,
    includeTitle: '',
    excludeTitle: '',
    excludeCompanies: '',
    skipTests: true,
    skipAgencies: false,
    onlyTrusted: false,
    minRating: 0,
    maxResponses: 0,           // 0 — не ограничивать
    delayMin: 15,
    delayMax: 40,
    runLimit: 50,
    dailyLimit: 100,
    dryRun: false,
    pacing: 2,        // версия «темпа по умолчанию» — чтобы один раз перенести старые настройки

    // ── 1.2.0 ──
    stopWordsDesc: '',
    requireWordsDesc: '',
    maxPerCompany: 1,
    scheduleEnabled: false,
    scheduleHours: 6,
    mySkills: '',
    targetRoles: '',
    minFit: 0,
    fetchFullDesc: false,   // догружать полный текст вакансии
    descFetchLimit: 40,     // сколько карточек догружать за сбор
  };

  // ───────────────────────── утилиты ─────────────────────────
  const rand = (a, b) => a + Math.random() * (b - a);
  const norm = (s) => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const num = (v, def) => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : def; };
  const plural = (n, f1, f2, f5) => { const a = Math.abs(n) % 100, b = a % 10; return a > 10 && a < 20 ? f5 : b > 1 && b < 5 ? f2 : b === 1 ? f1 : f5; };
  const fmtDate = (ts) => new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const fmtDur = (ms) => { const m = Math.round(ms / 6e4); return m < 1 ? 'меньше минуты' : m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч ${m % 60} мин`; };
  const log = (...a) => console.log('%c[HH Автопилот]', 'color:#7c3aed;font-weight:bold', ...a);

  class HHError extends Error {
    constructor(kind, message) { super(message || kind); this.kind = kind; }
  }

  // ───────────────────────── хранилище ─────────────────────────
  // Tampermonkey/Violentmonkey → GM.*, расширение → chrome.storage, иначе localStorage.
  const store = (() => {
    const gm4 = typeof GM !== 'undefined' && GM && typeof GM.getValue === 'function';
    const gm3 = !gm4 && typeof GM_getValue === 'function';
    const chr = !gm4 && !gm3 && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
    const kind = gm4 ? 'GM' : gm3 ? 'GM_' : chr ? 'chrome.storage' : 'localStorage';
    async function get(key, def) {
      const k = NS + key;
      try {
        let raw;
        if (gm4) raw = await GM.getValue(k);
        else if (gm3) raw = GM_getValue(k);
        else if (chr) raw = (await chrome.storage.local.get(k))[k];
        else raw = localStorage.getItem(k);
        if (raw === undefined || raw === null) return def;
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch (e) {
        log('не удалось прочитать', key, e);
        return def;
      }
    }
    async function set(key, value) {
      const k = NS + key;
      const raw = JSON.stringify(value);
      try {
        if (gm4) await GM.setValue(k, raw);
        else if (gm3) GM_setValue(k, raw);
        else if (chr) await chrome.storage.local.set({ [k]: raw });
        else localStorage.setItem(k, raw);
      } catch (e) {
        log('не удалось сохранить', key, e);
      }
    }
    return { get, set, kind };
  })();

  // ───────────────────────── таймеры ─────────────────────────
  // В фоновой вкладке Chrome «замораживает» setTimeout до раза в минуту.
  // Таймеры внутри Web Worker так не тормозятся, поэтому ждём через него (с запасным setTimeout).
  const timer = (() => {
    let worker = null;
    let seq = 0;
    const waits = new Map();
    try {
      const src = 'onmessage=function(e){setTimeout(function(){postMessage(e.data.id)},e.data.ms)}';
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      worker.onmessage = (e) => { const w = waits.get(e.data); if (w) w.done(true); };
      worker.onerror = () => { worker = null; };
    } catch (e) {
      worker = null;
    }
    return (ms) => new Promise((resolve) => {
      ms = Math.max(0, ms);
      if (!worker) { setTimeout(resolve, ms); return; }
      const id = ++seq;
      let fired = false;
      const done = (viaWorker) => {
        if (fired) return;
        fired = true;
        waits.delete(id);
        if (!viaWorker) worker = null; // воркер молчит — дальше обычные таймеры
        resolve();
      };
      waits.set(id, { done });
      worker.postMessage({ id, ms });
      setTimeout(() => done(false), ms + 1500);
    });
  })();

  /** Пауза, которую можно прервать. Возвращает false, если прервали. */
  async function pause(ms, shouldStop) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (shouldStop && shouldStop()) return false;
      await timer(Math.min(1000, end - Date.now()));
    }
    return !(shouldStop && shouldStop());
  }

  // ───────────────────────── данные hh.ru ─────────────────────────
  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  /** hh.ru иногда отдаёт строки как [{string: "..."}] или {text: "..."}. */
  function ssrStr(v) {
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    if (Array.isArray(v)) return v.length ? ssrStr(v[0]) : '';
    if (v && typeof v === 'object') return ssrStr(v.string ?? v.text ?? v.value ?? v.name ?? v.$ ?? '');
    return '';
  }

  /** Достаёт JSON-состояние страницы из <template id="HH-Lux-InitialState">. */
  function parseLuxState(html) {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const t = doc.querySelector('template#HH-Lux-InitialState');
      if (t) return JSON.parse(t.content.textContent || t.innerHTML);
    } catch (e) { /* ниже — запасной разбор */ }
    const m = /<template[^>]*id="HH-Lux-InitialState"[^>]*>([\s\S]*?)<\/template>/.exec(html);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (e) { /* JSON мог прийти с HTML-сущностями */ }
    try {
      const ta = document.createElement('textarea');
      ta.innerHTML = m[1];
      return JSON.parse(ta.value);
    } catch (e) {
      return null;
    }
  }

  let pageStateCache;
  function pageState() {
    if (pageStateCache !== undefined) return pageStateCache;
    const t = document.querySelector('template#HH-Lux-InitialState');
    try { pageStateCache = t ? JSON.parse(t.content.textContent || t.innerHTML) : null; } catch (e) { pageStateCache = null; }
    return pageStateCache;
  }

  function getXsrf() {
    return getCookie('_xsrf') || ((pageState() || {}).xsrfToken ?? '');
  }

  async function hhFetch(url, { timeout = 30000, ...opts } = {}) {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), timeout);
    try {
      const abs = new URL(url, location.origin).href; // в песочнице userscript относительные пути ненадёжны
      const r = await fetch(abs, { credentials: 'include', redirect: 'follow', ...opts, signal: ctrl.signal });
      const text = await r.text();
      return { status: r.status, url: r.url || abs, text, headers: r.headers };
    } finally {
      clearTimeout(to);
    }
  }

  /** Почему вместо нормальной страницы пришло что-то другое. */
  function detectBlock(res) {
    const low = res.text.slice(0, 30000).toLowerCase();
    if (/\/account\/(login|signup)/.test(res.url)) return new HHError('auth', 'Нужно войти в аккаунт hh.ru.');
    if (res.status === 429) return new HHError('rate', 'hh.ru просит делать запросы реже (429).');
    if (/captcha/i.test(res.url) || low.includes('captcha') || low.includes('ddos-guard') || res.status === 403) {
      return new HHError('captcha', 'hh.ru просит пройти проверку «я не робот».');
    }
    return new HHError('page', `Неожиданная страница (HTTP ${res.status}). Возможно, hh.ru обновил сайт.`);
  }

  /** Приводит ссылку на поиск к виду для сбора: текущий поддомен, 100 вакансий на странице. */
  function normalizeSearchUrl(input) {
    let u;
    try { u = new URL(String(input).trim(), location.origin); } catch (e) { throw new HHError('url', `Не ссылка: ${input}`); }
    if (!/(^|\.)hh\.ru$/i.test(u.hostname)) throw new HHError('url', `Ссылка не с hh.ru: ${u.hostname}`);
    u.protocol = 'https:';
    u.host = location.host; // запросы на другой поддомен браузер не пустит (CORS)
    ['page', 'hhtmFrom', 'hhtmFromLabel', 'hhtmSource', 'hhtmSourceLabel', 'search_session_id', 'disableBrowserCache']
      .forEach((p) => u.searchParams.delete(p));
    u.searchParams.set('items_on_page', '100');
    u.hash = '';
    return u.toString();
  }

  function parseSearchList(text) {
    const out = [];
    for (const line of String(text || '').split(/\s*\n\s*/)) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      out.push(normalizeSearchUrl(line));
    }
    return [...new Set(out)];
  }

  function formatSalary(c) {
    if (!c || c.noCompensation || (!c.from && !c.to)) return '';
    const cur = { RUR: '₽', USD: '$', EUR: '€', KZT: '₸', BYR: 'Br', UZS: 'сум' }[c.currencyCode] || c.currencyCode || '';
    const n = (x) => Number(x).toLocaleString('ru-RU');
    const range = c.from && c.to ? `${n(c.from)}–${n(c.to)}` : c.from ? `от ${n(c.from)}` : `до ${n(c.to)}`;
    return `${range} ${cur}`.trim();
  }

  function vacancyFromSsr(v, labelsMap) {
    const id = String(v.vacancyId ?? v.id ?? '');
    const c = v.company || {};
    const reviews = c.employerReviews || {};
    const labels = [].concat(Array.isArray(v.userLabels) ? v.userLabels : [], (labelsMap && labelsMap[id]) || []).map(ssrStr);
    const rating = parseFloat(reviews.totalRating);
    return {
      id,
      title: ssrStr(v.name),
      company: ssrStr(c.visibleName || c.name),
      agency: /AGENCY/i.test(String(c['@category'] || '')),
      trusted: c['@trusted'] !== false,
      rating: Number.isFinite(rating) ? rating : null,
      city: ssrStr(v.area && v.area.name),
      salary: formatSalary(v.compensation),
      desc: [ssrStr(v.snippet && (v.snippet.req || v.snippet.requirement)), ssrStr(v.snippet && (v.snippet.resp || v.snippet.responsibility))].filter(Boolean).join(' '),
      url: `${location.origin}/vacancy/${id}`,
      test: !!v.userTestPresent,
      letterRequired: !!v['@responseLetterRequired'],
      closed: !!v.closedForApplicants,
      labels,
      responses: Number(v.responsesCount) || 0,
    };
  }

  /** Собирает все страницы одного поиска. */
  async function scanSearch(url, { onPage, shouldStop }) {
    const vacancies = [];
    let pages = 1;
    let total = 0;
    for (let page = 0; page < pages && page < MAX_PAGES_PER_SEARCH; page++) {
      if (shouldStop()) break;
      const u = new URL(url);
      u.searchParams.set('page', String(page));
      const res = await hhFetch(u.toString(), { headers: { Accept: 'text/html' } });
      const state = parseLuxState(res.text);
      const vsr = state && state.vacancySearchResult;
      if (!vsr || !Array.isArray(vsr.vacancies)) throw detectBlock(res);
      if (page === 0) {
        total = Number(vsr.totalResults ?? (state.searchCounts || {}).value ?? 0) || 0;
        const last = Number(vsr.paging && vsr.paging.lastPage && vsr.paging.lastPage.page);
        const perPage = Number((vsr.criteria || {}).items_on_page) || vsr.vacancies.length || 20;
        pages = Number.isFinite(last) && last >= 0 ? last + 1 : Math.max(1, Math.ceil(total / perPage));
      }
      const labelsMap = state.userLabelsForVacancies || {};
      for (const v of vsr.vacancies) vacancies.push(vacancyFromSsr(v, labelsMap));
      if (onPage) onPage({ page, pages: Math.min(pages, MAX_PAGES_PER_SEARCH), found: vacancies.length, total });
      if (!vsr.vacancies.length || (vsr.paging && vsr.paging.next && vsr.paging.next.disabled)) break;
      if (page + 1 < pages) await pause(rand(1500, 3500), shouldStop);
    }
    return { total, vacancies };
  }

  /** Список резюме текущего пользователя. */
  async function fetchResumes() {
    const res = await hhFetch('/applicant/resumes', { headers: { Accept: 'text/html' } });
    if (/\/account\/(login|signup)/.test(res.url)) return { loggedIn: false, resumes: [] };
    const state = parseLuxState(res.text);
    if (!state) throw detectBlock(res);
    if (state.userType && state.userType !== 'applicant') return { loggedIn: false, userType: state.userType, resumes: [] };
    const resumes = [];
    const add = (hash, title, status) => {
      if (hash && !resumes.some((r) => r.hash === hash)) resumes.push({ hash: String(hash), title: title || 'Резюме без названия', status: status || '' });
    };
    for (const r of Array.isArray(state.applicantResumes) ? state.applicantResumes : []) {
      const a = r._attributes || {};
      add(r.hash || a.hash, ssrStr(r.title), ssrStr(a.status));
    }
    if (!resumes.length) {
      // запасной путь: ссылки вида /resume/<hash> на странице
      const doc = new DOMParser().parseFromString(res.text, 'text/html');
      doc.querySelectorAll('a[href*="/resume/"]').forEach((a) => {
        const m = (a.getAttribute('href') || '').match(/\/resume\/([0-9a-f]{20,})/i);
        if (m) add(m[1], a.textContent.trim());
      });
    }
    return { loggedIn: true, resumes };
  }

  /** Отправляет отклик тем же запросом, что и кнопка «Откликнуться». */
  async function sendApplication({ vacancyId, resumeHash, letter, letterRequired }) {
    const xsrf = getXsrf();
    if (!xsrf) return { kind: 'auth', note: 'нет токена _xsrf — обновите страницу и войдите в hh.ru' };
    const fd = new FormData();
    fd.append('_xsrf', xsrf);
    fd.append('vacancy_id', String(vacancyId));
    fd.append('resume_hash', resumeHash);
    fd.append('letterRequired', letterRequired ? 'true' : 'false');
    fd.append('letter', letter || '');
    fd.append('lux', 'true');
    fd.append('ignore_postponed', 'true');
    try {
      const res = await hhFetch('/applicant/vacancy_response/popup', {
        method: 'POST',
        body: fd,
        headers: { 'X-Xsrftoken': xsrf, 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
      });
      return classifyApply(res);
    } catch (e) {
      return { kind: 'network', note: e && e.name === 'AbortError' ? 'таймаут запроса' : String((e && e.message) || e) };
    }
  }

  /**
   * Разбирает ответ hh.ru на отклик.
   * kind: sent | already | test | letter | rejected | limit | auth | captcha | rate | server | unknown
   */
  function classifyApply(res) {
    const { status, text } = res;
    const flat = text.slice(0, 300).replace(/\s+/g, ' ');
    if (/\/account\/(login|signup)/.test(res.url || '') || status === 401) return { kind: 'auth', note: 'сессия hh.ru истекла' };
    if (status === 429) return { kind: 'rate', note: 'HTTP 429', retryAfter: num(res.headers && res.headers.get('Retry-After'), 0) };

    let j = null;
    const body = text.trim();
    if (body.startsWith('{')) { try { j = JSON.parse(body); } catch (e) { j = null; } }

    if (j && typeof j === 'object') {
      const rs = j.responseStatus || {};
      const first = Array.isArray(j.errors) && j.errors.length ? j.errors[0] : null;
      const errRaw = j.error ?? j.errorCode ?? (first && (first.value || first.type || first.code || JSON.stringify(first))) ?? '';
      // negotiationsLimitExceeded → negotiations-limit-exceeded
      const err = String(typeof errRaw === 'object' ? JSON.stringify(errRaw) : errRaw).replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
      const has = (word) => new RegExp(`(^|[^a-z])${word}([^a-z]|$)`).test(err); // коды вида "test-required"
      if ((j.hhcaptcha && j.hhcaptcha.isBot) || (j.recaptcha && j.recaptcha.isBot) || err.includes('captcha')) return { kind: 'captcha', note: err || 'captcha' };
      if (has('limit') || rs.negotiationsLimitExceeded || j.negotiationsLimitExceeded) return { kind: 'limit', note: err || 'negotiations-limit-exceeded' };
      if (has('test') || rs.testRequired || j.testRequired || j['test-required']) return { kind: 'test', note: err || 'test-required' };
      if (has('already') || rs.alreadyApplied || j.alreadyApplied) return { kind: 'already', note: err || 'already-applied' };
      if (has('letter')) return { kind: 'letter', note: err };
      if (err) return { kind: 'rejected', note: err };
      if (j.success === true || j.success === 'true' || j.topic_id || j.topicId || rs.responded === true) {
        return { kind: 'sent', note: j.topic_id || j.topicId ? `topic ${j.topic_id || j.topicId}` : '' };
      }
      if (status >= 500) return { kind: 'server', note: `HTTP ${status}` };
      return { kind: 'unknown', note: `HTTP ${status}: ${flat}` };
    }

    if (status >= 500) return { kind: 'server', note: `HTTP ${status}` };
    const low = text.slice(0, 50000).toLowerCase();
    if (low.includes('negotiations-limit-exceeded')) return { kind: 'limit', note: 'negotiations-limit-exceeded' };
    if (low.includes('test-required')) return { kind: 'test', note: 'test-required' };
    if (low.includes('alreadyapplied') || low.includes('already-applied')) return { kind: 'already', note: 'already-applied' };
    if (status === 403 || low.includes('captcha') || low.includes('ddos-guard')) return { kind: 'captcha', note: `HTTP ${status}` };
    return { kind: 'unknown', note: `HTTP ${status}: ${flat}` };
  }

  // ───────────────────────── письмо ─────────────────────────
  const PLACEHOLDERS = {
    'вакансия': (v) => v.title,   vacancy: (v) => v.title,
    'компания': (v) => v.company, company: (v) => v.company,
    'город': (v) => v.city,       city: (v) => v.city,
    'зарплата': (v) => v.salary,  salary: (v) => v.salary,
    'резюме': (v, r) => (r ? r.title : ''), resume: (v, r) => (r ? r.title : ''),
  };

  /** {вакансия}, {компания}… + варианты {Здравствуйте|Добрый день} (выбирается случайно). */
  function renderLetter(tpl, vac, resume) {
    const values = [];
    let s = String(tpl || '').replace(/\{\s*([a-zа-яё_]+)\s*\}/gi, (m, name) => {
      const f = PLACEHOLDERS[norm(name)];
      if (!f) return m;
      values.push(String(f(vac || {}, resume) || ''));
      return ` ${values.length - 1} `;
    });
    for (let i = 0; i < 50 && /\{[^{}]*\|[^{}]*\}/.test(s); i++) {
      s = s.replace(/\{([^{}]*\|[^{}]*)\}/g, (m, body) => {
        const parts = body.split('|');
        return parts[Math.floor(Math.random() * parts.length)];
      });
    }
    return s
      .replace(/ (\d+) /g, (m, i) => values[Number(i)])
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // ───────────────────────── фильтры ─────────────────────────
  /** Слова через запятую/с новой строки; строка вида /регулярка/ — регулярное выражение. */
  function parseTerms(text) {
    const out = [];
    for (const line of String(text || '').split('\n')) {
      const l = line.trim();
      if (!l) continue;
      const m = /^\/(.+)\/([imsu]*)$/.exec(l);
      if (m) {
        try {
          const re = new RegExp(m[1], m[2].includes('i') ? m[2] : `${m[2]}i`);
          out.push({ label: l, test: (s) => re.test(String(s || '')) });
          continue;
        } catch (e) { /* не регулярка — считаем обычным текстом */ }
      }
      for (const part of l.split(/[,;]+/)) {
        const p = norm(part);
        if (p) out.push({ label: part.trim(), test: (s) => norm(s).includes(p) });
      }
    }
    return out;
  }

  function sanitize(cfg) {
    const c = { ...DEFAULTS, ...cfg };
    c.delayMin = Math.max(2, num(c.delayMin, DEFAULTS.delayMin));
    c.delayMax = Math.max(c.delayMin, num(c.delayMax, DEFAULTS.delayMax));
    c.runLimit = Math.max(1, Math.floor(num(c.runLimit, DEFAULTS.runLimit)));
    c.dailyLimit = Math.max(1, Math.floor(num(c.dailyLimit, DEFAULTS.dailyLimit)));
    c.minRating = Math.min(5, Math.max(0, num(c.minRating, 0)));
    c.maxResponses = Math.max(0, Math.floor(num(c.maxResponses, 0)));
    c.resumes = Array.isArray(c.resumes) ? c.resumes : [];
    c.maxPerCompany = Math.max(0, Math.floor(num(c.maxPerCompany, 1)));
    c.scheduleHours = Math.max(1, Math.floor(num(c.scheduleHours, 6)));
    c.minFit = Math.min(100, Math.max(0, num(c.minFit, 0)));
    c.scheduleEnabled = !!c.scheduleEnabled;
    c.descFetchLimit = Math.min(500, Math.max(0, Math.floor(num(c.descFetchLimit, 40))));
    return c;
  }

  function buildCtx(cfg) {
    return {
      include: parseTerms(cfg.includeTitle),
      exclude: parseTerms(cfg.excludeTitle),
      companies: parseTerms(cfg.excludeCompanies),
      descStop: parseTerms(cfg.stopWordsDesc),
      descRequire: parseTerms(cfg.requireWordsDesc),
      skills: parseTerms(cfg.mySkills),
      roles: parseTerms(cfg.targetRoles),
      resumes: cfg.resumes.filter((r) => r.hash && r.enabled !== false).map((r) => ({ ...r, terms: parseTerms(r.keywords) })),
    };
  }

  /** Резюме по ключевым словам в названии вакансии, иначе — основное. */
  function pickResume(vac, cfg, ctx) {
    for (const r of ctx.resumes) if (r.terms.length && r.terms.some((t) => t.test(vac.title))) return r;
    return ctx.resumes.find((r) => r.hash === cfg.defaultResume)
      || (ctx.resumes.length === 1 && !ctx.resumes[0].terms.length ? ctx.resumes[0] : null);
  }

  function letterTemplateFor(resume, cfg) {
    return resume && resume.letter && resume.letter.trim() ? resume.letter : cfg.letter;
  }

  const APPLIED_LABEL = /RESPON|INVIT|DISCARD|NEGOTIAT|APPLIED/i;
  const HIDDEN_LABEL = /HIDE|HIDDEN|BLACKLIST/i;

  /** 1.3.0: полный текст вакансии с её страницы (для точного фильтра по описанию). */
  async function fetchVacancyDescription(id) {
    const res = await hhFetch(`/vacancy/${id}`, { headers: { Accept: 'text/html' } });
    if (res.status !== 200) return '';
    const doc = new DOMParser().parseFromString(res.text, 'text/html');
    const el = doc.querySelector('[data-qa="vacancy-description"]')
      || doc.querySelector('[data-qa="vacancy-description-text"]')
      || doc.querySelector('.vacancy-description');
    if (el) return (el.textContent || '').replace(/\s+/g, ' ').trim();
    const meta = doc.querySelector('meta[name="description"]');
    return meta ? (meta.getAttribute('content') || '').replace(/\s+/g, ' ').trim() : '';
  }

  /** Догружает описания для вакансий в очереди, не больше cfg.descFetchLimit за сбор. */
  async function enrichDescriptions(items, shouldStop, onProgress) {
    const cfg = sanitize(Settings.cfg);
    if (!cfg.fetchFullDesc) return 0;
    let budget = cfg.descFetchLimit;
    let done = 0;
    for (const it of items) {
      if (shouldStop && shouldStop()) break;
      if (budget <= 0) break;
      if (it.st !== 'queue' || it.descFull) continue;
      try {
        const txt = await fetchVacancyDescription(it.id);
        if (txt) { it.descFull = txt; done++; }
      } catch (e) { log('описание не загрузилось', it.id, e); }
      budget--;
      if (onProgress) onProgress(done);
      if (budget > 0) await pause(rand(700, 1600), shouldStop);
    }
    log('догружено описаний:', done);
    return done;
  }

  function fitScore(vac, cfg, ctx) {
    const text = [vac.title, vac.desc, vac.company].join(' ').toLowerCase();
    let score = 35;
    if (ctx.skills.length) {
      const hit = ctx.skills.filter((t) => t.test(text)).length;
      score += Math.min(45, Math.round((45 * hit) / ctx.skills.length));
    }
    if (ctx.roles.length && ctx.roles.some((t) => t.test(vac.title))) score += 15;
    if (vac.responses > 0) score -= Math.min(15, Math.round(vac.responses / 10)); else score += 5;
    if (vac.rating !== null) score += Math.min(10, Math.round(vac.rating * 2));
    if (vac.trusted) score += 3;
    if (vac.salary) score += 2;
    if (vac.test) score -= 5;
    return Math.max(0, Math.min(100, score));
  }

  function evaluate(vac, cfg, ctx) {
    const score = fitScore(vac, cfg, ctx);
    const skip = (code, why) => ({ ok: false, code, why, score });
    const h = History.get(vac.id);
    if (h && FINAL_STATUSES.includes(h.s)) return skip('history', `в журнале: ${STATUS[h.s].label}, ${fmtDate(h.t)}`);
    const labels = vac.labels.join(' ');
    if (APPLIED_LABEL.test(labels)) return skip('labels', /DISCARD/i.test(labels) ? 'по вакансии уже был отказ' : 'уже есть отклик или приглашение');
    if (HIDDEN_LABEL.test(labels)) return skip('hidden', 'вы скрыли эту вакансию');
    if (vac.closed) return skip('closed', 'закрыта для откликов');
    if (vac.test && cfg.skipTests) return skip('test', 'нужен тест — откликнитесь вручную');
    if (ctx.include.length && !ctx.include.some((t) => t.test(vac.title))) return skip('include', 'в названии нет нужных слов');
    const ex = ctx.exclude.find((t) => t.test(vac.title));
    if (ex) return skip('exclude', `стоп-слово «${ex.label}»`);
    const co = ctx.companies.find((t) => t.test(vac.company));
    if (co) return skip('company', `работодатель в стоп-листе («${co.label}»)`);
    if (cfg.skipAgencies && vac.agency) return skip('agency', 'кадровое агентство');
    if (cfg.onlyTrusted && !vac.trusted) return skip('untrusted', 'работодатель не проверен hh.ru');
    if (cfg.minRating > 0 && vac.rating !== null && vac.rating < cfg.minRating) return skip('rating', `рейтинг работодателя ${vac.rating}`);
    if (cfg.maxResponses > 0 && vac.responses > cfg.maxResponses) return skip('competition', `уже ${vac.responses} откликов`);
    const desc = [vac.title, vac.descFull || vac.desc].join(' ');
    const ds = ctx.descStop.find((t) => t.test(desc));
    if (ds) return skip('desc-stop', `в описании стоп-слово «${ds.label}»`);
    if (ctx.descRequire.length && !ctx.descRequire.some((t) => t.test(desc))) return skip('desc-req', 'в описании нет обязательных слов');
    if (cfg.maxPerCompany > 0 && vac.company && History.sentByCompany(vac.company) >= cfg.maxPerCompany) return skip('company-limit', `уже ${cfg.maxPerCompany} отклик(а) этой компании`);
    if (cfg.minFit > 0 && score < cfg.minFit) return skip('fit', `совпадение ${score}% < ${cfg.minFit}%`);
    const resume = pickResume(vac, cfg, ctx);
    if (!resume && !cfg.dryRun) return skip('noresume', 'нет подходящего резюме');
    if (vac.letterRequired && (cfg.letterMode === 'never' || !letterTemplateFor(resume, cfg).trim())) {
      return skip('letter', 'работодатель требует письмо, а оно выключено');
    }
    return { ok: true, resume, score };
  }

  // ───────────────────────── настройки, журнал, блокировка ─────────────────────────
  const Settings = {
    cfg: { ...DEFAULTS },
    async load() {
      const saved = (await store.get('settings', {})) || {};
      const cfg = { ...DEFAULTS, ...saved };
      // разовый переход на спокойный темп: трогаем только то, что пользователь не менял сам
      if (!saved.pacing || saved.pacing < 2) {
        const previous = { delayMin: 4, delayMax: 10, runLimit: 200, dailyLimit: 200 };
        for (const [k, v] of Object.entries(previous)) if (num(cfg[k], v) === v) cfg[k] = DEFAULTS[k];
        cfg.pacing = 2;
        await store.set('settings', cfg);
      }
      this.cfg = cfg;
      return this.cfg;
    },
    async save(patch) {
      this.cfg = { ...this.cfg, ...patch };
      await store.set('settings', this.cfg);
      return this.cfg;
    },
  };

  const History = {
    data: {},
    saveTimer: null,
    async load() {
      this.data = (await store.get('history', {})) || {};
      return this.data;
    },
    get(id) { return this.data[id]; },
    add(vac, s, note) {
      this.data[vac.id] = { s, t: Date.now(), n: vac.title, c: vac.company, ...(note ? { m: String(note).slice(0, 200) } : {}) };
      const ids = Object.keys(this.data);
      if (ids.length > HISTORY_MAX) {
        ids.sort((a, b) => this.data[a].t - this.data[b].t).slice(0, ids.length - HISTORY_MAX).forEach((id) => delete this.data[id]);
      }
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this.flush(), 1500);
    },
    async flush() {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await store.set('history', this.data);
    },
    sentSince(ms) {
      const from = Date.now() - ms;
      return Object.values(this.data).filter((e) => e.s === 'sent' && e.t >= from).length;
    },
    sentByCompany(name) {
      if (!name) return 0;
      const key = norm(name);
      return Object.values(this.data).filter((e) => e.s === 'sent' && norm(e.c) === key).length;
    },
    async clear() {
      this.data = {};
      await store.set('history', {});
    },
  };

  /** 1.2.0: статусы откликов — тянем страницу «Отклики» и вытаскиваем состояние по вакансиям. */
  const Negotiations = {
    data: {},
    updatedAt: 0,
    async load() {
      const res = await hhFetch('/applicant/negotiations', { headers: { Accept: 'text/html' } });
      if (/\/account\/(login|signup)/.test(res.url)) return { ok: false, why: 'нужно войти как соискатель' };
      const doc = new DOMParser().parseFromString(res.text, 'text/html');
      const map = {};
      const items = doc.querySelectorAll('[data-qa="negotiations-item"], [data-qa^="negotiations-item"]');
      const nodes = items.length ? [...items] : [...doc.querySelectorAll('a[href*="/vacancy/"]')].map((a) => a.closest('div, li, article') || a);
      for (const el of nodes) {
        const a = (el.querySelector && el.querySelector('a[href*="/vacancy/"]')) || (el.matches && el.matches('a[href*="/vacancy/"]') ? el : null);
        const m = a && (a.getAttribute('href') || '').match(/\/vacancy\/(\d+)/);
        if (!m) continue;
        const st = el.querySelector && (el.querySelector('[data-qa="negotiations-item-state"]') || el.querySelector('[data-qa*="state"]'));
        const txt = ((st && (st.innerText || st.textContent)) || (el.innerText || el.textContent) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        map[m[1]] = { state: txt, ts: Date.now() };
      }
      this.data = map;
      this.updatedAt = Date.now();
      await store.set('negotiations', { data: map, ts: this.updatedAt });
      return { ok: true, count: Object.keys(map).length };
    },
    async restore() {
      const saved = (await store.get('negotiations', null)) || {};
      this.data = saved.data || {};
      this.updatedAt = saved.ts || 0;
    },
  };

  function negotiationRows() {
    const ids = Object.keys(Negotiations.data);
    const rows = [];
    for (const id of ids) {
      const n = Negotiations.data[id];
      const h = History.get(id) || {};
      rows.push(`<div class="item"><span class="ic" title="статус">📨</span><div class="main"><a href="${location.origin}/vacancy/${id}" target="_blank" rel="noopener">${esc(h.n || 'Вакансия ' + id)}</a><div class="sub">${esc([h.c, n.state].filter(Boolean).join(' · '))}</div></div></div>`);
    }
    return rows;
  }

  /** 1.2.0: автозапуск по расписанию, пока вкладка с hh.ru открыта. */
  async function scheduleTick() {
    const cfg = sanitize(Settings.cfg);
    if (!cfg.scheduleEnabled || isBusy() || job.otherTab || !isSearchPage()) return;
    const last = Number(await store.get('lastScheduleRun', 0)) || 0;
    if (last && Date.now() - last < cfg.scheduleHours * 3600e3) return;
    await store.set('lastScheduleRun', Date.now());
    setMsg('Автозапуск по расписанию: собираю вакансии…', 'info');
    UI.update();
    await startScan();
    if (!stopFlag && counts().queue) await startApply();
  }

  /** Одна вкладка — один автопилот: иначе две вкладки отправят одни и те же отклики. */
  const Lock = {
    async holder() {
      const l = await store.get('lock', null);
      return l && Date.now() - l.ts < LOCK_TTL ? l : null;
    },
    async acquire() {
      const l = await this.holder();
      if (l && l.owner !== TAB_ID) return false;
      await store.set('lock', { owner: TAB_ID, ts: Date.now() });
      await timer(300 + Math.random() * 400);
      const again = await store.get('lock', null);
      return !!again && again.owner === TAB_ID;
    },
    beat() { return store.set('lock', { owner: TAB_ID, ts: Date.now() }); },
    async release() {
      const l = await store.get('lock', null);
      if (l && l.owner === TAB_ID) await store.set('lock', null);
    },
  };

  // ───────────────────────── задача ─────────────────────────
  const job = {
    phase: 'idle',      // idle | scanning | ready | running | stopped | done | error
    message: '',
    level: 'info',      // info | ok | warn | error
    transient: false,
    progress: null,     // {label, done, total}
    items: [],
    current: null,
    nextAt: 0,
    sentThisRun: 0,
    runLimit: 0,
    dryRun: false,
    otherTab: false,
  };
  let stopFlag = false;

  const isBusy = () => job.phase === 'scanning' || job.phase === 'running' || job.otherTab;
  const isSearchPage = () => /^\/search\/vacancy\/?$/.test(location.pathname) || /^\/vacancies\/[^/]+/.test(location.pathname);

  function setMsg(message, level = 'info', transient = false) {
    Object.assign(job, { message, level, transient });
  }

  function counts() {
    const c = { total: job.items.length, queue: 0, skip: 0, sent: 0, dry: 0, already: 0, test: 0, letter: 0, rejected: 0, unknown: 0, error: 0 };
    for (const it of job.items) c[it.st] = (c[it.st] || 0) + 1;
    return c;
  }

  const Job = {
    async save() {
      await store.set('job', {
        phase: job.phase, message: job.message, level: job.level,
        sentThisRun: job.sentThisRun, runLimit: job.runLimit, dryRun: job.dryRun,
        items: job.items, savedAt: Date.now(),
      });
    },
    async restore({ fromOtherTab = false } = {}) {
      const saved = await store.get('job', null);
      if (!saved || !Array.isArray(saved.items)) return;
      Object.assign(job, {
        items: saved.items, message: saved.message || '', level: saved.level || 'info',
        sentThisRun: saved.sentThisRun || 0, runLimit: saved.runLimit || 0, dryRun: !!saved.dryRun,
      });
      if (fromOtherTab) { job.phase = saved.phase; return; }
      const left = saved.items.some((it) => ['queue', 'error', 'dry'].includes(it.st));
      job.phase = !saved.items.length ? 'idle' : left ? (saved.phase === 'ready' ? 'ready' : 'stopped') : 'done';
      if (saved.phase === 'running' || saved.phase === 'scanning') {
        setMsg('Работа прервалась (страница была перезагружена или закрыта). Нажмите «Продолжить».', 'warn');
      }
    },
  };

  /** Пересчитывает фильтры для необработанных вакансий (после смены настроек или журнала). */
  function reevaluate() {
    const cfg = sanitize(Settings.cfg);
    const ctx = buildCtx(cfg);
    for (const it of job.items) {
      if (it.manual) continue;
      if (it.st && !['queue', 'skip', 'error', 'dry'].includes(it.st)) continue; // отправленные не трогаем
      const r = evaluate(it, cfg, ctx);
      Object.assign(it, r.ok ? { st: 'queue', why: '', code: '' } : { st: 'skip', why: r.why, code: r.code }, { note: '', letter: '', resumeTitle: '', score: r.score || 0 });
    }
  }

  /** Пересчёт после смены настроек/журнала — если автопилот сейчас не работает. */
  function refilter() {
    if (isBusy() || !job.items.length) return;
    const before = counts().queue;
    reevaluate();
    const after = counts().queue;
    if (after !== before) setMsg(`Фильтры пересчитаны: к отклику ${after} ${plural(after, 'вакансия', 'вакансии', 'вакансий')}.`);
    Job.save();
    markCards();
  }

  function toggleManualSkip(id) {
    const it = job.items.find((x) => x.id === id);
    if (!it || isBusy()) return;
    if (it.manual) { it.manual = false; it.st = 'queue'; reevaluate(); } else if (it.st === 'queue') {
      Object.assign(it, { manual: true, st: 'skip', why: 'исключено вручную', code: 'manual' });
    }
    Job.save();
    UI.update();
    markCards();
  }

  async function startScan() {
    if (isBusy()) return;
    const cfg = sanitize(Settings.cfg);
    let urls;
    try {
      urls = parseSearchList(cfg.searches);
      if (!urls.length && isSearchPage()) urls = [normalizeSearchUrl(location.href)];
    } catch (e) {
      setMsg(e.message, 'error');
      return UI.update();
    }
    if (!urls.length) {
      setMsg('Откройте поиск вакансий с нужными фильтрами или вставьте ссылку на него в поле «Поиски».', 'warn');
      return UI.update();
    }
    if (!(await Lock.acquire())) {
      setMsg('Автопилот уже работает в другой вкладке.', 'warn');
      return UI.update();
    }

    stopFlag = false;
    Object.assign(job, { phase: 'scanning', items: [], current: null, progress: { label: 'Начинаю сбор…', done: 0, total: 1 } });
    setMsg('');
    UI.update();

    const byId = new Map();
    let total = 0;
    let failure = '';
    const stopBeat = startHeartbeat();
    try {
      for (let i = 0; i < urls.length && !stopFlag; i++) {
        const res = await scanSearch(urls[i], {
          shouldStop: () => stopFlag,
          onPage: (p) => {
            job.progress = {
              label: `${urls.length > 1 ? `Поиск ${i + 1} из ${urls.length}, с` : 'С'}траница ${p.page + 1} из ${p.pages} · собрано ${byId.size + p.found}`,
              done: p.page + 1,
              total: p.pages,
            };
            UI.update();
          },
        });
        total += res.total;
        for (const v of res.vacancies) if (!byId.has(v.id)) byId.set(v.id, v);
        if (i + 1 < urls.length) await pause(rand(1500, 3000), () => stopFlag);
      }
    } catch (e) {
      failure = e instanceof HHError ? e.message : `Ошибка: ${(e && e.message) || e}`;
      log('ошибка сбора', e);
    } finally {
      stopBeat();
    }

    await History.load();
    job.items = [...byId.values()];
    reevaluate();
    // 1.3.0: догрузка полного текста вакансий перед точными фильтрами по описанию
    if (sanitize(Settings.cfg).fetchFullDesc) {
      const before = counts().queue;
      const cap = Math.min(before, sanitize(Settings.cfg).descFetchLimit);
      if (before && cap) {
        job.progress = { label: `Догружаю описания: 0 из ${cap}`, done: 0, total: cap };
        UI.update();
        await enrichDescriptions(job.items, () => stopFlag, (done) => {
          job.progress = { label: `Догружаю описания: ${done} из ${cap}`, done, total: cap };
          UI.update();
        });
        reevaluate();
      }
    }
    job.progress = null;
    const c = counts();
    job.phase = job.items.length ? 'ready' : failure ? 'error' : 'done';
    if (failure) {
      setMsg(`${failure}${job.items.length ? ` Собрано ${job.items.length} — с ними можно работать.` : ''}`, 'error');
    } else if (stopFlag) {
      setMsg(`Сбор остановлен. Собрано вакансий: ${job.items.length}, к отклику: ${c.queue}.`, 'warn');
    } else {
      const capped = total > MAX_PAGES_PER_SEARCH * 100 * urls.length ? ' hh.ru показывает не больше 2000 вакансий на поиск — сузьте фильтры, чтобы не упустить остальные.' : '';
      setMsg(`Собрано ${job.items.length} ${plural(job.items.length, 'вакансия', 'вакансии', 'вакансий')}, к отклику: ${c.queue}.${capped}`, c.queue ? 'ok' : 'warn');
    }
    await Job.save();
    await Lock.release();
    UI.update();
    markCards();
  }

  async function sendWithRetry(params) {
    let r = await sendApplication(params);
    for (let attempt = 1; attempt <= 2 && ['rate', 'server', 'network'].includes(r.kind) && !stopFlag; attempt++) {
      const wait = r.kind === 'rate' ? Math.max(60, r.retryAfter || 0) * 1000 : 15000 * attempt;
      job.nextAt = Date.now() + wait;
      setMsg(`hh.ru ответил «${r.note}» — повторю через ${Math.round(wait / 1000)} с.`, 'warn', true);
      UI.update();
      if (!(await pause(wait, () => stopFlag))) break;
      r = await sendApplication(params);
    }
    if (job.transient) setMsg('');
    return r;
  }

  async function startApply(limitOverride) {
    if (isBusy()) return;
    const cfg = sanitize(Settings.cfg);
    const dry = cfg.dryRun;
    await History.load();
    reevaluate();
    if (!counts().queue) {
      setMsg(job.items.length ? 'Очередь пуста: всё обработано или отсеяно фильтрами.' : 'Сначала соберите вакансии.', 'warn');
      return UI.update();
    }
    if (!dry && !buildCtx(cfg).resumes.length) {
      setMsg('Нет резюме для откликов: «Настройки» → «Загрузить мои резюме».', 'warn');
      return UI.update();
    }
    if (!dry && !getXsrf()) {
      setMsg('Не найден токен hh.ru — войдите в аккаунт и обновите страницу.', 'error');
      return UI.update();
    }
    if (!(await Lock.acquire())) {
      setMsg('Автопилот уже работает в другой вкладке.', 'warn');
      return UI.update();
    }

    stopFlag = false;
    const limit = Math.max(1, limitOverride || cfg.runLimit);
    Object.assign(job, { phase: 'running', dryRun: dry, sentThisRun: 0, runLimit: limit, current: null, nextAt: 0, progress: null });
    setMsg(dry ? 'Пробный режим: отклики не отправляются, письма можно посмотреть в списке.' : '', dry ? 'warn' : 'info');
    await Job.save();
    UI.update();

    const stopBeat = startHeartbeat();
    let fails = 0;
    let processed = 0;
    let stopReason = '';
    let stopLevel = 'warn';
    try {
      for (const it of job.items) {
        if (stopFlag) { stopReason = 'Остановлено вручную.'; break; }
        if (it.st !== 'queue') continue;
        if (job.sentThisRun >= limit) {
          if (limitOverride === 1 && !dry) {
            stopReason = 'Проверочный отклик отправлен. Убедитесь на hh.ru в разделе «Отклики», что он появился, и запускайте остальные.';
            stopLevel = 'ok';
          } else {
            stopReason = `Достигнут лимит за запуск (${limit}).`;
          }
          break;
        }
        const live = { ...sanitize(Settings.cfg), dryRun: dry }; // фильтры, паузы и суточный лимит можно менять на ходу
        if (!dry && History.sentSince(DAY) >= live.dailyLimit) {
          stopReason = `Достигнут ваш суточный лимит: ${live.dailyLimit} откликов за 24 часа.`;
          break;
        }

        const ev = evaluate(it, live, buildCtx(live));
        if (!ev.ok) { Object.assign(it, { st: 'skip', why: ev.why, code: ev.code }); continue; }
        const resume = ev.resume;
        const letter = it.letterRequired || live.letterMode === 'always' ? renderLetter(letterTemplateFor(resume, live), it, resume) : '';

        job.current = it;
        job.nextAt = 0;
        UI.update();

        let r;
        if (dry) {
          await pause(rand(300, 800), () => stopFlag);
          r = { kind: 'dry', note: letter ? `письмо, ${letter.length} симв.` : 'без письма' };
        } else {
          r = await sendWithRetry({ vacancyId: it.id, resumeHash: resume.hash, letter, letterRequired: it.letterRequired });
        }
        processed++;
        // итог записываем в вакансию; при limit/auth/captcha она остаётся в очереди нетронутой
        const done = { resumeTitle: resume ? resume.title : '', letter, note: r.note || '' };

        switch (r.kind) {
          case 'sent':
            Object.assign(it, done, { st: 'sent' });
            job.sentThisRun++;
            fails = 0;
            History.add(it, 'sent');
            break;
          case 'dry':
            Object.assign(it, done, { st: 'dry' });
            job.sentThisRun++;
            break;
          case 'already':
          case 'test':
            Object.assign(it, done, { st: r.kind });
            fails = 0;
            History.add(it, r.kind, r.note);
            break;
          case 'letter':
          case 'rejected':
          case 'unknown':
            Object.assign(it, done, { st: r.kind });
            fails++;
            History.add(it, r.kind, r.note);
            break;
          case 'limit':
            stopReason = 'hh.ru: лимит откликов на сегодня исчерпан. Очередь сохранена — продолжите позже.';
            stopLevel = 'error';
            break;
          case 'auth':
            stopReason = 'Сессия hh.ru истекла: войдите в аккаунт, обновите страницу и нажмите «Продолжить».';
            stopLevel = 'error';
            break;
          case 'captcha':
            stopReason = 'hh.ru просит пройти проверку «я не робот»: откройте любую вакансию в этой вкладке, пройдите проверку, вернитесь и нажмите «Продолжить».';
            stopLevel = 'error';
            break;
          default: // network / server / rate — после повторов
            Object.assign(it, done, { st: 'error' });
            fails++;
        }
        if (stopReason) break;
        if (fails >= 5) {
          stopReason = `5 неудачных откликов подряд — остановлено, чтобы не тратить лимит. Последний ответ hh.ru: ${r.note}`;
          stopLevel = 'error';
          break;
        }
        if (processed % 10 === 0) Job.save();
        Lock.beat();
        UI.update();
        markCards();

        if (job.sentThisRun < limit && job.items.some((x) => x.st === 'queue')) {
          const ms = dry ? rand(200, 600) : rand(live.delayMin, live.delayMax) * 1000;
          job.nextAt = Date.now() + ms;
          UI.update();
          await pause(ms, () => stopFlag);
          job.nextAt = 0;
        }
      }
    } catch (e) {
      stopReason = `Сбой скрипта: ${(e && e.message) || e}`;
      stopLevel = 'error';
      log('ошибка откликов', e);
    } finally {
      stopBeat();
      job.current = null;
      job.nextAt = 0;
      const left = counts().queue;
      job.phase = left ? 'stopped' : 'done';
      const summary = `${dry ? 'Пробно обработано' : 'Отправлено откликов'}: ${job.sentThisRun}. Осталось в очереди: ${left}.`;
      setMsg(stopReason ? `${stopReason} ${summary}` : `Готово! ${summary}`, stopReason ? stopLevel : 'ok');
      await History.flush();
      await Job.save();
      await Lock.release();
      UI.update();
      markCards();
    }
  }

  function stop() {
    stopFlag = true;
    UI.update();
  }

  /** Если автопилот работает в другой вкладке — показываем его прогресс здесь. */
  async function watchOtherTabs() {
    if ((job.phase === 'scanning' || job.phase === 'running') && !job.otherTab) return; // работаем здесь
    const l = await Lock.holder();
    const other = !!l && l.owner !== TAB_ID;
    if (other || job.otherTab) {
      const wasOther = job.otherTab;
      job.otherTab = other;
      if (other) await Job.restore({ fromOtherTab: true });
      else if (wasOther) { await History.load(); await Job.restore(); }
      UI.update();
      markCards();
    }
  }

  // ───────────────────────── интерфейс: стили и помощники ─────────────────────────
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; color: #0f172a;
      font: 13px/1.45 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }
    .fab { position: relative; width: 52px; height: 52px; border: 0; border-radius: 50%; background: #0f172a; color: #fff;
      font-size: 24px; cursor: pointer; box-shadow: 0 6px 20px rgba(15,23,42,.35); }
    .fab .dot { position: absolute; top: -3px; right: -3px; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 10px;
      background: #16a34a; color: #fff; font: 700 11px/20px Arial, sans-serif; }
    .fab.busy .dot { background: #7c3aed; animation: pulse 1.4s infinite; }
    .panel { width: 460px; max-width: calc(100vw - 16px); max-height: calc(100vh - 32px); display: flex; flex-direction: column;
      background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; box-shadow: 0 16px 48px rgba(15,23,42,.28); overflow: hidden; }
    .head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: #0f172a; color: #fff; }
    .head .title { flex: 1; font-weight: 700; font-size: 14px; }
    .head .chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: rgba(255,255,255,.16); }
    .head button { border: 0; background: transparent; color: #cbd5e1; font-size: 18px; cursor: pointer; padding: 0 4px; }
    .tabs { display: flex; background: #f8fafc; border-bottom: 1px solid #e2e8f0; }
    .tabs button { flex: 1; padding: 8px 4px; border: 0; border-bottom: 2px solid transparent; background: transparent;
      font: inherit; color: #475569; cursor: pointer; }
    .tabs button.on { color: #0f172a; font-weight: 600; border-bottom-color: #7c3aed; }
    .body { overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 12px; }
    .dyn, .lists { display: flex; flex-direction: column; gap: 10px; }
    .box { border: 1px solid #e2e8f0; border-radius: 10px; padding: 8px 10px; }
    .box > summary { display: flex; gap: 6px; align-items: baseline; font-size: 11px; letter-spacing: .04em;
      text-transform: uppercase; color: #475569; font-weight: 700; }
    .box > summary .sum { flex: 1; min-width: 0; text-transform: none; letter-spacing: 0; font-weight: 400; color: #94a3b8;
      text-align: right; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .box[open] > summary { margin-bottom: 8px; padding-bottom: 6px; border-bottom: 1px solid #f1f5f9; }
    .box > .sec { gap: 8px; }
    .sec { display: flex; flex-direction: column; gap: 6px; }
    .sec h4 { margin: 4px 0 0; font-size: 11px; letter-spacing: .05em; text-transform: uppercase; color: #64748b; }
    label.f { display: flex; flex-direction: column; gap: 3px; color: #334155; }
    label.c { display: flex; gap: 8px; align-items: flex-start; color: #334155; cursor: pointer; }
    label.c input { margin-top: 2px; }
    input[type=text], input[type=number], textarea, select { width: 100%; padding: 6px 8px; border: 1px solid #cbd5e1;
      border-radius: 8px; background: #fff; color: inherit; font: inherit; }
    textarea { resize: vertical; min-height: 54px; }
    input:focus, textarea:focus, select:focus { outline: 2px solid #ddd6fe; border-color: #7c3aed; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .grow { flex: 1; min-width: 120px; }
    .btn { padding: 7px 12px; border: 1px solid #cbd5e1; border-radius: 9px; background: #fff; color: #0f172a;
      font: inherit; font-weight: 600; white-space: nowrap; cursor: pointer; }
    .btn:hover { background: #f1f5f9; }
    .btn.primary { background: #7c3aed; border-color: #7c3aed; color: #fff; }
    .btn.primary:hover { background: #6d28d9; }
    .btn.danger { background: #fee2e2; border-color: #fecaca; color: #b91c1c; }
    .btn.small { padding: 3px 8px; font-size: 12px; font-weight: 500; }
    .btn:disabled { opacity: .5; cursor: not-allowed; }
    .msg { padding: 8px 10px; border-radius: 9px; background: #f1f5f9; color: #334155; white-space: pre-wrap; overflow-wrap: anywhere; }
    .msg.ok { background: #dcfce7; color: #166534; }
    .msg.warn { background: #fef3c7; color: #92400e; }
    .msg.error { background: #fee2e2; color: #991b1b; }
    .hint { color: #64748b; font-size: 12px; }
    .bar { height: 8px; border-radius: 99px; background: #e2e8f0; overflow: hidden; }
    .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #7c3aed, #22c55e); transition: width .4s; }
    .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
    .stat { padding: 6px 4px; border: 1px solid #e2e8f0; border-radius: 9px; background: #f8fafc; text-align: center; }
    .stat b { display: block; font-size: 16px; }
    .stat span { font-size: 11px; color: #64748b; }
    .list { max-height: 260px; overflow: auto; border: 1px solid #e2e8f0; border-radius: 9px; }
    .item { display: flex; gap: 8px; align-items: flex-start; padding: 6px 8px; border-top: 1px solid #f1f5f9; }
    .item:first-child { border-top: 0; }
    .item .ic { flex: none; width: 18px; text-align: center; }
    .item .main { flex: 1; min-width: 0; }
    .item a { color: #1d4ed8; font-weight: 500; text-decoration: none; }
    .item a:hover { text-decoration: underline; }
    .item .sub { color: #64748b; font-size: 12px; overflow-wrap: anywhere; }
    .item .x { flex: none; border: 0; background: transparent; color: #94a3b8; font-size: 14px; cursor: pointer; }
    .item .x:hover { color: #0f172a; }
    .item pre { margin: 4px 0 0; padding: 6px; border-radius: 6px; background: #f8fafc; white-space: pre-wrap; font-family: inherit; font-size: 12px; line-height: 1.4; }
    details > summary { cursor: pointer; font-weight: 600; color: #334155; }
    .cur { padding: 8px; border: 1px dashed #c4b5fd; border-radius: 9px; background: #faf5ff; }
    .cur a { color: #1d4ed8; font-weight: 600; text-decoration: none; }
    .resume { display: flex; flex-direction: column; gap: 6px; padding: 8px; border: 1px solid #e2e8f0; border-radius: 9px; }
    code { padding: 0 4px; border-radius: 4px; background: #f1f5f9; font-size: 12px; }
    @keyframes pulse { 50% { opacity: .55; } }
    @media (max-width: 520px) { .wrap { right: 8px; bottom: 8px; } .stats { grid-template-columns: repeat(2, 1fr); } }
  `;

  const LIST_MAX = 300;

  function itemRow({ id, st, title, company, url, sub, extra = '', action = '' }) {
    const s = STATUS[st] || STATUS.skip;
    return `<div class="item"><span class="ic" title="${esc(s.label)}">${s.icon}</span>`
      + `<div class="main"><a href="${esc(url || `${location.origin}/vacancy/${id}`)}" target="_blank" rel="noopener">${esc(title || `Вакансия ${id}`)}</a>`
      + `<div class="sub">${[company, sub].filter(Boolean).map(esc).join(' · ')}</div>${extra}</div>${action}</div>`;
  }

  function listBlock(key, title, rows, { open = false } = {}) {
    if (!rows.length) return '';
    const more = rows.length > LIST_MAX ? `<div class="item hint">…и ещё ${rows.length - LIST_MAX}</div>` : '';
    return `<details data-key="${key}"${open ? ' open' : ''}><summary>${esc(title)} (${rows.length})</summary>`
      + `<div class="list" data-key="${key}">${rows.slice(0, LIST_MAX).join('')}${more}</div></details>`;
  }

  function downloadCsv(filename, rows) {
    const cell = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@]/.test(s)) s = `'${s}`; // чтобы Excel не принял текст за формулу
      return `"${s.replace(/"/g, '""')}"`;
    };
    const csv = `﻿${rows.map((r) => r.map(cell).join(';')).join('\r\n')}`;
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function exportHistory() {
    const rows = [['Дата', 'Статус', 'Вакансия', 'Компания', 'Ссылка', 'Примечание']];
    Object.entries(History.data).sort((a, b) => b[1].t - a[1].t).forEach(([id, e]) => {
      rows.push([new Date(e.t).toLocaleString('ru-RU'), (STATUS[e.s] || {}).label || e.s, e.n, e.c, `${location.origin}/vacancy/${id}`, e.m || '']);
    });
    downloadCsv(`hh-otkliki-${new Date().toISOString().slice(0, 10)}.csv`, rows);
  }

  function exportQueue() {
    const rows = [['Статус', 'Причина / ответ hh.ru', 'Вакансия', 'Компания', 'Город', 'Зарплата', 'Откликов', 'Тест', 'Резюме', 'Письмо', 'Ссылка']];
    for (const it of job.items) {
      rows.push([(STATUS[it.st] || {}).label || it.st, it.why || it.note || '', it.title, it.company, it.city, it.salary,
        it.responses, it.test ? 'да' : '', it.resumeTitle || '', it.letter || '', it.url]);
    }
    downloadCsv(`hh-ochered-${new Date().toISOString().slice(0, 10)}.csv`, rows);
  }

  /** Значки статуса на карточках вакансий в выдаче hh.ru. */
  function markCards() {
    const cards = document.querySelectorAll('[data-qa="vacancy-serp__vacancy"]');
    if (!cards.length) return;
    const items = new Map(job.items.map((it) => [it.id, it]));
    cards.forEach((card) => {
      const link = card.querySelector('a[data-qa="serp-item__title"]') || card.querySelector('a[href*="/vacancy/"]');
      const m = link && (link.getAttribute('href') || '').match(/\/vacancy\/(\d+)/);
      if (!m) return;
      const id = m[1];
      const it = items.get(id);
      const h = History.get(id);
      let st = null;
      let text = '';
      if (it && it.st !== 'skip') { st = it.st; text = STATUS[st] ? STATUS[st].label : st; }
      else if (h) { st = h.s; text = STATUS[h.s] ? STATUS[h.s].label : h.s; }
      else if (it) { st = 'skip'; text = `пропуск: ${it.why}`; }
      let badge = card.querySelector('.hhap-badge');
      if (!st) { if (badge) badge.remove(); }
      else {
        const s = STATUS[st] || STATUS.skip;
        const label = `${s.icon} ${text}`;
        if (!badge) {
          badge = document.createElement('div');
          badge.className = 'hhap-badge';
          (link.closest('h2, h3') || link).insertAdjacentElement('afterend', badge);
        }
        if (badge.textContent !== label) {
          badge.textContent = label;
          badge.style.cssText = `display:inline-block;margin:4px 4px 4px 0;padding:1px 8px;border-radius:999px;color:#fff;background:${s.color};`
            + 'font:500 12px/18px -apple-system,"Segoe UI",Roboto,Arial,sans-serif;';
        }
      }
      // 1.3.0: статус отклика из раздела «Отклики»
      const ns = Negotiations.data[id];
      let sbadge = card.querySelector('.hhap-status');
      if (!ns || !ns.state) { if (sbadge) sbadge.remove(); return; }
      const stext = `📨 ${ns.state}`;
      if (!sbadge) {
        sbadge = document.createElement('div');
        sbadge.className = 'hhap-status';
        const anchorEl = badge && badge.isConnected ? badge : (link.closest('h2, h3') || link);
        anchorEl.insertAdjacentElement('afterend', sbadge);
      }
      if (sbadge.textContent !== stext) {
        sbadge.textContent = stext;
        sbadge.style.cssText = 'display:inline-block;margin:4px 4px 4px 0;padding:1px 8px;border-radius:999px;color:#fff;background:#0891b2;'
          + 'font:500 12px/18px -apple-system,"Segoe UI",Roboto,Arial,sans-serif;';
      }
    });
  }

  // ───────────────────────── интерфейс: панель ─────────────────────────
  function guard(promise) {
    return promise.catch(async (e) => {
      log('сбой', e);
      job.phase = job.items.some((it) => it.st === 'queue') ? 'stopped' : 'error';
      setMsg(`Сбой скрипта: ${(e && e.message) || e}`, 'error');
      await Lock.release();
      UI.update();
    });
  }

  const UI = {
    shadow: null,
    wrap: null,
    open: false,
    tab: 'run',
    logFilter: 'all',
    note: null,
    pending: null,
    saveT: 0,
    logAt: 0,

    mount() {
      const host = document.createElement('div');
      host.id = 'hh-autopilot-host';
      this.shadow = host.attachShadow({ mode: 'open' });
      this.shadow.innerHTML = `<style>${CSS}</style><div class="wrap"></div>`;
      this.wrap = this.shadow.querySelector('.wrap');
      root.appendChild(host);
      // набор текста в панели не должен срабатывать как горячие клавиши hh.ru
      ['keydown', 'keyup', 'keypress'].forEach((t) => host.addEventListener(t, (e) => e.stopPropagation()));
      this.wrap.addEventListener('click', (e) => this.onClick(e));
      this.wrap.addEventListener('input', (e) => this.onInput(e));
      this.wrap.addEventListener('change', (e) => this.onInput(e));
      setInterval(() => { if (this.open && this.tab === 'run') this.updateLive(); }, 1000);
    },

    persist() { store.set('ui', { open: this.open, tab: this.tab }); },

    render() {
      if (!this.wrap) return;
      if (!this.open) {
        this.wrap.innerHTML = '<button class="fab" data-a="toggle" title="HH Автопилот — автоотклики">🎯<span class="dot" hidden></span></button>';
      } else {
        const tabs = [['run', 'Запуск и настройки'], ['log', 'Журнал']]
          .map(([k, t]) => `<button data-a="tab" data-tab="${k}" class="${this.tab === k ? 'on' : ''}">${t}</button>`).join('');
        this.wrap.innerHTML = '<div class="panel"><div class="head"><span class="title">🎯 HH Автопилот</span>'
          + '<span class="chip"></span><button data-a="toggle" title="Свернуть">—</button></div>'
          + `<div class="tabs">${tabs}</div><div class="body"></div></div>`;
        this.renderBody();
      }
      this.updateHead();
    },

    renderBody() {
      const body = this.shadow.querySelector('.body');
      if (!body) return;
      const view = this.viewState(body);
      if (this.tab === 'run') {
        body.innerHTML = `<div class="dyn"></div>${this.settingsHtml()}<div class="lists"></div>`;
        this.fill(body);
        this.restoreView(body, view);
        this.renderDyn();
      } else {
        body.innerHTML = this.logHtml();
        this.restoreView(body, view);
        this.logAt = Date.now();
      }
    },

    /** Лёгкое обновление при изменении состояния (не трогает поля ввода настроек). */
    update() {
      if (!this.wrap) return;
      this.updateHead();
      if (!this.open) return;
      if (this.tab === 'run') this.renderDyn();
      else if (this.tab === 'log' && Date.now() - this.logAt > 2000) this.renderBody();
    },

    updateHead() {
      const labels = { idle: 'готов', scanning: 'сбор…', ready: 'собрано', running: job.dryRun ? 'пробный прогон…' : 'откликаюсь…', stopped: 'пауза', done: 'готово', error: 'ошибка' };
      const chip = this.shadow && this.shadow.querySelector('.chip');
      if (chip) chip.textContent = job.otherTab ? 'в другой вкладке' : labels[job.phase] || job.phase;
      const fab = this.shadow && this.shadow.querySelector('.fab');
      const dot = fab && fab.querySelector('.dot');
      if (dot) {
        const busy = job.phase === 'running' || job.phase === 'scanning';
        const n = job.phase === 'running' ? job.sentThisRun : counts().queue;
        dot.hidden = !(busy || n);
        dot.textContent = job.phase === 'scanning' ? '…' : String(n);
        fab.classList.toggle('busy', busy);
      }
    },

    viewState(el) {
      const view = { open: {}, scroll: {} };
      el.querySelectorAll('details[data-key]').forEach((d) => { view.open[d.dataset.key] = d.open; });
      el.querySelectorAll('.list[data-key]').forEach((l) => { view.scroll[l.dataset.key] = l.scrollTop; });
      return view;
    },

    restoreView(el, view) {
      el.querySelectorAll('details[data-key]').forEach((d) => { if (d.dataset.key in view.open) d.open = view.open[d.dataset.key]; });
      el.querySelectorAll('.list[data-key]').forEach((l) => { if (l.dataset.key in view.scroll) l.scrollTop = view.scroll[l.dataset.key]; });
    },

    fill(el) {
      el.querySelectorAll('[data-k]').forEach((inp) => {
        const v = Settings.cfg[inp.dataset.k];
        if (inp.type === 'checkbox') inp.checked = !!v;
        else inp.value = v ?? '';
      });
    },

    // ── вкладка «Запуск и настройки» ──
    renderDyn() {
      const dyn = this.shadow.querySelector('.dyn');
      const lists = this.shadow.querySelector('.lists');
      if (!dyn || !lists) return;
      const view = this.viewState(lists);
      dyn.innerHTML = this.actionsHtml();
      lists.innerHTML = this.listsHtml();
      this.restoreView(lists, view);
      this.updateLive();
    },

    actionsHtml() {
      const cfg = sanitize(Settings.cfg);
      const c = counts();
      const resumes = buildCtx(cfg).resumes;
      const running = job.phase === 'running';
      const scanning = job.phase === 'scanning';
      let h = '';

      if (resumes.length) {
        const def = resumes.find((r) => r.hash === cfg.defaultResume);
        h += `<div class="hint">Резюме: ${resumes.length}${def ? ` · основное «${esc(def.title)}»` : ''}${cfg.dryRun ? ' · <b>пробный режим</b>' : ''}</div>`;
      } else {
        h += '<div class="msg warn">Резюме ещё не загружены. <button class="btn small" data-a="load-resumes">Загрузить мои резюме</button></div>';
      }
      if (job.otherTab) h += '<div class="msg warn">Автопилот работает в другой вкладке — здесь только просмотр. Если вы просто перезагрузили страницу, подождите до минуты.</div>';
      if (job.message) h += `<div class="msg ${esc(job.level)}">${esc(job.message)}</div>`;

      if (scanning && job.progress) {
        const p = Math.round((100 * job.progress.done) / Math.max(1, job.progress.total));
        h += `<div class="sec"><div class="hint">${esc(job.progress.label)}</div><div class="bar"><i style="width:${p}%"></i></div></div>`;
      }

      const tests = job.items.filter((it) => it.st === 'test' || (it.st === 'skip' && it.code === 'test'));
      if (c.total) {
        const stat = (n, label, title) => `<div class="stat"${title ? ` title="${esc(title)}"` : ''}><b>${n}</b><span>${label}</span></div>`;
        h += `<div class="stats" title="Итоги по собранному списку, а не по текущему запуску">${stat(c.queue, 'в очереди')}`
          + `${stat(c.sent + c.dry, c.dry && !c.sent ? 'пробно' : 'отправлено', 'отправлено по этому списку — за все запуски')}`
          + `${stat(c.skip - tests.filter((it) => it.st === 'skip').length + c.already, 'пропущено')}${stat(tests.length, 'с тестом')}</div>`;
        const failed = c.error + c.rejected + c.unknown + c.letter;
        if (failed) h += `<div class="hint">Не удалось: ${failed} — подробности в списке «Обработано».</div>`;
      }

      if (running) {
        h += '<div class="sec"><div class="hint live-line"></div><div class="bar run"><i></i></div>';
        if (job.current) {
          h += `<div class="cur">→ <a href="${esc(job.current.url)}" target="_blank" rel="noopener">${esc(job.current.title)}</a>`
            + `<div class="hint">${esc([job.current.company, job.current.salary].filter(Boolean).join(' · '))}</div></div>`;
        }
        h += '</div>';
      }

      h += '<div class="row">';
      if ((running || scanning) && !job.otherTab) {
        h += `<button class="btn danger" data-a="stop"${stopFlag ? ' disabled' : ''}>⏹ ${stopFlag ? 'Останавливаю…' : 'Стоп'}</button>`;
      } else if (!job.otherTab) {
        // после пробного прогона те же вакансии можно сразу отправить по-настоящему
        const ready = c.queue + (cfg.dryRun ? 0 : c.dry + c.error);
        h += `<button class="btn${ready ? '' : ' primary'}" data-a="scan">🔍 ${c.total ? 'Собрать заново' : 'Собрать вакансии'}</button>`;
        if (ready) {
          const verb = cfg.dryRun ? 'Пробный прогон' : job.phase === 'stopped' && !c.dry ? 'Продолжить' : 'Откликнуться';
          h += `<button class="btn primary" data-a="apply">▶ ${verb} (${Math.min(ready, cfg.runLimit)})</button>`;
          if (!cfg.dryRun) h += '<button class="btn small" data-a="apply-one" title="Для первой проверки: отправить один отклик и посмотреть его на hh.ru в разделе «Отклики»">Отправить 1</button>';
        }
      }
      h += '</div>';
      h += `<div class="row"><button class="btn small" data-a="load-statuses">📨 Обновить статусы откликов</button><span class="hint grow">${Negotiations.updatedAt ? 'обновлено ' + fmtDate(Negotiations.updatedAt) : 'ещё не загружали'}</span></div>`;

      return h;
    },

    listsHtml() {
      if (!counts().total) return '';
      const busy = isBusy();
      const tests = job.items.filter((it) => it.st === 'test' || (it.st === 'skip' && it.code === 'test'));
      const row = (it, opts) => itemRow({ id: it.id, st: it.st, title: it.title, company: it.company, url: it.url, ...opts });
      const queue = job.items.filter((it) => it.st === 'queue').sort((a, b) => (b.score || 0) - (a.score || 0)).map((it) => row(it, {
        sub: [it.score ? `совпадение ${it.score}%` : '', it.salary, it.city, it.letterRequired ? 'нужно письмо' : ''].filter(Boolean).join(' · '),
        action: busy ? '' : `<button class="x" data-a="skip-item" data-id="${esc(it.id)}" title="Не откликаться на эту вакансию">✕</button>`,
      }));
      const processed = job.items.filter((it) => !['queue', 'skip'].includes(it.st)).reverse().map((it) => row(it, {
        sub: [STATUS[it.st] ? STATUS[it.st].label : it.st, it.resumeTitle, it.note].filter(Boolean).join(' · '),
        extra: it.letter ? `<details><summary class="hint">письмо</summary><pre>${esc(it.letter)}</pre></details>` : '',
      }));
      const testRows = tests.map((it) => row({ ...it, st: 'test' }, { sub: [it.salary, it.city].filter(Boolean).join(' · ') }));
      const skipped = job.items.filter((it) => it.st === 'skip' && it.code !== 'test').map((it) => row(it, {
        sub: it.why,
        action: it.manual && !busy ? `<button class="x" data-a="skip-item" data-id="${esc(it.id)}" title="Вернуть в очередь">↺</button>` : '',
      }));
      return listBlock('queue', 'Очередь', queue)
        + listBlock('statuses', 'Статусы откликов', negotiationRows())
        + listBlock('done', 'Обработано', processed)
        + listBlock('tests', 'С тестом — откликнитесь вручную', testRows)
        + listBlock('skip', 'Пропущено', skipped)
        + '<div class="row"><button class="btn small" data-a="export-queue">⬇ Список в CSV</button></div>';
    },

    updateLive() {
      const line = this.shadow && this.shadow.querySelector('.live-line');
      if (!line) return;
      const cfg = sanitize(Settings.cfg);
      const left = Math.max(0, Math.min(counts().queue, (job.runLimit || Infinity) - job.sentThisRun));
      const perItem = job.dryRun ? 0.7 : (cfg.delayMin + cfg.delayMax) / 2 + 1;
      const parts = [`За этот запуск ${job.dryRun ? 'пробно' : 'отправлено'}: ${job.sentThisRun} из ${job.sentThisRun + left}`];
      if (job.nextAt > Date.now()) parts.push(`следующий через ${Math.ceil((job.nextAt - Date.now()) / 1000)} с`);
      if (left) parts.push(`осталось ≈ ${fmtDur(left * perItem * 1000)}`);
      line.textContent = parts.join(' · ');
      const bar = this.shadow.querySelector('.bar.run > i');
      if (bar) bar.style.width = `${Math.round((100 * job.sentThisRun) / Math.max(1, job.sentThisRun + left))}%`;
    },

    // ── настройки: один экран со сворачиваемыми блоками ──
    /** Короткая сводка в заголовке блока — видно текущее состояние, не открывая его. */
    summaries() {
      const cfg = sanitize(Settings.cfg);
      const raw = Settings.cfg;
      const resumes = Array.isArray(raw.resumes) ? raw.resumes : [];
      const active = resumes.filter((r) => r.hash && r.enabled !== false);
      const def = active.find((r) => r.hash === raw.defaultResume);
      let searches = 0;
      try { searches = parseSearchList(raw.searches).length; } catch (e) { searches = String(raw.searches || '').split('\n').filter((l) => l.trim()).length; }
      const filters = [
        String(raw.includeTitle || '').trim() && 'нужные слова',
        String(raw.excludeTitle || '').trim() && 'стоп-слова',
        String(raw.excludeCompanies || '').trim() && 'стоп-лист компаний',
        cfg.skipTests && 'без тестов',
        cfg.skipAgencies && 'без агентств',
        cfg.onlyTrusted && 'только проверенные',
        cfg.minRating > 0 && `рейтинг от ${cfg.minRating}`,
        cfg.maxResponses > 0 && `откликов до ${cfg.maxResponses}`,
        String(raw.stopWordsDesc || '').trim() && 'стоп-слова в описании',
        String(raw.requireWordsDesc || '').trim() && 'обязательные слова в описании',
        cfg.maxPerCompany > 0 && `не больше ${cfg.maxPerCompany} на компанию`,
        cfg.minFit > 0 && `скор от ${cfg.minFit}%`,
      ].filter(Boolean);
      const letter = { always: 'письмо всегда', required: 'письмо по требованию', never: 'без письма' }[cfg.letterMode] || '';
      return {
        's-search': searches ? `${searches} ${plural(searches, 'ссылка', 'ссылки', 'ссылок')}` : 'текущая страница',
        's-resume': active.length ? `${def ? `основное: ${def.title}` : 'основное не выбрано'} · ${letter}` : 'не загружены',
        's-filter': filters.length ? filters.join(', ') : 'выключены',
        's-pace': `${cfg.delayMin}–${cfg.delayMax} с · ${cfg.runLimit} за запуск · ${cfg.dailyLimit} в сутки${cfg.dryRun ? ' · пробный режим' : ''}`,
        's-extra': [String(raw.stopWordsDesc || '').trim() && 'стоп-слова', String(raw.requireWordsDesc || '').trim() && 'обязательные', cfg.maxPerCompany > 0 && `${cfg.maxPerCompany}/компания`, cfg.fetchFullDesc && `полное описание ⩽${cfg.descFetchLimit}`].filter(Boolean).join(', ') || 'выключены',
        's-profile': (parseTerms(raw.mySkills).length || parseTerms(raw.targetRoles).length) ? `${parseTerms(raw.mySkills).length} навыков${cfg.minFit > 0 ? `, скор от ${cfg.minFit}%` : ''}` : 'не задан',
        's-schedule': cfg.scheduleEnabled ? `каждые ${cfg.scheduleHours} ч` : 'выключено',
      };
    },

    paceHint() {
      const cfg = sanitize(Settings.cfg);
      const perHour = Math.max(1, Math.round(3600 / ((cfg.delayMin + cfg.delayMax) / 2 + 1.5)));
      return `Это примерно ${perHour} ${plural(perHour, 'отклик', 'отклика', 'откликов')} в час. `
        + 'Чем спокойнее темп, тем меньше похоже на робота. Свой суточный лимит hh.ru скрипт не обходит: когда он исчерпан, работа останавливается, а очередь сохраняется.';
    },

    /** Обновляет сводки в заголовках, не перерисовывая поля ввода. */
    updateSummaries() {
      if (!this.shadow) return;
      const s = this.summaries();
      for (const [key, text] of Object.entries(s)) {
        const el = this.shadow.querySelector(`details[data-key="${key}"] > summary > .sum`);
        if (el) el.textContent = text;
      }
      const hint = this.shadow.querySelector('.pace-hint');
      if (hint) hint.textContent = this.paceHint();
    },

    settingsHtml() {
      const cfg = Settings.cfg;
      const resumes = Array.isArray(cfg.resumes) ? cfg.resumes : [];
      const active = resumes.filter((r) => r.hash && r.enabled !== false);
      const sum = this.summaries();
      const box = (key, title, inner, open) => `<details class="box" data-key="${key}"${open ? ' open' : ''}>`
        + `<summary>${esc(title)}<span class="sum">${esc(sum[key])}</span></summary><div class="sec">${inner}</div></details>`;
      let h = this.note ? `<div class="msg ${esc(this.note.level)}">${esc(this.note.text)}</div>` : '';

      h += box('s-search', 'Поиски',
        '<textarea data-k="searches" rows="3" placeholder="Ссылки на поиск вакансий hh.ru — по одной на строку. Если пусто, берётся открытая страница поиска."></textarea>'
        + '<div class="row"><button class="btn small" data-a="add-current">＋ Текущий поиск</button>'
        + '<span class="hint grow">Город, зарплату, опыт, график задайте фильтрами на hh.ru — они сохраняются в ссылке.</span></div>',
        sum['s-search'] === 'текущая страница');

      let inner = '<div class="row">'
        + '<button class="btn small" data-a="load-resumes">🔄 Загрузить мои резюме</button>'
        + '<span class="hint grow">нужно войти на hh.ru как соискатель</span></div>';
      resumes.forEach((r, i) => {
        inner += '<div class="resume"><div class="row">'
          + `<label class="c grow" title="Основное резюме — для вакансий без совпадений по ключевым словам"><input type="radio" name="hhap-default" data-def value="${esc(r.hash)}"${r.hash === cfg.defaultResume ? ' checked' : ''}> <b>${esc(r.title)}</b></label>`
          + `<label class="c"><input type="checkbox" data-r="${i}" data-rk="enabled"${r.enabled !== false ? ' checked' : ''}> использовать</label>`
          + `<button class="btn small" data-a="remove-resume" data-i="${i}" title="Убрать из списка">✕</button></div>`
          + (r.status ? `<div class="hint">статус на hh.ru: ${esc(r.status)}</div>` : '')
          + `<label class="f">Ключевые слова в названии вакансии для этого резюме<input type="text" data-r="${i}" data-rk="keywords" value="${esc(r.keywords || '')}" placeholder="например: python, django"></label>`
          + `<details><summary class="hint">Своё письмо для этого резюме</summary><textarea data-r="${i}" data-rk="letter" rows="6" placeholder="Пусто — используется общее письмо">${esc(r.letter || '')}</textarea></details>`
          + '</div>';
      });
      if (resumes.length > 1) inner += '<div class="hint">● — основное резюме. Если в названии вакансии есть ключевые слова другого резюме, отклик уйдёт с ним.</div>';
      inner += '<div class="row"><input type="text" class="grow" data-tmp="manual-resume" placeholder="…или вставьте ссылку на резюме">'
        + '<button class="btn small" data-a="add-resume">Добавить</button></div>';

      inner += '<label class="f">Прикладывать письмо<select data-k="letterMode">'
        + '<option value="always">ко всем откликам</option>'
        + '<option value="required">только если работодатель требует</option>'
        + '<option value="never">никогда (вакансии с обязательным письмом пропускаются)</option></select></label>'
        + '<textarea data-k="letter" rows="8"></textarea>'
        + '<div class="hint">Подстановки: <code>{вакансия}</code> <code>{компания}</code> <code>{город}</code> <code>{зарплата}</code> <code>{резюме}</code>. '
        + 'Варианты через «|»: <code>{Здравствуйте|Добрый день}</code> — каждый раз выбирается случайный, поэтому письма не одинаковые.</div>'
        + '<div class="row"><button class="btn small" data-a="preview-letter">Показать пример письма</button></div>'
        + '<div class="msg preview" hidden></div>';
      h += box('s-resume', 'Резюме и письмо', inner, !active.length);

      h += box('s-filter', 'Фильтры',
        '<div class="hint">Основные фильтры задавайте в поиске hh.ru. Здесь — то, чего на hh.ru нет.</div>'
        + '<label class="f">Название должно содержать хотя бы одно из<textarea data-k="includeTitle" rows="2" placeholder="python, backend"></textarea></label>'
        + '<label class="f">Стоп-слова в названии<textarea data-k="excludeTitle" rows="2" placeholder="senior, lead, продаж"></textarea></label>'
        + '<label class="f">Стоп-лист работодателей<textarea data-k="excludeCompanies" rows="2" placeholder="Рога и копыта"></textarea></label>'
        + '<div class="hint">Через запятую или с новой строки, регистр и «ё/е» не важны. Строка вида <code>/^junior/</code> — регулярное выражение.</div>'
        + '<label class="c"><input type="checkbox" data-k="skipTests"> Пропускать вакансии с тестом от работодателя (соберу их в список для ручного отклика)</label>'
        + '<label class="c"><input type="checkbox" data-k="skipAgencies"> Пропускать кадровые агентства</label>'
        + '<label class="c"><input type="checkbox" data-k="onlyTrusted"> Только работодатели, проверенные hh.ru</label>'
        + '<div class="row"><label class="f grow">Мин. рейтинг работодателя (0 — любой)<input type="number" min="0" max="5" step="0.1" data-k="minRating"></label>'
        + '<label class="f grow">Не больше откликов на вакансию (0 — сколько угодно)<input type="number" min="0" step="10" data-k="maxResponses"></label></div>'
        + '<div class="hint">Работодатели без отзывов фильтром по рейтингу не отсекаются.</div>',
        false);

      h += box('s-pace', 'Темп и лимиты',
        '<div class="row"><label class="f grow">Пауза между откликами от, с<input type="number" min="2" data-k="delayMin"></label>'
        + '<label class="f grow">до, с<input type="number" min="2" data-k="delayMax"></label></div>'
        + `<div class="hint pace-hint">${esc(this.paceHint())}</div>`
        + '<div class="row"><label class="f grow">Откликов за один запуск<input type="number" min="1" data-k="runLimit"></label>'
        + '<label class="f grow">Откликов за 24 часа<input type="number" min="1" data-k="dailyLimit"></label></div>'
        + '<label class="c"><input type="checkbox" data-k="dryRun"> Пробный режим — ничего не отправлять, только показать, куда и с каким письмом ушли бы отклики</label>'
        + '<div class="hint">Паузу, фильтры и суточный лимит можно менять прямо во время работы — подхватятся со следующей вакансии. Лимит «за запуск» берётся в момент старта.</div>',
        false);

      h += box('s-extra', 'Доп. фильтры: описание и компания',
        '<label class="f">Стоп-слова в описании вакансии<textarea data-k="stopWordsDesc" rows="2" placeholder="опыт 5, 1с, ночные смены, cisco"></textarea></label>'
        + '<label class="f">Обязательные слова в описании<textarea data-k="requireWordsDesc" rows="2" placeholder="linux, kubernetes, ansible"></textarea></label>'
        + '<div class="row"><label class="f grow">Не больше откликов одному работодателю (0 — без лимита)<input type="number" min="0" step="1" data-k="maxPerCompany"></label></div>'
        + '<label class="c"><input type="checkbox" data-k="fetchFullDesc"> Догружать полный текст вакансии для точного фильтра по описанию</label>'
        + '<div class="row"><label class="f grow">Сколько вакансий догружать за сбор<input type="number" min="0" step="5" data-k="descFetchLimit"></label></div>'
        + '<div class="hint">Слова ищутся в названии и в описании. Без догрузки — в сниппете требований из выдачи (быстро). С догрузкой — в полном тексте (точно, но по запросу на вакансию: 20–40 разумный лимит). Через запятую или с новой строки; <code>/регулярка/</code> тоже работает.</div>',
        false);

      h += box('s-profile', 'Профиль и скоринг',
        '<label class="f">Мои навыки (для оценки совпадения)<textarea data-k="mySkills" rows="2" placeholder="linux, proxmox, kubernetes, ansible, prometheus, zabbix, docker, nginx"></textarea></label>'
        + '<label class="f">Целевые роли в названии<textarea data-k="targetRoles" rows="2" placeholder="системный администратор, devops, sre, инженер инфраструктуры"></textarea></label>'
        + '<label class="f">Минимальный скор совпадения, % (0 — без порога)<input type="number" min="0" max="100" step="5" data-k="minFit"></label>'
        + '<div class="hint">Скор 0–100: совпадение навыков, целевая роль, конкуренция, рейтинг работодателя. Очередь сортируется по скору — лучшие сверху.</div>',
        false);

      h += box('s-schedule', 'Расписание',
        '<label class="c"><input type="checkbox" data-k="scheduleEnabled"> Запускать автоматически, пока вкладка открыта</label>'
        + '<div class="row"><label class="f grow">Интервал, часов<input type="number" min="1" step="1" data-k="scheduleHours"></label></div>'
        + '<div class="hint">Автозапуск срабатывает, когда включён режим и вкладка hh.ru открыта. Пробный режим и лимиты соблюдаются.</div>',
        false);

      h += `<div class="row"><button class="btn small danger" data-a="reset-settings">Сбросить настройки</button><span class="hint grow">v${VERSION} · хранилище: ${esc(store.kind)}</span></div>`;
      return h;
    },

    // ── вкладка «Журнал» ──
    logHtml() {
      const entries = Object.entries(History.data).map(([id, e]) => ({ id, ...e })).sort((a, b) => b.t - a.t);
      const byStatus = (s) => entries.filter((e) => e.s === s).length;
      const shown = this.logFilter === 'all' ? entries : entries.filter((e) => e.s === this.logFilter);
      const stat = (n, label) => `<div class="stat"><b>${n}</b><span>${label}</span></div>`;
      const options = [['all', 'Все записи'], ...FINAL_STATUSES.map((s) => [s, STATUS[s].label])]
        .map(([v, t]) => `<option value="${v}"${this.logFilter === v ? ' selected' : ''}>${esc(t)}</option>`).join('');
      const rows = shown.slice(0, LIST_MAX).map((e) => itemRow({ id: e.id, st: e.s, title: e.n, company: e.c, sub: [fmtDate(e.t), e.m].filter(Boolean).join(' · ') }));
      return `<div class="stats">${stat(History.sentSince(DAY), 'за 24 часа')}${stat(byStatus('sent'), 'отправлено')}${stat(byStatus('test'), 'с тестом')}${stat(entries.length, 'в журнале')}</div>`
        + `<div class="row"><select class="grow" data-sel="log-filter">${options}</select>`
        + '<button class="btn small" data-a="export-history">⬇ CSV</button>'
        + `<button class="btn small danger" data-a="clear-history"${isBusy() ? ' disabled' : ''}>Очистить</button></div>`
        + `<div class="list" data-key="log" style="max-height:420px">${rows.join('') || '<div class="item hint">Журнал пуст — здесь появятся отклики.</div>'}</div>`
        + (shown.length > LIST_MAX ? `<div class="hint">Показаны последние ${LIST_MAX} из ${shown.length}. Полный список — в CSV.</div>` : '')
        + '<div class="hint">Журнал хранится только в этом браузере.</div>';
    },

    // ── события ──
    onInput(e) {
      const el = e.target;
      if (el.dataset.sel === 'log-filter') {
        if (e.type === 'change') { this.logFilter = el.value; this.renderBody(); }
        return;
      }
      if (el.dataset.k) {
        const k = el.dataset.k;
        let v = el.type === 'checkbox' ? el.checked : el.value;
        if (el.type === 'number') v = num(el.value, DEFAULTS[k]);
        this.queueSave({ [k]: v });
      } else if (el.dataset.rk) {
        const resumes = (Settings.cfg.resumes || []).map((r) => ({ ...r }));
        const r = resumes[Number(el.dataset.r)];
        if (!r) return;
        r[el.dataset.rk] = el.type === 'checkbox' ? el.checked : el.value;
        this.queueSave({ resumes });
      } else if (el.hasAttribute('data-def') && el.checked) {
        this.queueSave({ defaultResume: el.value });
      }
    },

    queueSave(patch) {
      Settings.cfg = { ...Settings.cfg, ...patch };
      this.pending = { ...(this.pending || {}), ...patch };
      clearTimeout(this.saveT);
      this.saveT = setTimeout(() => this.flushSettings(), 600);
    },

    async flushSettings() {
      clearTimeout(this.saveT);
      if (!this.pending) return;
      const patch = this.pending;
      this.pending = null;
      await Settings.save(patch);
      refilter();
      this.updateSummaries();
      this.updateHead();
    },

    async onClick(e) {
      const btn = e.target.closest('[data-a]');
      if (!btn || btn.disabled) return;
      const a = btn.dataset.a;
      const runningHere = (job.phase === 'running' || job.phase === 'scanning') && !job.otherTab;
      if (a === 'toggle') { this.open = !this.open; this.persist(); this.render(); }
      else if (a === 'tab') {
        await this.flushSettings();
        this.tab = btn.dataset.tab;
        this.note = null;
        if (this.tab === 'log' && !runningHere) await History.load();
        this.persist();
        this.render();
      }
      else if (a === 'scan') { await this.flushSettings(); guard(startScan()); }
      else if (a === 'apply') { await this.flushSettings(); guard(startApply()); }
      else if (a === 'apply-one') { await this.flushSettings(); guard(startApply(1)); }
      else if (a === 'stop') stop();
      else if (a === 'skip-item') toggleManualSkip(btn.dataset.id);
      else if (a === 'add-current') this.addCurrentSearch();
      else if (a === 'load-resumes') guard(this.loadResumes(btn));
      else if (a === 'add-resume') this.addManualResume();
      else if (a === 'remove-resume') this.removeResume(Number(btn.dataset.i));
      else if (a === 'preview-letter') this.previewLetter();
      else if (a === 'reset-settings') this.resetSettings();
      else if (a === 'export-history') exportHistory();
      else if (a === 'export-queue') exportQueue();
      else if (a === 'clear-history') this.clearHistory();
      else if (a === 'load-statuses') guard(this.loadStatuses(btn));
    },

    addCurrentSearch() {
      if (!isSearchPage()) {
        setMsg('Откройте поиск вакансий на hh.ru с нужными фильтрами и нажмите ещё раз.', 'warn');
        this.update();
        return;
      }
      const url = normalizeSearchUrl(location.href);
      const lines = String(Settings.cfg.searches || '').split('\n').map((l) => l.trim()).filter(Boolean);
      let known = [];
      try { known = parseSearchList(lines.join('\n')); } catch (e) { known = []; }
      if (known.includes(url)) {
        setMsg('Этот поиск уже в списке.');
      } else {
        lines.push(url);
        this.queueSave({ searches: lines.join('\n') });
        setMsg('Поиск добавлен. Теперь нажмите «Собрать вакансии».', 'ok');
      }
      const ta = this.shadow.querySelector('textarea[data-k="searches"]');
      if (ta) ta.value = Settings.cfg.searches;
      this.update();
    },

    async loadResumes(btn) {
      if (btn) { btn.disabled = true; btn.textContent = 'Загружаю…'; }
      let note;
      try {
        const res = await fetchResumes();
        if (!res.loggedIn) {
          note = { text: 'Не получилось: войдите на hh.ru как соискатель и обновите страницу.', level: 'error' };
        } else if (!res.resumes.length) {
          note = { text: 'Резюме не найдены. Можно вставить ссылку на резюме вручную.', level: 'warn' };
        } else {
          const old = Settings.cfg.resumes || [];
          const merged = res.resumes.map((r) => ({ enabled: true, keywords: '', letter: '', ...(old.find((o) => o.hash === r.hash) || {}), ...r, manual: false }));
          old.filter((o) => o.manual && !merged.some((m) => m.hash === o.hash)).forEach((o) => merged.push(o));
          const def = merged.some((r) => r.hash === Settings.cfg.defaultResume) ? Settings.cfg.defaultResume : merged[0].hash;
          this.pending = null;
          await Settings.save({ resumes: merged, defaultResume: def });
          note = { text: `Загружено резюме: ${res.resumes.length}.`, level: 'ok' };
          refilter();
        }
      } catch (e) {
        note = { text: `Не удалось загрузить резюме: ${e.message || e}`, level: 'error' };
      }
      this.note = note;
      if (this.tab === 'log') setMsg(note.text, note.level);
      this.render();
    },

    addManualResume() {
      const inp = this.shadow.querySelector('[data-tmp="manual-resume"]');
      const val = inp ? inp.value.trim() : '';
      const m = val.match(/\/resume\/([0-9a-f]{20,})/i) || val.match(/^([0-9a-f]{20,})$/i);
      if (!m) {
        this.note = { text: 'Вставьте ссылку вида https://hh.ru/resume/… (откройте резюме и скопируйте адрес).', level: 'warn' };
      } else {
        const resumes = (Settings.cfg.resumes || []).map((r) => ({ ...r }));
        if (!resumes.some((r) => r.hash === m[1])) resumes.push({ hash: m[1], title: `Резюме ${m[1].slice(0, 6)}…`, enabled: true, keywords: '', letter: '', manual: true });
        this.queueSave({ resumes, defaultResume: Settings.cfg.defaultResume || m[1] });
        this.note = { text: 'Резюме добавлено.', level: 'ok' };
      }
      this.renderBody();
    },

    removeResume(i) {
      const resumes = (Settings.cfg.resumes || []).filter((_, k) => k !== i);
      const def = resumes.some((r) => r.hash === Settings.cfg.defaultResume) ? Settings.cfg.defaultResume : (resumes[0] ? resumes[0].hash : '');
      this.queueSave({ resumes, defaultResume: def });
      this.renderBody();
    },

    previewLetter() {
      const cfg = sanitize(Settings.cfg);
      const sample = job.items.find((it) => it.st === 'queue')
        || { id: '0', title: 'Python-разработчик', company: 'ООО «Пример»', city: 'Санкт-Петербург', salary: 'от 150 000 ₽', labels: [] };
      const resume = pickResume(sample, cfg, buildCtx(cfg));
      const text = renderLetter(letterTemplateFor(resume, cfg), sample, resume);
      const box = this.shadow.querySelector('.preview');
      if (box) {
        box.hidden = false;
        box.textContent = `Пример для «${sample.title}»${resume ? ` (резюме «${resume.title}»)` : ''}:\n\n${text || '(письмо пустое)'}`;
      }
    },

    async loadStatuses(btn) {
      if (btn) { btn.disabled = true; btn.textContent = 'Обновляю…'; }
      try {
        const r = await Negotiations.load();
        setMsg(r.ok ? `Статусы обновлены: ${r.count}.` : `Не удалось: ${r.why}`, r.ok ? 'ok' : 'error');
      } catch (e) {
        setMsg(`Ошибка загрузки статусов: ${(e && e.message) || e}`, 'error');
      }
      markCards();
      this.renderBody();
    },

    async resetSettings() {
      if (!confirm('Сбросить настройки? Журнал, список резюме и поиски останутся.')) return;
      const { resumes, defaultResume, searches } = Settings.cfg;
      this.pending = null;
      await Settings.save({ ...DEFAULTS, resumes, defaultResume, searches });
      this.note = { text: 'Настройки сброшены.', level: 'ok' };
      refilter();
      this.renderBody();
    },

    async clearHistory() {
      if (isBusy() || !confirm('Очистить журнал? Автопилот забудет, на какие вакансии уже откликался.')) return;
      await History.clear();
      refilter();
      markCards();
      this.renderBody();
    },
  };

  // ───────────────────────── запуск ─────────────────────────
  /** Пульс блокировки на таймере воркера: в фоновой вкладке обычный setInterval засыпает. */
  function startHeartbeat() {
    let on = true;
    (async () => {
      while (on) {
        await Lock.beat();
        await timer(10000);
      }
    })();
    return () => { on = false; };
  }

  async function main() {
    await Settings.load();
    await History.load();
    await Job.restore();
    const ui = (await store.get('ui', {})) || {};
    UI.open = !!ui.open;
    UI.tab = ui.tab === 'log' ? 'log' : 'run';
    UI.mount();
    UI.render();
    markCards();

    // выдача hh.ru перерисовывается без перезагрузки страницы — обновляем значки
    let markT = 0;
    new MutationObserver((mutations) => {
      const onlyOurs = mutations.every((m) => [...m.addedNodes].every((n) => n.nodeType !== 1 || (n.classList && n.classList.contains('hhap-badge'))));
      if (onlyOurs) return;
      clearTimeout(markT);
      markT = setTimeout(markCards, 400);
    }).observe(document.body || root, { childList: true, subtree: true });

    setInterval(() => { watchOtherTabs().catch(() => {}); }, 4000);
    watchOtherTabs().catch(() => {});

    // 1.2.0/1.3.0: статусы откликов и автозапуск по расписанию
    await Negotiations.restore();
    markCards();
    setInterval(() => { scheduleTick().catch(() => {}); }, 60000);
    setTimeout(() => scheduleTick().catch(() => {}), 8000);

    window.addEventListener('pagehide', () => {
      if ((job.phase === 'running' || job.phase === 'scanning') && !job.otherTab) {
        stopFlag = true;
        History.flush();
        Job.save();
        Lock.release();
      }
    });
    log(`v${VERSION} запущен · хранилище: ${store.kind}`);
  }

  main().catch((e) => log('не удалось запустить', e));
})();
