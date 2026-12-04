import type { TelemetryOptions } from '@larabug/core';

/**
 * Browser telemetry (spike): page views, the calls each one made, and Core
 * Web Vitals, sent to LaraBug in batches as `page_views_batch`.
 *
 * A page view is an execution with a trace of its own, like a request or a
 * job on the server. A call to the page's own origin carries that trace in a
 * W3C `traceparent` header, which the PHP SDK stores as the request's
 * `parent_trace_id`, so the trace view walks from the page view to every
 * request it caused.
 *
 * Built around three costs. The server pays a booted framework per POST, so
 * page views are held and sent together when the page hides, never one POST
 * per call. A preflight is a second POST's worth, so the batch is a CORS
 * simple request: text/plain, no headers of our own, the ingest key in the
 * query string. And the visitor pays for the instrumentation, so a page load
 * that is not sampled installs nothing at all.
 */

export interface TelemetrySettings {
  endpoint: string;
  ingestKey: string;
  environment: string;
  release: string;
  options: Required<TelemetryOptions>;
  sdkIdentity: () => string;
}

export interface PageViewCall {
  method: string;
  url: string;
  host: string;
  status_code: number;
  start_ms: number;
  duration_ms: number;
  failed: boolean;
  traced: boolean;
}

export interface PageViewRecord {
  trace_id: string;
  parent_trace_id: string;
  kind: 'load' | 'navigation';
  timestamp: string;
  route: string;
  path: string;
  query_keys: string[];
  duration_ms: number;
  ttfb_ms: number;
  fcp_ms: number;
  lcp_ms: number;
  cls: number;
  inp_ms: number;
  long_tasks: number;
  long_task_ms: number;
  sample_rate: number;
  environment: string;
  release: string;
  calls: PageViewCall[];
}

interface TrackedCall {
  view: OpenView;
  url: URL;
  header: string | null;
  startedAt: number;
}

interface OpenView {
  record: PageViewRecord;
  traceHex: string;
  startedAt: number;
  lastActivityAt: number;
  callCount: number;
}

const PAUSE_KEY = 'larabug:telemetry-paused-until';

/** 32 random hex characters: a W3C trace id, which is never all zeros. */
export function randomHex(bytes: number): string {
  const values = new Uint8Array(bytes);

  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(values);
  } else {
    for (let i = 0; i < bytes; i++) {
      values[i] = Math.floor(Math.random() * 256);
    }
  }

  values[bytes - 1] |= 1;

  return Array.from(values, (value) => value.toString(16).padStart(2, '0')).join('');
}

/** The dashed form the PHP SDK stores a trace in, so the two meet on an equality. */
export function dashedTraceId(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** A trace id from a `<meta name="larabug-trace">`, in either form, or '' for anything else. */
export function parentTraceFrom(content: string | null | undefined): string {
  const hex = String(content ?? '').toLowerCase().replace(/-/g, '');

  return /^[0-9a-f]{32}$/.test(hex) && !/^0+$/.test(hex) ? dashedTraceId(hex) : '';
}

export function traceparent(traceHex: string): string {
  return `00-${traceHex}-${randomHex(8)}-01`;
}

/** The url with every query value removed and the names kept, and no fragment. */
export function withoutQueryValues(url: string): string {
  const [beforeHash] = url.split('#');
  const [path, query] = beforeHash.split('?');

  if (query === undefined) {
    return path;
  }

  const names = query
    .split('&')
    .map((pair) => pair.split('=')[0])
    .filter((name) => name !== '');

  return `${path}?${names.map((name) => `${name}=`).join('&')}`;
}

export function queryKeys(search: string): string[] {
  return search
    .replace(/^\?/, '')
    .split('&')
    .map((pair) => decodeURIComponent(pair.split('=')[0] ?? ''))
    .filter((name) => name !== '')
    .slice(0, 50);
}

/**
 * Whether a call may carry the trace. The page's own origin always; anything
 * else only when listed, because a third party learns the trace id and a
 * cross origin call with a new header is preflighted, which may break it.
 */
export function shouldPropagate(url: URL, pageOrigin: string, propagateTo: Array<string | RegExp>): boolean {
  if (url.origin === pageOrigin) {
    return true;
  }

  return propagateTo.some((target) =>
    typeof target === 'string' ? url.href.startsWith(target) : target.test(url.href)
  );
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export class PageViewTracker {
  private current: OpenView | null = null;
  private finished: PageViewRecord[] = [];
  private pageOrigin = '';
  private endpointUrl: URL | null = null;
  private lcp = 0;
  private fcp = 0;
  private interactionMs = 0;
  private layoutShift = 0;
  private longTasks = 0;
  private longTaskMs = 0;

  constructor(private settings: TelemetrySettings) {}

  /**
   * Rolls for this page load and, only if it lands, installs everything.
   * Returns whether it did.
   */
  start(): boolean {
    if (typeof window === 'undefined' || typeof document === 'undefined' || typeof performance === 'undefined') {
      return false;
    }

    if (!this.settings.ingestKey || this.isPaused()) {
      return false;
    }

    if (Math.random() >= this.settings.options.sampleRate) {
      return false;
    }

    this.pageOrigin = window.location.origin;
    this.endpointUrl = new URL(this.settings.endpoint, window.location.href);

    const meta = document.querySelector('meta[name="larabug-trace"]');
    this.open('load', 0, parentTraceFrom(meta?.getAttribute('content')));

    this.observeVitals();
    this.instrumentFetch();
    this.instrumentXHR();
    this.watchHistory();

    const flushOnHide = () => {
      this.finish();
      this.flush();
    };

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushOnHide();
      }
    });
    window.addEventListener('pagehide', flushOnHide);

    return true;
  }

  /**
   * A client side visit is starting. Called by @larabug/inertia on the
   * router's `start`, which comes before the visit's own request: the history
   * change Inertia makes only after the response would hang that request on
   * the page being left.
   */
  startNavigation(path?: string, route?: string): void {
    if (!this.pageOrigin) {
      return;
    }

    const target = path ?? window.location.pathname;

    if (this.current && this.current.record.path === target && this.current.record.kind === 'navigation') {
      return;
    }

    this.finish();
    this.open('navigation', performance.now(), '', target, route);
  }

  /** Names the page being viewed, once the router knows it: an Inertia component, a route pattern. */
  setRoute(route: string): void {
    if (this.current && route) {
      this.current.record.route = String(route).slice(0, 255);
    }
  }

  private open(kind: 'load' | 'navigation', startedAt: number, parentTraceId: string, path?: string, route?: string): void {
    const traceHex = randomHex(16);
    const location = window.location;
    const startedAtEpoch = (performance.timeOrigin || Date.now() - performance.now()) + startedAt;

    this.current = {
      traceHex,
      startedAt,
      lastActivityAt: startedAt,
      callCount: 0,
      record: {
        trace_id: dashedTraceId(traceHex),
        parent_trace_id: parentTraceId,
        kind,
        timestamp: new Date(startedAtEpoch).toISOString(),
        route: route ?? '',
        path: (path ?? location.pathname).slice(0, 1000),
        query_keys: queryKeys(location.search),
        duration_ms: 0,
        ttfb_ms: 0,
        fcp_ms: 0,
        lcp_ms: 0,
        cls: 0,
        inp_ms: 0,
        long_tasks: 0,
        long_task_ms: 0,
        sample_rate: this.settings.options.sampleRate,
        environment: this.settings.environment,
        release: this.settings.release,
        calls: [],
      },
    };

    this.interactionMs = 0;
    this.longTasks = 0;
    this.longTaskMs = 0;
  }

  /** Closes the open view, fills in what is known by now, and queues it. */
  private finish(): void {
    const view = this.current;

    if (!view) {
      return;
    }

    this.current = null;

    const record = view.record;

    if (record.kind === 'load') {
      const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;

      record.ttfb_ms = round(navigation?.responseStart ?? 0);
      record.fcp_ms = round(this.fcp);
      record.lcp_ms = round(this.lcp);
      record.cls = Math.round(this.layoutShift * 10000) / 10000;
      record.duration_ms = round(Math.max(navigation?.loadEventEnd ?? 0, view.lastActivityAt));
    } else {
      record.duration_ms = round(view.lastActivityAt - view.startedAt);
    }

    record.inp_ms = round(this.interactionMs);
    record.long_tasks = this.longTasks;
    record.long_task_ms = round(this.longTaskMs);

    this.finished.push(record);

    if (this.finished.length >= this.settings.options.maxViewsPerBatch) {
      this.flush();
    }
  }

  /**
   * One POST for everything held. fetch with keepalive outlives the page as a
   * beacon does and, unlike a beacon, reads the answer, which is how a 402 or
   * a 429 pauses the next page loads too.
   */
  flush(): void {
    if (this.finished.length === 0 || !this.endpointUrl) {
      return;
    }

    const views = this.finished.splice(0, this.finished.length);
    const url = new URL(this.endpointUrl.href);
    url.searchParams.set('ingest_key', this.settings.ingestKey);

    let body = this.encode(views);

    // Browsers refuse a keepalive body over 64 KiB. Calls go first; the
    // counters on each view still say how many there were.
    if (body.length > 60_000) {
      views.forEach((view) => (view.calls = []));
      body = this.encode(views);
    }

    try {
      void fetch(url.href, {
        method: 'POST',
        body,
        keepalive: true,
        credentials: 'omit',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      })
        .then((response) => this.listen(response))
        .catch(() => undefined);
    } catch {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        navigator.sendBeacon(url.href, body);
      }
    }
  }

  private encode(views: PageViewRecord[]): string {
    return JSON.stringify({
      type: 'page_views_batch',
      sdk: this.settings.sdkIdentity(),
      sent_at: new Date().toISOString(),
      page_views: views,
    });
  }

  /**
   * A refusal the server means for a while: over the allowance (402), throttled
   * (429), or telemetry not allowed for the project (403). Kept for the tab in
   * sessionStorage, so the next page load does not roll, instrument and post
   * into the same answer.
   */
  private listen(response: Response): void {
    if (![402, 403, 429].includes(response.status)) {
      return;
    }

    const retryAfterSeconds = Number(response.headers.get('Retry-After')) || 600;

    try {
      sessionStorage.setItem(PAUSE_KEY, String(Date.now() + retryAfterSeconds * 1000));
    } catch {
      // Storage refused: this page simply stops sending.
    }

    this.settings.options.sampleRate = 0;
  }

  private isPaused(): boolean {
    try {
      return Number(sessionStorage.getItem(PAUSE_KEY) || 0) > Date.now();
    } catch {
      return false;
    }
  }

  private observeVitals(): void {
    const observe = (type: string, onEntries: (entries: PerformanceEntry[]) => void, extra: Record<string, unknown> = {}) => {
      try {
        const observer = new PerformanceObserver((list) => onEntries(list.getEntries()));
        observer.observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
      } catch {
        // The browser does not report this one. It stays zero.
      }
    };

    observe('paint', (entries) => {
      entries.forEach((entry) => {
        if (entry.name === 'first-contentful-paint') {
          this.fcp = entry.startTime;
        }
      });
    });

    observe('largest-contentful-paint', (entries) => {
      const last = entries[entries.length - 1];
      if (last) {
        this.lcp = last.startTime;
      }
    });

    // The sum of unexpected shifts over the load, not the session windows the
    // CLS definition uses. Close enough to rank pages; not a reported vital.
    observe('layout-shift', (entries) => {
      entries.forEach((entry) => {
        const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean };
        if (!shift.hadRecentInput) {
          this.layoutShift += shift.value;
        }
      });
    });

    // The slowest interaction in the view rather than the 98th percentile INP
    // takes. A view rarely has fifty interactions, where the two part.
    observe(
      'event',
      (entries) => {
        entries.forEach((entry) => {
          if ((entry as PerformanceEntry & { interactionId?: number }).interactionId) {
            this.interactionMs = Math.max(this.interactionMs, entry.duration);
          }
        });
      },
      { durationThreshold: 40 }
    );

    observe('longtask', (entries) => {
      entries.forEach((entry) => {
        this.longTasks++;
        this.longTaskMs += entry.duration;
      });
    });
  }

  /** A pushState to a new path is a navigation, unless one was already started for it. */
  private watchHistory(): void {
    const original = history.pushState;
    const tracker = this;

    history.pushState = function (this: History, ...args: Parameters<History['pushState']>) {
      const from = window.location.pathname;
      const result = original.apply(this, args);

      if (window.location.pathname !== from && tracker.current?.record.path !== window.location.pathname) {
        tracker.startNavigation(window.location.pathname);
      }

      return result;
    };

    window.addEventListener('popstate', () => {
      if (this.current?.record.path !== window.location.pathname) {
        this.startNavigation(window.location.pathname);
      }
    });
  }

  /**
   * Decides whether a call is tracked and traced, and returns the header to
   * add, or null. Calls to LaraBug itself are neither.
   */
  private begin(rawUrl: string): TrackedCall | null {
    const view = this.current;

    if (!view) {
      return null;
    }

    let url: URL;
    try {
      url = new URL(rawUrl, window.location.href);
    } catch {
      return null;
    }

    if (this.endpointUrl && url.origin === this.endpointUrl.origin && url.pathname === this.endpointUrl.pathname) {
      return null;
    }

    const header = shouldPropagate(url, this.pageOrigin, this.settings.options.propagateTo)
      ? traceparent(view.traceHex)
      : null;

    return { view, url, header, startedAt: performance.now() };
  }

  /**
   * Recorded on the view the call started in, which is the trace it carried.
   * The view may be closed by now: a page's own `loadend` handler can navigate
   * before this listener runs, and the call still belongs to the page it left.
   */
  private end(call: TrackedCall, method: string, status: number, failed: boolean): void {
    const view = call.view;

    const endedAt = performance.now();
    view.lastActivityAt = Math.max(view.lastActivityAt, endedAt);
    view.callCount++;

    if (view.record.calls.length >= this.settings.options.maxCallsPerView) {
      return;
    }

    const sameOrigin = call.url.origin === this.pageOrigin;

    view.record.calls.push({
      method: method.toUpperCase(),
      url: withoutQueryValues(sameOrigin ? call.url.pathname + call.url.search : call.url.origin + call.url.pathname + call.url.search),
      host: sameOrigin ? '' : call.url.host,
      status_code: status,
      start_ms: round(Math.max(0, call.startedAt - view.startedAt)),
      duration_ms: round(endedAt - call.startedAt),
      failed,
      traced: call.header !== null,
    });
  }

  private instrumentFetch(): void {
    if (typeof window.fetch !== 'function') {
      return;
    }

    const original = window.fetch;
    const tracker = this;

    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      const isRequest = typeof Request !== 'undefined' && input instanceof Request;
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const method = init?.method ?? (isRequest ? (input as Request).method : 'GET');
      const call = tracker.begin(rawUrl);

      if (call?.header) {
        const headers = new Headers(init?.headers ?? (isRequest ? (input as Request).headers : undefined));

        if (!headers.has('traceparent')) {
          headers.set('traceparent', call.header);
        }

        init = { ...init, headers };
      }

      const pending = original.call(window, input, init);

      if (!call) {
        return pending;
      }

      return pending.then(
        (response) => {
          tracker.end(call, method, response.status, false);
          return response;
        },
        (error) => {
          tracker.end(call, method, 0, true);
          throw error;
        }
      );
    };
  }

  private instrumentXHR(): void {
    const originalOpen = XMLHttpRequest.prototype.open as (...args: unknown[]) => void;
    const originalSend = XMLHttpRequest.prototype.send;
    const tracker = this;

    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      (this as XMLHttpRequest & { __larabugCall?: unknown }).__larabugCall = { method, url: String(url) };
      return originalOpen.apply(this, [method, url, ...rest]);
    } as typeof XMLHttpRequest.prototype.open;

    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const opened = (this as XMLHttpRequest & { __larabugCall?: { method: string; url: string } }).__larabugCall;
      const call = opened ? tracker.begin(opened.url) : null;

      if (call && opened) {
        if (call.header) {
          try {
            this.setRequestHeader('traceparent', call.header);
          } catch {
            // Already sent, or a header the browser refuses. Untraced then.
            call.header = null;
          }
        }

        this.addEventListener('loadend', () => tracker.end(call, opened.method, this.status, this.status === 0));
      }

      return originalSend.call(this, body);
    };
  }
}
