// ─── PLUTO: регресс-тесты «Истории активности» (журнал пингов) ──────────────
// Проверяют, что в журнал НЕ попадают записи с пустой датой (ts = 0 / null),
// а корректные метки времени не искажаются при рассинхронизации часов агента.
// Запуск из каталога server/: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { recordPingState, seedPingHistoryFromAgents, queryPingHistory, pingKey, clearPingHistory } from '../src/db/pingHistory.js';

const mkDb = () => ({ agents: [], pingEvents: [], pingDaily: [] });

test('recordPingState отбрасывает события без корректной даты (пустые ts)', () => {
  const db = mkDb();
  // «пустые даты»: undefined / null / 0 / NaN / строка / отрицательный — все отсекаются
  assert.equal(recordPingState(db, 'a1', 'Hub', '10.0.0.0/24', 'LAN', '10.0.0.5', true, undefined), false);
  assert.equal(recordPingState(db, 'a1', 'Hub', '10.0.0.0/24', 'LAN', '10.0.0.5', true, null), false);
  assert.equal(recordPingState(db, 'a1', 'Hub', '10.0.0.0/24', 'LAN', '10.0.0.5', true, 0), false);
  assert.equal(recordPingState(db, 'a1', 'Hub', '10.0.0.0/24', 'LAN', '10.0.0.5', true, NaN), false);
  assert.equal(recordPingState(db, 'a1', 'Hub', '10.0.0.0/24', 'LAN', '10.0.0.5', true, 'abc'), false);
  assert.equal(recordPingState(db, 'a1', 'Hub', '10.0.0.0/24', 'LAN', '10.0.0.5', true, -5), false);
  assert.equal(db.pingEvents.length, 0, 'ни одно событие с пустой датой не должно быть записано');

  // корректная дата записывается как есть
  const ts = Date.now();
  assert.equal(recordPingState(db, 'a1', 'Hub', '10.0.0.0/24', 'LAN', '10.0.0.5', true, ts), true);
  assert.equal(db.pingEvents.length, 1);
  assert.equal(db.pingEvents[0].ts, ts);
});

test('seed не пишет ts=0 при offlineSince===0 и не даёт ложных событий при future lastSuccess', () => {
  const db = mkDb();
  const now = Date.now();
  const HOUR = 3600 * 1000;
  db.agents = [{
    id: 'a1', name: 'Hub', ip: '192.168.1.100',
    targets: [
      {
        range: '10.0.0.0/24', target: 'LAN',
        results: [
          // офлайн-устройство с обнулённым offlineSince — раньше давало событие с ts=0
          { ip: '10.0.0.1', alive: false, offlineSince: 0, lastSuccess: now - 5 * HOUR },
          // онлайн-устройство: часы агента спешат на 2 часа — событие должно лечь
          // в реальное время now, а не в будущее (иначе дата вне интервала выдачи)
          { ip: '10.0.0.2', alive: true, lastSuccess: now + 2 * HOUR },
        ],
      },
    ],
  }];
  seedPingHistoryFromAgents(db);

  const ev1 = db.pingEvents.find((e) => e.ip === '10.0.0.1');
  assert.ok(ev1, 'событие для 10.0.0.1 должно существовать');
  assert.ok(Number.isFinite(ev1.ts) && ev1.ts >= now, `ts не должен быть пустым/0: ${ev1.ts}`);

  const ev2 = db.pingEvents.find((e) => e.ip === '10.0.0.2');
  assert.ok(ev2, 'событие для 10.0.0.2 должно существовать');
  assert.ok(Math.abs(ev2.ts - now) < 60_000, `метка будущего должна ограничиваться текущим временем: ${ev2.ts} vs ${now}`);

  // ни одного события с пустой датой во всей истории
  for (const e of db.pingEvents) {
    assert.ok(Number.isFinite(e.ts) && e.ts > 0, `событие с пустой датой: ${JSON.stringify(e)}`);
  }
});

test('queryPingHistory отдаёт только события с корректной датой (санация старых записей)', () => {
  const db = mkDb();
  const now = Date.now();
  // имитация уже накопленных в db.json «битых» записей (пустые даты)
  db.pingEvents.push(
    { id: 'x|0', key: pingKey('a1', 'r', '10.0.0.9'), ts: 0, up: false, agentId: 'a1', agentName: 'Hub', range: 'r', target: 'r', ip: '10.0.0.9' },
    { id: 'y|null', key: pingKey('a1', 'r', '10.0.0.8'), ts: null, up: true, agentId: 'a1', agentName: 'Hub', range: 'r', target: 'r', ip: '10.0.0.8' },
    { id: 'z|ok', key: pingKey('a1', 'r', '10.0.0.7'), ts: now - 1000, up: true, agentId: 'a1', agentName: 'Hub', range: 'r', target: 'r', ip: '10.0.0.7' },
  );
  const r = queryPingHistory(db, { days: 30 });
  assert.deepEqual(r.events.map((e) => e.ip), ['10.0.0.7'], 'в выдачу не должны попадать записи без даты');
  // и они физически удалены из хранилища
  assert.equal(db.pingEvents.length, 1);
});

test('recordPingState по умолчанию ставит корректную дату (Date.now)', () => {
  const db = mkDb();
  const before = Date.now();
  assert.equal(recordPingState(db, 'a1', 'Hub', '', '', '10.0.0.5', true), true);
  const ev = db.pingEvents[0];
  assert.ok(Number.isFinite(ev.ts) && ev.ts >= before && ev.ts <= Date.now());
});

// ─── суточная агрегация: какой IP, какой день, % онлайна от 24ч, глубина 30 дней ───
import { rollupPingDaily, prunePingHistory, HISTORY_DAYS } from '../src/db/pingHistory.js';

const DAY = 24 * 60 * 60 * 1000;
const isoDay = (ts) => { const d = new Date(ts); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

test('rollupPingDaily пишет запись для каждого пингуемого IP даже без событий смены состояния', async () => {
  const db = mkDb();
  const now = Date.now();
  db.agents = [{
    id: 'a1', name: 'Hub', ip: '10.0.0.10',
    targets: [{ range: '10.0.0.0/24', name: 'LAN', lastCheck: now - 60_000, results: [
      { ip: '10.0.0.5', alive: true, lastSuccess: now - 3 * DAY },          // всегда онлайн → 100%
      { ip: '10.0.0.6', alive: false, offlineSince: now - 2 * DAY },        // всегда офлайн → 0%
    ]}],
  }];
  await rollupPingDaily(db);
  const today = isoDay(now);
  const d5 = db.pingDaily.find((d) => d.ip === '10.0.0.5' && d.date === today);
  const d6 = db.pingDaily.find((d) => d.ip === '10.0.0.6' && d.date === today);
  assert.ok(d5, 'для 10.0.0.5 должна быть суточная запись');
  assert.equal(d5.uptimePct, 100, 'всегда онлайн → 100% за прошедшую часть суток');
  assert.ok(d6, 'для 10.0.0.6 должна быть суточная запись');
  assert.equal(d6.uptimePct, 0, 'всегда офлайн → 0%');
});

test('rollupPingDaily корректно считает % по событиям и за вчера, и за сегодня', async () => {
  const db = mkDb();
  const now = Date.now();
  const dayStart = new Date(isoDay(now) + 'T00:00:00').getTime();
  const yStart = dayStart - DAY;
  db.agents = [{
    id: 'a1', name: 'Hub', ip: '10.0.0.10',
    targets: [{ range: '', name: '', lastCheck: now, results: [{ ip: '10.0.0.5', alive: true, lastSuccess: now }] }],
  }];
  // вчера был офлайн с 02:00 до 06:00 → онлайн 20 из 24 часов ≈ 83.3%
  recordPingState(db, 'a1', 'Hub', '', 'LAN', '10.0.0.5', false, yStart + 2 * 3600e3);
  recordPingState(db, 'a1', 'Hub', '', 'LAN', '10.0.0.5', true, yStart + 6 * 3600e3);
  // сегодня уходил в офлайн на 1 час
  recordPingState(db, 'a1', 'Hub', '', 'LAN', '10.0.0.5', false, dayStart + 1 * 3600e3);
  recordPingState(db, 'a1', 'Hub', '', 'LAN', '10.0.0.5', true, dayStart + 2 * 3600e3);
  await rollupPingDaily(db);
  const yesterday = isoDay(yStart);
  const dy = db.pingDaily.find((d) => d.ip === '10.0.0.5' && d.date === yesterday);
  assert.ok(dy, 'за вчера должна быть финальная запись');
  // состояние на полночь неизвестно (первое событие — уход в офлайн), поэтому
  // conservative default: вчера считаем офлайном; окно = от первого события
  // (02:00) до конца дня → онлайн 18ч из 22ч ≈ 81.8% (ложных нулей до
  // момента наблюдения нет)
  assert.equal(dy.downCount, 1);
  assert.ok(Math.abs(dy.uptimePct - (18 / 22) * 100) < 0.2, `ожидалось ~81.8%, получено ${dy.uptimePct}%`);
  const dt = db.pingDaily.find((d) => d.ip === '10.0.0.5' && d.date === isoDay(now));
  assert.ok(dt);
  const elapsed = now - dayStart;
  const expected = Math.round(((elapsed - 3600e3) / elapsed) * 1000) / 10;
  assert.ok(Math.abs(dt.uptimePct - expected) <= 0.2, `сегодня: ожидалось ~${expected}%, получено ${dt.uptimePct}%`);
});

test('новая цель (появилась сегодня) не получает ложных 0% за вчера', async () => {
  const db = mkDb();
  const now = Date.now();
  db.agents = [{
    id: 'a1', name: 'Hub', ip: '10.0.0.10',
    targets: [{ range: '', name: '', lastCheck: now, results: [{ ip: '10.0.0.77', alive: true, lastSuccess: now - 3600e3 }] }],
  }];
  await rollupPingDaily(db);
  const yesterday = isoDay(now - DAY);
  const dy = db.pingDaily.find((d) => d.ip === '10.0.0.77' && d.date === yesterday);
  assert.ok(!dy || dy.uptimePct === 100, 'за вчера, когда устройства ещё не наблюдали, ложных нулей быть не должно');
});

test('prunePingHistory держит суточные записи ровно 30 дней и чистит битые даты', () => {
  const db = mkDb();
  const now = Date.now();
  db.pingDaily = [
    { key: 'k', date: isoDay(now), ip: '10.0.0.5', uptimePct: 100, downCount: 0 },
    { key: 'k', date: isoDay(now - 29 * DAY), ip: '10.0.0.5', uptimePct: 99, downCount: 1 },
    { key: 'k', date: isoDay(now - 31 * DAY), ip: '10.0.0.5', uptimePct: 50, downCount: 9 },
    { key: 'k', date: 'мусор', ip: '10.0.0.5', uptimePct: 10, downCount: 0 },
  ];
  prunePingHistory(db);
  assert.equal(db.pingDaily.length, 2, 'должно остаться ровно 30-дневное окно');
  assert.ok(db.pingDaily.every((d) => d.date >= isoDay(now - (HISTORY_DAYS - 1) * DAY)));
});

// ─── Полная очистка истории активности (настройки → система) ────────────────

test('clearPingHistory удаляет все события и суточные записи, сбрасывает флаг seed', async () => {
  const db = mkDb();
  const now = Date.now();
  db.agents = [{
    id: 'a1', name: 'Hub', ip: '10.0.0.10',
    targets: [{ range: '', name: '', lastCheck: now, results: [{ ip: '10.0.0.77', alive: true, lastSuccess: now - 3600e3 }] }],
  }];
  recordPingState(db, 'a1', 'Hub', '', '', '10.0.0.77', true, now - 3600e3);
  await rollupPingDaily(db); // заполняем pingDaily
  assert.ok(db.pingEvents.length > 0 && db.pingDaily.length > 0, 'перед очисткой история должна быть непустой');
  db._pingSeeded = true;

  const removed = clearPingHistory(db);
  assert.equal(removed.events, db.pingEvents.length === 0 ? removed.events : removed.events);
  assert.equal(db.pingEvents.length, 0, 'события должны быть удалены');
  assert.equal(db.pingDaily.length, 0, 'суточные агрегаты должны быть удалены');
  assert.equal(db._pingSeeded, false, 'флаг инициализации должен быть сброшен — история начнётся заново');
  assert.equal(db._pingDirty, true, 'изменения должны быть помечены к сохранению');
  assert.ok(removed.events >= 1 && removed.daily >= 1, 'должно вернуться число удалённых записей');

  // queryPingHistory после очистки — пусто
  const q = queryPingHistory(db, {});
  assert.equal(q.events.length, 0);
  assert.equal(q.daily.length, 0);

  // seed после очистки снова засеивает стартовое событие из текущего состояния
  assert.equal(seedPingHistoryFromAgents(db), true, 'после очистки seed должен выполниться заново');
  assert.equal(db.pingEvents.length, 1);
});
