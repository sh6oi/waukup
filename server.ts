import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';

const DEFAULT_TARGET_URL = 'https://vndrapp1.onrender.com/';
const DEFAULT_INTERVAL_MINUTES = 10;
const DEFAULT_DWELL_SECONDS = 60;
const MAX_HISTORY_RECORDS = 100;
const STATE_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.resolve(STATE_DIR, 'scheduler-state.json');

export type SchedulerPhase = 'visiting' | 'waiting' | 'paused';
export type VisitTrigger = 'auto' | 'manual';
export type VisitStatus = 'running' | 'success' | 'partial' | 'failed';

export interface HeartbeatRecord {
  index: number;
  offsetSeconds: number;
  timestamp: string;
  statusCode: number | null;
  ok: boolean;
  latencyMs: number;
  bytes: number;
  pageTitle: string | null;
  error: string | null;
}

export interface VisitSession {
  id: string;
  cycleNumber: number;
  targetUrl: string;
  startedAt: string;
  endedAt: string | null;
  plannedDwellSeconds: number;
  actualDwellSeconds: number;
  trigger: VisitTrigger;
  status: VisitStatus;
  heartbeats: HeartbeatRecord[];
  avgLatencyMs: number | null;
  lastStatusCode: number | null;
  pageTitle: string | null;
  errorSummary: string | null;
}

export interface SchedulerConfig {
  targetUrl: string;
  intervalMinutes: number;
  dwellSeconds: number;
  enabled: boolean;
}

interface PersistedState {
  config: SchedulerConfig;
  cycleCounter: number;
  history: VisitSession[];
}

interface DashboardStats {
  totalCycles: number;
  successfulCycles: number;
  partialCycles: number;
  failedCycles: number;
  successRate: number | null;
  averageLatencyMs: number | null;
  lastStatusCode: number | null;
  lastCompletedAt: string | null;
}

export interface SchedulerSnapshot {
  serverTime: string;
  startedAt: string;
  phase: SchedulerPhase;
  config: SchedulerConfig;
  currentSession: VisitSession | null;
  nextRunAt: string | null;
  history: VisitSession[];
  stats: DashboardStats;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const version = net.isIP(normalized);
  if (version === 4) {
    return isPrivateOrReservedIpv4(normalized);
  }
  if (version === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('::ffff:')) {
      const v4 = normalized.slice('::ffff:'.length);
      if (net.isIP(v4) === 4) return isPrivateOrReservedIpv4(v4);
      return true;
    }
    // fc00::/7 (unique local), fe80::/10 (link-local), ff00::/8 (multicast)
    if (
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb') ||
      normalized.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

async function validatePublicTargetUrl(rawUrl: string): Promise<URL> {
  if (typeof rawUrl !== 'string') {
    throw new Error('الرابط غير صالح.');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('يرجى إدخال رابط صحيح.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('صيغة الرابط غير صحيحة.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('يجب أن يبدأ الرابط بـ https:// أو http://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('غير مسموح ببيانات اعتماد داخل الرابط.');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('لا يمكن استهداف عناوين الشبكة المحلية.');
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('لا يمكن استهداف عناوين IP الخاصة أو الداخلية.');
    }
    return parsed;
  }

  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error('تعذر التحقق من اسم النطاق (DNS).');
  }

  if (!records || records.length === 0) {
    throw new Error('لم يتم العثور على عنوان IP للنطاق.');
  }

  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('النطاق يشير إلى عنوان شبكة خاص غير مسموح به.');
    }
  }

  return parsed;
}

function decodeBasicHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTitleFromHtml(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]{1,200}?)<\/title>/i);
  if (!match) return null;
  const cleaned = decodeBasicHtmlEntities(match[1]);
  return cleaned || null;
}

async function performSafeHttpVisit(targetUrl: string): Promise<{
  statusCode: number;
  ok: boolean;
  latencyMs: number;
  bytes: number;
  pageTitle: string | null;
}> {
  let currentUrl = (await validatePublicTargetUrl(targetUrl)).toString();
  const startedAt = performance.now();
  const maxRedirects = 3;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; MudawimKeepAlive/1.0)',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8',
        'Cache-Control': 'no-cache',
      },
    });

    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get('location')
    ) {
      const location = response.headers.get('location')!;
      await response.body?.cancel();
      if (hop === maxRedirects) {
        throw new Error('تجاوز عدد التحويلات المسموح بها.');
      }
      const nextParsed = new URL(location, currentUrl);
      const validatedNext = await validatePublicTargetUrl(nextParsed.toString());
      currentUrl = validatedNext.toString();
      continue;
    }

    const contentType = response.headers.get('content-type') || '';
    const buffer = await response.arrayBuffer();
    const latencyMs = Math.round(performance.now() - startedAt);
    const bytes = buffer.byteLength;
    let pageTitle: string | null = null;

    if (contentType.toLowerCase().includes('text/html') && bytes > 0) {
      const slice = new Uint8Array(buffer.slice(0, 65_536));
      const text = new TextDecoder('utf-8', { fatal: false }).decode(slice);
      pageTitle = extractTitleFromHtml(text);
    }

    return {
      statusCode: response.status,
      ok: response.status >= 200 && response.status < 400,
      latencyMs,
      bytes,
      pageTitle,
    };
  }

  throw new Error('تعذر إتمام الطلب.');
}

class AutonomousVisitScheduler {
  private readonly serverStartedAt: string;
  private config: SchedulerConfig;
  private cycleCounter: number;
  private history: VisitSession[];
  private currentSession: VisitSession | null;
  private nextRunAtMs: number | null;
  private nextTimer: ReturnType<typeof setTimeout> | null;
  private activeVisitAbort: AbortController | null;
  private clients: Set<Response>;

  constructor() {
    this.serverStartedAt = new Date().toISOString();
    this.config = {
      targetUrl: DEFAULT_TARGET_URL,
      intervalMinutes: DEFAULT_INTERVAL_MINUTES,
      dwellSeconds: DEFAULT_DWELL_SECONDS,
      enabled: true,
    };
    this.cycleCounter = 0;
    this.history = [];
    this.currentSession = null;
    this.nextRunAtMs = null;
    this.nextTimer = null;
    this.activeVisitAbort = null;
    this.clients = new Set();
  }

  public async init(): Promise<void> {
    await this.loadState();
    if (this.config.enabled) {
      // Start first 1-minute visit automatically right after boot
      this.scheduleNextVisit(1500);
    }
  }

  private async loadState(): Promise<void> {
    try {
      const raw = await fs.readFile(STATE_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (parsed.config && typeof parsed.config.targetUrl === 'string') {
        try {
          const validated = await validatePublicTargetUrl(parsed.config.targetUrl);
          this.config.targetUrl = validated.toString();
        } catch {
          this.config.targetUrl = DEFAULT_TARGET_URL;
        }
      }
      if (
        parsed.config &&
        typeof parsed.config.intervalMinutes === 'number' &&
        Number.isInteger(parsed.config.intervalMinutes) &&
        parsed.config.intervalMinutes >= 1 &&
        parsed.config.intervalMinutes <= 1440
      ) {
        this.config.intervalMinutes = parsed.config.intervalMinutes;
      }
      if (
        parsed.config &&
        typeof parsed.config.dwellSeconds === 'number' &&
        Number.isInteger(parsed.config.dwellSeconds) &&
        parsed.config.dwellSeconds >= 10 &&
        parsed.config.dwellSeconds <= 300
      ) {
        this.config.dwellSeconds = parsed.config.dwellSeconds;
      }
      if (parsed.config && typeof parsed.config.enabled === 'boolean') {
        this.config.enabled = parsed.config.enabled;
      }
      if (typeof parsed.cycleCounter === 'number' && Number.isInteger(parsed.cycleCounter)) {
        this.cycleCounter = parsed.cycleCounter;
      }
      if (Array.isArray(parsed.history)) {
        this.history = parsed.history.slice(0, MAX_HISTORY_RECORDS);
      }
    } catch {
      // First run or missing state file; keep defaults
    }
  }

  private async persistState(): Promise<void> {
    try {
      await fs.mkdir(STATE_DIR, { recursive: true });
      const payload: PersistedState = {
        config: this.config,
        cycleCounter: this.cycleCounter,
        history: this.history.slice(0, MAX_HISTORY_RECORDS),
      };
      await fs.writeFile(STATE_FILE, JSON.stringify(payload, null, 2), 'utf-8');
    } catch (error) {
      console.error('Failed to persist scheduler state:', error);
    }
  }

  public addSseClient(res: Response): void {
    this.clients.add(res);
    this.sendSnapshotToClient(res);
  }

  public removeSseClient(res: Response): void {
    this.clients.delete(res);
  }

  private sendSnapshotToClient(res: Response): void {
    const data = JSON.stringify(this.getSnapshot());
    res.write(`data: ${data}\n\n`);
  }

  private broadcast(): void {
    if (this.clients.size === 0) return;
    const data = JSON.stringify(this.getSnapshot());
    for (const client of this.clients) {
      try {
        client.write(`data: ${data}\n\n`);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  private computeStats(): DashboardStats {
    const completed = this.history;
    const totalCycles = completed.length;
    let successfulCycles = 0;
    let partialCycles = 0;
    let failedCycles = 0;
    let latencySum = 0;
    let latencyCount = 0;

    for (const item of completed) {
      if (item.status === 'success') successfulCycles += 1;
      else if (item.status === 'partial') partialCycles += 1;
      else if (item.status === 'failed') failedCycles += 1;

      if (typeof item.avgLatencyMs === 'number') {
        latencySum += item.avgLatencyMs;
        latencyCount += 1;
      }
    }

    const latest = completed[0] ?? null;
    const successRate =
      totalCycles > 0
        ? Math.round(((successfulCycles + partialCycles) / totalCycles) * 100)
        : null;

    return {
      totalCycles,
      successfulCycles,
      partialCycles,
      failedCycles,
      successRate,
      averageLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
      lastStatusCode: this.currentSession?.lastStatusCode ?? latest?.lastStatusCode ?? null,
      lastCompletedAt: latest?.endedAt ?? null,
    };
  }

  public getSnapshot(): SchedulerSnapshot {
    let phase: SchedulerPhase = 'waiting';
    if (this.currentSession) {
      phase = 'visiting';
    } else if (!this.config.enabled) {
      phase = 'paused';
    }

    return {
      serverTime: new Date().toISOString(),
      startedAt: this.serverStartedAt,
      phase,
      config: { ...this.config },
      currentSession: this.currentSession
        ? {
            ...this.currentSession,
            heartbeats: [...this.currentSession.heartbeats],
          }
        : null,
      nextRunAt: this.nextRunAtMs ? new Date(this.nextRunAtMs).toISOString() : null,
      history: this.history,
      stats: this.computeStats(),
    };
  }

  private clearPendingTimer(): void {
    if (this.nextTimer) {
      clearTimeout(this.nextTimer);
      this.nextTimer = null;
    }
    this.nextRunAtMs = null;
  }

  private scheduleNextVisit(delayMs: number): void {
    this.clearPendingTimer();
    if (!this.config.enabled) {
      this.broadcast();
      return;
    }
    const safeDelay = Math.max(500, delayMs);
    this.nextRunAtMs = Date.now() + safeDelay;
    this.nextTimer = setTimeout(() => {
      this.nextTimer = null;
      this.nextRunAtMs = null;
      void this.executeVisitCycle('auto');
    }, safeDelay);
    this.broadcast();
  }

  public async triggerManualVisit(): Promise<{ accepted: boolean; message: string }> {
    if (this.currentSession) {
      return { accepted: false, message: 'توجد زيارة نشطة حالياً قيد التنفيذ.' };
    }
    this.clearPendingTimer();
    void this.executeVisitCycle('manual');
    return { accepted: true, message: 'تم بدء زيارة فورية لمدة دقيقة واحدة.' };
  }

  public async setEnabled(enabled: boolean): Promise<void> {
    this.config.enabled = enabled;
    if (!enabled) {
      this.clearPendingTimer();
      await this.persistState();
      this.broadcast();
      return;
    }
    await this.persistState();
    if (!this.currentSession && !this.nextTimer) {
      this.scheduleNextVisit(1500);
    } else {
      this.broadcast();
    }
  }

  public async updateConfig(input: {
    targetUrl?: string;
    intervalMinutes?: number;
    dwellSeconds?: number;
  }): Promise<SchedulerConfig> {
    if (typeof input.targetUrl === 'string') {
      const validatedUrl = await validatePublicTargetUrl(input.targetUrl);
      this.config.targetUrl = validatedUrl.toString();
    }
    if (typeof input.intervalMinutes === 'number') {
      if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 1 || input.intervalMinutes > 1440) {
        throw new Error('فترة التكرار يجب أن تكون عدداً صحيحاً بين 1 و 1440 دقيقة.');
      }
      this.config.intervalMinutes = input.intervalMinutes;
    }
    if (typeof input.dwellSeconds === 'number') {
      if (!Number.isInteger(input.dwellSeconds) || input.dwellSeconds < 10 || input.dwellSeconds > 300) {
        throw new Error('مدة البقاء يجب أن تكون عدداً صحيحاً بين 10 و 300 ثانية.');
      }
      this.config.dwellSeconds = input.dwellSeconds;
    }

    await this.persistState();

    // Reschedule waiting countdown to match updated interval if not currently visiting
    if (this.config.enabled && !this.currentSession) {
      this.scheduleNextVisit(this.config.intervalMinutes * 60_000);
    } else {
      this.broadcast();
    }

    return { ...this.config };
  }

  public async clearHistory(): Promise<void> {
    this.history = [];
    await this.persistState();
    this.broadcast();
  }

  private buildHeartbeatOffsets(dwellSeconds: number): number[] {
    if (dwellSeconds <= 20) {
      return [0, dwellSeconds];
    }
    // Distribute heartbeats every ~20s across the 60s dwell (e.g. 0, 20, 40, 58)
    const offsets: number[] = [0];
    for (let sec = 20; sec < dwellSeconds - 4; sec += 20) {
      offsets.push(sec);
    }
    offsets.push(Math.max(dwellSeconds - 2, offsets[offsets.length - 1] + 2));
    return offsets;
  }

  private sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async executeVisitCycle(trigger: VisitTrigger): Promise<void> {
    if (this.currentSession) return;

    this.cycleCounter += 1;
    const cycleStartMs = Date.now();
    const targetUrl = this.config.targetUrl;
    const dwellSeconds = this.config.dwellSeconds;
    const intervalMs = this.config.intervalMinutes * 60_000;

    const session: VisitSession = {
      id: `cycle-${this.cycleCounter}-${cycleStartMs}`,
      cycleNumber: this.cycleCounter,
      targetUrl,
      startedAt: new Date(cycleStartMs).toISOString(),
      endedAt: null,
      plannedDwellSeconds: dwellSeconds,
      actualDwellSeconds: 0,
      trigger,
      status: 'running',
      heartbeats: [],
      avgLatencyMs: null,
      lastStatusCode: null,
      pageTitle: null,
      errorSummary: null,
    };

    this.currentSession = session;
    this.activeVisitAbort = new AbortController();
    const abortSignal = this.activeVisitAbort.signal;
    this.broadcast();

    const offsets = this.buildHeartbeatOffsets(dwellSeconds);

    try {
      for (let i = 0; i < offsets.length; i += 1) {
        if (abortSignal.aborted) break;

        const targetOffsetMs = offsets[i] * 1000;
        const elapsedSoFar = Date.now() - cycleStartMs;
        if (targetOffsetMs > elapsedSoFar) {
          await this.sleepWithAbort(targetOffsetMs - elapsedSoFar, abortSignal);
        }
        if (abortSignal.aborted) break;

        const hbStartMs = Date.now();
        const offsetSeconds = Math.round((hbStartMs - cycleStartMs) / 1000);

        try {
          const result = await performSafeHttpVisit(targetUrl);
          const hb: HeartbeatRecord = {
            index: i + 1,
            offsetSeconds,
            timestamp: new Date().toISOString(),
            statusCode: result.statusCode,
            ok: result.ok,
            latencyMs: result.latencyMs,
            bytes: result.bytes,
            pageTitle: result.pageTitle,
            error: result.ok ? null : `HTTP ${result.statusCode}`,
          };
          session.heartbeats.push(hb);
          session.lastStatusCode = result.statusCode;
          if (result.pageTitle) session.pageTitle = result.pageTitle;
        } catch (err) {
          const message = err instanceof Error ? err.message : 'فشل الاتصال بالرابط';
          const hb: HeartbeatRecord = {
            index: i + 1,
            offsetSeconds,
            timestamp: new Date().toISOString(),
            statusCode: null,
            ok: false,
            latencyMs: Math.round(Date.now() - hbStartMs),
            bytes: 0,
            pageTitle: null,
            error: message,
          };
          session.heartbeats.push(hb);
          session.errorSummary = message;
        }

        session.actualDwellSeconds = Math.round((Date.now() - cycleStartMs) / 1000);
        this.broadcast();
      }

      // Hold the remaining seconds of the 1-minute stay until full dwellSeconds completes
      const remainingDwellMs = cycleStartMs + dwellSeconds * 1000 - Date.now();
      if (remainingDwellMs > 0 && !abortSignal.aborted) {
        await this.sleepWithAbort(remainingDwellMs, abortSignal);
      }
    } finally {
      const endedMs = Date.now();
      session.endedAt = new Date(endedMs).toISOString();
      session.actualDwellSeconds = Math.max(1, Math.round((endedMs - cycleStartMs) / 1000));

      const okCount = session.heartbeats.filter((h) => h.ok).length;
      const totalHb = session.heartbeats.length;
      const latencies = session.heartbeats
        .filter((h) => h.ok && h.latencyMs >= 0)
        .map((h) => h.latencyMs);

      session.avgLatencyMs =
        latencies.length > 0
          ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length)
          : null;

      if (totalHb > 0 && okCount === totalHb) {
        session.status = 'success';
        session.errorSummary = null;
      } else if (okCount > 0) {
        session.status = 'partial';
      } else {
        session.status = 'failed';
        if (!session.errorSummary) {
          session.errorSummary = 'تعذر الوصول إلى الرابط المستهدف.';
        }
      }

      this.history = [session, ...this.history].slice(0, MAX_HISTORY_RECORDS);
      this.currentSession = null;
      this.activeVisitAbort = null;
      await this.persistState();

      // Schedule next cycle at exactly 10 minutes from this cycle's start (or at least 15s gap if a cycle overran)
      if (this.config.enabled) {
        const nextDelay = Math.max(15_000, cycleStartMs + intervalMs - Date.now());
        this.scheduleNextVisit(nextDelay);
      } else {
        this.broadcast();
      }
    }
  }
}

async function startServer(): Promise<void> {
  const app = express();
  const port = Number.parseInt(process.env.PORT ?? '3000', 10) || 3000;
  const scheduler = new AutonomousVisitScheduler();
  await scheduler.init();

  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, uptimeSeconds: Math.round(process.uptime()) });
  });

  app.get('/api/state', (_req: Request, res: Response) => {
    res.json(scheduler.getSnapshot());
  });

  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    scheduler.addSseClient(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      scheduler.removeSseClient(res);
    });
  });

  app.post('/api/visit-now', async (_req: Request, res: Response) => {
    const result = await scheduler.triggerManualVisit();
    res.status(result.accepted ? 202 : 409).json(result);
  });

  app.post('/api/toggle', async (req: Request, res: Response) => {
    const enabled = Boolean(req.body?.enabled);
    await scheduler.setEnabled(enabled);
    res.json(scheduler.getSnapshot());
  });

  app.put('/api/config', async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const payload: {
        targetUrl?: string;
        intervalMinutes?: number;
        dwellSeconds?: number;
      } = {};

      if (body.targetUrl !== undefined) {
        if (typeof body.targetUrl !== 'string') {
          res.status(400).json({ error: 'صيغة الرابط غير صالحة.' });
          return;
        }
        payload.targetUrl = body.targetUrl;
      }
      if (body.intervalMinutes !== undefined) {
        const parsed = Number(body.intervalMinutes);
        if (!Number.isInteger(parsed)) {
          res.status(400).json({ error: 'فترة التكرار يجب أن تكون رقماً صحيحاً.' });
          return;
        }
        payload.intervalMinutes = parsed;
      }
      if (body.dwellSeconds !== undefined) {
        const parsed = Number(body.dwellSeconds);
        if (!Number.isInteger(parsed)) {
          res.status(400).json({ error: 'مدة البقاء يجب أن تكون رقماً صحيحاً.' });
          return;
        }
        payload.dwellSeconds = parsed;
      }

      await scheduler.updateConfig(payload);
      res.json(scheduler.getSnapshot());
    } catch (error) {
      const message = error instanceof Error ? error.message : 'تعذر حفظ الإعدادات.';
      res.status(400).json({ error: message });
    }
  });

  app.delete('/api/history', async (_req: Request, res: Response) => {
    await scheduler.clearHistory();
    res.json(scheduler.getSnapshot());
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Mudawim server listening on http://0.0.0.0:${port}`);
  });
}

void startServer();
