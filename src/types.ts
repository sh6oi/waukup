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

export interface DashboardStats {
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
