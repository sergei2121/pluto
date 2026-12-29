// ─── PLUTO: клиент REST API серверного ядра ─────────────────────────────────
import type { Agent, AlertRule, AuditEntry, BackupEntry, Device, EventItem, PingHistoryDevice, PingHistoryResponse, Settings, SlaRow, SourceTestReport, SrvMap, Tag, User, Webhook } from './types';
import { getState, store } from './store';

const TOKEN_KEY = 'pluto_token';
let token: string | null = null;

export function setApiToken(t: string | null) { token = t; if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); }
export function getApiToken(): string | null { if (token == null) token = localStorage.getItem(TOKEN_KEY); return token; }

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const t = getApiToken();
  if (t) headers['Authorization'] = `Bearer ${t}`;
  const res = await fetch(path, { method, headers, body: body != null ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  return data as T;
}

export interface ServerState {
  devices: Device[];
  agents: Agent[];
  tags: Tag[];
  events: EventItem[];
  alertRules: AlertRule[];
  webhooks: Webhook[];
  audit: AuditEntry[];
  backups: BackupEntry[];
  settings: Settings;
  users?: User[];
}

/** Результат проверки ядра: версия (или 'legacy' для старых ядер) + диагноз. */
export interface DetectResult { ver: string | null; diag: string; }

/**
 * Проверка доступности ядра. Не падает ни на чём:
 *  - JSON с version → актуальное ядро;
 *  - JSON без version → старое ядро ('legacy');
 *  - чистый текст «ok» (ранние server.js) → тоже старое ядро ('legacy');
 *  - всё остальное → ver: null + диагноз, который показывается в индикаторе.
 */
export async function detectApi(): Promise<DetectResult> {
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 2500);
    const res = await fetch('/api/health', { signal: ctrl.signal });
    clearTimeout(to);
    if (!res.ok) return { ver: null, diag: `health: HTTP ${res.status}` };
    const text = await res.text();
    try {
      const d = JSON.parse(text);
      if (d && typeof d === 'object' && d.version) return { ver: String(d.version), diag: '' };
      return { ver: 'legacy', diag: 'health: JSON без поля version (старое ядро)' };
    } catch {
      if (/^\s*"?ok"?\s*$/i.test(text)) return { ver: 'legacy', diag: 'health: текстовый ok (старое ядро)' };
      return { ver: null, diag: `health: неожиданный ответ «${text.trim().slice(0, 28)}»` };
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'нет ответа';
    return { ver: null, diag: /abort/i.test(msg) ? 'health: таймаут 2.5 с' : `health: ${msg}` };
  }
}

export const api = {
  login: (loginStr: string, pass: string, code?: string) =>
    req<{ token: string; user: User; requires2FA?: boolean }>('POST', '/api/auth/login', { login: loginStr, pass, code }),
  me: () => req<User>('GET', '/api/auth/me'),
  state: () => req<ServerState>('GET', '/api/state'),

  addDevice: (b: unknown) => req<Device>('POST', '/api/devices', b),
  updateDevice: (id: string, b: unknown) => req<Device>('PUT', `/api/devices/${id}`, b),
  deleteDevice: (id: string) => req<{ ok: boolean }>('DELETE', `/api/devices/${id}`),
  clearDevices: () => req<{ ok: boolean; removed: number }>('DELETE', '/api/devices'),
  checkDevice: (id: string) => req<{ ok: boolean; latency: number }>('POST', `/api/devices/${id}/check`),

  addAgent: (b: unknown) => req<Agent>('POST', '/api/agents', b),
  updateAgent: (id: string, b: unknown) => req<Agent>('PUT', `/api/agents/${id}`, b),
  deleteAgent: (id: string) => req<{ ok: boolean }>('DELETE', `/api/agents/${id}`),
  pollAgent: (id: string) => req<Agent>('POST', `/api/agents/${id}/poll`),
  agentGlances: (id: string, range: string) =>
    req<{ range: string; retentionDays: number; points: unknown[] }>('GET', `/api/agents/${id}/glances?range=${encodeURIComponent(range)}`),
  testAgentSource: (id: string) => req<SourceTestReport>('GET', `/api/agents/${id}/test-glances`),

  addTag: (label: string, color: string) => req<Tag>('POST', '/api/tags', { label, color }),
  deleteTag: (id: string) => req<{ ok: boolean }>('DELETE', `/api/tags/${id}`),
  updateTag: (id: string, patch: Partial<Tag>) => req<Tag>('PATCH', `/api/tags/${id}`, patch),

  saveSettings: (s: Settings) => req<Settings>('PUT', '/api/settings', s),
  testNotification: () => req<{ ok: boolean }>('POST', '/api/notifications/test'),
  restartShowcase: () => req<{ ok: boolean; port: number }>('POST', '/api/showcase/restart'),
  mirrorSyncNow: () => req<{ ok: boolean; error?: string | null }>('POST', '/api/mirror/sync-now'),

  // пороги / алерты
  upsertAlertRule: (r: AlertRule) => req<AlertRule>('POST', '/api/alerts', r),
  deleteAlertRule: (id: string) => req<{ ok: boolean }>('DELETE', `/api/alerts/${id}`),

  // вебхуки
  upsertWebhook: (w: Webhook) => req<Webhook>('POST', '/api/webhooks', w),
  deleteWebhook: (id: string) => req<{ ok: boolean }>('DELETE', `/api/webhooks/${id}`),
  testWebhook: (id: string) => req<{ ok: boolean; error?: string | null }>('POST', `/api/webhooks/${id}/test`),

  // пользователи (с правами меню)
  saveUser: (u: User, password?: string) => req<User>('POST', '/api/users', { ...u, password }),
  deleteUser: (id: string) => req<{ ok: boolean }>('DELETE', `/api/users/${id}`),

  // 2FA
  twoFASetup: () => req<{ secret: string; otpauth: string }>('POST', '/api/2fa/setup'),
  twoFAConfirm: (code: string) => req<{ ok: boolean }>('POST', '/api/2fa/confirm', { code }),
  twoFADisable: () => req<{ ok: boolean }>('POST', '/api/2fa/disable'),

  // бэкапы
  backupNow: () => req<BackupEntry>('POST', '/api/backup/now'),
  downloadBackup: (name: string) => `/api/backup/${encodeURIComponent(name)}`,
  deleteBackup: (name: string) => req<{ ok: boolean }>('DELETE', `/api/backup/${encodeURIComponent(name)}`),

  // экспорт/импорт всей базы (устройства + хабы + настройки + история пингов) на вновь развёрнутый PLUTO
  dbExportUrl: () => '/api/db/export',
  /** Авторизованное скачивание дампа (Bearer-токен подставляется заголовком). */
  dbExport: async (): Promise<Blob> => {
    const headers: Record<string, string> = {};
    const t = getApiToken();
    if (t) headers['Authorization'] = `Bearer ${t}`;
    const res = await fetch('/api/db/export', { headers });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    }
    return res.blob();
  },
  dbImport: (data: unknown, mode: 'merge' | 'replace') =>
    req<{ ok: boolean; counts: { devices: number; agents: number; users: number; tags: number; pingEvents?: number; pingDaily?: number } }>(
      'POST', '/api/db/import', { data, mode }),

  // ручная сверка WMI <-> LibreHardwareMonitor для хаба
  checkHardware: (id: string) => req<{ ok: boolean; hardware?: unknown; error?: string }>(
    'POST', `/api/agents/${id}/hardware-check`),

  // импорт устройств из CSV
  importDevices: (rows: unknown[]) => req<{ added: number; skipped: number }>('POST', '/api/devices/import', { rows }),

  // SLA
  sla: (days: number) => req<SlaRow[]>('GET', `/api/sla?days=${days}`),

  // история пингов (онлайн/офлайн устройств через агентов, глубина — 60 дней)
  pingHistory: (f: { agentId?: string; range?: string; ip?: string; days?: number }) => {
    const q = new URLSearchParams();
    if (f.agentId) q.set('agentId', f.agentId);
    if (f.range != null) q.set('range', f.range);
    if (f.ip) q.set('ip', f.ip);
    q.set('days', String(f.days ?? 30));
    return req<PingHistoryResponse>('GET', `/api/ping-history?${q.toString()}`);
  },
  pingHistoryDevices: () => req<{ devices: PingHistoryDevice[] }>('GET', '/api/ping-history/devices'),
  /** Полная очистка истории активности (события + суточные агрегаты). Только админ. */
  pingHistoryClear: () => req<{ ok: boolean; events: number; daily: number }>('POST', '/api/ping-history/clear'),

  // инвентаризация агента
  collectInventory: (id: string) => req<Agent>('POST', `/api/agents/${id}/inventory`),

  // карта VideoSRV (схема размещения видеосерверов по городу)
  srvMaps: () => req<{ maps: SrvMap[] }>('GET', '/api/srv-maps'),
  saveSrvMap: (m: Partial<SrvMap> & { name?: string }) => req<SrvMap>('POST', '/api/srv-maps', m),
  deleteSrvMap: (id: string) => req<{ ok: boolean }>('DELETE', `/api/srv-maps/${id}`),

  // автоустановка relay-агента по SSH из раздела «Развёртывание»
  provisionAgent: (b: {
    name?: string; host: string; login: string; password?: string; privateKey?: string;
    port?: number; sshPort?: number; pingTargets?: string[]; withSudo?: boolean; relayMode?: 'relay' | 'agent';
  }) => req<{
    ok: boolean; agentUrl: string; online?: boolean; steps: string[]; log: string; error?: string;
    agent?: { id: string; name: string; ip: string; agentUrl: string } | null;
  }>('POST', '/api/provision/agent', b),
};

/** Полная синхронизация состояния с ядром. */
export async function syncAll(): Promise<void> {
  if (getState().apiMode !== 'server') return;
  const st = await api.state();
  store.applyServerState(st);
}

/** Восстановление сессии по сохранённому токену. */
export async function restoreServerSession(): Promise<boolean> {
  const t = getApiToken();
  if (!t) return false;
  try {
    const me = await api.me();
    store.enterServer(me);
    await syncAll();
    return true;
  } catch {
    setApiToken(null);
    return false;
  }
}
