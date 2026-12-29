// ─── PLUTO: история пингов (устройства онлайн/офлайн) ───────────────────────
// Хранит события смены состояния (up/down) для устройств, пингуемых агентами,
// и суточные агрегаты доступности за последние 60 дней.
import { saveDb } from '../lib.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const HISTORY_DAYS = 60;             // глубина хранения — 60 дней
const MAX_EVENTS_PER_TARGET = 5000;         // защита от разрастания db.json

/** Ключ цели: агент + диапазон/имя + IP устройства. */
export function pingKey(agentId, range, ip) {
  return `${agentId}|${range || ''}|${ip}`;
}

/**
 * Имя хаба для истории: никогда не пустая строка. Если у агента имя не задано
 * (или прилетело undefined/null из /api/state), подставляем IP — иначе в
 * «Активности хабов» и «Истории пингов» записи остаются без названия
 * (на русском и английском интерфейсах пусто).
 */
export function hubNameOf(agent) {
  if (!agent) return '';
  const n = String(agent.name ?? '').trim();
  if (n) return n;
  return String(agent.ip ?? '').trim() || agent.id || '—';
}

/**
 * Валидация метки времени события. «Пустые даты» в журнале рождались из-за
 * ts = undefined / null / 0 / NaN (обнулённый offlineSince, seed без данных,
 * битые записи в db.json) — такие записи нельзя показывать пользователю.
 * Возвращает корректную метку или null (событие с пустой датой не пишется).
 */
function validTs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

/** Санация накопленных записей: удаляет события с пустой/битой датой. */
export function sanitizePingEvents(db) {
  if (!Array.isArray(db.pingEvents)) return;
  const before = db.pingEvents.length;
  db.pingEvents = db.pingEvents.filter((e) => e && validTs(e.ts) != null);
  if (db.pingEvents.length !== before) {
    console.log(`[pluto] история пингов: удалено ${before - db.pingEvents.length} записей с пустой датой`);
    db._pingDirty = true;
  }
}

/**
 * Кламп метки времени: невалидная (пустая/нулевая/NaN/строка) или будущая
 * метка заменяется на Date.now(). Будущие ts — частая причина «пустых дат» в
 * журнале: событие оказывается вне интервала выдачи и за окном prune, а UI
 * рисует вместо него прочерк. Часы агентов (relay-опрос) могут спешить —
 * нормализуем все входящие метки к «не позже текущего момента».
 */
export function clampPingTs(ts) {
  const v = validTs(ts);
  const now = Date.now();
  if (v == null || v > now) return now;
  return v;
}

/** ISO-дата (YYYY-MM-DD) по таймстампу, локальная временная зона сервера. */
function dayOf(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/** Инициализация коллекций, санация битых записей и очистка старше HISTORY_DAYS дней. */
export function initPingHistory(db) {
  if (!Array.isArray(db.pingEvents)) db.pingEvents = [];
  if (!Array.isArray(db.pingDaily)) db.pingDaily = [];
  sanitizePingEvents(db);
  prunePingHistory(db);
}

/** Удаляет события и суточные агрегаты старше HISTORY_DAYS дней (битые даты — во время санации). */
export function prunePingHistory(db) {
  sanitizePingEvents(db);
  const cutoff = Date.now() - HISTORY_DAYS * DAY_MS;
  const before = db.pingEvents.length;
  db.pingEvents = db.pingEvents.filter((e) => e.ts >= cutoff);
  if (db.pingEvents.length !== before) console.log(`[pluto] история пингов: удалено ${before - db.pingEvents.length} записей старше ${HISTORY_DAYS} дн.`);
  // глубина суточной записи ровно HISTORY_DAYS календарных дней: удаляем всё,
  // что старше (сегодня - 29 дней), включая записи с битой датой
  const firstDay = dayOf(cutoff);
  const beforeDaily = db.pingDaily.length;
  db.pingDaily = db.pingDaily.filter((d) => typeof d?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && d.date >= firstDay);
  if (db.pingDaily.length !== beforeDaily) console.log(`[pluto] история пингов: удалено ${beforeDaily - db.pingDaily.length} суточных записей глубже ${HISTORY_DAYS} дн.`);
}

/**
 * Регистрация события смены состояния устройства (из pollAgent / seed).
 * state: true — стало онлайн, false — ушло в офлайн.
 * Возвращает true, если событие реально добавлено (защита от дублей).
 * Сохранение в db.json выполняет savePingEvents() (или любой saveDb()).
 */
export function recordPingState(db, agentId, agentName, range, targetName, ip, state, ts = Date.now()) {
  initPingHistory(db);
  // Валидация метки: ПУСТАЯ/битая дата (undefined/null/0/NaN/строка) — событие не пишется.
  // arguments[7] проверяем явно: при явном undefined срабатывает дефолт параметра (Date.now),
  // а явный undefined означает «пустая дата» — такое событие отклоняем (без ts = вызов с Date.now()).
  // Числовая метка из БУДУЩЕГО (часы агента/relay спешат) не отбрасывается, а клампится к
  // Date.now(): иначе событие ложилось за окно выдачи и в журнале светилась «пустая дата».
  const rawTs = arguments.length > 7 ? arguments[7] : ts;
  if (arguments.length > 7 && validTs(rawTs) == null) return false;
  const vts = clampPingTs(rawTs);
  const key = pingKey(agentId, range, ip);
  const last = findLastEvent(db, key);
  // дубликаты/мигание: состояние не менялось — событие не нужно
  if (last && last.up === !!state) return false;
  const ev = { id: `${ip}|${vts}`, key, ts: vts, up: !!state, agentId, agentName, range: range || '', target: targetName || range || '', ip };
  db.pingEvents.push(ev);
  // усечение «на лет» — только по данной цели
  const cnt = db.pingEvents.reduce((n, e) => (e.key === key ? n + 1 : n), 0);
  if (cnt > MAX_EVENTS_PER_TARGET) {
    let excess = cnt - MAX_EVENTS_PER_TARGET;
    db.pingEvents = db.pingEvents.filter((e) => (e.key === key && excess-- > 0 ? false : true));
  }
  db._pingDirty = true;
  return true;
}

/** Сохраняет накопленные события истории на диске (если есть изменения). */
export async function savePingEvents(db) {
  if (!db._pingDirty) return;
  db._pingDirty = false;
  await saveDb();
}

/** Последнее событие по ключу (или null). */
function findLastEvent(db, key) {
  let last = null;
  for (const e of db.pingEvents) {
    if (e.key === key && (!last || e.ts >= last.ts)) last = e;
  }
  return last;
}

/**
 * Однократная инициализация истории при старте сервера: для каждого пингуемого
 * устройства создаётся стартовое событие из известного состояния (alive /
 * offlineSince / lastSuccess), иначе журнал был бы пуст до первой смены состояния.
 * Выполняется лениво при первом опросе агента (agent.targets уже заполнены).
 */
export function seedPingHistoryFromAgents(db) {
  // Флаг НЕ выставляется при пустой истории: если на момент вызова цели агентов
  // ещё не опросены (agent.targets пуст), иначе журнал так и останется пустым.
  if (db._pingSeeded && (db.pingEvents || []).length > 0) return false;
  initPingHistory(db);
  let added = 0;
  for (const a of db.agents || []) {
    const an = hubNameOf(a);
    for (const t of a.targets || []) {
      const rangeStr = t.range || '';
      const targetName = t.name || t.target || rangeStr;
      for (const r of t.results || []) {
        const ip = r.ip || r.host || r.addr || '';
        if (!ip) continue;
        const key = pingKey(a.id, rangeStr, ip);
        if (findLastEvent(db, key)) continue; // история по этому устройству уже ведётся
        // время перехода в текущее состояние: offlineSince (ушёл в офлайн) или lastSuccess (восстановился).
        // Клампинг clampPingTs: обнулённый/отрицательный/битый ts (offlineSince <= 0) и метки из будущего
        // (часы агента спешат — relay отдаёт tsAgent по СВОЕМУ времени) заменяем на Date.now().
        // Дополнительно: онлайн-событие не может быть СТАРШЕ, чем момент последней проверки цели
        // (t.lastCheck) — иначе «зависший» старый lastSuccess давал событие с датой недельной
        // давности посреди журнала («пустые/неправильные даты» при всё ещё онлайн-устройствах).
        const rawTs = !r.alive ? r.offlineSince : r.lastSuccess;
        let ts = clampPingTs(rawTs);
        if (r.alive && Number.isFinite(t.lastCheck) && t.lastCheck > 0 && ts < t.lastCheck) ts = clampPingTs(t.lastCheck);
        if (recordPingState(db, a.id, an, rangeStr, targetName, ip, !!r.alive, ts)) added++;
      }
    }
  }
  // флаг ставим только если история реально непустая — иначе попробуем досеять
  // при следующем опросе (см. начало функции)
  db._pingSeeded = (db.pingEvents || []).length > 0;
  return db._pingDirty;
}

/**
 * Суточная агрегация («История активности»: какой IP — в какой день — сколько
 * был онлайн в % от 24 часов; глубина хранения HISTORY_DAYS = 60 дней).
 * Вызывается периодически из планировщика (каждые 10 минут + через 30 с после старта).
 *
 * Корректность расчёта:
 *  • Процент считается ОТ ФАКТИЧЕСКОГО ОКНА СУТОК, а не от константы 24ч:
 *    прошедшая часть сегодняшнего дня даёт 100%, если устройство было онлайн
 *    всё это время (старая версия делила на полные сутки и сегодня никогда
 *    не доходило до 100%).
 *  • За вчерашний/сегодняшний день пишется запись для КАЖДОГО пингуемого
 *    устройства (из agent.targets), даже если событий смены состояния нет:
 *    состояние берётся из текущего alive (всегда онлайн → 100%, всегда
 *    офлайн → 0%). Старая версия пропускала такие устройства целиком.
 *  • Ложные нули за вчера больше не пишутся: если устройство появилось в
 *    целях позже полночи, окно суточного расчёта начинается с момента его
 *    первого наблюдения (firstTs), а не с полуночи.
 *  • Окно роллапа расширяется до 48 часов, чтобы устройство, наблюдавшееся
 *    только вчера (снятое с пинга сегодня), получило финальную запись за вчера.
 */
export async function rollupPingDaily(db) {
  initPingHistory(db);
  const now = Date.now();
  const today = dayOf(now);
  const dayStart = new Date(today + 'T00:00:00').getTime();
  const yesterday = dayOf(dayStart - 1);
  const yStart = new Date(yesterday + 'T00:00:00').getTime();

  // Актуальные состояния всех пингуемых устройств из результатов агентов.
  // Именно эта карта задаёт множество IP, за которые ведётся суточная запись.
  const current = new Map(); // key -> {up, agentId, agentName, range, target, ip, firstTs}
  for (const a of db.agents || []) {
    for (const t of a.targets || []) {
      // ключ строится так же, как в recordPingState / seed (range = t.range || ''),
      // иначе current не совпадёт с ключами событий и агрегаты потеряются
      for (const r of t.results || []) {
        const ip = r.ip || r.host || r.addr || '';
        if (!ip) continue;
        const key = pingKey(a.id, t.range || '', ip);
        // firstTs — нижняя граница наблюдения: с какого момента мы вообще что-то
        // знаем о состоянии устройства. Для онлайн — последний успешный пинг (раньше —
        // состояние неизвестно), для офлайн — offlineSince. Но если у цели есть
        // накопленная статистика (offlineDuration30d > 0 — устройство наблюдали
        // раньше), считаем наблюдение идущим на весь горизонт хранения истории.
        let firstTs = clampPingTs(!r.alive ? r.offlineSince : r.lastSuccess);
        if ((r.offlineDuration30d || 0) > 0) firstTs = now - HISTORY_DAYS * DAY_MS;
        const prev = current.get(key);
        current.set(key, {
          up: !!r.alive, agentId: a.id, agentName: hubNameOf(a),
          range: t.range || '', target: t.name || t.target || '', ip,
          firstTs: prev ? Math.min(prev.firstTs, firstTs) : firstTs,
        });
      }
    }
  }

  // Группировка событий по ключам (окно 48ч + сутки запаса: пересчитываем и
  // вчерашние финальные значения). Битые записи (пустая/нечисловая дата)
  // пропускаем — они уже удалены санацией, но защита на этом уровне не даёт
  // NaN-сравнениям сломать агрегацию.
  const byKey = new Map();
  const scanFrom = yStart - DAY_MS;
  for (const e of db.pingEvents) {
    if (!e || validTs(e.ts) == null) continue;
    if (e.ts < scanFrom) continue;
    if (!byKey.has(e.key)) byKey.set(e.key, []);
    byKey.get(e.key).push(e);
  }
  for (const list of byKey.values()) list.sort((x, y) => x.ts - y.ts);

  /** Первое наблюдение по цели: min(firstTs из текущих целей, ts первого события). */
  const firstSeenOf = (key) => {
    // нижняя граница наблюдения не может быть позже первого записанного события
    // (событие — доказательство того, что цель уже наблюдали в этот момент)
    const ev = byKey.get(key)?.[0]?.ts;
    const c = current.get(key)?.firstTs;
    if (Number.isFinite(ev) && ev > 0) return Number.isFinite(c) ? Math.min(ev, c) : ev;
    return Number.isFinite(c) && c > 0 && c <= now ? c : now;
  };

  /** Время в онлайне (мс) внутри окна [from, to] по отсортированным событиям. */
  const onlineMsIn = (list, from, to, defaultUpAtFrom) => {
    let up = defaultUpAtFrom;
    // состояние на момент `from` = последнее событие до from
    let idx = 0;
    for (; idx < list.length; idx++) {
      if (list[idx].ts >= from) break;
      up = list[idx].up;
    }
    let ms = 0;
    let segStart = null; // начало текущего онлайн-сегмента
    if (up) segStart = from;
    for (let i = idx; i < list.length; i++) {
      const e = list[i];
      if (e.ts >= to) break;
      if (e.up && segStart == null) segStart = e.ts;
      if (!e.up && segStart != null) { ms += e.ts - segStart; segStart = null; }
    }
    if (segStart != null) ms += to - segStart;
    return Math.max(0, Math.min(to - from, ms));
  };

  // Процент — ОТ ФАКТИЧЕСКОГО ОКНА (windowMs), а не от константы DAY_MS:
  // прошедшая часть сегодняшнего дня корректно даёт до 100%.
  const upsertDaily = (dateStr, meta, uptimeMs, windowMs) => {
    const rec = db.pingDaily.find((d) => d.date === dateStr && d.key === meta.key);
    const w = Math.max(1, Math.min(windowMs, DAY_MS));
    const pct = Math.round((Math.min(uptimeMs, w) / w) * 1000) / 10;
    if (rec) {
      rec.uptimeMs = uptimeMs; rec.uptimePct = pct; rec.windowMs = w;
      rec.downCount = countDown(meta.key, dateStr);
    } else {
      db.pingDaily.push({
        key: meta.key, date: dateStr, agentId: meta.agentId, agentName: meta.agentName,
        target: meta.target, ip: meta.ip, uptimeMs, uptimePct: pct, windowMs: w,
        downCount: countDown(meta.key, dateStr),
      });
    }
  };

  const countDown = (key, dateStr) => {
    const s = new Date(dateStr + 'T00:00:00').getTime();
    const e = s + DAY_MS;
    return byKey.get(key)?.filter((ev) => !ev.up && ev.ts >= s && ev.ts < e).length || 0;
  };

  // Все цели, по которым ведётся запись: наблюдаемые сейчас + имевшие события
  // за последние двое суток (снятые с пинга устройства получают финальную
  // запись за вчера, после чего старые записи просто устаревают по prune).
  const allKeys = new Set([...current.keys(), ...byKey.keys()]);

  for (const key of allKeys) {
    const list = byKey.get(key) || [];
    const meta = current.get(key) || list[list.length - 1];
    if (!meta) continue;
    const m = { key, agentId: meta.agentId, agentName: meta.agentName, target: meta.target, ip: meta.ip };
    const firstSeen = firstSeenOf(key);

    // ── ВЧЕРА — финальная запись за полный день (24ч) ──
    // Пишется, если хоть одно событие ИЛИ устройство наблюдалось вчера
    // (устройство всегда онлайн → 100%, всегда офлайн → 0%). Если цель
    // появилась позже полночи, окно начинается с момента наблюдения —
    // иначе новый IP получал ложные 0% за «весь вчерашний день».
    const yEnd = yStart + DAY_MS;
    if (list.length || firstSeen < yEnd) {
      const from = Math.max(yStart, Math.min(firstSeen, yEnd - 1));
      const to = yEnd;
      upsertDaily(yesterday, m, onlineMsIn(list, from, to, meta.up ?? false), to - from);
    }

    // ── СЕГОДНЯ — промежуточная запись, обновляется при каждом роллапе ──
    // Окно: от полуночи (или от момента появления цели) до текущего момента.
    const to = Math.max(now, dayStart + 1);
    if (to > dayStart) {
      const from = Math.max(dayStart, Math.min(firstSeen, to - 1));
      upsertDaily(today, m, onlineMsIn(list, from, to, meta.up ?? false), to - from);
    }
  }

  prunePingHistory(db);
  await saveDb();
  // сбрасываем флаг «грязной» истории только ПОСЛЕ успешного сохранения:
  // иначе события, добавленные во время ожидания записи, терялись
  db._pingDirty = false;
}

/**
 * Полная очистка истории активности («Настройки → Система»): удаляет ВСЕ
 * события смены состояний и все суточные агрегаты, а также сбрасывает флаг
 * инициализации (_pingSeeded), чтобы при следующем опросе агентов история
 * начала вестись заново со стартовых событий текущего состояния устройств.
 * Текущие состояния целей (agent.targets / alive / offlineSince) НЕ трогаются.
 * Возвращает количество удалённых записей { events, daily }.
 */
export function clearPingHistory(db) {
  initPingHistory(db);
  const removed = { events: (db.pingEvents || []).length, daily: (db.pingDaily || []).length };
  db.pingEvents = [];
  db.pingDaily = [];
  db._pingSeeded = false; // журнал пуст — seed выполнится заново при первом опросе
  db._pingDirty = true;
  return removed;
}

/** Запрос истории: фильтры по агенту/диапазону/IP + период (дней). */
export function queryPingHistory(db, { agentId, range, ip, days = HISTORY_DAYS }) {
  initPingHistory(db);
  const cutoff = Date.now() - Math.min(Math.max(Number(days) || HISTORY_DAYS, 1), HISTORY_DAYS) * DAY_MS;
  // битые записи (пустая/нечисловая дата) в выдачу не попадают — initPingHistory выше
  // уже выполнил санацию, дополнительная проверка защищает от гонок (события, добавленные
  // параллельно между инициализацией и фильтром)
  const events = db.pingEvents
    .filter((e) => e && validTs(e.ts) != null)
    .filter((e) => e.ts >= cutoff)
    .filter((e) => (!agentId || e.agentId === agentId))
    .filter((e) => (range === undefined || range === null || e.range === range))
    .filter((e) => (!ip || e.ip === ip))
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 10000); // лимит выдачи: при глубине 60 дней журнал не должен обрезаться на середине периода
  const daily = db.pingDaily
    .filter((d) => typeof d?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && d.date >= dayOf(cutoff))
    .filter((d) => (!agentId || d.agentId === agentId))
    .filter((d) => (range === undefined || range === null || d.target === range || d.key.includes('|' + (range || '') + '|')))
    .filter((d) => (!ip || d.ip === ip))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  return { events, daily, days: HISTORY_DAYS };
}
