import {
  LaraBugOptions,
  LaraBugClient,
  LaraBugClientStatus,
  ErrorEvent,
  Breadcrumb,
  User,
  RequestInfo,
  TransportOptions,
  RetryBufferOptions,
  TelemetryOptions,
} from './types';
import { DataFilter } from './data-filter';
import { RateLimiter, RetryDecision } from './rate-limiter';
import { parseStackTrace } from './stack-parser';
import { ignoredVisitorReason } from './crawlers';
import { SDK_HEADER, sdkHeaderValue, sdkToken } from './sdk';

/**
 * Set at build time by @larabug/vite (or any bundler's define), or assigned on
 * `window` before the SDK loads. Read through `typeof` so that a page without
 * it does not throw a ReferenceError.
 */
declare const __LARABUG_RELEASE__: unknown;

/**
 * Re-entry guard shared across all client instances. If any part of the
 * capture pipeline throws (DataFilter, beforeSend, transport), the inner
 * throwable must never bubble back into capture — otherwise Laravel/React/Vue's
 * error handlers would feed it right back to us and we'd recurse until the
 * stack blew up. Mirrors the pattern added to the PHP SDK in 3.7.0.
 */
let __captureInFlight = false;

const INGEST_KEY_PREFIX = 'lbi_';

const DEFAULT_ENDPOINT = 'https://www.larabug.com/api/log';

// Options arrive from places that are not TypeScript, so nothing below trusts
// a declared type.
function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asObject<T>(value: unknown, fallback: T): T {
  return value !== null && typeof value === 'object' ? (value as T) : fallback;
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function asPatternList(value: unknown): Array<string | RegExp> {
  return Array.isArray(value)
    ? value.filter((entry): entry is string | RegExp => typeof entry === 'string' || entry instanceof RegExp)
    : [];
}

/**
 * Somewhere to keep a report the endpoint could not take right now, for a
 * runtime that can send it later. @larabug/browser provides one; without it a
 * report that fails is dropped.
 */
export interface Outbox {
  /**
   * Keep an encoded report. `attempts` is how many sends of it already failed,
   * and the report is not sent again before `notBefore` (epoch ms).
   */
  defer(payload: string, attempts: number, notBefore: number): void;

  /** A report just went through, so whatever was kept can follow it. */
  delivered(): void;
}

/**
 * What one POST of a report came to. A failure is `deferrable` when the report
 * is worth keeping for later: a 5xx, a 429 or a network failure, and not while
 * the server's kill switch is on.
 */
export type Delivery =
  | { outcome: 'sent' | 'rejected' }
  | {
      outcome: 'failed';
      retry: RetryDecision;
      deferrable: boolean;
      notBefore: number;
      error?: unknown;
    };

/** A status, and whether being inert is what the caller expects, so not worth a warning. */
type ResolvedStatus = LaraBugClientStatus & { quiet?: boolean };

/** The release the build injected, or an empty string when there is none. */
export function injectedRelease(): string {
  try {
    if (typeof __LARABUG_RELEASE__ === 'string') {
      return __LARABUG_RELEASE__;
    }
  } catch {
    // A define that replaced the identifier with something unreadable.
  }

  const global = typeof globalThis !== 'undefined' ? (globalThis as Record<string, unknown>) : {};

  return typeof global.__LARABUG_RELEASE__ === 'string' ? global.__LARABUG_RELEASE__ : '';
}

function warn(message: string, detail?: unknown): void {
  if (typeof console === 'undefined' || !console.warn) {
    return;
  }

  if (detail === undefined) {
    console.warn(message);
  } else {
    console.warn(message, detail);
  }
}

/**
 * Core LaraBug client implementation
 *
 * Construction cannot throw, for any input. The SDK is installed before the
 * code it watches, so a throwing constructor takes out every module after it
 * in the host's bundle. A client that cannot report is inert instead, warns
 * once, and says why through `isActive()` / `getStatus()`.
 */
export class BaseLaraBugClient implements LaraBugClient {
  private options: Required<LaraBugOptions>;
  private status: LaraBugClientStatus;
  private breadcrumbs: Breadcrumb[] = [];
  private user: User | null = null;
  private context: Record<string, any> = {};
  private tags: Record<string, string> = {};
  private dataFilter: DataFilter;
  private rateLimiter: RateLimiter;
  /** The framework token of the SDK header, set by @larabug/vue, /react and /inertia. */
  private framework: string | null = null;

  /** Set by a subclass that can keep failed reports. See Outbox. */
  protected outbox: Outbox | null = null;

  constructor(options: LaraBugOptions = {}) {
    let normalized: Required<LaraBugOptions>;
    let resolved: ResolvedStatus;
    let failure: unknown;

    try {
      normalized = this.normalizeOptions(options);
      resolved = this.resolveStatus(normalized);
    } catch (error) {
      // normalizeOptions reads every value defensively, so reaching here means
      // the options object itself misbehaved: a throwing getter, a dead proxy.
      normalized = this.normalizeOptions({});
      resolved = { active: false, reason: 'the options object could not be read' };
      failure = error;
    }

    const { quiet, ...status } = resolved;

    this.options = normalized;
    this.status = status;

    if (!status.active && status.reason !== null && !quiet) {
      warn(
        `[LaraBug] Error reporting is off: ${status.reason}. ` +
          'The SDK is inert; the rest of the page is unaffected.',
        failure
      );
    }

    this.dataFilter = new DataFilter({
      blacklist: this.options.blacklist,
      urlBlacklist: this.options.urlBlacklist,
    });
    this.rateLimiter = new RateLimiter({
      maxEventsPerMinute: this.options.maxEventsPerMinute,
      dedupeWindowMs: this.options.dedupeWindowMs,
    });
  }

  private normalizeOptions(options: LaraBugOptions): Required<LaraBugOptions> {
    const given = asObject<LaraBugOptions>(options, {});

    let login_key = asText(given.login_key);
    let ingest_key = asText(given.ingest_key);
    let project_key = asText(given.project_key);
    let endpoint = asText(given.endpoint) || DEFAULT_ENDPOINT;
    const dsn = asText(given.dsn);

    // A DSN that parses replaces the credentials rather than topping them up.
    if (dsn) {
      const parsed = this.parseDsn(dsn);
      if (parsed) {
        login_key = parsed.credential;
        project_key = parsed.project_key;
        endpoint = parsed.endpoint;
        ingest_key = '';
      }
    }

    // The panel's DSN carries the ingest key in the field that used to hold the
    // login key, and so does a key pasted in by hand. The prefix is what the
    // server tells them apart by, so an ingest key never goes out as a bearer.
    if (!ingest_key && login_key.startsWith(INGEST_KEY_PREFIX)) {
      ingest_key = login_key;
      login_key = '';
    }

    const transport = asObject<TransportOptions>(given.transport, {});
    const retryBuffer = asObject<RetryBufferOptions>(given.retryBuffer, {});
    const telemetry = asObject<TelemetryOptions>(given.telemetry, {});

    return {
      login_key,
      ingest_key,
      project_key,
      endpoint,
      dsn,
      release: asText(given.release) || injectedRelease(),
      environment: asText(given.environment) || 'production',
      enabled: given.enabled !== false,
      sampleRate: asNumber(given.sampleRate, 1.0),
      maxBreadcrumbs: asNumber(given.maxBreadcrumbs, 100) || 100,
      user: asObject<User | null>(given.user, null),
      context: asObject<Record<string, any>>(given.context, {}),
      beforeSend: typeof given.beforeSend === 'function' ? given.beforeSend : (event) => event,
      transport: {
        timeout: asNumber(transport.timeout, 10000) || 10000,
        retries: asNumber(transport.retries, 3),
        headers: asObject<Record<string, string>>(transport.headers, {}),
      },
      verifySSL: given.verifySSL !== false,
      ignoreBots: given.ignoreBots !== false,
      ignoreWebdriver: given.ignoreWebdriver !== false,
      ignoreUserAgents: asPatternList(given.ignoreUserAgents),
      blacklist: asStringList(given.blacklist),
      urlBlacklist: asStringList(given.urlBlacklist),
      maxEventsPerMinute: asNumber(given.maxEventsPerMinute, 100),
      dedupeWindowMs: asNumber(given.dedupeWindowMs, 5000),
      retryBuffer: {
        enabled: given.retryBuffer !== false && retryBuffer.enabled !== false,
        maxReports: asNumber(retryBuffer.maxReports, 50),
        maxBytes: asNumber(retryBuffer.maxBytes, 500_000),
        maxAgeMs: asNumber(retryBuffer.maxAgeMs, 24 * 60 * 60 * 1000),
      },
      telemetry: {
        enabled: given.telemetry === true || (typeof given.telemetry === 'object' && given.telemetry !== null && telemetry.enabled !== false),
        sampleRate: Math.min(1, Math.max(0, asNumber(telemetry.sampleRate, 0.1))),
        propagateTo: asPatternList(telemetry.propagateTo),
        maxCallsPerView: asNumber(telemetry.maxCallsPerView, 50),
        maxViewsPerBatch: asNumber(telemetry.maxViewsPerBatch, 10),
      },
    };
  }

  /**
   * Two credentials reach the ingest route: a project's ingest key on its own,
   * or the older account login key paired with a project key.
   */
  private resolveStatus(options: Required<LaraBugOptions>): ResolvedStatus {
    // Before the credentials, so that a caller who turned reporting off is not
    // told about keys they therefore did not have to supply.
    if (!options.enabled) {
      return { active: false, reason: 'the enabled option is false', quiet: true };
    }

    if (!options.ingest_key && !(options.login_key && options.project_key)) {
      return {
        active: false,
        reason:
          'no usable credentials. Pass ingest_key (your project\'s key, the one safe to put in a ' +
          'browser), or dsn, or both login_key and project_key',
      };
    }

    // After the credentials, so that a missing key still shows up when the
    // site is opened in Lighthouse or a headless test. Nobody reads a
    // crawler's console, so this one is quiet.
    const ignored = ignoredVisitorReason(options);
    if (ignored) {
      return { active: false, reason: ignored, quiet: true };
    }

    return { active: true, reason: null };
  }

  /**
   * Parse DSN string (format: https://credential:project_key@host/path)
   *
   * An ingest key names its project on its own, so the second field is optional
   * for one. Returns null for a DSN it cannot use, leaving explicitly passed
   * keys to stand.
   */
  private parseDsn(dsn: string): { credential: string; project_key: string; endpoint: string } | null {
    try {
      const url = new URL(dsn);
      const credential = url.username;
      const project_key = url.password;

      if (!credential) {
        warn('[LaraBug] Ignoring a DSN with no key in it. Expected: https://key:project_key@host/path');
        return null;
      }

      if (!credential.startsWith(INGEST_KEY_PREFIX) && !project_key) {
        warn(
          '[LaraBug] Ignoring a DSN with no project key in it. Expected: ' +
            'https://login_key:project_key@host/path'
        );
        return null;
      }

      return {
        credential,
        project_key,
        endpoint: `${url.protocol}//${url.host}${url.pathname}`,
      };
    } catch (error) {
      warn('[LaraBug] Ignoring an unparseable DSN. Expected: https://key:project_key@host/path', error);
      return null;
    }
  }

  /**
   * Capture an exception
   */
  captureException(error: Error, context?: Record<string, any>): void {
    if (__captureInFlight) {
      return;
    }
    __captureInFlight = true;
    try {
      if (!this.shouldSend()) {
        return;
      }

      const event = this.buildErrorEvent(error, context);
      this.sendEvent(event);
    } catch (inner) {
      // Never rethrow — that would route the error back into Laravel/React/Vue's
      // handler and feed it straight back to capture, causing infinite recursion.
      if (typeof console !== 'undefined' && console.error) {
        console.error('LaraBug: capture failed', inner);
      }
    } finally {
      __captureInFlight = false;
    }
  }

  /**
   * Capture a message
   */
  captureMessage(message: string, level: 'error' | 'warning' | 'info' = 'info'): void {
    if (__captureInFlight) {
      return;
    }
    __captureInFlight = true;
    try {
      if (!this.shouldSend()) {
        return;
      }

      const event: ErrorEvent = {
        message,
        level,
        timestamp: Date.now(),
        environment: this.options.environment,
        release: this.options.release,
        user: this.user || undefined,
        context: { ...this.context, ...this.options.context },
        breadcrumbs: [...this.breadcrumbs],
        extra: { tags: this.tags },
      };

      this.sendEvent(event);
    } catch (inner) {
      if (typeof console !== 'undefined' && console.error) {
        console.error('LaraBug: capture failed', inner);
      }
    } finally {
      __captureInFlight = false;
    }
  }

  /**
   * Add a breadcrumb
   */
  addBreadcrumb(breadcrumb: Omit<Breadcrumb, 'timestamp'>): void {
    // The framework plugins add breadcrumbs whether or not the client is
    // active. An inert client never sends them, so it does not keep them.
    if (!this.status.active) {
      return;
    }

    const fullBreadcrumb: Breadcrumb = {
      ...breadcrumb,
      timestamp: Date.now(),
    };

    this.breadcrumbs.push(fullBreadcrumb);

    // Keep only the last N breadcrumbs
    if (this.breadcrumbs.length > this.options.maxBreadcrumbs) {
      this.breadcrumbs = this.breadcrumbs.slice(-this.options.maxBreadcrumbs);
    }
  }

  /**
   * Set user context
   */
  setUser(user: User | null): void {
    this.user = user;
  }

  /**
   * Set custom context
   */
  setContext(key: string, value: any): void {
    this.context[key] = value;
  }

  /**
   * Set a tag
   */
  setTag(key: string, value: string): void {
    this.tags[key] = value;
  }

  /**
   * Name the framework the SDK runs in, with its version, for the
   * `X-LaraBug-Sdk` header: `larabug-js/0.4.2 browser vue/3.5.13`. Called by
   * @larabug/vue, /react and /inertia when they set up the client; the last
   * call wins.
   */
  /** The `X-LaraBug-Sdk` value, for a transport that cannot send headers and puts it in the body. */
  sdkIdentity(): string {
    return sdkHeaderValue(undefined, this.framework);
  }

  setFramework(name: string, version?: string | null): void {
    this.framework = sdkToken(name, version) || null;
  }

  /**
   * Clear breadcrumbs
   */
  clearBreadcrumbs(): void {
    this.breadcrumbs = [];
  }

  /**
   * Get current options
   */
  getOptions(): LaraBugOptions {
    return { ...this.options };
  }

  /** Whether this client will actually report anything. `getStatus()` says why not. */
  isActive(): boolean {
    return this.status.active;
  }

  /** Whether this client is reporting, and why not when it isn't. */
  getStatus(): LaraBugClientStatus {
    return { ...this.status };
  }

  /**
   * Build an error event from an exception
   */
  private buildErrorEvent(error: Error, context?: Record<string, any>): ErrorEvent {
    const stacktrace = parseStackTrace(error.stack);

    return {
      message: error.message || 'Unknown error',
      exception: {
        type: error.name || 'Error',
        value: error.message || '',
        stacktrace,
      },
      level: 'error',
      timestamp: Date.now(),
      environment: this.options.environment,
      release: this.options.release,
      user: this.user || undefined,
      context: { ...this.context, ...this.options.context, ...context },
      breadcrumbs: [...this.breadcrumbs],
      request: this.captureRequestInfo(),
      extra: {
        tags: this.tags,
      },
    };
  }

  /**
   * Capture current request information
   *
   * Protected, not private: @larabug/browser overrides it, and private on both
   * let the subclass shadow this at runtime while TypeScript saw no relation.
   */
  protected captureRequestInfo(): RequestInfo | undefined {
    if (typeof window === 'undefined') {
      return undefined;
    }

    return {
      url: window.location.href,
      method: 'GET', // Browser context is always GET for page loads
      query_string: window.location.search,
    };
  }

  /**
   * Check if we should send this event
   */
  private shouldSend(): boolean {
    if (!this.status.active) {
      return false;
    }

    if (this.options.sampleRate < 1.0 && Math.random() > this.options.sampleRate) {
      return false;
    }

    return true;
  }

  /** Run an event through the DataFilter before it leaves the SDK. */
  private filterEvent(event: ErrorEvent): ErrorEvent {
    return {
      ...event,
      message: this.dataFilter.filterMessage(event.message),
      context: event.context ? this.dataFilter.filter(event.context) : undefined,
      user: event.user ? this.dataFilter.filter(event.user) : undefined,
      extra: event.extra ? this.dataFilter.filter(event.extra) : undefined,
      breadcrumbs: event.breadcrumbs
        ? event.breadcrumbs.map((b) => ({
            ...b,
            message: b.message ? this.dataFilter.filterMessage(b.message) : undefined,
            data: b.data ? (this.dataFilter.filter(b.data) as Record<string, any>) : undefined,
          }))
        : undefined,
      request: event.request
        ? {
            ...event.request,
            url: event.request.url ? this.dataFilter.filterUrl(event.request.url) : undefined,
            query_string: event.request.query_string
              ? this.dataFilter.filterUrl(`?${event.request.query_string}`).slice(1)
              : undefined,
            headers: event.request.headers
              ? (this.dataFilter.filter(event.request.headers) as Record<string, string>)
              : undefined,
            data: event.request.data ? this.dataFilter.filter(event.request.data) : undefined,
          }
        : undefined,
      exception: event.exception
        ? {
            ...event.exception,
            value: this.dataFilter.filterMessage(event.exception.value),
          }
        : undefined,
    };
  }

  /**
   * Send event to LaraBug API
   */
  private sendEvent(event: ErrorEvent): void {
    // Filter first so beforeSend only ever sees safe data.
    const filtered = this.filterEvent(event);

    // beforeSend hook — user can mutate or drop the event.
    let processedEvent: ErrorEvent | null;
    try {
      processedEvent = this.options.beforeSend(filtered);
    } catch (e) {
      if (typeof console !== 'undefined' && console.error) {
        console.error('LaraBug: beforeSend threw — dropping event', e);
      }
      return;
    }
    if (!processedEvent) {
      return;
    }

    // Dedupe + rate limit + circuit breaker check. With an outbox, an event
    // that arrives during a cooldown is kept for after it instead.
    if (!this.rateLimiter.shouldSend(processedEvent, this.outbox !== null)) {
      return;
    }

    // Wrap event with project key and type (matching PHP SDK format). An ingest
    // key already names the project server-side, so the field is omitted then.
    //
    // occurred_at is the moment of capture, so a report the retry buffer sends
    // later still lands at the time it happened. A server that does not know
    // the field ignores it, and one that does falls back to the arrival time
    // for a value more than 7 days old or in the future.
    const payload = JSON.stringify({
      type: 'javascript_error',
      occurred_at: new Date().toISOString(),
      ...(this.options.project_key ? { project: this.options.project_key } : {}),
      ...processedEvent,
    });

    // Offline, a request can only fail, so the report waits for the network.
    if (this.outbox && typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.outbox.defer(payload, 0, 0);
      return;
    }

    // Fire and forget with retry. We intentionally do not `await` this so
    // the caller's stack unwinds immediately — the retry loop happens in
    // the background and can't block rendering.
    void this.sendViaFetch(payload);
  }

  /**
   * Credentials and headers for an ingest request. Authorization is sent only
   * when there is a login key, because `Bearer undefined` is worse than no
   * header, and caller-supplied headers win over both credentials.
   *
   * The SDK header is computed per request rather than once, so a framework
   * named after init still shows up, on a report the retry buffer sends later
   * too. These requests already carry a JSON content type and a custom key
   * header, so a cross-origin one is preflighted with or without it.
   */
  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      [SDK_HEADER]: sdkHeaderValue(undefined, this.framework),
    };

    if (this.options.ingest_key) {
      headers['X-LaraBug-Ingest-Key'] = this.options.ingest_key;
    }

    if (this.options.login_key) {
      headers['Authorization'] = `Bearer ${this.options.login_key}`;
    }

    return { ...headers, ...this.options.transport.headers };
  }

  /**
   * Send via fetch API with retry + backoff. A report that still fails goes to
   * the outbox when it is worth keeping, and is dropped otherwise.
   */
  private async sendViaFetch(payload: string, attempt = 0): Promise<void> {
    const maxAttempts = Math.max(1, this.options.transport.retries || 1);
    const result = await this.deliver(payload);

    if (result.outcome !== 'failed') {
      if (result.outcome === 'sent') {
        this.outbox?.delivered();
      }
      return;
    }

    if (result.retry.shouldRetry && attempt + 1 < maxAttempts) {
      await this.wait(result.retry.delayMs);
      return this.sendViaFetch(payload, attempt + 1);
    }

    if (result.deferrable && this.outbox) {
      this.outbox.defer(payload, attempt + 1, result.notBefore);
      return;
    }

    // Final failure. Log once and stop — do NOT throw.
    if (result.error !== undefined && typeof console !== 'undefined' && console.error) {
      console.error('LaraBug: Failed to send error', result.error);
    }
  }

  /**
   * POST one encoded report, once. Never rejects. Protected so that an outbox
   * can send what it kept through the same credentials and guardrails.
   */
  protected async deliver(payload: string): Promise<Delivery> {
    if (this.rateLimiter.isDisabled()) {
      return this.failed({ shouldRetry: false, delayMs: 0 }, true);
    }

    try {
      const response = await fetch(this.options.endpoint, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: payload,
        // Browsers refuse a keepalive body over 64 KiB, and fail the request.
        keepalive: payload.length < 60_000,
      });

      if (response.ok) {
        this.rateLimiter.recordSuccess();
        return { outcome: 'sent' };
      }

      // Any 5xx counts, since a proxy in front of a server that is down
      // answers 520-530. A 4xx never does, except 429.
      const deferrable = response.status === 429 || response.status >= 500;

      if (!this.rateLimiter.isRetryableStatus(response.status)) {
        // Not worth retrying here (4xx other than throttling, or a 5xx such as
        // 501 or 522). Don't hammer the server. Without an outbox the report
        // is silently dropped so we don't create a log feedback loop.
        this.rateLimiter.recordSuccess();
        return deferrable
          ? this.failed({ shouldRetry: false, delayMs: 0 }, true)
          : { outcome: 'rejected' };
      }

      return this.failed(this.rateLimiter.recordFailure(response), deferrable);
    } catch (error) {
      return this.failed(this.rateLimiter.recordFailure(null), true, error);
    }
  }

  private failed(retry: RetryDecision, deferrable: boolean, error?: unknown): Delivery {
    return {
      outcome: 'failed',
      retry,
      deferrable: deferrable && !this.rateLimiter.isKillSwitched(),
      notBefore: this.rateLimiter.getStats().disabledUntil ?? 0,
      error,
    };
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
