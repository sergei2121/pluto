// ─── PLUTO: модель данных ───────────────────────────────────────────────────

export type DeviceType = 'ping' | 'http' | 'api' | 'rtsp' | 'sip' | 'snmp' | 'ssl';
export type DeviceStatus = 'up' | 'down' | 'degraded' | 'unknown';
export type Route =
  | 'dashboard' | 'devices' | 'agents' | 'monitoring' | 'agent-pings' | 'ping-history' 
  | 'network-map' | 'srv-map'
  | 'stats-bars' | 'stats-ws' | 'sla' | 'settings' | 'deploy';
export type Severity = 'ok' | 'warn' | 'crit' | 'info';
export type Role = 'admin' | 'viewer';

/** Куда попадает агент в статистике: Bars, WS или никуда (только «Агенты»). */
export type StatsView = '' | 'bars' | 'ws';

/** Метка SNMP (OID) для чтения с сетевого устройства. */
export interface SnmpOid {
  oid: string;
  label: string;
  unit?: string;
}

export interface Device {
  id: string;
  name: string;
  type: DeviceType;
  address: string;
  port?: number | null;
  path?: string;
  method?: string | null;
  body?: string | null;
  interval: number; // сек
  tags: string[];
  favorite: boolean;
  status: DeviceStatus;
  latency: number | null; // мс, null = нет ответа
  baseline: number | null; // скользящая базовая задержка
  history: number[]; // -1 = сбой
  fails: number;
  lastCheck: number;
  lastChange: number;
  lastSuccess?: number | null; // timestamp последнего успешного пинга
  offlineSince?: number | null; // timestamp ухода в офлайн (для статистики 30 дней)
  offlineDuration30d?: number; // суммарное время в офлайне за 30 дней (мс)
  checking: boolean;
  approx: boolean;
  // SNMP
  snmpCommunity?: string; // public
  snmpOids?: SnmpOid[]; // что читать
  snmpValues?: Record<string, string>; // oid -> значение (последний опрос)
  // SSL
  sslDaysLeft?: number | null; // дней до истечения сертификата
  sslSubject?: string; // кому выдан
  createdAt: number;
}

/** Результат пинга одного IP через relay-агент (серия ICMP-пакетов на агенте). */
export interface RelayPingResult {
  ip: string;
  alive: boolean;
  latency: number | null; // мс, медиана серии, измеренная НА агенте (его локальная сеть)
  /** RTT устройства (медиана серии ICMP на агенте), измеренная НА агенте. */
  pathMs?: number | null;
  hubRttMs?: number | null; // RTT ядро→ПК хаба (отдельная метрика, в RTT целей не входит)
  minMs?: number | null;   // минимальный RTT в серии
  avgMs?: number | null;   // среднее по серии
  maxMs?: number | null;   // максимальный RTT в серии
  jitterMs?: number | null; // разброс min..max — показатель стабильности канала
  lossPct?: number | null;  // потери пакетов в серии, %
  sent?: number | null;     // пакетов отправлено
  received?: number | null; // ответов получено
  lastSuccess?: number | null; // timestamp последнего успешного пинга
  offlineSince?: number | null; // timestamp ухода в офлайн (для статистики 30 дней)
  offlineDuration30d?: number; // суммарное время в офлайне за 30 дней (мс)
}

/** Результат опроса одной цели (IP / диапазон) через relay-агент. */
export interface RelayTargetResult {
  target: string; // отображаемое имя (или диапазон, если имени нет)
  name?: string; // кастомное имя группы
  range?: string; // диапазон IP
  lastCheck: number;
  results?: RelayPingResult[];
}

// ─── История пингов (месячное хранение онлайн/офлайн) ────────────────────────

/** Событие смены состояния пингуемого устройства. */
export interface PingHistoryEvent {
  id: string;
  key: string;      // agentId|range|ip
  ts: number;       // время события
  up: boolean;      // true — стало онлайн, false — ушло в офлайн
  agentId: string;
  agentName: string;
  range: string;
  target: string;   // имя цели (или диапазон)
  ip: string;
}

/** Суточный агрегат доступности устройства. */
export interface PingDailyRecord {
  key: string;
  date: string;     // YYYY-MM-DD (глубина записи — 30 дней)
  agentId: string;
  agentName: string;
  target: string;
  ip: string;       // какой IP
  uptimeMs: number;     // время в онлайне за сутки (мс)
  uptimePct: number;    // % онлайна за день (от фактического окна наблюдения)
  windowMs?: number;    // фактическое окно суточного расчёта (<= 24ч)
  downCount: number;    // число уходов в офлайн за сутки
}

/** Текущее состояние пингуемого устройства (для фильтров страницы истории). */
export interface PingHistoryDevice {
  agentId: string;
  agentName: string;
  range: string;
  target: string;
  ip: string;
  alive: boolean;
  latency: number | null;
  lastSuccess: number | null;
  offlineSince: number | null;
}

export interface PingHistoryResponse {
  events: PingHistoryEvent[];
  daily: PingDailyRecord[];
  days: number;
}

// ─── Телеметрия Glances ──────────────────────────────────────────────────────

/** Точка истории Glances (компактная — для графиков, хранение 30 дней). */
export interface GlancesPoint {
  t: number;
  cpu: number | null; // CPU, %
  gpu: number | null; // GPU, %
  ram: number | null; // RAM, %
  rx: number | null; // основной адаптер, КБ/с
  tx: number | null;
  cput: number | null; // температура CPU, °C
  ssdt: number | null; // температура SSD, °C
  diskUsed: number | null; // заполненность основной ФС, %
  diskRead: number | null; // скорость чтения диска, Rps (reads per second)
  diskWrite: number | null; // скорость записи диска, Wps (writes per second)
  swap: number | null; // Swap, %
  load1: number | null; // Load avg 1 min
  load5: number | null; // Load avg 5 min
  load15: number | null; // Load avg 15 min
  fanSpeed: number | null; // Скорость вентилятора, RPM
  battery: number | null; // Заряд батареи, %
  wifiQuality: number | null; // Качество WiFi, %
}

export interface GlancesDisk { mnt: string; percent: number | null; usedGB: number | null; sizeGB: number | null; }
export interface GlancesAdapter { name: string; rx: number | null; tx: number | null; speed?: number | null; isUp?: boolean; } // rx/tx: КБ/с, speed: Мбит/с
export interface GlancesSensor { label: string; value: number; unit: string; kind: string; } // температуры, вент.
export interface GlancesProcess { pid: number; name: string; cpu: number | null; mem: number | null; status: string; username?: string; }

/** Результат сверки WMI <-> LibreHardwareMonitor / AIDA64 (пишет server/src/lib/lhm.js). */
export interface HardwareCheckItem { metric: string; wmi: number | string | null; lhm: number | string | null; match: boolean | null; }
export interface HardwareSnapshot {
  ts: number;
  source: 'librehardwaremonitor' | 'aida64-sensor-page' | 'wmi-only' | string;
  sensors?: Record<string, { value: number; unit: string }>;
  temps?: { cpu: number | null; disks: { label: string; temp?: number | null }[] };
  wmi: { cpuTemp: number | null; gpuTemp: number | null; disks: { label: string; temp: number | null; smartStatus: string | null }[] } | null;
  checks: HardwareCheckItem[];
  status: 'ok' | 'mismatch' | 'no-lhm' | string;
}

/** Полный снимок Glances (последний опрос — для карточки агента). */
export interface GlancesSnapshot {
  t: number;
  cpu: number | null;
  cpuCores: number[]; // загрузка каждого ядра, %
  cpuUser: number | null; // CPU user, %
  cpuSystem: number | null; // CPU system, %
  cpuIowait: number | null; // CPU iowait, %
  cpuFreq: number | null; // CPU частота, MHz
  gpu: number | null;
  gpuTemp: number | null;
  gpuMem: number | null; // GPU память, MB
  gpuMemPercent: number | null; // GPU память, %
  ram: number | null;
  ramUsedGB: number | null;
  ramTotalGB: number | null;
  ramAvailableGB: number | null;
  swap: number | null;
  swapUsedGB: number | null;
  swapTotalGB: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  cput: number | null; // Package / CPU
  ssdt: number | null;
  hddTemp: number | null; // Температура HDD
  disks: GlancesDisk[];
  adapters: GlancesAdapter[]; // все сетевые адаптеры
  mainAdapter: string | null; // выбранный реальный адаптер
  rx: number | null; // основной адаптер, КБ/с
  tx: number | null;
  sensors: GlancesSensor[]; // все доступные температуры/вентиляторы
  uptimeSec: number | null;
  via: string; // api4 | api3
  diskRead: number | null; // скорость чтения, Rps (reads per second)
  diskWrite: number | null; // скорость записи, Wps (writes per second)
  fanSpeed: number | null; // Скорость вентилятора, RPM
  battery: number | null; // Заряд батареи, %
  batteryTimeLeft: number | null; // Время работы от батареи, сек
  batteryIsCharging: boolean | null;
  wifiSSID: string | null;
  wifiQuality: number | null;
  wifiSignal: number | null;
  wifiBitrate: number | null;
  processes: GlancesProcess[]; // топ процессов по CPU
  containers: Array<{ name: string; status: string; cpu: number | null; mem: number | null }>;
  cloudProvider: string | null;
}

/** Период для статистики. */
export type StatsRange = '5m' | '30m' | '3h' | '24h' | '7d' | '30d';

/** Куда попадает агент в статистике. */
export type StatsView2 = StatsView;

/** Источник телеметрии: Glances, Netdata, Telegraf или Prometheus. */
export type TelemetrySource = 'glances' | 'netdata' | 'telegraf' | 'prometheus' | '';

/** Агент = ПК: пинг (uptime), телеметрия Glances/Netdata/Telegraf/Prometheus и relay-пинги локальных устройств. */
export interface Agent {
  id: string;
  name: string;
  ip: string; // адрес ПК
  relayUrl: string; // адрес pluto-relay, напр. http://192.168.1.10:8091
  glancesUrl: string; // адрес Glances (glances -w), напр. http://192.168.1.10:61208
  agentUrl?: string; // адрес Pluto Agent на хаб-ПК (для /api/hardware — снимок LibreHardwareMonitor)
  netdataUrl?: string; // адрес Netdata, напр. http://192.168.1.10:19999
  telemetryUrl?: string; // адрес Telegraf/Prometheus endpoint
  telemetrySource?: TelemetrySource; // какой источник использовать
  pingTargets: Array<{ name: string; range: string }>; // цели с кастомными именами, доступные только этому ПК
  targets: RelayTargetResult[];
  tags: string[]; // присвоенные теги (редактируются в «Изменить»)
  favorite: boolean; // избранное на главной
  /** В какую вкладку статистики попадает агент: 'bars' | 'ws' | '' (ни в какую). */
  statsView: StatsView;
  pingsFavorite: boolean; // окно «Пинги агентов» на главной
  pingsShowcase: boolean; // окно «Пинги агентов» на публичной витрине
  online: boolean;
  latency: number | null; // пинг до ПК, мс
  onlineSince: number;
  lastSeen: number;
  lastPoll: number;
  lastGlances: number;
  latHist: { t: number; ms: number | null }[];
  glances: GlancesPoint[]; // история (в /api/state — хвост, полная — отдельным запросом)
  glancesLatest: GlancesSnapshot | null;
  glancesError: string | null;
  /** Инвентаризация: данные о машине, собираемые через relay. */
  inventory?: AgentInventory | null;
  aida64Url?: string; // сенсорная страница AIDA64/LHM на хаб-ПК (для сверки WMI)
  hardware?: HardwareSnapshot | null; // последний результат сверки WMI <-> LibreHardwareMonitor
  hardwareHistory?: HardwareSnapshot[]; // последние 200 снимков сверки
  createdAt: number;
}

/** Инвентаризационные данные машины (hostname, ОС, железо) — собирает relay. */
export interface AgentInventory {
  hostname: string | null;
  os: string | null;
  cpuModel: string | null;
  cores: number | null;
  ramGB: number | null;
  arch: string | null;
  collectedAt: number;
}

export interface Tag {
  id: string;
  label: string;
  color: string;
  visible: boolean; // видимость тега на странице "Устройства"
}

export interface EventItem {
  id: string;
  ts: number;
  sev: Severity;
  source: 'device' | 'agent' | 'system' | 'audit';
  text: string;
}

// ─── Пороги и алерты ────────────────────────────────────────────────────────

/** Метрика, по которой можно строить порог. */
export type AlertMetric =
  | 'cpu' | 'gpu' | 'ram' | 'cput' | 'ssdt' | 'diskUsed' | 'diskRead' | 'diskWrite' | 'swap' | 'load1' // Glances
  | 'hddError' | 'diskCount' // HDD ошибки и количество дисков
  | 'latency' | 'sslDaysLeft'; // устройства

export type AlertOp = 'gt' | 'lt' | 'gte' | 'lte';

/** Правило порога: метрика + оператор + значение + длительность нарушения. */
export interface AlertRule {
  id: string;
  name: string;
  metric: AlertMetric;
  op: AlertOp;
  value: number;
  /** Мин. длительность нарушения (сек) до срабатывания, чтобы не дёргать на всплесках. */
  forSec: number;
  sev: Severity; // с какой важностью создавать событие
  notify: boolean; // отправлять ли уведомление
  target: string; // '' = все агенты/устройства; иначе id агента/устройства
  enabled: boolean;
  /** Сервер ведёт: с какого момента метрика нарушает порог (для forSec). */
  breachSince?: number | null;
  lastTriggered?: number | null;
}

// ─── Webhook-интеграции ─────────────────────────────────────────────────────

export interface Webhook {
  id: string;
  name: string;
  url: string;
  /** Какие события отправлять. */
  events: { down: boolean; degraded: boolean; recover: boolean; agentOff: boolean; agentOn: boolean; threshold: boolean };
  enabled: boolean;
  lastSent?: number | null;
  lastError?: string | null;
}

// ─── Бэкапы БД ──────────────────────────────────────────────────────────────

export interface BackupEntry {
  name: string; // имя файла
  ts: number; // время создания
  size: number; // байт
}

// ─── Журнал действий (audit) ───────────────────────────────────────────────

export interface AuditEntry {
  id: string;
  ts: number;
  user: string; // логин
  action: string; // add-device, del-agent, change-settings, login...
  detail: string;
}

// ─── 2FA ────────────────────────────────────────────────────────────────────

export interface TwoFAState {
  enabled: boolean;
  secret: string | null; // base32-секрет TOTP (показывается один раз при включении)
  pendingSecret?: string | null; // при активации — до подтверждения кодом
}

// ─── Пользователи и права ──────────────────────────────────────────────────

export interface User {
  id: string;
  login: string;
  name: string;
  role: Role;
  /**
   * Права viewer:
   *  menu   — какие пункты бокового меню доступны;
   *  device — какие типы устройств видны/управляемы.
   * Для admin поля игнорируются (полный доступ).
   */
  menuScope: Route[];
  deviceScope: DeviceType[];
  builtIn: boolean;
  twoFA: TwoFAState;
  /** Тема интерфейса пользователя (выбирается администратором в настройках). */
  theme: 'dark' | 'light';
  createdAt: number;
}

export interface MirrorSettings { enabled: boolean; url: string; secret: string; interval: number; }

export interface SlaReportSettings {
  enabled: boolean;
  schedule: 'daily' | 'weekly' | 'monthly';
  hour: number; // час генерации (0-23)
  dayOfWeek?: number; // для weekly (0-6, 0=воскресенье)
  dayOfMonth?: number; // для monthly (1-31)
  outputPath: string; // путь к папке "Отчет SLA" на локальном сервере
}

export interface Settings {
  intervals: Record<DeviceType | 'agent' | 'glances', number>;
  timeoutMs: number;
  failThreshold: number;
  degradeFactor: number; // во сколько раз выше базовой = деградация
  degradeMinMs: number;
  mirror: MirrorSettings;
  snmp: { community: string; timeoutMs: number }; // глобальные SNMP-настройки
  backup: { enabled: boolean; keep: number; lastAt: number | null }; // авто-бэкап (раз в сутки)
  prometheus: { enabled: boolean }; // /metrics для Prometheus
  telegramBot: { enabled: boolean; token: string }; // команды бота (/status, /ping)
  slaReport: SlaReportSettings; // настройки авто-отчета SLA
  notifications: {
    telegram: { enabled: boolean; botToken: string; chatId: string };
    email: { enabled: boolean; smtp: string; from: string; to: string };
    push: { enabled: boolean };
    integrations: {
      slack: { enabled: boolean; webhookUrl: string };
      teams: { enabled: boolean; webhookUrl: string };
      discord: { enabled: boolean; webhookUrl: string };
    };
    // Группы событий: устройства / агенты / пинги агентов
    on: {
      device: { down: boolean; degraded: boolean; recover: boolean };
      agent: { agentOff: boolean; agentOn: boolean };
      ping: { threshold: boolean; pingDown: boolean; pingRecover: boolean };
    };
  };
}

export const DEVICE_TYPE_META: Record<DeviceType, { label: string; desc: string }> = {
  ping: { label: 'PING', desc: 'ICMP-эхо, задержка и потеря пакетов' },
  http: { label: 'HTTP', desc: 'HTTP-запрос на хост:порт/путь' },
  api: { label: 'API', desc: 'Кастомная команда GET/POST с телом' },
  rtsp: { label: 'RTSP', desc: 'Проверка видеопотока (OPTIONS/DESCRIBE)' },
  sip: { label: 'SIP', desc: 'SIP OPTIONS эндпоинта телефонии' },
  snmp: { label: 'SNMP', desc: 'Сетевое оборудование: аптайм, порты, температура' },
  ssl: { label: 'SSL', desc: 'Срок действия TLS-сертификата, предупреждение заранее' },
};

export const DEVICE_TYPES: DeviceType[] = ['ping', 'http', 'api', 'rtsp', 'sip', 'snmp', 'ssl'];

/** Пункты бокового меню (для настройки прав viewer). */
export const MENU_ITEMS: { route: Route; label: string; adminOnly?: boolean }[] = [
  { route: 'dashboard', label: 'Главная' },
  { route: 'devices', label: 'Устройства' },
  { route: 'agents', label: 'Хабы' },
  { route: 'monitoring', label: 'Мониторинг' },
  { route: 'agent-pings', label: 'Активность хабов' },
  { route: 'ping-history', label: 'История активности' },
  { route: 'network-map', label: 'Карта сети' },
  { route: 'srv-map', label: 'Карта VideoSRV' },
  { route: 'stats-bars', label: 'VideoSRV' },
  { route: 'stats-ws', label: 'Статистика WS' },
  { route: 'sla', label: 'SLA-отчёт' },
  { route: 'settings', label: 'Настройки системы', adminOnly: true },
  { route: 'deploy', label: 'Развёртывание' },
];

/** Предустановленные SNMP-OID (MIB-II, поддерживаются почти всеми устройствами). */
export const SNMP_PRESETS: SnmpOid[] = [
  { oid: '1.3.6.1.2.1.1.3.0', label: 'Аптайм' },
  { oid: '1.3.6.1.2.1.1.5.0', label: 'Имя хоста' },
  { oid: '1.3.6.1.2.1.25.3.3.1.2', label: 'Загрузка CPU, %' },
  { oid: '1.3.6.1.2.1.25.2.3.1.6', label: 'Использовано RAM' },
  { oid: '1.3.6.1.2.1.2.2.1.8', label: 'Статус портов (ifOperStatus)' },
];

/** Отчёт диагностики источника (Glances). */
export interface SourceTestReport {
  ok: boolean;
  url: string;
  via: string | null;
  error?: string;
  values?: GlancesPoint;
  recognized?: string[];
  missing?: string[];
  disks?: GlancesDisk[];
  netIface?: string | null;
}

/** SLA-строка: доступность устройства за период. */
export interface SlaRow {
  id: string;
  name: string;
  type: DeviceType;
  uptimePct: number; // % доступности
  downCount: number; // сколько раз падало
  avgLatency: number | null;
}

// ─── Карта VideoSRV: схема размещения видеосерверов по городу ───────────────

/** Тип канала связи между узлами карты VideoSRV. */
export type SrvLinkKind = 'fiber' | 'radio' | 'lan';

/** Иконка узла на карте. */
// 'switch' оставлен в типе для совместимости с ранее сохранёнными картами:
// отдельного «коммутатора» больше нет — такие узлы отображаются как серверы.
export type SrvNodeIcon = 'server' | 'switch';

/** Узел карты (видеосервер; коммутатор и порт — поля узла). */
export interface SrvMapNode {
  id: string;
  label: string;            // название узла
  agentId: string | null;   // хаб из списка с тегом "VideoSRV"
  x: number;                // координаты на холсте 0..1400 × 0..900
  y: number;
  icon: SrvNodeIcon;        // иконка на карте (сервер; 'switch' — устаревшее значение из старых карт)
  district: string;         // ЖК / офис
  switchName: string;       // коммутатор, к которому подключён сервер
  address: string;          // ip 1
  mask: string;             // маска для ip 1
  gateway: string;          // шлюз для ip 1
  address2: string;         // ip 2
  mask2: string;            // маска для ip 2
  gateway2: string;         // шлюз для ip 2
  building: string;         // логин
  secret: string;           // пароль
  port: string;             // порт коммутатора, к которому подключён сервер
  comment: string;          // комментарий к серверу
  updatedAt?: number;
}

/** Связь между узлами карты. */
export interface SrvMapLink {
  id: string;
  from: string;             // id узла
  to: string;               // id узла
  kind: 'fiber' | 'radio' | 'lan';
  label: string;            // подпись канала
  portFrom: string;         // порт на первом узле
  portTo: string;           // порт на втором узле
  comment: string;
}

/** Полная карта VideoSRV. */
export interface SrvMap {
  id: string;
  name: string;
  nodes: SrvMapNode[];
  links: SrvMapLink[];
  createdAt: number;
  updatedAt: number;
  /** Демо-карта (из старой поставки) — не отображается в списке. */
  demo?: boolean;
}
