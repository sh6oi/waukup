import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { SchedulerSnapshot, VisitSession, VisitStatus } from './types';

const DEFAULT_URL = 'https://vndrapp1.onrender.com/';

function formatDurationMMSS(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

function formatArabicTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('ar-SA', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function formatArabicDateTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('ar-SA', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function getStatusMeta(status: VisitStatus): {
  label: string;
  colorClass: string;
  Icon: typeof CheckCircle2;
} {
  switch (status) {
    case 'running':
      return {
        label: 'قيد التنفيذ',
        colorClass: 'text-emerald-700',
        Icon: Activity,
      };
    case 'success':
      return {
        label: 'ناجحة',
        colorClass: 'text-emerald-700',
        Icon: CheckCircle2,
      };
    case 'partial':
      return {
        label: 'جزئية',
        colorClass: 'text-amber-700',
        Icon: AlertTriangle,
      };
    case 'failed':
      return {
        label: 'فاشلة',
        colorClass: 'text-red-700',
        Icon: XCircle,
      };
  }
}

export default function App() {
  const [snapshot, setSnapshot] = useState<SchedulerSnapshot | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const [isTriggering, setIsTriggering] = useState<boolean>(false);
  const [isToggling, setIsToggling] = useState<boolean>(false);
  const [isSavingConfig, setIsSavingConfig] = useState<boolean>(false);
  const [confirmClear, setConfirmClear] = useState<boolean>(false);

  const [filterStatus, setFilterStatus] = useState<'all' | 'success' | 'partial' | 'failed'>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);

  const [formUrl, setFormUrl] = useState<string>(DEFAULT_URL);
  const [formInterval, setFormInterval] = useState<string>('10');
  const [formDwell, setFormDwell] = useState<string>('60');
  const [configDirty, setConfigDirty] = useState<boolean>(false);

  useEffect(() => {
    const ticker = setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => clearInterval(ticker);
  }, []);

  useEffect(() => {
    let active = true;
    let eventSource: EventSource | null = null;
    let fallbackPoller: ReturnType<typeof setInterval> | null = null;

    const applySnapshot = (data: SchedulerSnapshot) => {
      if (!active) return;
      const serverTs = Date.parse(data.serverTime);
      if (!Number.isNaN(serverTs)) {
        setClockOffsetMs(serverTs - Date.now());
      }
      setSnapshot(data);
      setLoadError(null);
    };

    const fetchInitial = async () => {
      try {
        const res = await fetch('/api/state', { cache: 'no-store' });
        if (!res.ok) throw new Error('تعذر جلب حالة الخادم');
        const data = (await res.json()) as SchedulerSnapshot;
        applySnapshot(data);
      } catch (err) {
        if (active) {
          setLoadError(err instanceof Error ? err.message : 'تعذر الاتصال بالخادم');
        }
      }
    };

    void fetchInitial();

    try {
      eventSource = new EventSource('/api/events');
      eventSource.onmessage = (event) => {
        try {
          const parsed = JSON.parse(event.data) as SchedulerSnapshot;
          applySnapshot(parsed);
        } catch {
          // Ignore malformed event payloads
        }
      };
      eventSource.onerror = () => {
        if (!fallbackPoller) {
          fallbackPoller = setInterval(() => {
            void fetchInitial();
          }, 5000);
        }
      };
    } catch {
      fallbackPoller = setInterval(() => {
        void fetchInitial();
      }, 3000);
    }

    return () => {
      active = false;
      eventSource?.close();
      if (fallbackPoller) clearInterval(fallbackPoller);
    };
  }, []);

  useEffect(() => {
    if (!snapshot || configDirty) return;
    setFormUrl(snapshot.config.targetUrl);
    setFormInterval(String(snapshot.config.intervalMinutes));
    setFormDwell(String(snapshot.config.dwellSeconds));
  }, [snapshot, configDirty]);

  useEffect(() => {
    if (!actionMessage) return;
    const timer = setTimeout(() => setActionMessage(null), 5000);
    return () => clearTimeout(timer);
  }, [actionMessage]);

  const syncedNowMs = nowMs + clockOffsetMs;

  const activeCycleTiming = useMemo(() => {
    if (!snapshot) {
      return {
        elapsedDwellSec: 0,
        remainingDwellSec: 60,
        dwellProgressPct: 0,
        remainingWaitSec: 0,
        waitProgressPct: 0,
      };
    }

    if (snapshot.phase === 'visiting' && snapshot.currentSession) {
      const startedMs = Date.parse(snapshot.currentSession.startedAt);
      const planned = snapshot.currentSession.plannedDwellSeconds;
      const elapsedSec = Math.min(planned, Math.max(0, Math.floor((syncedNowMs - startedMs) / 1000)));
      const remainingSec = Math.max(0, planned - elapsedSec);
      const pct = planned > 0 ? Math.min(100, Math.round((elapsedSec / planned) * 100)) : 0;
      return {
        elapsedDwellSec: elapsedSec,
        remainingDwellSec: remainingSec,
        dwellProgressPct: pct,
        remainingWaitSec: 0,
        waitProgressPct: 0,
      };
    }

    if (snapshot.phase === 'waiting' && snapshot.nextRunAt) {
      const nextMs = Date.parse(snapshot.nextRunAt);
      const remainingSec = Math.max(0, Math.ceil((nextMs - syncedNowMs) / 1000));
      const totalCycleSec = snapshot.config.intervalMinutes * 60;
      const pct =
        totalCycleSec > 0
          ? Math.min(100, Math.max(0, Math.round(((totalCycleSec - remainingSec) / totalCycleSec) * 100)))
          : 0;
      return {
        elapsedDwellSec: 0,
        remainingDwellSec: snapshot.config.dwellSeconds,
        dwellProgressPct: 0,
        remainingWaitSec: remainingSec,
        waitProgressPct: pct,
      };
    }

    return {
      elapsedDwellSec: 0,
      remainingDwellSec: snapshot.config.dwellSeconds,
      dwellProgressPct: 0,
      remainingWaitSec: 0,
      waitProgressPct: 0,
    };
  }, [snapshot, syncedNowMs]);

  const latestPreviewSession: VisitSession | null =
    snapshot?.currentSession ?? snapshot?.history[0] ?? null;

  const filteredHistory = useMemo(() => {
    if (!snapshot) return [];
    const q = searchQuery.trim().toLowerCase();
    return snapshot.history.filter((session) => {
      if (filterStatus !== 'all' && session.status !== filterStatus) return false;
      if (!q) return true;
      const haystack = [
        String(session.cycleNumber),
        session.targetUrl,
        session.lastStatusCode ? String(session.lastStatusCode) : '',
        session.pageTitle ?? '',
        session.errorSummary ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [snapshot, filterStatus, searchQuery]);

  const handleVisitNow = async () => {
    if (isTriggering || snapshot?.phase === 'visiting') return;
    setIsTriggering(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/visit-now', { method: 'POST' });
      const data = (await res.json()) as { accepted?: boolean; message?: string };
      if (!res.ok) {
        setActionMessage({
          type: 'error',
          text: data.message || 'تعذر بدء الزيارة الفورية.',
        });
      } else {
        setActionMessage({
          type: 'success',
          text: data.message || 'تم بدء زيارة فورية لمدة دقيقة واحدة.',
        });
      }
    } catch {
      setActionMessage({
        type: 'error',
        text: 'حدث خطأ أثناء الاتصال بالخادم.',
      });
    } finally {
      setIsTriggering(false);
    }
  };

  const handleToggleEnabled = async () => {
    if (!snapshot || isToggling) return;
    setIsToggling(true);
    setActionMessage(null);
    try {
      const nextEnabled = !snapshot.config.enabled;
      const res = await fetch('/api/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (!res.ok) throw new Error('تعذر تحديث حالة التشغيل');
      const updated = (await res.json()) as SchedulerSnapshot;
      setSnapshot(updated);
      setActionMessage({
        type: 'success',
        text: nextEnabled
          ? 'تم تفعيل التشغيل التلقائي المستمر.'
          : 'تم إيقاف الجدولة التلقائية مؤقتاً.',
      });
    } catch (err) {
      setActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'تعذر تغيير حالة التشغيل.',
      });
    } finally {
      setIsToggling(false);
    }
  };

  const handleSaveConfig = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isSavingConfig) return;
    setIsSavingConfig(true);
    setActionMessage(null);
    try {
      const intervalMinutes = Number.parseInt(formInterval, 10);
      const dwellSeconds = Number.parseInt(formDwell, 10);
      const res = await fetch('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetUrl: formUrl.trim(),
          intervalMinutes,
          dwellSeconds,
        }),
      });
      const payload = (await res.json()) as SchedulerSnapshot & { error?: string };
      if (!res.ok) {
        throw new Error(payload.error || 'تعذر حفظ الإعدادات.');
      }
      setSnapshot(payload);
      setConfigDirty(false);
      setActionMessage({
        type: 'success',
        text: 'تم حفظ إعدادات الجدولة وتطبيقها على الخادم.',
      });
    } catch (err) {
      setActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'تعذر حفظ الإعدادات.',
      });
    } finally {
      setIsSavingConfig(false);
    }
  };

  const handleResetDefaults = async () => {
    setFormUrl(DEFAULT_URL);
    setFormInterval('10');
    setFormDwell('60');
    setConfigDirty(false);
    setIsSavingConfig(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetUrl: DEFAULT_URL,
          intervalMinutes: 10,
          dwellSeconds: 60,
        }),
      });
      const payload = (await res.json()) as SchedulerSnapshot & { error?: string };
      if (!res.ok) throw new Error(payload.error || 'تعذر استعادة الإعدادات.');
      setSnapshot(payload);
      setActionMessage({
        type: 'success',
        text: 'تمت استعادة الإعدادات الافتراضية: كل 10 دقائق · بقاء 60 ثانية.',
      });
    } catch (err) {
      setActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'تعذر استعادة الإعدادات.',
      });
    } finally {
      setIsSavingConfig(false);
    }
  };

  const handleClearHistory = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    try {
      const res = await fetch('/api/history', { method: 'DELETE' });
      if (!res.ok) throw new Error('تعذر مسح السجل');
      const updated = (await res.json()) as SchedulerSnapshot;
      setSnapshot(updated);
      setConfirmClear(false);
      setExpandedRowId(null);
      setActionMessage({ type: 'success', text: 'تم مسح سجل الزيارات السابقة.' });
    } catch {
      setConfirmClear(false);
      setActionMessage({ type: 'error', text: 'تعذر مسح السجل.' });
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Top Navigation Bar — 3-zone contract */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-sm border-b border-slate-200">
        <div className="max-w-[1200px] mx-auto px-6 py-4 flex items-center justify-between gap-8">
          <a
            href="#overview"
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 rounded"
          >
            مداوم
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
            <a
              href="#overview"
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              لوحة المراقبة
            </a>
            <a
              href="#visits"
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              سجل الزيارات
            </a>
            <a
              href="#settings"
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              إعدادات الجدولة
            </a>
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={handleVisitNow}
              disabled={isTriggering || snapshot?.phase === 'visiting'}
              className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
            >
              {snapshot?.phase === 'visiting' ? 'جاري التواجد الآن' : 'تشغيل زيارة الآن'}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-[1200px] mx-auto px-6 py-8 space-y-8">
        {loadError && (
          <div
            role="alert"
            className="bg-white border border-red-200 rounded-xl px-5 py-4 flex items-center justify-between gap-4 text-sm text-red-700"
          >
            <div className="flex items-center gap-2.5">
              <XCircle className="w-4 h-4 shrink-0" />
              <span>{loadError}</span>
            </div>
          </div>
        )}

        {actionMessage && (
          <div
            role="status"
            className={`bg-white border rounded-xl px-5 py-3.5 flex items-center justify-between gap-4 text-sm ${
              actionMessage.type === 'success'
                ? 'border-emerald-200 text-emerald-800'
                : 'border-red-200 text-red-700'
            }`}
          >
            <div className="flex items-center gap-2.5">
              {actionMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0 text-red-600" />
              )}
              <span>{actionMessage.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionMessage(null)}
              className="text-xs text-slate-500 hover:text-slate-800 whitespace-nowrap shrink-0"
            >
              إغلاق
            </button>
          </div>
        )}

        {/* Section 1: Focal Anchor — Live Autonomous Cycle Console */}
        <section
          id="overview"
          className="bg-white border border-slate-200 rounded-xl overflow-hidden"
        >
          <div className="px-6 py-6 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div className="space-y-1.5">
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 text-balance">
                المراقبة والدخول التلقائي المستمر
              </h1>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span>يعمل تلقائياً على الخادم دون تدخل يدوي</span>
                <span aria-hidden="true">·</span>
                <span>
                  كل {snapshot?.config.intervalMinutes ?? 10} دقائق دخول وبقاء لمدة{' '}
                  {snapshot?.config.dwellSeconds ?? 60} ثانية
                </span>
                <span aria-hidden="true">·</span>
                <span>بدأ التشغيل: {formatArabicTime(snapshot?.startedAt ?? null)}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <a
                href={snapshot?.config.targetUrl ?? DEFAULT_URL}
                target="_blank"
                rel="noopener noreferrer"
                dir="ltr"
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-mono text-slate-700 bg-slate-50 border border-slate-200 rounded-lg hover:bg-slate-100 hover:text-slate-900 transition-colors max-w-full truncate"
              >
                <span className="truncate">{snapshot?.config.targetUrl ?? DEFAULT_URL}</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0 text-slate-500" />
              </a>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x lg:divide-x-reverse divide-slate-200">
            {/* Live Cycle Clock & State */}
            <div className="lg:col-span-7 p-6 flex flex-col justify-between gap-6">
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-2.5 text-sm font-semibold">
                    {!snapshot ? (
                      <>
                        <RefreshCw className="w-4 h-4 text-slate-500 animate-spin" />
                        <span className="text-slate-600">جاري الاتصال بالمجدول التلقائي...</span>
                      </>
                    ) : snapshot.phase === 'visiting' ? (
                      <>
                        <Activity className="w-4 h-4 text-emerald-600" />
                        <span className="text-emerald-700">متواجد داخل الرابط الآن (فترة البقاء النشط)</span>
                      </>
                    ) : snapshot.phase === 'waiting' ? (
                      <>
                        <Clock className="w-4 h-4 text-slate-600" />
                        <span className="text-slate-700">في وضع الانتظار للدورة القادمة</span>
                      </>
                    ) : (
                      <>
                        <Pause className="w-4 h-4 text-amber-600" />
                        <span className="text-amber-700">الجدولة التلقائية متوقفة مؤقتاً</span>
                      </>
                    )}
                  </div>

                  {snapshot?.currentSession && (
                    <span className="text-xs text-slate-500 tabular-nums">
                      الدورة #{snapshot.currentSession.cycleNumber}
                    </span>
                  )}
                </div>

                {!snapshot ? (
                  <div className="h-14 w-48 bg-slate-100 rounded-lg animate-pulse" />
                ) : snapshot.phase === 'visiting' ? (
                  <div className="space-y-3">
                    <div className="flex items-baseline gap-3">
                      <span
                        dir="ltr"
                        className="text-4xl sm:text-5xl font-mono font-semibold tracking-tight text-slate-900 tabular-nums"
                      >
                        {formatDurationMMSS(activeCycleTiming.elapsedDwellSec)}
                      </span>
                      <span className="text-sm font-mono text-slate-500 tabular-nums" dir="ltr">
                        / {formatDurationMMSS(snapshot.config.dwellSeconds)}
                      </span>
                    </div>
                    <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-emerald-600 transition-all duration-300"
                        style={{ width: `${activeCycleTiming.dwellProgressPct}%` }}
                      />
                    </div>
                    <p className="text-xs text-slate-500">
                      يُرسل الخادم نبضات بقاء متتابعة لإبقاء الرابط نشطاً طوال مدة الدقيقة الكاملة (متبقي{' '}
                      <span className="font-mono tabular-nums text-slate-700">
                        {activeCycleTiming.remainingDwellSec}
                      </span>{' '}
                      ثانية).
                    </p>
                  </div>
                ) : snapshot.phase === 'waiting' ? (
                  <div className="space-y-3">
                    <div className="flex items-baseline gap-3">
                      <span
                        dir="ltr"
                        className="text-4xl sm:text-5xl font-mono font-semibold tracking-tight text-slate-900 tabular-nums"
                      >
                        {formatDurationMMSS(activeCycleTiming.remainingWaitSec)}
                      </span>
                      <span className="text-xs text-slate-500">متبقي حتى الدخول التلقائي التالي</span>
                    </div>
                    <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-slate-900 transition-all duration-300"
                        style={{ width: `${activeCycleTiming.waitProgressPct}%` }}
                      />
                    </div>
                    <p className="text-xs text-slate-500">
                      موعد الدخول القادم:{' '}
                      <span className="font-mono tabular-nums text-slate-700">
                        {formatArabicTime(snapshot.nextRunAt)}
                      </span>{' '}
                      · مدة البقاء المجدولة:{' '}
                      <span className="font-mono tabular-nums text-slate-700">
                        {snapshot.config.dwellSeconds}
                      </span>{' '}
                      ثانية
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="text-3xl font-mono font-semibold text-slate-400 tabular-nums" dir="ltr">
                      --:--
                    </div>
                    <p className="text-xs text-slate-500">
                      اضغط على «استئناف التشغيل التلقائي» لإعادة تفعيل الدخول كل{' '}
                      {snapshot.config.intervalMinutes} دقائق.
                    </p>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleVisitNow}
                  disabled={!snapshot || isTriggering || snapshot.phase === 'visiting'}
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
                >
                  <Play className="w-4 h-4" />
                  <span>
                    {snapshot?.phase === 'visiting'
                      ? 'الزيارة جارية حالياً'
                      : 'تنفيذ زيارة فورية (دقيقة واحدة)'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleToggleEnabled}
                  disabled={!snapshot || isToggling}
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                >
                  {snapshot?.config.enabled ? (
                    <>
                      <Pause className="w-4 h-4" />
                      <span>إيقاف مؤقت</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-4 h-4" />
                      <span>استئناف التشغيل التلقائي</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Right Column: Live / Latest 1-Minute Dwell Heartbeats */}
            <div className="lg:col-span-5 p-6 bg-slate-50/50 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">
                  {snapshot?.currentSession
                    ? 'نبضات التواجد المباشرة (الجلسة الحالية)'
                    : 'تفاصيل آخر دقيقة بقاء'}
                </h2>
                {latestPreviewSession && (
                  <span className="text-xs font-mono text-slate-500 tabular-nums">
                    #{latestPreviewSession.cycleNumber}
                  </span>
                )}
              </div>

              {!latestPreviewSession ? (
                <div className="py-10 text-center text-xs text-slate-500 space-y-2">
                  <p>ستبدأ الدورة الأولى تلقائياً خلال لحظات وتظهر نبضات البقاء هنا.</p>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <span>البداية: {formatArabicTime(latestPreviewSession.startedAt)}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      المدة: {latestPreviewSession.actualDwellSeconds}/
                      {latestPreviewSession.plannedDwellSeconds} ث
                    </span>
                    {latestPreviewSession.pageTitle && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-slate-700 truncate max-w-[180px]">
                          {latestPreviewSession.pageTitle}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="divide-y divide-slate-200 border-y border-slate-200 bg-white -mx-6">
                    {latestPreviewSession.heartbeats.length === 0 ? (
                      <div className="px-6 py-4 text-xs text-slate-500">
                        جاري إرسال طلب الدخول الأول إلى الرابط...
                      </div>
                    ) : (
                      latestPreviewSession.heartbeats.map((hb) => (
                        <div
                          key={hb.index}
                          className="px-6 py-2.5 flex items-center justify-between gap-3 text-xs"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            {hb.ok ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                            )}
                            <span className="font-medium text-slate-800 whitespace-nowrap">
                              نبضة {hb.index}
                            </span>
                            <span className="font-mono text-slate-400 tabular-nums" dir="ltr">
                              +{hb.offsetSeconds}s
                            </span>
                          </div>

                          <div className="flex items-center gap-3 font-mono tabular-nums shrink-0" dir="ltr">
                            <span className={hb.ok ? 'text-emerald-700 font-medium' : 'text-red-700 font-medium'}>
                              {hb.statusCode ?? 'ERR'}
                            </span>
                            <span className="text-slate-500">{hb.latencyMs}ms</span>
                            <span className="text-slate-400 hidden sm:inline">
                              {formatBytes(hb.bytes)}
                            </span>
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {latestPreviewSession.errorSummary && (
                    <p className="text-xs text-red-700">{latestPreviewSession.errorSummary}</p>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Section 2: 4-Column KPI Strip */}
        <section
          aria-label="ملخص الأداء"
          className="bg-white border border-slate-200 rounded-xl grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x lg:divide-x-reverse divide-slate-200"
        >
          <div className="p-5 space-y-1.5">
            <div className="text-xs text-slate-500">إجمالي الدورات المكتملة</div>
            <div className="text-2xl font-mono font-semibold text-slate-900 tabular-nums">
              {snapshot ? snapshot.stats.totalCycles : '—'}
            </div>
            <div className="text-xs text-slate-500 tabular-nums">
              {snapshot
                ? `${snapshot.stats.successfulCycles} ناجحة · ${snapshot.stats.failedCycles} فاشلة`
                : 'جاري التحميل'}
            </div>
          </div>

          <div className="p-5 space-y-1.5">
            <div className="text-xs text-slate-500">نسبة التواجد الناجح</div>
            <div className="text-2xl font-mono font-semibold text-slate-900 tabular-nums">
              {snapshot?.stats.successRate !== null && snapshot?.stats.successRate !== undefined
                ? `${snapshot.stats.successRate}%`
                : '—'}
            </div>
            <div className="text-xs text-slate-500">من إجمالي الدورات المسجلة</div>
          </div>

          <div className="p-5 space-y-1.5">
            <div className="text-xs text-slate-500">متوسط زمن الاستجابة</div>
            <div className="text-2xl font-mono font-semibold text-slate-900 tabular-nums" dir="ltr">
              {snapshot?.stats.averageLatencyMs !== null &&
              snapshot?.stats.averageLatencyMs !== undefined
                ? `${snapshot.stats.averageLatencyMs} ms`
                : '—'}
            </div>
            <div className="text-xs text-slate-500">قياس فعلي من الخادم</div>
          </div>

          <div className="p-5 space-y-1.5">
            <div className="text-xs text-slate-500">آخر رمز استجابة HTTP</div>
            <div className="text-2xl font-mono font-semibold text-slate-900 tabular-nums" dir="ltr">
              {snapshot?.stats.lastStatusCode ?? '—'}
            </div>
            <div className="text-xs text-slate-500">
              {snapshot?.stats.lastStatusCode
                ? snapshot.stats.lastStatusCode >= 200 && snapshot.stats.lastStatusCode < 400
                  ? 'الخادم المستهدف يستجيب'
                  : 'استجابة غير طبيعية'
                : 'بانتظار أول استجابة'}
            </div>
          </div>
        </section>

        {/* Section 3: Visit History Table */}
        <section id="visits" className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-5 border-b border-slate-200 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-lg font-semibold text-slate-900">سجل الدورات والزيارات</h2>
              <p className="text-xs text-slate-500">
                كل صف يمثل دخولاً كاملاً إلى الرابط والبقاء فيه لمدة دقيقة واحدة.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {/* Segmented Filter Control */}
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                {(
                  [
                    { id: 'all', label: 'الكل' },
                    { id: 'success', label: 'ناجحة' },
                    { id: 'partial', label: 'جزئية' },
                    { id: 'failed', label: 'فاشلة' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setFilterStatus(tab.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      filterStatus === tab.id
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="بحث برقم الدورة أو الحالة..."
                  aria-label="بحث في سجل الزيارات"
                  className="pr-8 pl-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-400 w-48"
                />
              </div>

              {snapshot && snapshot.history.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearHistory}
                  onBlur={() => setConfirmClear(false)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                    confirmClear
                      ? 'bg-red-600 text-white border-red-600 hover:bg-red-700'
                      : 'bg-white text-slate-600 border-slate-200 hover:text-red-700 hover:border-red-200'
                  }`}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{confirmClear ? 'تأكيد مسح السجل' : 'مسح السجل'}</span>
                </button>
              )}
            </div>
          </div>

          {!snapshot ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3].map((row) => (
                <div key={row} className="h-10 bg-slate-100 rounded animate-pulse" />
              ))}
            </div>
          ) : filteredHistory.length === 0 ? (
            <div className="px-6 py-12 text-center space-y-3">
              <p className="text-sm font-medium text-slate-700">
                {snapshot.history.length === 0
                  ? 'لا توجد دورات مكتملة بعد'
                  : 'لا توجد نتائج مطابقة للبحث أو التصفية'}
              </p>
              <p className="text-xs text-slate-500">
                {snapshot.history.length === 0
                  ? 'تعمل الدورة الأولى تلقائياً الآن، أو يمكنك تشغيل زيارة فورية في أي وقت.'
                  : 'جرّب تغيير خيار التصفية أو مسح نص البحث.'}
              </p>
              {snapshot.history.length === 0 && snapshot.phase !== 'visiting' && (
                <button
                  type="button"
                  onClick={handleVisitNow}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>بدء زيارة الآن</span>
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-right border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="py-3 px-6 whitespace-nowrap">الدورة</th>
                    <th className="py-3 px-4 whitespace-nowrap">وقت الدخول</th>
                    <th className="py-3 px-4 whitespace-nowrap">مدة البقاء</th>
                    <th className="py-3 px-4 whitespace-nowrap">النبضات</th>
                    <th className="py-3 px-4 whitespace-nowrap">الحالة</th>
                    <th className="py-3 px-4 whitespace-nowrap text-left">زمن الاستجابة</th>
                    <th className="py-3 px-6 whitespace-nowrap text-left">التفاصيل</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-sm">
                  {filteredHistory.map((session) => {
                    const meta = getStatusMeta(session.status);
                    const StatusIcon = meta.Icon;
                    const isExpanded = expandedRowId === session.id;
                    const okCount = session.heartbeats.filter((h) => h.ok).length;

                    return (
                      <React.Fragment key={session.id}>
                        <tr className="hover:bg-slate-50/70 transition-colors">
                          <td className="py-3 px-6 whitespace-nowrap">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-semibold text-slate-900 tabular-nums">
                                #{session.cycleNumber}
                              </span>
                              <span className="text-xs text-slate-400">
                                {session.trigger === 'auto' ? 'تلقائي' : 'يدوي'}
                              </span>
                            </div>
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap font-mono text-xs text-slate-600 tabular-nums">
                            {formatArabicDateTime(session.startedAt)}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap font-mono text-xs text-slate-700 tabular-nums">
                            {session.actualDwellSeconds} ث
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap font-mono text-xs text-slate-700 tabular-nums" dir="ltr">
                            {okCount}/{session.heartbeats.length}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            <div className={`inline-flex items-center gap-1.5 text-xs font-medium ${meta.colorClass}`}>
                              <StatusIcon className="w-3.5 h-3.5 shrink-0" />
                              <span>{meta.label}</span>
                              {session.lastStatusCode && (
                                <span className="font-mono text-slate-400 tabular-nums" dir="ltr">
                                  ({session.lastStatusCode})
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap font-mono text-xs text-slate-700 tabular-nums text-left" dir="ltr">
                            {session.avgLatencyMs !== null ? `${session.avgLatencyMs} ms` : '—'}
                          </td>
                          <td className="py-3 px-6 whitespace-nowrap text-left">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedRowId(isExpanded ? null : session.id)
                              }
                              className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
                            >
                              <span>{isExpanded ? 'إخفاء' : 'عرض'}</span>
                              {isExpanded ? (
                                <ChevronUp className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronDown className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr className="bg-slate-50/70">
                            <td colSpan={7} className="px-6 py-4">
                              <div className="space-y-3">
                                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                                  <span dir="ltr" className="font-mono text-slate-800">
                                    {session.targetUrl}
                                  </span>
                                  {session.pageTitle && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span>عنوان الصفحة: {session.pageTitle}</span>
                                    </>
                                  )}
                                  {session.errorSummary && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="text-red-700">{session.errorSummary}</span>
                                    </>
                                  )}
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 border border-slate-200 divide-y sm:divide-y-0 sm:divide-x sm:divide-x-reverse divide-slate-200 bg-white">
                                  {session.heartbeats.map((hb) => (
                                    <div
                                      key={hb.index}
                                      className="px-3.5 py-2.5 flex items-center justify-between text-xs"
                                    >
                                      <div className="space-y-0.5">
                                        <div className="font-medium text-slate-800">
                                          نبضة {hb.index} (+{hb.offsetSeconds}ث)
                                        </div>
                                        <div className="text-slate-400 font-mono tabular-nums">
                                          {formatArabicTime(hb.timestamp)}
                                        </div>
                                      </div>
                                      <div className="text-left font-mono tabular-nums" dir="ltr">
                                        <div
                                          className={
                                            hb.ok
                                              ? 'text-emerald-700 font-semibold'
                                              : 'text-red-700 font-semibold'
                                          }
                                        >
                                          {hb.statusCode ?? 'ERR'}
                                        </div>
                                        <div className="text-slate-500">{hb.latencyMs}ms</div>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Section 4: Schedule & Target Configuration */}
        <section id="settings" className="bg-white border border-slate-200 rounded-xl p-6 space-y-6">
          <div className="space-y-1">
            <h2 className="text-lg font-semibold text-slate-900">إعدادات الجدولة والرابط المستهدف</h2>
            <p className="text-xs text-slate-500">
              مضبوط افتراضياً على الدخول إلى{' '}
              <span dir="ltr" className="font-mono text-slate-700">
                https://vndrapp1.onrender.com/
              </span>{' '}
              كل 10 دقائق والبقاء لمدة 60 ثانية بشكل مستمر.
            </p>
          </div>

          <form onSubmit={handleSaveConfig} className="grid grid-cols-1 md:grid-cols-12 gap-5">
            <div className="md:col-span-6 space-y-1.5">
              <label htmlFor="target-url" className="block text-xs font-medium text-slate-700">
                الرابط المستهدف
              </label>
              <input
                id="target-url"
                type="url"
                dir="ltr"
                required
                value={formUrl}
                onChange={(e) => {
                  setFormUrl(e.target.value);
                  setConfigDirty(true);
                }}
                className="w-full px-3.5 py-2.5 text-sm font-mono bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-900"
                placeholder="https://vndrapp1.onrender.com/"
              />
            </div>

            <div className="md:col-span-3 space-y-1.5">
              <label htmlFor="interval-minutes" className="block text-xs font-medium text-slate-700">
                التكرار كل (دقيقة)
              </label>
              <input
                id="interval-minutes"
                type="number"
                min={1}
                max={1440}
                required
                dir="ltr"
                value={formInterval}
                onChange={(e) => {
                  setFormInterval(e.target.value);
                  setConfigDirty(true);
                }}
                className="w-full px-3.5 py-2.5 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-900"
              />
            </div>

            <div className="md:col-span-3 space-y-1.5">
              <label htmlFor="dwell-seconds" className="block text-xs font-medium text-slate-700">
                مدة البقاء (ثانية)
              </label>
              <input
                id="dwell-seconds"
                type="number"
                min={10}
                max={300}
                required
                dir="ltr"
                value={formDwell}
                onChange={(e) => {
                  setFormDwell(e.target.value);
                  setConfigDirty(true);
                }}
                className="w-full px-3.5 py-2.5 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-900"
              />
            </div>

            <div className="md:col-span-12 flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-100">
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="submit"
                  disabled={isSavingConfig}
                  className="px-4 py-2 text-sm font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  {isSavingConfig ? 'جاري الحفظ...' : 'حفظ الإعدادات'}
                </button>

                <button
                  type="button"
                  onClick={handleResetDefaults}
                  disabled={isSavingConfig}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>استعادة الافتراضي (10 دقائق · 60 ثانية)</span>
                </button>
              </div>

              <span className="text-xs text-slate-500">
                يتم التحقق تلقائياً من أمان الرابط وحفظ الإعدادات على الخادم.
              </span>
            </div>
          </form>
        </section>
      </main>
    </div>
  );
}
