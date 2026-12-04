import {
  BaseLaraBugClient,
  LaraBugOptions,
  RequestInfo,
  DataFilter,
  RetryBufferOptions,
  TelemetryOptions,
} from '@larabug/core';
import { RetryBuffer } from './retry-buffer';
import { PageViewTracker } from './telemetry';

/**
 * Browser-specific LaraBug client with automatic instrumentation
 */
export class BrowserClient extends BaseLaraBugClient {
  private installed = false;
  private breadcrumbFilter: DataFilter;
  private telemetry: PageViewTracker | null = null;

  /** Cannot throw, for any input. See BaseLaraBugClient. */
  constructor(options: LaraBugOptions = {}) {
    super(options);
    this.breadcrumbFilter = this.createBreadcrumbFilter(options);
    this.install();
  }

  /**
   * A separate DataFilter instance for breadcrumbs. Same default blacklist as
   * the core filter, but applied *before* breadcrumbs are pushed into the
   * buffer — so even if the SDK is later reconfigured, the breadcrumbs already
   * in memory are safe.
   */
  private createBreadcrumbFilter(options: LaraBugOptions): DataFilter {
    try {
      return new DataFilter({
        blacklist: options?.blacklist,
        urlBlacklist: options?.urlBlacklist,
      });
    } catch {
      return new DataFilter();
    }
  }

  /**
   * Install browser instrumentation
   */
  private install(): void {
    if (this.installed) {
      return;
    }

    // Nothing is ever sent from an inert client, so patching console, fetch and
    // XHR would cost the host app its own wrappers and buy nothing.
    if (!this.isActive()) {
      return;
    }

    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    this.safely('the global error handler', () => this.installGlobalErrorHandler());
    this.safely('unhandled promise rejections', () => this.installUnhandledRejectionHandler());
    this.safely('console', () => this.instrumentConsole());
    this.safely('fetch', () => this.instrumentFetch());
    this.safely('XMLHttpRequest', () => this.instrumentXHR());
    this.safely('navigation', () => this.captureNavigation());
    this.safely('the retry buffer', () => this.installRetryBuffer());
    this.safely('telemetry', () => this.installTelemetry());

    this.installed = true;
  }

  /** Install one piece of instrumentation. A step that fails costs only itself. */
  private safely(step: string, install: () => void): void {
    try {
      install();
    } catch (error) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn(`[LaraBug] Could not instrument ${step}.`, error);
      }
    }
  }

  /** Page views and their calls, when the telemetry option asks for them and this page load is sampled. */
  private installTelemetry(): void {
    const { telemetry, endpoint, ingest_key, environment, release } = this.getOptions();
    const options = telemetry as Required<TelemetryOptions>;

    if (!options.enabled) {
      return;
    }

    const tracker = new PageViewTracker({
      endpoint: endpoint as string,
      ingestKey: ingest_key as string,
      environment: environment as string,
      release: release as string,
      options: { ...options },
      sdkIdentity: () => this.sdkIdentity(),
    });

    if (tracker.start()) {
      this.telemetry = tracker;
    }
  }

  /** A client side visit is starting; see PageViewTracker.startNavigation. */
  startNavigation(path?: string, route?: string): void {
    this.telemetry?.startNavigation(path, route);
  }

  /** Names the page being viewed, such as an Inertia component. */
  setPageRoute(route: string): void {
    this.telemetry?.setRoute(route);
  }

  /**
   * Keep reports the endpoint could not take, and send them later. Browser
   * only: outside one the client has no outbox and drops them, as before.
   */
  private installRetryBuffer(): void {
    const { retryBuffer, endpoint, ingest_key, project_key } = this.getOptions();
    const limits = retryBuffer as Required<RetryBufferOptions>;

    if (!limits.enabled) {
      return;
    }

    const buffer = new RetryBuffer(
      (payload) => this.deliver(payload),
      limits,
      `${endpoint} ${ingest_key} ${project_key}`
    );

    this.outbox = buffer;
    window.addEventListener('online', () => void buffer.flush());

    // Whatever an earlier page kept is sent once it falls due.
    buffer.schedule();
  }

  /**
   * Capture global errors
   */
  private installGlobalErrorHandler(): void {
    window.addEventListener('error', (event: ErrorEvent) => {
      // The thrown error carries the whole stack; the event's own location is
      // only its top frame, so it is the fallback for errors without a stack
      // (a thrown string, or a cross-origin script).
      if (event.error instanceof Error && event.error.stack) {
        this.captureException(event.error, {
          handled: false,
          mechanism: 'onerror',
        });
      } else if (event.filename) {
        const error = new Error(event.message);
        error.name = 'Error';
        error.stack = `Error: ${event.message}\n    at ${event.filename}:${event.lineno}:${event.colno}`;

        this.captureException(error, {
          handled: false,
          mechanism: 'onerror',
        });
      } else if (event.error) {
        this.captureException(
          event.error instanceof Error ? event.error : new Error(String(event.error)),
          {
            handled: false,
            mechanism: 'onerror',
          }
        );
      }
    });
  }

  /**
   * Capture unhandled promise rejections
   */
  private installUnhandledRejectionHandler(): void {
    window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
      const error = event.reason instanceof Error 
        ? event.reason 
        : new Error(String(event.reason));

      this.captureException(error, {
        handled: false,
        mechanism: 'onunhandledrejection',
      });
    });
  }

  /**
   * Instrument console methods to capture as breadcrumbs. Arguments run
   * through the DataFilter before being stored so free-text secrets logged
   * by the host app (tokens, passwords, raw API responses) never reach
   * the ingest endpoint.
   */
  private instrumentConsole(): void {
    const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;

    consoleMethods.forEach((method) => {
      const original = console[method];
      console[method] = (...args: any[]) => {
        try {
          const filteredArgs = this.breadcrumbFilter.filter(args);
          const message = (filteredArgs as any[])
            .map((arg) => (typeof arg === 'string' ? arg : this.safeStringify(arg)))
            .join(' ');

          this.addBreadcrumb({
            type: 'console',
            category: 'console',
            message: this.breadcrumbFilter.filterMessage(message),
            level: method === 'error' ? 'error' : method === 'warn' ? 'warning' : 'info',
            data: { arguments: filteredArgs as any[] },
          });
        } catch {
          // If filtering throws, drop the breadcrumb entirely. We never
          // fall back to logging unfiltered data.
        }

        original.apply(console, args);
      };
    });
  }

  private safeStringify(value: unknown): string {
    try {
      return JSON.stringify(value);
    } catch {
      return '[Unserializable]';
    }
  }

  /**
   * Instrument fetch API
   */
  private instrumentFetch(): void {
    if (!window.fetch) {
      return;
    }

    const originalFetch = window.fetch;

    const filter = this.breadcrumbFilter;
    const self = this;

    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const [resource, options] = args;
      const rawUrl =
        typeof resource === 'string' ? resource : resource instanceof URL ? resource.href : resource.url;
      const url = filter.filterUrl(rawUrl);
      const method = options?.method || 'GET';

      const startTime = Date.now();

      try {
        const response = await originalFetch(...args);
        const duration = Date.now() - startTime;

        self.addBreadcrumb({
          type: 'http',
          category: 'fetch',
          data: {
            url,
            method,
            status_code: response.status,
            duration,
          },
          level: response.ok ? 'info' : 'error',
        });

        return response;
      } catch (error) {
        const duration = Date.now() - startTime;

        self.addBreadcrumb({
          type: 'http',
          category: 'fetch',
          data: {
            url,
            method,
            duration,
            error: String(error),
          },
          level: 'error',
        });

        throw error;
      }
    };
  }

  /**
   * Instrument XMLHttpRequest
   */
  private instrumentXHR(): void {
    const originalOpen = XMLHttpRequest.prototype.open as (...args: any[]) => void;
    const originalSend = XMLHttpRequest.prototype.send as (...args: any[]) => void;
    const filter = this.breadcrumbFilter;

    XMLHttpRequest.prototype.open = function (
      method: string,
      url: string | URL,
      ...rest: any[]
    ) {
      // @ts-ignore
      this.__larabug = {
        method,
        url: filter.filterUrl(url.toString()),
        startTime: Date.now(),
      };
      return originalOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function (...args: any[]) {
      const client = (globalThis as any).__larabugClient as BrowserClient;

      if (this.__larabug && client) {
        this.addEventListener('load', function () {
          const duration = Date.now() - this.__larabug!.startTime;

          client.addBreadcrumb({
            type: 'http',
            category: 'xhr',
            data: {
              url: this.__larabug!.url,
              method: this.__larabug!.method,
              status_code: this.status,
              duration,
            },
            level: this.status >= 400 ? 'error' : 'info',
          });
        });

        this.addEventListener('error', function () {
          const duration = Date.now() - this.__larabug!.startTime;

          client.addBreadcrumb({
            type: 'http',
            category: 'xhr',
            data: {
              url: this.__larabug!.url,
              method: this.__larabug!.method,
              duration,
            },
            level: 'error',
          });
        });
      }

      return originalSend.apply(this, args);
    };

    // Store client reference for XHR callbacks
    (globalThis as any).__larabugClient = this;
  }

  /**
   * Capture navigation breadcrumbs. All URLs — including document.referrer,
   * which frequently carries session tokens from third-party sites — are
   * routed through the DataFilter before being recorded.
   */
  private captureNavigation(): void {
    const filter = this.breadcrumbFilter;

    // Capture initial page load
    this.addBreadcrumb({
      type: 'navigation',
      category: 'navigation',
      message: 'Page loaded',
      data: {
        from: filter.filterUrl(document.referrer),
        to: filter.filterUrl(window.location.href),
      },
    });

    // Capture navigation events
    if (window.history && window.history.pushState) {
      const originalPushState = window.history.pushState as (...args: any[]) => void;
      window.history.pushState = (...args: any[]) => {
        const from = window.location.href;
        const result = originalPushState.apply(window.history, args);
        const to = window.location.href;

        if (from !== to) {
          this.addBreadcrumb({
            type: 'navigation',
            category: 'navigation',
            message: 'Navigation',
            data: {
              from: filter.filterUrl(from),
              to: filter.filterUrl(to),
            },
          });
        }

        return result;
      };
    }

    // Capture hash changes
    window.addEventListener('hashchange', (event) => {
      this.addBreadcrumb({
        type: 'navigation',
        category: 'navigation',
        message: 'Hash changed',
        data: {
          from: filter.filterUrl(event.oldURL),
          to: filter.filterUrl(event.newURL),
        },
      });
    });
  }

  /**
   * Capture current request information
   */
  protected captureRequestInfo(): RequestInfo | undefined {
    // Also called outside a browser, such as during a server-side render.
    if (typeof window === 'undefined') {
      return undefined;
    }

    return {
      url: window.location.href,
      method: 'GET',
      headers: {},
      query_string: window.location.search,
    };
  }
}

// Extend XMLHttpRequest type
export {}; // Make this a module

declare global {
  interface XMLHttpRequest {
    __larabug?: {
      method: string;
      url: string;
      startTime: number;
    };
  }
}
