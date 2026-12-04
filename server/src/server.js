// ─── PLUTO Core: серверное ядро мониторинга ─────────────────────────────────
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import {
  loadDb, saveDb, uid, pushEvent, hashPass, verifyPass, issueSession, authUser, DEFAULT_SETTINGS,
  exportDb, importDb, pruneSessions,
} from './lib.js';
import { loginRateLimiter } from './middleware/rateLimiter.js';
import { createHealthChecks } from './lib/health.js';
import telemetryCollectors from './telemetry/collectors.js';
import deviceChecks from './checks/deviceChecks.js';
import { relayPing } from './lib/relay.js';
import { checkAgentHardware } from './lib/lhm.js';
import { expandTargets } from './lib/http.js';
import { provisionAgent, AGENT_PORT_DEFAULT } from './lib/provision.js';
import { initPingHistory, recordPingState, seedPingHistoryFromAgents, savePingEvents, rollupPingDaily, queryPingHistory, clearPingHistory, hubNameOf } from './db/pingHistory.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '2.0.1';
const WEB_DIR = path.join(__dirname, '..', 'web');
const HTTP_PORT = parseInt(process.env.HTTP_PORT || '8080', 10);

const db = loadDb();
initPingHistory(db);

// Восстанавливаем цели пингов из сохранённых результатов при пустом списке
// pingTargets (иначе страница «История пингов» и опрос целей остаются пустыми)
function restorePingTargets() {
  let changed = false;
  for (const a of db.agents || []) {
    if ((a.pingTargets || []).length || !(a.targets || []).length) continue;
    a.pingTargets = a.targets.map((t) => ({ name: t.name || '', range: t.range || t.target || '' }));
    changed = true;
  }
  if (changed) void saveDb().catch(() => {});
}
restorePingTargets();

// Суточная агрегация истории пингов (аптайм по дням за месяц) — каждые 10 минут
setInterval(() => { void rollupPingDaily(db).catch((e) => console.error('[pluto] rollupPingDaily:', e.message)); }, 10 * 60 * 1000);
setTimeout(() => { void rollupPingDaily(db).catch(() => {}); }, 30 * 1000);
// Сохранение накопленных событий истории пингов на диске — каждые 30 секунд
setInterval(() => { void savePingEvents(db).catch((e) => console.error('[pluto] savePingEvents:', e.message)); }, 30 * 1000);

// Периодическая очистка мёртвых сессий (протухшие по TTL и «сироты» удалённых
// пользователей) — каждые 6 часов. Раньше сессии вычищались только лениво при
// входе/проверке токена, и база могла бесконечно обрастать мусором.
const SESSION_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
async function pruneSessionsScheduled() {
  const removed = pruneSessions();
  if (removed > 0) {
    await saveDb();
    console.log(`[pluto] очистка сессий: удалено ${removed}`);
  }
}
setInterval(() => { void pruneSessionsScheduled().catch((e) => console.error('[pluto] pruneSessions:', e.message)); }, SESSION_PRUNE_INTERVAL_MS);
setTimeout(() => { void pruneSessionsScheduled().catch(() => {}); }, 60 * 1000);

// ─── Health Check для зависимостей (пункт 20) ────────────────────────────────
// Реализация — в ./lib/health.js (единый источник для ядра и тестов).
// Результат кэшируется на 5 секунд: /api/health опрашивается healthcheck-ом
// Docker и внешним мониторингом часто, а проверка ping запускает процесс.

const { getHealthStatus: _getHealthStatus } = createHealthChecks({ version: VERSION, webDir: WEB_DIR });

let healthCache = null; // { at, value }
const HEALTH_TTL_MS = 5000;

export async function getHealthStatus() {
  const now = Date.now();
  if (healthCache && now - healthCache.at < HEALTH_TTL_MS) return healthCache.value;
  const value = await _getHealthStatus();
  healthCache = { at: now, value };
  return value;
}

// ─── HTTP-хелперы ───────────────────────────────────────────────────────────

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
function text(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type });
  res.end(body);
}
async function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8', '.map': 'application/json',
};

function fetchText(rawUrl, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rawUrl); } catch { return reject(new Error('некорректный адрес')); }
    const lib = u.protocol === 'https:' ? https : http;
    const r = lib.get(u, { timeout: timeoutMs, headers: { Connection: 'close' } }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return fetchText(new URL(res.headers.location, u).toString(), timeoutMs).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve(data));
    });
    r.on('timeout', () => r.destroy(new Error('таймаут запроса')));
    r.on('error', (e) => reject(e));
  });
}

const publicUser = (u) => ({
  id: u.id, login: u.login, name: u.name, role: u.role,
  menuScope: Array.isArray(u.menuScope) ? u.menuScope : [],
  deviceScope: Array.isArray(u.deviceScope) ? u.deviceScope : [],
  builtIn: !!u.builtIn,
  twoFA: { enabled: !!(u.twoFA && u.twoFA.enabled), secret: null }, // секрет не отдаём
  theme: u.theme === 'light' ? 'light' : 'dark',
  createdAt: u.createdAt,
});

// ─── Проверки устройств ─────────────────────────────────────────────────────
// Реализация проверок вынесена в модуль checks/deviceChecks.js — здесь только
// тонкие обёртки, подставляющие локальные fetchText/настройки и запись результата.

const checkPing = deviceChecks.checkPing;

async function runDeviceCheck(d) {
  const res = await deviceChecks.runDeviceCheck(d, fetchText, db.settings);
  await applyResult(d, res);
}

async function applyResult(d, res) {
  const now = Date.now();
  const cfg = db.settings;
  d.lastCheck = now;
  d.checking = false;

  if (!res.ok) {
    d.fails = (d.fails || 0) + 1;
    d.history = [...(d.history || []), -1].slice(-48);
    if (d.fails >= cfg.failThreshold && d.status !== 'down') {
      // Устройство ушло в офлайн — фиксируем время начала офлайна
      d.offlineSince = d.offlineSince || now;
      d.status = 'down'; d.latency = null; d.lastChange = now;
      await pushEvent('crit', 'device', `${d.name} (${d.address}) — потеря связи`);
      notify('down', `PLUTO: авария`, `${d.name} (${d.address}) — потеря связь`);
    }
    await saveDb();
    return;
  }

  // Успешный пинг — обновляем lastSuccess
  d.lastSuccess = now;
  
  // Вычисляем время в офлайне за последние 30 дня перед восстановлением
  let offlineDuration30d = d.offlineDuration30d || 0;
  if (d.status === 'down' && d.offlineSince) {
    const offlineTime = now - d.offlineSince;
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    // Добавляем к накопленной длительности, ограничивая 30 днями
    offlineDuration30d = Math.min(thirtyDaysMs, offlineDuration30d + offlineTime);
  }

  const baseline = d.baseline ?? res.latency;
  d.baseline = Math.round((baseline * 0.9 + res.latency * 0.1) * 10) / 10;
  const degraded = res.latency > d.baseline * cfg.degradeFactor && res.latency > cfg.degradeMinMs;
  const status = degraded ? 'degraded' : 'up';
  const prev = d.status;
  d.status = status; d.latency = res.latency; d.fails = 0;
  d.history = [...(d.history || []), res.latency].slice(-48);

  if (prev === 'down') { await pushEvent('ok', 'device', `${d.name} — связь восстановлена`); notify('recover', 'PLUTO: восстановление', `${d.name} снова в строю`); }
  else if (degraded && prev !== 'degraded') { await pushEvent('warn', 'device', `${d.name}: деградация ${res.latency} мс`); notify('degraded', 'PLUTO: деградация', `${d.name}: ${res.latency} мс`); }
  if (status !== prev) d.lastChange = now;
  
  // Сбрасываем таймер офлайна при восстановлении, сохраняем накопленную длительность
  d.offlineSince = null;
  d.offlineDuration30d = offlineDuration30d;
  await saveDb();
}

// ─── Relay-пинги ─────────────────────────────────────────────────────────────
// Реализация вынесена в lib/relay.js: серия ICMP-пакетов на стороне агента
// (min/avg/max/медиана/jitter/потери). RTT устройства = честный локальный
// замер агента (pathMs == latency); путь ядро→хаб измеряется отдельно
// (hubRttMs) и к целям НЕ прибавляется — иначе все IP диапазона получали бы
// одинаковую надбавку и замеры выглядели бы эмулированными.

async function relayPingWrapped(agent, targets) {
  return relayPing(agent, targets, checkPing);
}

// ─── Телеметрия (Netdata / Pluto Agent) ─────────────────────────────────────
// Сбор метрик вынесен в модуль telemetry/collectors.js — здесь только обёртки,
// подставляющие HTTP-клиенты (fetchText / fetchJson).

/** Собирает метрики из Netdata API v2. */
async function collectNetdata(url) {
  return await telemetryCollectors.collectNetdata(url, fetchText);
}

/** Собирает метрики от Pluto Agent (/api/metrics). */
async function collectFromAgent(url) {
  return await telemetryCollectors.collectFromAgent(url, fetchJson);
}

/** Собирает метрики из Glances REST API (glances -w, /api/4/all). */
async function collectGlances(url) {
  return await telemetryCollectors.collectGlances(url, fetchJson);
}

/** JSON-клиент: GET по URL с таймаутом, ответ парсится как JSON. */
function fetchJson(rawUrl, timeoutMs = 7000) {
  return fetchText(rawUrl, timeoutMs).then((txt) => JSON.parse(txt));
}

function parseUptime(s) {
  const m = /(\d+):(\d+):(\d+)/.exec(String(s));
  if (!m) return null;
  return parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseInt(m[3]);
}

/** Собирает телеметрию из доступных источников.
 *  ФИКС: учитывается выбор пользователя в telemetrySource и добавлен источник
 *  Glances — раньше он был обещан в README/UI, но ядро его не собирало. */
async function collectTelemetry(agent) {
  const src = String(agent.telemetrySource || '').trim();
  if (src === 'glances' && agent.glancesUrl) {
    const g = await telemetryCollectors.collectGlances(agent.glancesUrl, fetchJson);
    return { ...g, via: 'glances' };
  }
  if (src === 'netdata' && agent.netdataUrl) {
    const g = await telemetryCollectors.collectNetdata(agent.netdataUrl, fetchText);
    return { ...g, via: 'netdata' };
  }
  // Приоритет по умолчанию: Netdata → Glances → Pluto Agent
  if (agent.netdataUrl) {
    const g = await telemetryCollectors.collectNetdata(agent.netdataUrl, fetchText);
    return { ...g, via: 'netdata' };
  }
  if (agent.glancesUrl) {
    const g = await telemetryCollectors.collectGlances(agent.glancesUrl, fetchJson);
    return { ...g, via: 'glances' };
  }
  if (agent.agentUrl) {
    const g = await telemetryCollectors.collectFromAgent(agent.agentUrl, fetchJson);
    return { ...g, via: 'pluto_agent' };
  }
  throw new Error('Нет доступного источника телеметрии (укажите Netdata URL, Glances URL или Pluto Agent URL)');
}

/** Точка истории телеметрии (сокращённый формат, единый для Netdata и Pluto Agent). */
function netdataPoint(g, t) {
  return { 
    t, 
    cpu: g.cpu ?? null, 
    gpu: g.gpu ?? g.gpuUtil ?? null,
    ram: g.ram ?? null, 
    rx: g.netRx ?? g.rx ?? null, 
    tx: g.netTx ?? g.tx ?? null, 
    cput: g.cput ?? g.cpuTemp ?? null, 
    ssdt: g.ssdt ?? g.ssdTemp ?? null,
    swap: g.swap ?? null,
    diskRead: g.diskRead ?? null,
    diskWrite: g.diskWrite ?? null,
    diskUsed: g.mainFsUsed ?? null,
  };
}

// ─── Уведомления ────────────────────────────────────────────────────────────
// Пункт 23: улучшенная обработка ошибок с логированием по уровням

const notificationLogger = {
  error: (msg, ctx) => console.error(`[pluto][notifications][ERROR] ${msg}`, JSON.stringify(ctx)),
  warn: (msg, ctx) => console.warn(`[pluto][notifications][WARN] ${msg}`, JSON.stringify(ctx)),
  info: (msg, ctx) => console.info(`[pluto][notifications][INFO] ${msg}`, JSON.stringify(ctx)),
};

async function notify(kind, title, body) {
  const n = db.settings.notifications;
  
  // Проверка включённых типов уведомлений (по группам: устройства / агенты / пинги)
  const on = n.on || {};
  const dev = on.device || {};
  const ag = on.agent || {};
  const pg = on.ping || {};
  if (kind === 'down' && dev.down === false) return;
  if (kind === 'degraded' && dev.degraded === false) return;
  if (kind === 'recover' && dev.recover === false) return;
  if (kind === 'agentOff' && ag.agentOff === false) return;
  if (kind === 'agentOn' && ag.agentOn === false) return;
  if (kind === 'threshold' && pg.threshold === false) return;
  if (kind === 'pingDown' && pg.pingDown === false) return;
  if (kind === 'pingRecover' && pg.pingRecover === false) return;

  // Telegram — отправка через модуль notifications/notifier.js (без дублирования кода)
  if (n.telegram.enabled && n.telegram.botToken && n.telegram.chatId) {
    try {
      const notifier = await import('./notifications/notifier.js');
      const sent = await notifier.sendTelegram(n, kind, title, body);
      if (sent) notificationLogger.info('Telegram уведомление отправлено', { kind, title });
    } catch (e) {
      notificationLogger.error('Критическая ошибка при отправке Telegram', {
        kind, title, error: e.message
      });
    }
  }
  // Email уведомления (заготовка для будущей реализации)
  if (n.email.enabled && n.email.smtp && n.email.from && n.email.to) {
    notificationLogger.info('Email уведомление (требуется реализация SMTP)', {
      kind, title, from: n.email.from, to: n.email.to
    });
  }

  // Web Push уведомления
  if (n.push.enabled) {
    try {
      const webpush = await import('./notifications/webpush.js');
      await webpush.sendWebPush(title, body, { tag: `pluto-${kind}` });
      notificationLogger.info('Web Push уведомление отправлено', { kind, title });
    } catch (e) {
      notificationLogger.error('Ошибка отправки Web Push уведомления', {
        kind, title, error: e.message
      });
    }
  }

  // Интеграционные уведомления (Slack, Teams, Discord)
  const integrations = n.integrations || {};
  const hasIntegrations = 
    (integrations.slack?.enabled && integrations.slack.webhookUrl) ||
    (integrations.teams?.enabled && integrations.teams.webhookUrl) ||
    (integrations.discord?.enabled && integrations.discord.webhookUrl);

  if (hasIntegrations) {
    try {
      const integrationNotifier = await import('./notifications/integrations.js');
      await integrationNotifier.sendIntegrationNotification(kind, title, body, integrations);
      notificationLogger.info('Интеграционные уведомления отправлены', { kind, title });
    } catch (e) {
      notificationLogger.error('Ошибка отправки интеграционных уведомлений', {
        kind, title, error: e.message
      });
    }
  }
}
// ─── Витрина (публичная, без входа) ────────────────────────────────────────

function pingAgg(targets) {
  let total = 0, online = 0, sum = 0, cnt = 0, max = null, jit = null;
  for (const t of targets || []) for (const r of t.results || []) {
    total++;
    if (r.alive) {
      online++;
      // для агрегатов берём pathMs (RTT от ядра: локальный замер + путь до агента),
      // если он известен — иначе сырой замер агента
      const eff = r.pathMs != null ? r.pathMs : r.latency;
      if (eff != null) { sum += eff; cnt++; if (max == null || eff > max) max = eff; }
      if (r.jitterMs != null && (jit == null || r.jitterMs > jit)) jit = r.jitterMs;
    }
  }
  return { total, online, offline: total - online, avg: cnt ? Math.round(sum / cnt) : null, max, jitter: jit };
}

function showcaseDevices() {
  return db.devices.filter((d) => d.showcase).map((d) => ({
    name: d.name, type: d.type, address: d.address, status: d.status, latency: d.latency ?? null, lastCheck: d.lastCheck || null,
  }));
}
function showcaseAgents() {
  return db.agents.filter((a) => a.pingsShowcase).map((a) => {
    const st = pingAgg(a.targets);
    const devices = [];
    for (const t of a.targets || []) for (const r of t.results || []) {
      devices.push({
        ip: r.ip, alive: !!r.alive,
        latency: r.pathMs != null ? r.pathMs : (r.latency ?? null),
        localMs: r.latency ?? null, jitterMs: r.jitterMs ?? null, lossPct: r.lossPct ?? null,
      });
    }
    return { name: a.name, ip: a.ip, online: !!a.online, latency: a.latency ?? null, devices, ...st };
  });
}

const SHOWCASE_HTML = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PLUTO — статус</title>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=IBM+Plex+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
body{margin:0;background:#0b0e1a;color:#dfe3f5;font:15px/1.5 'IBM Plex Sans',system-ui,sans-serif;min-height:100vh;position:relative;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;pointer-events:none;background:radial-gradient(60% 50% at 15% 15%,rgba(143,125,240,.10),transparent 70%),radial-gradient(50% 45% at 85% 80%,rgba(123,164,230,.09),transparent 70%)}
body::after{content:"";position:fixed;inset:0;pointer-events:none;opacity:.55;background-image:radial-gradient(1px 1px at 25px 35px,rgba(223,227,245,.6),transparent),radial-gradient(1px 1px at 120px 90px,rgba(223,227,245,.4),transparent),radial-gradient(1.5px 1.5px at 200px 160px,rgba(143,125,240,.5),transparent);background-size:340px 340px;animation:drift 240s linear infinite}
@keyframes drift{from{transform:translate3d(0,0,0)}to{transform:translate3d(-340px,-170px,0)}}
.wrap{position:relative;max-width:760px;margin:0 auto;padding:40px 20px 56px}
.brand{display:flex;align-items:baseline;gap:14px;margin-bottom:2px}
h1{font-family:'Space Grotesk',sans-serif;font-size:26px;font-weight:700;letter-spacing:.24em;margin:0;color:#8f7df0}
.live{display:inline-flex;align-items:center;gap:7px;font:600 11px 'JetBrains Mono',monospace;color:#55c795;text-transform:uppercase;letter-spacing:.12em}
.live i{width:7px;height:7px;border-radius:50%;background:#55c795;animation:pulse 2s ease-in-out infinite}
@keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(85,199,149,.5)}50%{box-shadow:0 0 0 6px rgba(85,199,149,0)}}
.sub{font-size:12.5px;color:#8b93b8;margin:0 0 30px}
.sec{display:flex;align-items:center;gap:10px;margin:26px 0 12px;font:700 12px 'JetBrains Mono',monospace;letter-spacing:.18em;text-transform:uppercase;color:#aeb6d8}
.sec::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,#242b4a,transparent)}
.cnt{font:600 11px 'JetBrains Mono',monospace;color:#8f7df0;background:rgba(143,125,240,.12);border:1px solid rgba(143,125,240,.3);border-radius:999px;padding:1px 9px}
.row{display:flex;align-items:center;gap:12px;padding:13px 16px;border:1px solid #242b4a;border-radius:10px;background:rgba(18,22,42,.85);margin-bottom:9px;transition:transform .15s ease,border-color .15s ease}
.row:hover{transform:translateY(-2px);border-color:rgba(143,125,240,.45)}
.dot{width:10px;height:10px;border-radius:50%;flex:none}
.up{background:#55c795;box-shadow:0 0 9px #55c79588}
.down{background:#e07a80;box-shadow:0 0 9px #e07a8088}
.degraded{background:#dfa65e;box-shadow:0 0 9px #dfa65e88}
.unknown{background:#8b93b8}
.name{font-weight:600;font-size:14.5px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.type{font:600 10px 'JetBrains Mono',monospace;color:#8b93b8;text-transform:uppercase}
.addr{font:12px 'JetBrains Mono',monospace;color:#aeb6d8}
.lat{font:600 13px 'JetBrains Mono',monospace;color:#5fc6d8;width:76px;text-align:right}
.stats{display:flex;gap:8px;flex-wrap:wrap}
.chip{font:600 11px 'JetBrains Mono',monospace;padding:3px 9px;border-radius:7px;border:1px solid #242b4a;background:rgba(11,14,26,.6);color:#aeb6d8}
.chip .ok{color:#55c795}.chip .warn{color:#dfa65e}.chip .bad{color:#e07a80}.chip .info{color:#5fc6d8}
.empty{color:#8b93b8;text-align:center;padding:48px 0;font-size:13.5px}
.devs{display:flex;flex-wrap:wrap;gap:6px;margin:-2px 0 10px;padding:0 16px 12px}
.dev{font:600 10.5px 'JetBrains Mono',monospace;color:#55c795;background:rgba(85,199,149,.08);border:1px solid rgba(85,199,149,.25);border-radius:6px;padding:2px 7px}
.dev.off{color:#e07a80;background:rgba(224,122,128,.08);border-color:rgba(224,122,128,.3);text-decoration:line-through}
.upd{font:11px 'JetBrains Mono',monospace;color:#8b93b8;text-align:right;margin-top:20px}
@media(max-width:560px){.addr{display:none}}
</style></head><body><div class="wrap">
<div class="brand"><h1>PLUTO</h1><span class="live"><i></i>online</span></div>
<p class="sub">Публичный статус инфраструктуры · обновление каждые 10 с</p>
<div id="list"><div class="empty">Загрузка…</div></div>
<div class="upd" id="upd"></div></div>
<script>
const STATUS={up:['В сети','up'],down:['Авария','down'],degraded:['Деградация','degraded'],unknown:['Ожидание','unknown']};
const esc=(s)=>String(s==null?'':s).replace(/</g,'&lt;');
async function tick(){
  try{
    const r=await fetch('/api/showcase');const d=await r.json();
    const el=document.getElementById('list');
    const devs=d.devices||[],ags=d.agents||[];
    if(!devs.length&&!ags.length){el.innerHTML='<div class="empty">Нет устройств на витрине</div>';}
    else{
      let html='';
      if(devs.length){
        html+='<div class="sec">Устройства <span class="cnt">'+devs.length+'</span></div>';
        html+=devs.map(x=>{const cls=(STATUS[x.status]||STATUS.unknown)[1];
          return '<div class="row"><span class="dot '+cls+'"></span><span class="name">'+esc(x.name)+'</span>'+
          '<span class="type">'+esc(x.type)+'</span><span class="addr">'+esc(x.address)+'</span>'+
          '<span class="lat">'+(x.latency==null?'—':x.latency+' мс')+'</span></div>';}).join('');
      }
      if(ags.length){
        html+='<div class="sec">Статус агентов <span class="cnt">'+ags.length+'</span></div>';
        html+=ags.map(x=>{const cls=x.online?'up':'down';
          return '<div class="row"><span class="dot '+cls+'"></span><span class="name">'+esc(x.name)+'</span>'+
          '<span class="addr">'+esc(x.ip)+'</span><span class="stats">'+
          '<span class="chip">всего <b>'+x.total+'</b></span>'+
          '<span class="chip"><b class="'+(x.onlineCount?'ok':'bad')+'">'+x.onlineCount+'</b> онлайн</span>'+
          (x.offline?'<span class="chip"><b class="bad">'+x.offline+'</b> офлайн</span>':'')+
          '</span></div>'+(x.devices&&x.devices.length?'<div class="devs">'+x.devices.map(dd=>'<span class="dev'+(dd.alive?'':' off')+'" title="'+esc(dd.ip)+(dd.lossPct?' · потери '+dd.lossPct+'%':'')+'">'+esc(dd.ip)+' '+(dd.alive?'✓':'×')+'</span>').join('')+'</div>':'')+';}).join('');
      }
      el.innerHTML=html;
    }
    document.getElementById('upd').textContent='обновлено '+new Date().toLocaleTimeString('ru-RU');
  }catch(e){}
}
tick();setInterval(tick,10000);
</script></body></html>`;

let showcaseServer = null;
function startShowcase() {
  stopShowcase();
  const port = parseInt(process.env.SHOWCASE_PORT, 10) || db.settings.showcase.port || 8081;
  showcaseServer = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/api/showcase') return json(res, 200, { devices: showcaseDevices(), agents: showcaseAgents() });
    if (url.pathname === '/' || url.pathname === '/index.html') return text(res, 200, SHOWCASE_HTML, 'text/html; charset=utf-8');
    return text(res, 404, 'not found');
  });
  showcaseServer.on('error', (e) => console.error(`[pluto] витрина: порт ${port} —`, e.message));
  showcaseServer.listen(port, () => console.log(`[pluto] витрина (публичная, без входа): http://0.0.0.0:${port}`));
}
function stopShowcase() {
  if (showcaseServer) { try { showcaseServer.close(); } catch { /* уже закрыт */ } showcaseServer = null; }
}

// ─── Планировщик (с ограничением параллелизма) ─────────────────────────────

const MAX_CONCURRENT = 8;
let running = 0;
const queue = [];

function runNext() {
  while (running < MAX_CONCURRENT && queue.length) {
    const task = queue.shift();
    running++;
    task().finally(() => { running--; runNext(); });
  }
}

async function scheduleDeviceCheck(d) {
  d.checking = true;
  await runDeviceCheck(d);
}

setInterval(() => {
  const now = Date.now();
  for (const d of db.devices) {
    if (d.checking) continue;
    const iv = Math.max(5, d.interval || 60) * 1000;
    if (now - (d.lastCheck || 0) >= iv) {
      queue.push(() => scheduleDeviceCheck(d));
    }
  }

  // Принудительный опрос агентов с тегом "VideoSRV" каждые 20 секунд
  const barsInterval = 20 * 1000;
  for (const a of db.agents) {
    if (a.tags && a.tags.includes('VideoSRV')) {
      // ГОНКА-ФИКС: не ставим в очередь повторный pollAgent, если предыдущий
      // ещё выполняется (polling===true) — иначе параллельные опросы одного
      // агента перезаписывали targets/latHist и дублировали события пингов.
      if (!a.polling && now - (a.lastPoll || 0) >= barsInterval) {
        a.lastPoll = now;
        queue.push(() => pollAgent(a));
      }
    }
  }

  const aiv = Math.max(10, db.settings.intervals.agent || 30) * 1000;
  for (const a of db.agents) {
    if (a.tags && a.tags.includes('VideoSRV')) continue; // уже добавлен выше
    if (!a.polling && now - (a.lastPoll || 0) >= aiv) {
      a.lastPoll = now;
      queue.push(() => pollAgent(a));
    }
  }
  runNext();
}, 1000);

async function pollAgent(agent) {
  const now = Date.now();
  // wasOnline: реальное прежнее состояние. Для неизвестного (undefined после
  // первого опроса/рестарта) считаем «как сейчас», чтобы не генерировать
  // ложные события «в сети»/«недоступен» при отсутствии предыдущего значения.
  const wasOnline = agent.online === undefined ? null : !!agent.online;
  agent.polling = true;
  try {
    await pollAgentInner(agent, now, wasOnline);
  } finally {
    agent.polling = false;
  }
}

async function pollAgentInner(agent, now, wasOnline) {

  // 1) пинг до ПК (uptime / доступность)
  const ping = await checkPing(agent.ip, db.settings.timeoutMs || 3000);
  agent.online = ping.ok;
  agent.latency = ping.ok ? ping.latency : null;
  if (ping.ok) { agent.lastSeen = now; if (!agent.onlineSince) agent.onlineSince = now; }
  else agent.onlineSince = 0;
  agent.latHist = [...(agent.latHist || []), { t: now, ms: ping.ok ? ping.latency : null }].slice(-480);
  if (wasOnline !== null) {
    if (ping.ok && !wasOnline) { await pushEvent('ok', 'agent', `Агент «${agent.name}» в сети`); notify('agentOn', 'PLUTO: агент в сети', agent.name); }
    if (!ping.ok && wasOnline) { await pushEvent('warn', 'agent', `Агент «${agent.name}» недоступен`); notify('agentOff', 'PLUTO: агент офлайн', agent.name); }
  }

  // 2) relay-пинги локальных устройств. Стабильность: при сбое relay
  //    сохраняем последний успешный результат, чтобы не «мигало».
  if (agent.relayUrl && (agent.pingTargets || []).length) {
    const out = [];
    const pingEvents = []; // события пингов: отправляем после forEach (await внутри callback недопустим)
    let anyOk = false;
    for (const tgt of agent.pingTargets) {
      const rangeStr = typeof tgt === 'string' ? tgt : (tgt.range || '');
      const targetName = typeof tgt === 'object' && tgt.name ? tgt.name : '';
      const ips = expandTargets(rangeStr);
      const results = await relayPingWrapped(agent, ips);
      if (results.length) anyOk = true;
      // Ищем предыдущие результаты по range или имени цели
      const prev = (agent.targets || []).find((t) => t.range === rangeStr || t.target === rangeStr || t.name === targetName);
      // Если нет новых результатов, используем предыдущие (сохраняем lastSuccess)
      const finalResults = results.length ? results : (Array.isArray(prev?.results) ? prev.results : []);
      
      // Для офлайн-устройств сохраняем lastSuccess и обновляем offlineSince/offlineDuration30d
      if (finalResults.length && Array.isArray(finalResults)) {
        finalResults.forEach((r, idx) => {
          // Сохраняем lastSuccess из предыдущих результатов если устройство офлайн и у него нет lastSuccess
          // Это нужно чтобы при отключении устройства не показывало 0 вместо даты последнего пинга
          if (!r.alive && r.lastSuccess === undefined && Array.isArray(prev?.results) && prev.results[idx] && prev.results[idx].lastSuccess > 0) {
            r.lastSuccess = prev.results[idx].lastSuccess;
          }
          
          // Обновляем offlineSince для устройств в офлайне
          const prevR = Array.isArray(prev?.results) ? prev.results[idx] : undefined;
          if (!r.alive) {
            // Если устройство уже было в офлайне, сохраняем время начала
            if (prevR && !prevR.alive && prevR.offlineSince) {
              r.offlineSince = prevR.offlineSince;
            } else if (!r.offlineSince) {
              // Устройство только что ушло в офлайн
              r.offlineSince = now;
            }
            
            // Копируем накопленную длительность офлайна
            if (prev?.results?.[idx]?.offlineDuration30d) {
              r.offlineDuration30d = prev.results[idx].offlineDuration30d;
            }

            // История активности (журнал пингов): пишем при КАЖДОМ переходе online→offline,
            // независимо от флагов уведомлений (_pingNotified). Иначе после первого
            // перехода события переставали записываться (recordPingState сам отсекает дубли).
            void recordPingState(db, agent.id, hubNameOf(agent), rangeStr, targetName, r.ip || r.host || r.addr || '', false, now);

            // Уведомления группы «Пинги агентов»: устройство ушло в офлайн
            const wasAlivePrev = prevR ? prevR.alive !== false : true;
            if (wasAlivePrev && !r._pingNotified) {
              r._pingNotified = true;
              pingEvents.push({ level: 'warn', title: `Пинг агента «${agent.name}»: ${r.ip || r.host || r.addr || 'устройство'} недоступен`, kind: 'pingDown', msg: `Агент «${agent.name}»: устройство ${r.ip || r.host || r.addr || ''} недоступно` });
            }
          } else {
            // История активности (журнал пингов): пишем при КАЖДОМ возврате в онлайн,
            // даже если предыдущее состояние не сохранилось (перезапуск сервера,
            // пустой prev, смена порядка целей) — дубли отсекает recordPingState.
            void recordPingState(db, agent.id, hubNameOf(agent), rangeStr, targetName, r.ip || r.host || r.addr || '', true, now);

            // Устройство восстановилось — вычисляем длительность офлайна
            const wasOfflinePrev = prevR?.alive === false || !!prevR?.offlineSince;
            if (wasOfflinePrev || r._pingNotified) {
              pingEvents.push({ level: 'ok', title: `Пинг агента «${agent.name}»: ${r.ip || r.host || r.addr || 'устройство'} снова в сети`, kind: 'pingRecover', msg: `Агент «${agent.name}»: устройство ${r.ip || r.host || r.addr || ''} восстановлено` });
            }
            r._pingNotified = false;
            if (r.offlineSince) {
              const offlineTime = now - r.offlineSince;
              const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
              r.offlineDuration30d = Math.min(thirtyDaysMs, (r.offlineDuration30d || 0) + offlineTime);
              r.offlineSince = null;
            }
          }
        });
      }
      
      for (const ev of pingEvents.splice(0)) {
        await pushEvent(ev.level, 'agent', ev.title);
        notify(ev.kind, 'PLUTO: пинг агента', ev.msg);
      }

      out.push({ target: targetName || rangeStr, name: targetName, range: rangeStr, lastCheck: now, results: finalResults });
    }
    agent.targets = out;
    // первичное заполнение истории пингов текущими состояниями устройств
    seedPingHistoryFromAgents(db);
  }

  // 3) Телеметрия (Netdata / Glances / Pluto Agent, отдельный интервал, хранение 30 дней)
  const giv = Math.max(10, db.settings.intervals.netdata || 20) * 1000;
  // ГЛЮК-ФИКС: агент с заполненным glancesUrl больше не игнорировался ядром
  const hasTelemetry = !!agent.netdataUrl || !!agent.agentUrl || !!agent.glancesUrl;
  if (hasTelemetry && now - (agent.lastNetdata || 0) >= giv) {
    agent.lastNetdata = now;
    try {
      const g = await collectTelemetry(agent);
      // Сохраняем снимок телеметрии с расширенными метриками
      agent.netdataLatest = {
        t: now, cpu: g.cpu, cpuCores: g.cpuCores || [], gpu: g.gpu, gpuTemp: g.gpuTemp,
        ram: g.ram, ramUsedGB: g.ramUsedGB, ramTotalGB: g.ramTotalGB, swap: g.swap,
        load1: g.load1, load5: g.load5, load15: g.load15, cput: g.cput, ssdt: g.ssdt,
        hddTemp: g.hddTemp, disks: g.disks || [], adapters: g.adapters || [],
        mainAdapter: g.mainAdapter, rx: g.rx, tx: g.tx, sensors: g.sensors || [],
        uptimeSec: g.uptimeSec, mainFsUsed: g.mainFsUsed, diskRead: g.diskRead,
        diskWrite: g.diskWrite, fanSpeed: g.fanSpeed, battery: g.battery,
        batteryTimeLeft: g.batteryTimeLeft, batteryIsCharging: g.batteryIsCharging,
        wifiSSID: g.wifiSSID, wifiQuality: g.wifiQuality, wifiSignal: g.wifiSignal,
        wifiBitrate: g.wifiBitrate, processes: g.processes || [], containers: g.containers || [],
        cloudProvider: g.cloudProvider, via: g.via,
        // Расширенные метрики из collectors.js
        cpuUser: g.cpuUser, cpuSystem: g.cpuSystem, cpuIowait: g.cpuIowait,
        cpuSoftirq: g.cpuSoftirq, cpuGuest: g.cpuGuest,
        ramUsed: g.ramUsed, ramTotal: g.ramTotal, ramCached: g.ramCached, ramBuffers: g.ramBuffers,
        swapUsed: g.swapUsed, swapTotal: g.swapTotal,
        diskCount: g.diskCount, diskTotalSpace: g.diskTotalSpace, diskUsedSpace: g.diskUsedSpace,
        cpuTemp: g.cpuTemp, ssdTemp: g.ssdTemp, gpuUtil: g.gpuUtil,
        gpuMemUsed: g.gpuMemUsed, gpuMemTotal: g.gpuMemTotal,
      };
      // Добавляем точку в историю (сокращённая версия)
      const pt = netdataPoint(g, now);
      agent.netdata = [...(agent.netdata || []), pt].slice(-4320); // 30 дней при 20 сек интервале
      agent.netdataError = null;

      // ГЛЮК-ФИКС + новая функция: сверка WMI с LibreHardwareMonitor / AIDA64.
      // Пишет agent.hardware / hardwareHistory; события расхождения — через pushEvent.
      try { await checkAgentHardware(agent, fetchText); } catch (e) {
        console.warn(`[pluto][hardware] сверка не выполнена для «${agent.name}»: ${e.message}`);
      }
    } catch (e) {
      agent.netdataError = 'Телеметрия: ' + (e.message || 'ошибка');
      console.log(`[Netdata] Ошибка сбора телеметрии для агента ${agent.name}: ${e.message}`);
    }
    // единый канал для UI: glances*-алиасы синхронизируются ВСЕГДА (в т.ч. после
    // ошибки), иначе страница «Статистика» показывала устаревший снимок как актуальный
    agent.glancesLatest = agent.netdataLatest || null;
    agent.glances = agent.netdata || [];
    agent.glancesError = agent.netdataError;
    agent.lastGlances = agent.lastNetdata || 0;
  }
  // 3b) Статистика количества дисков большой емкости (>= 1TB) для агентов с тегом "VideoSRV".
  // ФИКС: раньше этот блок оказался вне try/catch после вставки нового catch —
  // переменная g была не видна (ReferenceError), а структура функций была битой.
  if (hasTelemetry && !agent.netdataError) {
    const last = agent.netdataLatest;
    const isBarsAgent = agent.tags && agent.tags.includes('VideoSRV');
    if (last && Array.isArray(last.disks)) {
      // Фильтруем диски: только >= 1TB, не системный и не SSD/NVMe
      const largeDisks = last.disks.filter((d) => {
        const isSystemDisk = d.mnt === '/' || /^[A-Za-z]:\\?$/.test(d.mnt || '');
        const isLargeCapacity = d.sizeGB != null && d.sizeGB >= 1000;
        const isSSDorNVMe = /ssd|nvme/i.test(d.mnt || '') || /ssd|nvme/i.test(d.device || '');
        return !isSystemDisk && isLargeCapacity && !isSSDorNVMe;
      });
      const currentDiskCount = largeDisks.length;

      // Для агентов с тегом "VideoSRV" проверяем уменьшение количества дисков
      if (isBarsAgent) {
        const prevDiskCount = agent._lastDiskCount ?? null;
        if (prevDiskCount != null && currentDiskCount > 0 && currentDiskCount < prevDiskCount) {
          await pushEvent('crit', 'agent', `Агент «${agent.name}»: уменьшение количества дисков большой емкости (${prevDiskCount} → ${currentDiskCount})`);
          notify('threshold', 'PLUTO: Диски', `Агент «${agent.name}»: уменьшение количества дисков >= 1TB с ${prevDiskCount} до ${currentDiskCount}`);
        }
        agent._lastDiskCount = currentDiskCount;
      }
    }
  }

  await saveDb();
}

// expandTargets / isTarget — единая реализация в lib/http.js (импортируется выше),
// поддерживает IP, диапазон x.y.z.a-b, подсеть /24 и выборочные хосты «x.y.z.0/24:5,77,100».

// ─── Зеркало (push снапшота на read-only копию) ────────────────────────────
// ФИКС: интервал больше не «замерает» — он был зафиксирован в setInterval при
// старте процесса; теперь таймер пересоздаётся после каждого сохранения настроек.

let mirrorTimer = null;
function pushMirrorSnapshot() {
  const m = db.settings.mirror;
  if (!m || !m.enabled || !m.url || !m.secret) return Promise.resolve(false);
  const snap = {
    ts: Date.now(), version: VERSION,
    devices: showcaseDevices(), agents: showcaseAgents(),
  };
  return fetch(String(m.url).replace(/\/+$/, '') + '/api/mirror/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Mirror-Secret': m.secret },
    body: JSON.stringify(snap),
  }).then(() => true).catch(() => false);
}
function restartMirrorTimer() {
  if (mirrorTimer) clearInterval(mirrorTimer);
  const iv = Math.max(30, db.settings.mirror?.interval || 60) * 1000;
  mirrorTimer = setInterval(() => { void pushMirrorSnapshot(); }, iv);
}
restartMirrorTimer();

// ─── Авто-отчет SLA (генерация и выгрузка по расписанию) ───────────────────

let lastSlaReportRun = 0;
setInterval(() => {
  const cfg = db.settings.slaReport;
  if (!cfg || !cfg.enabled || !cfg.outputPath) return;
  
  const now = new Date();
  const currentHour = now.getHours();
  const currentDayOfWeek = now.getDay(); // 0=воскресенье
  const currentDayOfMonth = now.getDate(); // 1-31
  
  // Проверяем расписание
  let shouldRun = false;
  if (cfg.schedule === 'daily') {
    shouldRun = currentHour === cfg.hour && now.getMinutes() === 0;
  } else if (cfg.schedule === 'weekly') {
    shouldRun = currentHour === cfg.hour && now.getMinutes() === 0 && currentDayOfWeek === (cfg.dayOfWeek ?? 0);
  } else if (cfg.schedule === 'monthly') {
    shouldRun = currentHour === cfg.hour && now.getMinutes() === 0 && currentDayOfMonth === (cfg.dayOfMonth ?? 1);
  }
  
  // Не запускать дважды в течение одного часа
  if (shouldRun && Date.now() - lastSlaReportRun < 3600000) shouldRun = false;
  
  if (shouldRun) {
    lastSlaReportRun = Date.now();
    generateAndSaveSlaReport(cfg.outputPath).catch(err => {
      console.error('[pluto] ошибка генерации SLA-отчета:', err.message);
    });
  }
}, 60000); // Проверка каждую минуту

async function generateAndSaveSlaReport(outputPath) {
  try {
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    
    // Создаём папку если не существует
    fsMod.mkdirSync(outputPath, { recursive: true });
    
    const now = new Date();
    const dateStr = now.toISOString().split('T')[0];
    const fileName = `SLA-${dateStr}.csv`;
    const filePath = pathMod.join(outputPath, fileName);
    
    // Генерируем SLA данные за последние 30 дней
    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const slaData = db.devices.map(d => {
      const history = d.history || [];
      const totalChecks = history.length;
      const failedChecks = history.filter(h => h === -1).length;
      const uptimePct = totalChecks > 0 ? ((totalChecks - failedChecks) / totalChecks) * 100 : 100;
      const downCount = history.filter((h, i) => h === -1 && (i === 0 || history[i-1] !== -1)).length;
      const validLatencies = history.filter(h => h !== -1 && h != null);
      const avgLatency = validLatencies.length > 0 ? validLatencies.reduce((a, b) => a + b, 0) / validLatencies.length : null;
      
      return {
        id: d.id,
        name: d.name,
        type: d.type,
        uptimePct: Math.round(uptimePct * 100) / 100,
        downCount,
        avgLatency: avgLatency !== null ? Math.round(avgLatency * 100) / 100 : null,
        periodStart: thirtyDaysAgo,
        periodEnd: Date.now(),
      };
    });
    
    // Формируем CSV
    const csvHeader = 'ID,Name,Type,Uptime %,Down Count,Avg Latency,Period Start,Period End';
    const csvRows = slaData.map(d => 
      `${d.id},"${d.name.replace(/"/g, '""')}",${d.type},${d.uptimePct},${d.downCount},${d.avgLatency !== null ? d.avgLatency : ''},${new Date(d.periodStart).toISOString()},${new Date(d.periodEnd).toISOString()}`
    );
    const csvContent = [csvHeader, ...csvRows].join('\n');
    
    fsMod.writeFileSync(filePath, csvContent, 'utf8');
    console.log(`[pluto] SLA-отчет сохранен: ${filePath}`);
    await pushEvent('info', 'system', `SLA-отчет сгенерирован: ${fileName}`);
  } catch (err) {
    console.error('[pluto] ошибка генерации SLA-отчета:', err.message);
    await pushEvent('crit', 'system', `Ошибка генерации SLA-отчета: ${err.message}`);
  }
}

// ─── HTTP-сервер и REST API ────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const method = req.method;

  try {
    // ── публичные маршруты ──
    if (p === '/api/health') {
      const health = await getHealthStatus();
      return json(res, health.status === 'healthy' ? 200 : (health.status === 'degraded' ? 206 : 503), health);
    }
    if (p === '/api/version') return json(res, 200, { version: VERSION });

    // список пингуемых устройств для фильтров страницы «История пингов»
    // (доступ проверяется на самом запросе истории ниже)
    if (p === '/api/ping-history/devices' && method === 'GET') {
      // список всех пингуемых устройств с текущим состоянием (для фильтров страницы)
      const items = [];
      for (const a of db.agents || []) {
        for (const t of a.targets || []) {
          for (const r of t.results || []) {
            items.push({
              agentId: a.id, agentName: a.name,
              range: t.range || '', target: t.name || t.target || '',
              ip: r.ip, alive: !!r.alive, latency: r.latency ?? null,
              lastSuccess: r.lastSuccess ?? null, offlineSince: r.offlineSince ?? null,
            });
          }
        }
      }
      return json(res, 200, { devices: items });
    }

    if (p === '/api/auth/login' && method === 'POST') {
      // Применяем rate limiter для защиты от brute-force (пункт 1)
      loginRateLimiter(req, res, async () => {
        const b = await readBody(req);
        const u = db.users.find((x) => x.login.toLowerCase() === String(b.login || '').toLowerCase());
        if (!u || !verifyPass(String(b.pass || ''), u.passHash)) {
          await pushEvent('warn', 'auth', `Неудачная попытка входа: ${b.login || 'unknown'}`);
          return json(res, 401, { error: 'Неверный логин или пароль' });
        }
        await pushEvent('info', 'auth', `Успешный вход пользователя: ${u.login}`);
        const token = await issueSession(u.id);
        return json(res, 200, { token, user: publicUser(u) });
      });
      return;
    }

    // ── статика веб-консоли (без авторизации) ──
    if (method === 'GET' && !p.startsWith('/api/')) {
      let file = path.normalize(path.join(WEB_DIR, p === '/' ? 'index.html' : p));
      if (!file.startsWith(WEB_DIR)) return json(res, 403, { error: 'forbidden' });
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(WEB_DIR, 'index.html');
      if (!fs.existsSync(file)) return text(res, 200, 'PLUTO Core работает. Веб-консоль не найдена.', 'text/plain; charset=utf-8');
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable' });
      return fs.createReadStream(file).pipe(res);
    }

    // ── авторизация ──
    const user = authUser(req);
    if (!user) return json(res, 401, { error: 'Требуется авторизация' });
    const isAdmin = user.role === 'admin';

    // ── история активности: доступ по пункту меню «История активности» (admin — всегда) ──
    if (p === '/api/ping-history' && method === 'GET') {
      if (!isAdmin && !(Array.isArray(user.menuScope) && user.menuScope.includes('ping-history'))) {
        return json(res, 403, { error: 'Нет доступа к разделу «История активности»' });
      }
      const q = url.searchParams;
      const r = queryPingHistory(db, {
        agentId: q.get('agentId') || undefined,
        range: q.get('range') ?? undefined,
        ip: q.get('ip') || undefined,
        days: parseInt(q.get('days') || '30', 10),
      });
      return json(res, 200, r);
    }

    // ── полная очистка истории активности (события + суточные агрегаты, только админ) ──
    if (p === '/api/ping-history/clear' && method === 'POST' && isAdmin) {
      const removed = clearPingHistory(db);
      await saveDb();
      await pushEvent('warn', 'system', `История активности полностью очищена (админ: ${user.login}): событий ${removed.events}, суточных записей ${removed.daily}`);
      return json(res, 200, { ok: true, ...removed });
    }

    if (p === '/api/auth/me') return json(res, 200, publicUser(user));

    // ── пользователи (только админ) ──
    if (p === '/api/users' && method === 'POST' && isAdmin) {
      const b = await readBody(req);
      const login = String(b.login || '').trim().toLowerCase();
      const name = String(b.name || '').trim();
      if (!login) return json(res, 400, { error: 'Укажите логин' });
      if (!name) return json(res, 400, { error: 'Укажите имя' });
      const dup = db.users.find((x) => x.login.toLowerCase() === login && x.id !== b.id);
      if (dup) return json(res, 400, { error: 'Такой логин уже занят' });

      const menuScope = Array.isArray(b.menuScope) ? b.menuScope.map(String) : [];
      const deviceScope = Array.isArray(b.deviceScope) ? b.deviceScope.map(String) : [];
      const twoFA = b.twoFA && typeof b.twoFA === 'object'
        ? { enabled: !!b.twoFA.enabled, secret: b.twoFA.secret || null }
        : { enabled: false, secret: null };

      const existing = b.id ? db.users.find((x) => x.id === b.id) : null;
      const theme = b.theme === 'light' ? 'light' : 'dark';
      let saved;
      if (existing) {
        // Обновление: пароль меняем только если прислан непустой
        existing.name = name;
        existing.role = b.role === 'admin' ? 'admin' : 'viewer';
        existing.menuScope = menuScope;
        existing.deviceScope = deviceScope;
        existing.twoFA = twoFA;
        existing.theme = theme;
        if (b.password && String(b.password).length > 0) existing.passHash = hashPass(String(b.password));
        saved = existing;
        await pushEvent('info', 'system', `Пользователь «${name}» обновлён (админ: ${user.login})`);
      } else {
        if (!b.password || String(b.password).length < 4) return json(res, 400, { error: 'Пароль от 4 символов' });
        saved = {
          id: uid('u'), login, name,
          role: b.role === 'admin' ? 'admin' : 'viewer',
          menuScope, deviceScope,
          builtIn: false, twoFA,
          theme,
          passHash: hashPass(String(b.password)),
          createdAt: Date.now(),
        };
        db.users.push(saved);
        await pushEvent('info', 'system', `Создан пользователь «${name}» (${login}, роль: ${saved.role})`);
      }
      await saveDb();
      return json(res, 200, publicUser(saved));
    }

    const um = p.match(/^\/api\/users\/([^/]+)$/);
    if (um && method === 'DELETE' && isAdmin) {
      const target = db.users.find((x) => x.id === um[1]);
      if (!target) return json(res, 404, { error: 'Пользователь не найден' });
      if (target.builtIn) return json(res, 400, { error: 'Системного администратора удалить нельзя' });
      if (target.id === user.id) return json(res, 400, { error: 'Нельзя удалить самого себя' });
      db.users = db.users.filter((x) => x.id !== um[1]);
      db.sessions = (db.sessions || []).filter((s) => s.userId !== um[1]);
      await pushEvent('warn', 'system', `Пользователь «${target.name}» удалён (админ: ${user.login})`);
      await saveDb();
      return json(res, 200, { ok: true });
    }

    if (p === '/api/state' && method === 'GET') {
      const deviceScope = Array.isArray(user.deviceScope) ? user.deviceScope : [];
      const menuScope = Array.isArray(user.menuScope) ? user.menuScope : [];
      const devices = isAdmin ? db.devices : db.devices.filter((d) => deviceScope.includes(d.type));
      const agentsRaw = isAdmin || menuScope.includes('agents') ? db.agents : [];
      const agents = agentsRaw.map((a) => ({
        id: a.id, name: a.name, ip: a.ip, relayUrl: a.relayUrl || '', netdataUrl: a.netdataUrl || '', agentUrl: a.agentUrl || '',
        pingTargets: a.pingTargets || [], targets: a.targets || [], tags: a.tags || [],
        favorite: !!a.favorite, pingsFavorite: !!a.pingsFavorite, pingsShowcase: !!a.pingsShowcase,
        statsView: a.statsView === 'bars' || a.statsView === 'ws' ? a.statsView : '',
        online: !!a.online, latency: a.latency ?? null,
        onlineSince: a.onlineSince || 0, lastSeen: a.lastSeen || 0, lastPoll: a.lastPoll || 0,
        lastNetdata: a.lastNetdata || 0, netdataError: a.netdataError || null,
        netdataLatest: a.netdataLatest || null, netdata: (a.netdata || []).slice(-120),
        latHist: (a.latHist || []).slice(-120), createdAt: a.createdAt,
      }));
      return json(res, 200, { devices, agents, tags: db.tags, events: (db.events || []).slice().sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 100), settings: db.settings, users: isAdmin ? db.users.map(publicUser) : undefined });
    }

    // ── устройства ──
    if (p === '/api/devices' && method === 'DELETE' && isAdmin) {
      const removed = db.devices.length;
      db.devices = [];
      await pushEvent('warn', 'system', `Очищен список устройств: удалено ${removed} шт.`);
      await saveDb();
      return json(res, 200, { ok: true, removed });
    }
    if (p === '/api/devices' && method === 'POST' && isAdmin) {
      const b = await readBody(req);
      const d = {
        id: uid(), name: String(b.name || '').trim() || b.address, type: b.type || 'ping', address: String(b.address || '').trim(),
        port: b.port ?? null, path: b.path || '', method: b.method ?? null, body: b.body ?? null,
        interval: Math.max(5, parseInt(b.interval, 10) || 60),
        tags: Array.isArray(b.tags) ? b.tags : [], favorite: !!b.favorite, showcase: !!b.showcase,
        status: 'unknown', latency: null, baseline: null, history: [], fails: 0,
        lastCheck: 0, lastChange: Date.now(), checking: false, approx: false, createdAt: Date.now(),
      };
      db.devices.push(d);
      await pushEvent('info', 'device', `Добавлено устройство «${d.name}» (${d.address})`);
      await saveDb();
      queue.push(() => scheduleDeviceCheck(d)); runNext();
      return json(res, 200, d);
    }
    let m = p.match(/^\/api\/devices\/([^/]+)$/);
    if (m && isAdmin) {
      const d = db.devices.find((x) => x.id === m[1]);
      if (!d) return json(res, 404, { error: 'устройство не найдено' });
      if (method === 'PUT' || method === 'PATCH') {
        const b = await readBody(req);
        for (const k of ['name', 'type', 'address', 'port', 'path', 'method', 'body', 'interval', 'tags', 'favorite', 'showcase']) if (k in b) d[k] = b[k];
        await saveDb();
        return json(res, 200, d);
      }
      if (method === 'DELETE') {
        db.devices = db.devices.filter((x) => x.id !== d.id);
        await pushEvent('info', 'device', `Устройство «${d.name}» удалено`);
        await saveDb();
        return json(res, 200, { ok: true });
      }
    }
    m = p.match(/^\/api\/devices\/([^/]+)\/check$/);
    if (m && method === 'POST') {
      const d = db.devices.find((x) => x.id === m[1]);
      if (!d) return json(res, 404, { error: 'устройство не найдено' });
      await runDeviceCheck(d);
      return json(res, 200, { ok: d.status !== 'down', latency: d.latency });
    }
    // Тестовое уведомление — реальная отправка по настроенным каналам (Telegram/Push/Email).
    if (p === '/api/notifications/test' && method === 'POST' && isAdmin) {
      await notify('recover', 'PLUTO: тестовое уведомление', 'Проверка каналов уведомлений из раздела «Настройки».');
      return json(res, 200, { ok: true });
    }

    // ── агенты ──
    if (p === '/api/agents' && method === 'POST' && isAdmin) {
      const b = await readBody(req);
      const ip = String(b.ip || '').trim();
      const a = {
        id: uid(), name: String(b.name || '').trim() || ('ПК ' + ip), ip,
        relayUrl: String(b.relayUrl || '').trim(),
        netdataUrl: String(b.netdataUrl || '').trim() || undefined,
        agentUrl: String(b.agentUrl || '').trim() || undefined,
        pingTargets: Array.isArray(b.pingTargets) ? b.pingTargets.map(t => typeof t === 'string' ? { name: '', range: t } : t) : [],
        tags: Array.isArray(b.tags) ? b.tags : [],
        targets: [], favorite: !!b.favorite, pingsFavorite: !!b.pingsFavorite, pingsShowcase: !!b.pingsShowcase,
        statsView: b.statsView === 'bars' || b.statsView === 'ws' ? b.statsView : '',
        online: false, latency: null, onlineSince: 0, lastSeen: 0, lastPoll: 0, lastNetdata: 0,
        latHist: [], netdata: [], netdataLatest: null, netdataError: null, createdAt: Date.now(),
      };
      db.agents.push(a);
      await pushEvent('info', 'agent', `Добавлен агент «${a.name}» (${a.ip})`);
      await saveDb();
      queue.push(() => pollAgent(a)); runNext();
      return json(res, 200, a);
    }
    m = p.match(/^\/api\/agents\/([^/]+)$/);
    if (m && isAdmin) {
      const a = db.agents.find((x) => x.id === m[1]);
      if (!a) return json(res, 404, { error: 'агент не найден' });
      if (method === 'PUT' || method === 'PATCH') {
        const b = await readBody(req);
        for (const k of ['name', 'ip', 'relayUrl', 'favorite', 'pingsFavorite', 'pingsShowcase']) if (k in b) a[k] = b[k];
        if ('netdataUrl' in b) a.netdataUrl = String(b.netdataUrl || '').trim() || undefined;
        if ('agentUrl' in b) a.agentUrl = String(b.agentUrl || '').trim() || undefined;
        // ГЛЮК-ФИКС: раньше здесь молча отбрасывались поля glancesUrl/telemetryUrl/aida64Url —
        // теперь они сохраняются, иначе настройки хаба терялись при любом PUT
        if ('glancesUrl' in b) a.glancesUrl = String(b.glancesUrl || '').trim();
        if ('telemetryUrl' in b) a.telemetryUrl = String(b.telemetryUrl || '').trim();
        if ('telemetrySource' in b) a.telemetrySource = String(b.telemetrySource || '').trim();
        if ('aida64Url' in b) a.aida64Url = String(b.aida64Url || '').trim();
        if ('statsView' in b) a.statsView = b.statsView === 'bars' || b.statsView === 'ws' ? b.statsView : '';
        if (Array.isArray(b.pingTargets)) {
          const prevRanges = new Set((a.pingTargets || []).map((t) => (typeof t === 'string' ? t : t.range)));
          a.pingTargets = b.pingTargets.map(t => typeof t === 'string' ? { name: '', range: t } : t);
          // при изменении списка целей историю нужно досеять по новым устройствам
          if (a.pingTargets.some((t) => !prevRanges.has(t.range))) db._pingSeeded = false;
        }
        if (Array.isArray(b.tags)) a.tags = b.tags.map(String);
        await saveDb();
        return json(res, 200, a);
      }
      if (method === 'DELETE') {
        db.agents = db.agents.filter((x) => x.id !== a.id);
        await pushEvent('info', 'agent', `Агент «${a.name}» удалён`);
        await saveDb();
        return json(res, 200, { ok: true });
      }
    }
    m = p.match(/^\/api\/agents\/([^/]+)\/poll$/);
    if (m && method === 'POST') {
      const a = db.agents.find((x) => x.id === m[1]);
      if (!a) return json(res, 404, { error: 'агент не найден' });
      await pollAgent(a);
      return json(res, 200, a);
    }
    // Ручная сверка WMI <-> LibreHardwareMonitor / AIDA64 для хаба
    m = p.match(/^\/api\/agents\/([^/]+)\/hardware-check$/);
    if (m && method === 'POST') {
      const a = db.agents.find((x) => x.id === m[1]);
      if (!a) return json(res, 404, { error: 'агент не найден' });
      try {
        const snap = await checkAgentHardware(a, fetchText);
        if (!snap) return json(res, 200, { ok: false, error: 'нет источников данных: укажите URL агента (LHM) или AIDA64-страницу и включите телеметрию' });
        await saveDb();
        return json(res, 200, { ok: true, hardware: snap });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message || 'сверка не выполнена' });
      }
    }
    m = p.match(/^\/api\/agents\/([^/]+)\/netdata$/);
    if (m && method === 'GET') {
      const a = db.agents.find((x) => x.id === m[1]);
      if (!a) return json(res, 404, { error: 'агент не найден' });
      if (!isAdmin && !(user.menuScope || []).includes('agents')) return json(res, 403, { error: 'нет доступа' });
      const ranges = { '5m': 3e5, '30m': 18e5, '3h': 108e5, '24h': 864e5, '7d': 6048e5, '30d': 2592e6 };
      const rq = url.searchParams.get('range');
      const range = ranges[rq] ? rq : '3h';
      const cutoff = Date.now() - ranges[range];
      let pts = (a.netdata || []).filter((x) => x.t >= cutoff);
      if (pts.length > 1200) {
        const bw = ranges[range] / 1200;
        const out = []; let cur = null, bi = -1;
        for (const pt of pts) {
          const idx = Math.floor((pt.t - cutoff) / bw);
          if (idx !== bi) { if (cur) out.push(cur); cur = { ...pt }; bi = idx; }
          else { for (const k of ['cpu', 'gpu', 'ram', 'rx', 'tx', 'cput', 'ssdt', 'diskUsed']) { if (pt[k] == null) continue; cur[k] = cur[k] == null ? pt[k] : Math.round(((cur[k] + pt[k]) / 2) * 10) / 10; } cur.t = pt.t; }
        }
        if (cur) out.push(cur);
        pts = out;
      }
      return json(res, 200, { range, retentionDays: 30, points: pts });
    }
    // ── автоустановка relay-агента по SSH («Развёртывание → Создать агента автоматически») ──
    if (p === '/api/provision/agent' && method === 'POST' && isAdmin) {
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      const ip = String(b.host || b.ip || '').trim();
      const port = Number(b.port) || AGENT_PORT_DEFAULT;
      // 1) ставим агента на машину (пароль/ключ живут только в памяти запроса)
      const r = await provisionAgent({
        host: ip, login: b.login, password: b.password, privateKey: b.privateKey,
        port, sshPort: b.sshPort, pingTargets: b.pingTargets, withSudo: b.withSudo !== false,
      });
      if (!r.ok) return json(res, 200, { ...r, agent: null });
      // 2) регистрируем хаб в базе ядра и сразу назначаем ему цели пинга
      const a = {
        id: uid(), name: name || ('ПК ' + ip), ip,
        relayUrl: String(b.relayMode || '') === 'relay' ? r.agentUrl : '',
        agentUrl: String(b.relayMode || '') === 'relay' ? undefined : r.agentUrl,
        netdataUrl: undefined,
        pingTargets: Array.isArray(b.pingTargets) ? b.pingTargets.map(t => typeof t === 'string' ? { name: '', range: t } : t) : [],
        tags: [], targets: [], favorite: false, pingsFavorite: false, pingsShowcase: false, statsView: '',
        online: !!r.online, latency: null, onlineSince: r.online ? Date.now() : 0, lastSeen: r.online ? Date.now() : 0,
        lastPoll: 0, lastNetdata: 0, latHist: [], netdata: [], netdataLatest: null, netdataError: null, createdAt: Date.now(),
      };
      db.agents.push(a);
      await pushEvent('ok', 'agent', `Автоустановлен агент «${a.name}» (${ip}:${port}) — ${r.online ? 'отвечает' : 'запущен, ждёт проверок'}`);
      await saveDb();
      queue.push(() => pollAgent(a)); runNext();
      return json(res, 200, { ...r, agent: { id: a.id, name: a.name, ip: a.ip, agentUrl: a.agentUrl || a.relayUrl } });
    }
    m = p.match(/^\/api\/agents\/([^/]+)\/test-netdata$/);
    if (m && method === 'GET') {
      const a = db.agents.find((x) => x.id === m[1]);
      if (!a) return json(res, 404, { error: 'агент не найден' });
      try {
        const g = await collectTelemetry(a);
        return json(res, 200, { ok: true, url: a.netdataUrl || '', via: g.via, values: netdataPoint(g, Date.now()) });
      } catch (e) {
        return json(res, 200, { ok: false, url: a.netdataUrl || '', via: null, error: e.message || String(e) });
      }
    }

    // ── теги ──
    if (p === '/api/tags' && method === 'POST' && isAdmin) {
      const b = await readBody(req);
      const t = { id: uid(), label: String(b.label || '').trim(), color: b.color || '#9a8cfa' };
      if (!t.label) return json(res, 400, { error: 'укажите название' });
      if (db.tags.some((x) => x.label.toLowerCase() === t.label.toLowerCase())) return json(res, 400, { error: 'такой тег уже есть' });
      db.tags.push(t);
      await pushEvent('info', 'system', `Создан тег «${t.label}»`);
      await saveDb();
      return json(res, 200, t);
    }
    m = p.match(/^\/api\/tags\/([^/]+)$/);
    if (m && method === 'DELETE' && isAdmin) {
      db.tags = db.tags.filter((x) => x.id !== m[1]);
      await saveDb();
      return json(res, 200, { ok: true });
    }
    if (m && method === 'PATCH' && isAdmin) {
      const tag = db.tags.find((x) => x.id === m[1]);
      if (!tag) return json(res, 404, { error: 'тег не найден' });
      const b = await readBody(req);
      if ('label' in b) tag.label = String(b.label || '').trim();
      if ('color' in b) tag.color = String(b.color || '#9a8cfa');
      if ('visible' in b) tag.visible = !!b.visible;
      await saveDb();
      return json(res, 200, tag);
    }

    // ── карта VideoSRV (схема размещения видеосерверов по городу) ──
    const SRV_LINK_KINDS = ['fiber', 'radio', 'lan'];
    const SRV_NODE_ICONS = ['server', 'switch'];
    function normalizeSrvMap(b, existing) {
      const now = Date.now();
      const nodes = (Array.isArray(b.nodes) ? b.nodes : []).map((n) => ({
        id: String(n.id || uid()),
        label: String(n.label || '').trim(),
        agentId: n.agentId ? String(n.agentId) : null,
        x: Number.isFinite(+n.x) ? Math.min(1000, Math.max(0, +n.x)) : 500,
        y: Number.isFinite(+n.y) ? Math.min(700, Math.max(0, +n.y)) : 350,
        icon: SRV_NODE_ICONS.includes(n.icon) ? n.icon : 'server',
        district: String(n.district || '').trim(),
        switchName: String(n.switchName || '').trim(),
        address: String(n.address || '').trim(),
        mask: String(n.mask || '').trim(),
        gateway: String(n.gateway || '').trim(),
        address2: String(n.address2 || '').trim(),
        mask2: String(n.mask2 || '').trim(),
        gateway2: String(n.gateway2 || '').trim(),
        building: String(n.building || '').trim(),
        secret: String(n.secret || ''),
        port: String(n.port || '').trim(),
        comment: String(n.comment || ''),
        updatedAt: now,
      }));
      const ids = new Set(nodes.map((n) => n.id));
      const links = (Array.isArray(b.links) ? b.links : [])
        .filter((l) => ids.has(String(l.from)) && ids.has(String(l.to)) && String(l.from) !== String(l.to))
        .map((l) => ({
          id: String(l.id || uid()),
          from: String(l.from), to: String(l.to),
          kind: SRV_LINK_KINDS.includes(l.kind) ? l.kind : 'lan',
          label: String(l.label || '').trim(),
          portFrom: String(l.portFrom || '').trim(),
          portTo: String(l.portTo || '').trim(),
          comment: String(l.comment || ''),
        }));
      return {
        id: existing?.id || String(b.id || uid()),
        name: String(b.name || '').trim() || 'Карта видеосерверов',
        nodes, links,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
    }
    if (p === '/api/srv-maps' && method === 'GET') {
      return json(res, 200, { maps: db.srvMaps || [] });
    }
    if (p === '/api/srv-maps' && method === 'POST' && isAdmin) {
      const b = await readBody(req);
      if (!db.srvMaps) db.srvMaps = [];
      const existing = b.id ? db.srvMaps.find((x) => x.id === b.id) : null;
      const m2 = normalizeSrvMap(b, existing);
      if (existing) Object.assign(existing, m2);
      else db.srvMaps.push(m2);
      await pushEvent('info', 'system', `Карта VideoSRV «${(existing || m2).name}» сохранена (админ: ${user.login})`);
      await saveDb();
      return json(res, 200, existing || m2);
    }
    m = p.match(/^\/api\/srv-maps\/([^/]+)$/);
    if (m && method === 'DELETE' && isAdmin) {
      const found = (db.srvMaps || []).find((x) => x.id === m[1]);
      if (!found) return json(res, 404, { error: 'карта не найдена' });
      db.srvMaps = db.srvMaps.filter((x) => x.id !== m[1]);
      await pushEvent('warn', 'system', `Удалена карта VideoSRV «${found.name}» (админ: ${user.login})`);
      await saveDb();
      return json(res, 200, { ok: true });
    }

    // ── настройки ──
    if (p === '/api/settings' && method === 'PUT' && isAdmin) {
      const b = await readBody(req);
      db.settings = { ...db.settings, ...b,
        intervals: { ...db.settings.intervals, ...(b.intervals || {}) },
        notifications: { ...db.settings.notifications, ...(b.notifications || {}) },
        mirror: { ...db.settings.mirror, ...(b.mirror || {}) },
        showcase: { ...db.settings.showcase, ...(b.showcase || {}) },
        slaReport: { ...db.settings.slaReport, ...(b.slaReport || {}) },
      };
      const prevPort = db.settings.showcase.port;
      await saveDb();
      if (db.settings.showcase.port !== prevPort) startShowcase();
      await pushEvent('info', 'system', 'Системные настройки сохранены');
      return json(res, 200, db.settings);
    }

    // ── Экспорт/импорт базы (перенос на вновь развёрнутый PLUTO) ──
    if (p === '/api/db/export' && method === 'GET' && isAdmin) {
      try {
        const dump = exportDb();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="pluto-db-${new Date().toISOString().slice(0,10)}.json"`,
        });
        res.end(JSON.stringify(dump, null, 2));
      } catch (e) { return json(res, 500, { ok: false, error: e.message || 'ошибка экспорта' }); }
      return;
    }
    if (p === '/api/db/import' && method === 'POST' && isAdmin) {
      try {
        const b = await readBody(req);
        const mode = b.mode === 'replace' ? 'replace' : 'merge';
        const result = importDb(b.data || b, mode);
        await pushEvent('warn', 'system', `База импортирована (режим: ${mode}): устройств ${result.counts.devices}, хабов ${result.counts.agents}, событий пинг-истории ${result.counts.pingEvents}`);
        return json(res, 200, { ok: true, ...result });
      } catch (e) { return json(res, 400, { ok: false, error: e.message || 'ошибка импорта' }); }
    }

    // ── Web Push подписка ──
    if (p === '/api/push/subscribe' && method === 'POST') {
      try {
        const subscription = await readBody(req);
        const webpush = await import('./notifications/webpush.js');
        const saved = await webpush.savePushSubscription(subscription);
        
        if (saved) {
          notificationLogger.info('Новая push-подписка сохранена', { endpoint: subscription.endpoint });
          return json(res, 200, { ok: true });
        } else {
          return json(res, 200, { ok: true, message: 'Подписка уже существует' });
        }
      } catch (e) {
        notificationLogger.error('Ошибка сохранения push-подписки', { error: e.message });
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    // ── Web Push отписка ──
    if (p === '/api/push/unsubscribe' && method === 'POST') {
      try {
        const { endpoint } = await readBody(req);
        const webpush = await import('./notifications/webpush.js');
        const removed = await webpush.removePushSubscription(endpoint);
        
        if (removed) {
          notificationLogger.info('Push-подписка удалена', { endpoint });
          return json(res, 200, { ok: true });
        } else {
          return json(res, 404, { ok: false, error: 'Подписка не найдена' });
        }
      } catch (e) {
        notificationLogger.error('Ошибка удаления push-подписки', { error: e.message });
        return json(res, 500, { ok: false, error: e.message });
      }
    }
    if (p === '/api/showcase/restart' && method === 'POST' && isAdmin) {
      startShowcase();
      return json(res, 200, { ok: true, port: db.settings.showcase.port });
    }
    if (p === '/api/mirror/sync-now' && method === 'POST' && isAdmin) {
      const mm = db.settings.mirror;
      if (!mm.enabled || !mm.url || !mm.secret) return json(res, 200, { ok: false, error: 'зеркало не настроено' });
      try {
        await fetch(String(mm.url).replace(/\/+$/, '') + '/api/mirror/ingest', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mirror-Secret': mm.secret },
          body: JSON.stringify({ ts: Date.now(), version: VERSION, devices: showcaseDevices(), agents: showcaseAgents() }),
        });
        return json(res, 200, { ok: true });
      } catch (e) { return json(res, 200, { ok: false, error: e.message || 'не удалось отправить' }); }
    }

    return json(res, 404, { error: 'Маршрут не найден' });
  } catch (e) {
    console.error('[pluto] ошибка запроса:', e);
    return json(res, 500, { error: 'внутренняя ошибка' });
  }
});

server.listen(HTTP_PORT, () => {
  console.log(`[pluto] core v${VERSION} · консоль и API: http://0.0.0.0:${HTTP_PORT}`);
});
startShowcase();
