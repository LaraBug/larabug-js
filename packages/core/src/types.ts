/**
 * Configuration options for LaraBug client
 */
export interface LaraBugOptions {
  /**
   * Your project's ingest key, from its settings (prefixed `lbi_`). Write-only
   * and scoped to one project, so it is safe to put in a page your visitors can
   * read. Sufficient on its own: it needs no `project_key` beside it.
   */
  ingest_key?: string;

  /**
   * Your LaraBug login key (the account api_token, from your profile). Account
   * wide, so it does not belong in browser JavaScript. Requires `project_key`.
   *
   * @deprecated Use `ingest_key` (or a `dsn`, which now carries one).
   */
  login_key?: string;

  /** Your LaraBug project key (from project settings) */
  project_key?: string;

  /** API endpoint URL */
  endpoint?: string;

  /**
   * DSN string (format: https://key:project_key@host/path) - overrides
   * individual keys. The first field may be an ingest key or a login key.
   */
  dsn?: string;

  /**
   * The build this code came from, matched against the source maps uploaded
   * for it. Defaults to the release injected at build time by @larabug/vite
   * (the `__LARABUG_RELEASE__` global), and to an empty string without one.
   */
  release?: string;

  /** Environment name (e.g., production, staging) */
  environment?: string;

  /** Whether to report errors in the current environment */
  enabled?: boolean;

  /**
   * Report nothing when `navigator.userAgent` is a known crawler or headless
   * renderer (Googlebot, bingbot, HeadlessChrome, Lighthouse and others; see
   * `KNOWN_CRAWLERS`). The client is then inert, as with `enabled: false`, and
   * installs no handlers. Defaults to true.
   */
  ignoreBots?: boolean;

  /**
   * Report nothing when `navigator.webdriver` is true, which browsers set when
   * automation (Selenium, Puppeteer, Playwright) drives them. Defaults to true.
   */
  ignoreWebdriver?: boolean;

  /**
   * More user agents to report nothing for. A string matches anywhere in the
   * user agent, case-insensitively; a RegExp is tested as given. Applies
   * whatever `ignoreBots` is set to.
   */
  ignoreUserAgents?: Array<string | RegExp>;

  /** Sample rate for error reporting (0.0 to 1.0) */
  sampleRate?: number;

  /** Maximum breadcrumbs to capture */
  maxBreadcrumbs?: number;

  /** Custom user context */
  user?: User | null;

  /** Additional context data */
  context?: Record<string, any>;

  /** Error filtering callback */
  beforeSend?: (event: ErrorEvent) => ErrorEvent | null;

  /** Transport options */
  transport?: TransportOptions;

  /** Verify SSL certificates (defaults to true) */
  verifySSL?: boolean;

  /**
   * Additional object key patterns the data filter should treat as sensitive.
   * Matched case-insensitively against keys via substring. Merged with the
   * SDK's default blacklist (password, token, secret, auth, cookie, etc.).
   *
   * Mirrors the PHP SDK's `larabug.blacklist` config key.
   */
  blacklist?: string[];

  /**
   * Additional query-string parameter names to filter in URLs. Merged with
   * the default list (token, access_token, refresh_token, api_key, ...).
   */
  urlBlacklist?: string[];

  /**
   * Hard cap on events emitted per minute from this client. Any event above
   * this budget is dropped, not queued. Defaults to 100.
   */
  maxEventsPerMinute?: number;

  /**
   * Window (in ms) during which two identical events are treated as a
   * duplicate and suppressed. Defaults to 5000.
   */
  dedupeWindowMs?: number;

  /**
   * In a browser, keep a report the server could not take (a 5xx, a 429, a
   * network failure, or the browser being offline) in localStorage and send it
   * later, instead of dropping it. On by default; false turns it off. Has no
   * effect outside a browser.
   */
  retryBuffer?: boolean | RetryBufferOptions;

  /**
   * Browser telemetry: page loads, client side navigations (Inertia, SPA
   * routers), the fetch and XHR calls each one made, and Core Web Vitals,
   * sent in batches. Off by default. Needs an `ingest_key`, which is the only
   * credential that may travel in a url. `true` turns it on with the
   * defaults below.
   *
   * Calls to the page's own origin carry a W3C `traceparent` header, which the
   * PHP SDK (4.0 and later) reads to link the request it served to the page
   * view that made it.
   */
  telemetry?: boolean | TelemetryOptions;
}

/** Browser telemetry settings. See `LaraBugOptions.telemetry`. */
export interface TelemetryOptions {
  /** Defaults to true when an object is given. */
  enabled?: boolean;

  /** Share of page loads that are recorded, with their navigations. Defaults to 0.1. */
  sampleRate?: number;

  /**
   * Other origins a `traceparent` may be sent to, besides the page's own. A
   * string matches the start of the absolute url; a RegExp is tested as given.
   * Sending the header to an API you do not run tells it your trace ids and,
   * cross origin, makes every call a preflighted one, so nothing is added
   * unless it is listed here. The API must allow the header in CORS.
   */
  propagateTo?: Array<string | RegExp>;

  /** Most calls kept per page view; the counters stay true past it. Defaults to 50. */
  maxCallsPerView?: number;

  /** Page views held before a batch is sent without waiting for the page to hide. Defaults to 10. */
  maxViewsPerBatch?: number;
}

/** Bounds of the browser's retry buffer. Past any of them the oldest reports go first. */
export interface RetryBufferOptions {
  /** Defaults to true. */
  enabled?: boolean;

  /** Most reports kept. Defaults to 50. */
  maxReports?: number;

  /** Most characters of report JSON kept, all reports together. Defaults to 500000. */
  maxBytes?: number;

  /** Age in milliseconds after which a report is given up on. Defaults to 24 hours. */
  maxAgeMs?: number;
}

/** Whether a client is reporting, and why it isn't when it isn't. */
export interface LaraBugClientStatus {
  active: boolean;

  /** Why the client is inert. Null while `active` is true. */
  reason: string | null;
}

/**
 * User information
 */
export interface User {
  id?: string | number;
  email?: string;
  name?: string;
  [key: string]: any;
}

/**
 * Breadcrumb for tracking user actions
 */
export interface Breadcrumb {
  type: 'navigation' | 'http' | 'user' | 'console' | 'error' | 'default';
  category?: string;
  message?: string;
  data?: Record<string, any>;
  level?: 'debug' | 'info' | 'warning' | 'error';
  timestamp: number;
}

/**
 * Stack frame information
 */
export interface StackFrame {
  /** The full URL of the script, as the browser loaded it */
  filename?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

/**
 * Error event that gets sent to LaraBug
 */
export interface ErrorEvent {
  message: string;
  exception?: {
    type: string;
    value: string;
    stacktrace: StackFrame[];
  };
  level: 'error' | 'warning' | 'info';
  timestamp: number;
  environment?: string;
  release?: string;
  user?: User;
  context?: Record<string, any>;
  breadcrumbs?: Breadcrumb[];
  request?: RequestInfo;
  extra?: Record<string, any>;
}

/**
 * HTTP request information
 */
export interface RequestInfo {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  data?: any;
  query_string?: string;
}

/**
 * Transport configuration
 */
export interface TransportOptions {
  /** Request timeout in milliseconds */
  timeout?: number;

  /** Number of retry attempts */
  retries?: number;

  /** Custom headers */
  headers?: Record<string, string>;
}

/**
 * LaraBug client interface
 */
export interface LaraBugClient {
  /** Capture an exception */
  captureException(error: Error, context?: Record<string, any>): void;

  /** Capture a message */
  captureMessage(message: string, level?: 'error' | 'warning' | 'info'): void;

  /** Add a breadcrumb. Dropped by a client that is not active. */
  addBreadcrumb(breadcrumb: Omit<Breadcrumb, 'timestamp'>): void;

  /** Set user context */
  setUser(user: User | null): void;

  /** Set custom context */
  setContext(key: string, value: any): void;

  /** Set a tag */
  setTag(key: string, value: string): void;

  /** Clear breadcrumbs */
  clearBreadcrumbs(): void;

  /** Get current options */
  getOptions(): LaraBugOptions;

  /** Whether this client will actually report anything */
  isActive(): boolean;

  /** Whether this client is reporting, and why not when it isn't */
  getStatus(): LaraBugClientStatus;
}
