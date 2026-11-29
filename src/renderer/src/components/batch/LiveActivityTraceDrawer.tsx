import React, { useState, useEffect, useRef, useMemo } from 'react';

export interface LiveTraceEvent {
  id: string;
  timestamp: string;
  batchId: string;
  leafletId?: string;
  pageNumber?: number | null;
  category: 'workflow' | 'render' | 'queue' | 'api' | 'crop' | 'recovery' | 'matching' | 'cache' | 'error';
  eventType: string;
  status: 'info' | 'running' | 'success' | 'warning' | 'error';
  durationMs?: number;
  message: string;
  details?: Record<string, any>;
}

interface LiveActivityTraceDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  batchId: string;
  isRunning?: boolean;
}

export const LiveActivityTraceDrawer: React.FC<LiveActivityTraceDrawerProps> = ({
  isOpen,
  onClose,
  batchId,
  isRunning = false
}) => {
  const [events, setEvents] = useState<LiveTraceEvent[]>([]);
  const [filterCategory, setFilterCategory] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [copied, setCopied] = useState<boolean>(false);
  const [expandedEventIds, setExpandedEventIds] = useState<Set<string>>(new Set());

  // Active API waiting timer state
  const [activeApiStartTime, setActiveApiStartTime] = useState<number | null>(null);
  const [apiElapsedSeconds, setApiElapsedSeconds] = useState<number>(0);

  const listEndRef = useRef<HTMLDivElement>(null);

  // Load initial events from main process
  useEffect(() => {
    if (!isOpen || !batchId) return;

    let isMounted = true;
    void window.wifranExtractor.batch.getTrace(batchId).then((initial) => {
      if (isMounted && Array.isArray(initial)) {
        setEvents((prev) => {
          if (prev.length === 0) return initial;
          const currentIds = new Set(prev.map((e) => e.id));
          return [...initial.filter((e) => !currentIds.has(e.id)), ...prev];
        });
      }
    });

    // Subscribe to live trace events
    const unsubscribe = window.wifranExtractor.batch.onTraceEvent((ev: LiveTraceEvent) => {
      if (ev.batchId === batchId) {
        setEvents((prev) => {
          // Avoid duplicate by id
          if (prev.some((p) => p.id === ev.id)) return prev;
          return [...prev, ev];
        });

        // Track active Gemini request
        if (ev.category === 'api' && ev.eventType === 'api_dispatched') {
          setActiveApiStartTime(Date.now());
        } else if (
          ev.category === 'api' &&
          (ev.eventType === 'api_response_received' || ev.eventType === 'api_error')
        ) {
          setActiveApiStartTime(null);
        }
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [isOpen, batchId]);

  // Live timer tick for in-flight API request
  useEffect(() => {
    if (!activeApiStartTime) {
      setApiElapsedSeconds(0);
      return;
    }

    const interval = setInterval(() => {
      const sec = Math.floor((Date.now() - activeApiStartTime) / 1000);
      setApiElapsedSeconds(sec);
    }, 1000);

    return () => clearInterval(interval);
  }, [activeApiStartTime]);

  // Auto-scroll when new events arrive
  useEffect(() => {
    if (autoScroll && isOpen && listEndRef.current) {
      listEndRef.current.scrollIntoView?.({ behavior: 'smooth' });
    }
  }, [events, autoScroll, isOpen]);

  const toggleExpand = (id: string) => {
    setExpandedEventIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const filteredEvents = useMemo(() => {
    return events.filter((ev) => {
      if (filterCategory !== 'all') {
        if (filterCategory === 'api' && ev.category !== 'api') return false;
        if (filterCategory === 'render' && ev.category !== 'render') return false;
        if (filterCategory === 'cache' && ev.category !== 'cache') return false;
        if (filterCategory === 'error' && ev.category !== 'error' && ev.status !== 'error') return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const msg = (ev.message || '').toLowerCase();
        const evType = (ev.eventType || '').toLowerCase();
        const detailsStr = ev.details ? JSON.stringify(ev.details).toLowerCase() : '';
        if (!msg.includes(q) && !evType.includes(q) && !detailsStr.includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [events, filterCategory, searchQuery]);

  const handleCopy = async () => {
    try {
      const text = events.map((e) => JSON.stringify(e)).join('\n');
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback
    }
  };

  const handleExport = (format: 'json' | 'jsonl') => {
    const content =
      format === 'json'
        ? JSON.stringify(events, null, 2)
        : events.map((e) => JSON.stringify(e)).join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `live-activity-trace-${batchId}.${format}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const formatTimer = (totalSeconds: number): string => {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  const formatDurationMs = (ms?: number): string | null => {
    if (ms == null || ms <= 0) return null;
    if (ms < 1000) return `${ms}ms`;
    const sec = ms / 1000;
    return `${sec.toFixed(2)}s`;
  };

  const getCategoryBadgeClass = (category: LiveTraceEvent['category']) => {
    switch (category) {
      case 'api':
        return 'bg-indigo-950 text-indigo-300 border-indigo-700/80';
      case 'render':
        return 'bg-cyan-950 text-cyan-300 border-cyan-700/80';
      case 'cache':
        return 'bg-emerald-950 text-emerald-300 border-emerald-700/80';
      case 'error':
        return 'bg-rose-950 text-rose-300 border-rose-700/80';
      case 'matching':
        return 'bg-purple-950 text-purple-300 border-purple-700/80';
      case 'queue':
        return 'bg-amber-950 text-amber-300 border-amber-700/80';
      default:
        return 'bg-slate-800 text-slate-300 border-slate-700';
    }
  };

  const getStatusIcon = (status: LiveTraceEvent['status']) => {
    switch (status) {
      case 'success':
        return <span className="text-emerald-400 font-bold">✓</span>;
      case 'running':
        return <span className="text-amber-400 animate-spin inline-block">⏳</span>;
      case 'warning':
        return <span className="text-amber-400 font-bold">⚠</span>;
      case 'error':
        return <span className="text-rose-400 font-bold">✕</span>;
      default:
        return <span className="text-slate-400">•</span>;
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-y-0 right-0 z-50 w-full max-w-2xl bg-slate-950 border-l border-slate-800 shadow-2xl flex flex-col font-sans text-slate-200">
      {/* Top Header */}
      <div className="p-4 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="text-lg">⚡</span>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-bold text-sm text-white">Live Activity Trace</h3>
              <span className="font-mono text-[10px] px-2 py-0.5 bg-slate-800 text-cyan-300 rounded border border-slate-700">
                {batchId}
              </span>
              <span
                className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                  isRunning
                    ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                    : 'bg-slate-800 text-slate-400 border border-slate-700'
                }`}
              >
                <span
                  className={`inline-block w-1.5 h-1.5 rounded-full ${
                    isRunning ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'
                  }`}
                />
                {isRunning ? 'Active' : 'Idle'}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Real-time API dispatches, progressive rendering, latency timers, and token usage
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
          title="Close Trace Drawer"
        >
          ✕
        </button>
      </div>

      {/* In-Flight Gemini API Wait Ticker */}
      {activeApiStartTime && (
        <div className="bg-indigo-950/70 border-b border-indigo-800/80 px-4 py-2 flex items-center justify-between text-xs text-indigo-200 animate-pulse">
          <div className="flex items-center gap-2">
            <span className="inline-block w-2 h-2 rounded-full bg-indigo-400 animate-ping" />
            <span className="font-medium">Waiting for Gemini API response...</span>
          </div>
          <span className="font-mono font-bold text-amber-300 bg-indigo-900/80 px-2 py-0.5 rounded border border-indigo-700">
            {formatTimer(apiElapsedSeconds)} elapsed
          </span>
        </div>
      )}

      {/* Filter and Control Bar */}
      <div className="p-3 bg-slate-900/60 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1.5">
          {['all', 'api', 'render', 'cache', 'error'].map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setFilterCategory(cat)}
              className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors ${
                filterCategory === cat
                  ? 'bg-indigo-600 text-white font-semibold'
                  : 'bg-slate-800 text-slate-400 hover:text-slate-200 hover:bg-slate-700'
              }`}
            >
              {cat === 'all'
                ? `All (${events.length})`
                : cat === 'api'
                  ? 'API Calls'
                  : cat === 'render'
                    ? 'Rendering'
                    : cat === 'cache'
                      ? 'Cache'
                      : 'Errors'}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={autoScroll}
              onChange={(e) => setAutoScroll(e.target.checked)}
              className="rounded bg-slate-800 border-slate-700"
            />
            <span>Auto-scroll</span>
          </label>
        </div>
      </div>

      {/* Search Input */}
      <div className="px-3 py-2 bg-slate-950 border-b border-slate-800/80">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Filter trace by keywords (e.g. 'page 1', 'model', 'tokens', '503')..."
          className="w-full px-3 py-1.5 bg-slate-900 border border-slate-800 rounded text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-600"
        />
      </div>

      {/* Trace Event Log List */}
      <div className="flex-1 overflow-y-auto p-4 space-y-2.5 font-mono text-xs">
        {filteredEvents.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-slate-500 text-xs text-center p-8 space-y-2">
            <span className="text-2xl">📋</span>
            <p>No trace events recorded yet for this batch.</p>
            <p className="text-[11px] text-slate-600 max-w-xs">
              Trace events appear in real-time as rendering, sequential API calls, and recovery passes execute.
            </p>
          </div>
        ) : (
          filteredEvents.map((ev) => {
            const isExpanded = expandedEventIds.has(ev.id);
            const timeStr = ev.timestamp ? ev.timestamp.split('T')[1]?.slice(0, 12) : '';
            const durationLabel = formatDurationMs(ev.durationMs);
            const hasDetails = Boolean(ev.details && Object.keys(ev.details).length > 0);

            return (
              <div
                key={ev.id}
                className="bg-slate-900/80 border border-slate-800/90 hover:border-slate-700 rounded-lg p-2.5 transition-all text-[11px]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-slate-500 text-[10px] font-mono">{timeStr}</span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${getCategoryBadgeClass(
                        ev.category
                      )}`}
                    >
                      {ev.category.toUpperCase()}
                    </span>
                    {ev.pageNumber && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-800 text-slate-300 border border-slate-700">
                        p{ev.pageNumber}
                      </span>
                    )}
                    {getStatusIcon(ev.status)}
                    <span className="font-sans font-medium text-slate-100">{ev.message}</span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {durationLabel && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 font-mono text-[10px] border border-slate-700">
                        {durationLabel}
                      </span>
                    )}
                    {ev.details?.costUsd !== undefined && (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 font-mono text-[10px] border border-emerald-800">
                        ${Number(ev.details.costUsd).toFixed(4)}
                      </span>
                    )}
                  </div>
                </div>

                {/* Token & Request Telemetry Quick Lines */}
                {ev.details && (ev.details.promptTokens !== undefined || ev.details.totalTokens !== undefined || ev.details.logicalRequestId || ev.details.requestedMaxOutputTokens !== undefined) && (
                  <div className="mt-1.5 pt-1.5 border-t border-slate-800/60 space-y-1 text-[10px] text-slate-400">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      {ev.details.logicalRequestId && (
                        <span>Req: <strong className="text-slate-200">{ev.details.logicalRequestId}</strong></span>
                      )}
                      {ev.details.requestPurpose && (
                        <span>Purpose: <strong className="text-cyan-300">{ev.details.requestPurpose}</strong></span>
                      )}
                      {ev.details.recoveryRegion && (
                        <span>Region: <strong className="text-amber-300">{ev.details.recoveryRegion}</strong></span>
                      )}
                      {ev.details.httpAttempt !== undefined && (
                        <span>Attempt: <strong className="text-slate-200">#{ev.details.httpAttempt}</strong></span>
                      )}
                      {ev.details.model && (
                        <span>Model: <strong className="text-indigo-200">{ev.details.model}{ev.details.thinkingLevel ? ` (${ev.details.thinkingLevel})` : ''}</strong></span>
                      )}
                      {ev.details.provider && (
                        <span>Provider: <strong className="text-slate-200">{ev.details.requestedProvider && ev.details.requestedProvider !== ev.details.provider ? `${ev.details.requestedProvider} → ${ev.details.provider}` : ev.details.provider}</strong></span>
                      )}
                      {ev.details.finishReason && (
                        <span>Finish: <strong className={ev.details.finishReason === 'STOP' ? 'text-emerald-300' : 'text-amber-300'}>{ev.details.finishReason}</strong></span>
                      )}
                      {ev.details.validationOutcome && (
                        <span className={`px-1.5 py-0.2 rounded border ${ev.details.validationOutcome === 'valid' ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800' : 'bg-rose-950/60 text-rose-300 border-rose-800'}`}>
                          {ev.details.validationOutcome}{ev.details.offersReturned != null ? ` (${ev.details.offersReturned} offers)` : ''}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                      {ev.details.promptTokens !== undefined && (
                        <span>Prompt: <strong className="text-slate-200">{Number(ev.details.promptTokens).toLocaleString()}</strong></span>
                      )}
                      {Number(ev.details.thinkingTokens) > 0 && (
                        <span>Thinking: <strong className="text-amber-300">{Number(ev.details.thinkingTokens).toLocaleString()}</strong></span>
                      )}
                      {ev.details.outputTokens !== undefined && (
                        <span>Output: <strong className="text-slate-200">{Number(ev.details.outputTokens).toLocaleString()}</strong></span>
                      )}
                      {Number(ev.details.cachedTokens) > 0 && (
                        <span>Cached: <strong className="text-emerald-300">{Number(ev.details.cachedTokens).toLocaleString()}</strong></span>
                      )}
                      {ev.details.totalTokens !== undefined && (
                        <span>Total: <strong className="text-indigo-300">{Number(ev.details.totalTokens).toLocaleString()}</strong></span>
                      )}
                      {(ev.details.requestedMaxOutputTokens !== undefined || ev.details.effectiveMaxOutputTokens !== undefined) && (
                        <span>MaxOut: <strong className="text-slate-200">{Number(ev.details.effectiveMaxOutputTokens ?? ev.details.requestedMaxOutputTokens).toLocaleString()}</strong></span>
                      )}
                      {ev.details.timeoutMs && (
                        <span>Timeout: <strong className="text-slate-300">{Math.round(Number(ev.details.timeoutMs) / 1000)}s</strong></span>
                      )}
                      {(ev.details.reportedTier || ev.details.requestedTier) && (
                        <span>Tier: <strong className="text-cyan-300">{ev.details.reportedTier || `${ev.details.requestedTier} (req)`}</strong></span>
                      )}
                    </div>
                  </div>
                )}

                {/* Collapsible Details */}
                {hasDetails && (
                  <div className="mt-1.5">
                    <button
                      type="button"
                      onClick={() => toggleExpand(ev.id)}
                      className="text-[10px] text-indigo-400 hover:text-indigo-300 flex items-center gap-1 cursor-pointer"
                    >
                      <span>{isExpanded ? '▼ Hide Details' : '▶ Show Details'}</span>
                    </button>

                    {isExpanded && (
                      <pre className="mt-1.5 p-2 bg-slate-950 rounded border border-slate-800/80 text-[10px] text-slate-300 overflow-x-auto font-mono">
                        {JSON.stringify(ev.details, null, 2)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
        <div ref={listEndRef} />
      </div>

      {/* Action Footer */}
      <div className="p-3 bg-slate-900/90 border-t border-slate-800 flex items-center justify-between text-xs">
        <span className="text-slate-400 text-[11px]">
          Showing {filteredEvents.length} of {events.length} events
        </span>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopy}
            className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded text-[11px] font-medium border border-slate-700 transition-colors"
          >
            {copied ? '✓ Copied!' : 'Copy to Clipboard'}
          </button>
          <button
            type="button"
            onClick={() => handleExport('jsonl')}
            className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded text-[11px] font-medium border border-slate-700 transition-colors"
          >
            Export JSONL
          </button>
          <button
            type="button"
            onClick={() => handleExport('json')}
            className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-[11px] font-semibold transition-colors"
          >
            Export JSON
          </button>
        </div>
      </div>
    </div>
  );
};
