/**
 * @jest-environment jsdom
 */
import { init } from '../src';
import { dashedTraceId, parentTraceFrom, shouldPropagate, withoutQueryValues } from '../src/telemetry';

const INGEST_KEY = 'lbi_0123456789abcdef0123456789abcdef';

let fetchMock: jest.Mock;

beforeAll(() => {
  if (typeof (globalThis as any).Headers === 'undefined') {
    (globalThis as any).Headers = class {
      private values = new Map<string, string>();
      constructor(init?: Record<string, string>) {
        Object.entries(init ?? {}).forEach(([name, value]) => this.values.set(name.toLowerCase(), value));
      }
      has(name: string) { return this.values.has(name.toLowerCase()); }
      get(name: string) { return this.values.get(name.toLowerCase()) ?? null; }
      set(name: string, value: string) { this.values.set(name.toLowerCase(), value); }
    };
  }
});

beforeEach(() => {
  sessionStorage.clear();
  fetchMock = jest.fn().mockResolvedValue({ status: 200, ok: true, headers: { get: () => null } });
  (window as any).fetch = fetchMock;
  (globalThis as any).fetch = fetchMock;
  window.history.replaceState({}, '', '/orders?page=2');
});

function startTelemetry(extra: Record<string, unknown> = {}) {
  return init({
    ingest_key: INGEST_KEY,
    endpoint: 'https://ingest.example.test/api/log',
    ignoreWebdriver: false,
    ignoreBots: false,
    retryBuffer: false,
    telemetry: { sampleRate: 1, ...extra },
  });
}

function sentBatches(): any[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).startsWith('https://ingest.example.test/api/log'))
    .map(([url, init]) => ({ url: String(url), init, body: JSON.parse(init.body) }));
}

it('formats trace ids the way the PHP SDK stores them', () => {
  expect(dashedTraceId('4bf92f3577b34da6a3ce929d0e0e4736')).toBe('4bf92f35-77b3-4da6-a3ce-929d0e0e4736');
  expect(parentTraceFrom('4BF92F3577B34DA6A3CE929D0E0E4736')).toBe('4bf92f35-77b3-4da6-a3ce-929d0e0e4736');
  expect(parentTraceFrom('00000000000000000000000000000000')).toBe('');
  expect(parentTraceFrom('nope')).toBe('');
});

it('keeps query names and drops their values and the fragment', () => {
  expect(withoutQueryValues('/reset?token=abc&email=a%40b.c#top')).toBe('/reset?token=&email=');
  expect(withoutQueryValues('/plain')).toBe('/plain');
});

it('propagates to the page origin and to listed origins only', () => {
  const origin = 'https://shop.example.test';

  expect(shouldPropagate(new URL('https://shop.example.test/api'), origin, [])).toBe(true);
  expect(shouldPropagate(new URL('https://api.stripe.com/v1'), origin, [])).toBe(false);
  expect(shouldPropagate(new URL('https://api.shop.example.test/x'), origin, ['https://api.shop.example.test/'])).toBe(true);
});

it('traces calls to its own origin, records them, and sends the views in one batch when the page hides', async () => {
  startTelemetry();

  await window.fetch('/api/orders?page=2&token=secret');
  await window.fetch('https://api.stripe.com/v1/charges', { method: 'POST' });

  const [, ownInit] = fetchMock.mock.calls[0];
  const [, thirdPartyInit] = fetchMock.mock.calls[1];

  expect(ownInit.headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  expect(thirdPartyInit?.headers?.get?.('traceparent') ?? null).toBeNull();

  window.history.pushState({}, '', '/orders/42');
  await window.fetch('/api/orders/42');

  window.dispatchEvent(new Event('pagehide'));

  const [batch] = sentBatches();

  expect(batch.url).toBe(`https://ingest.example.test/api/log?ingest_key=${INGEST_KEY}`);
  expect(batch.init.headers).toEqual({ 'Content-Type': 'text/plain;charset=UTF-8' });
  expect(batch.init.keepalive).toBe(true);
  expect(batch.body.type).toBe('page_views_batch');

  const [load, navigation] = batch.body.page_views;

  expect(load.kind).toBe('load');
  expect(load.path).toBe('/orders');
  expect(load.query_keys).toEqual(['page']);
  expect(load.calls.map((call: any) => [call.url, call.host, call.traced])).toEqual([
    ['/api/orders?page=&token=', '', true],
    ['https://api.stripe.com/v1/charges', 'api.stripe.com', false],
  ]);

  const traceHex = ownInit.headers.get('traceparent').split('-')[1];
  expect(load.trace_id).toBe(dashedTraceId(traceHex));

  expect(navigation.kind).toBe('navigation');
  expect(navigation.path).toBe('/orders/42');
  expect(navigation.trace_id).not.toBe(load.trace_id);
  expect(navigation.calls).toHaveLength(1);
});

function tracedCalls(): number {
  return fetchMock.mock.calls.filter(([, init]) => init?.headers?.get?.('traceparent')).length;
}

it('installs nothing on a page load the sample leaves out', async () => {
  startTelemetry({ sampleRate: 0 });

  await window.fetch('/api/orders');
  window.dispatchEvent(new Event('pagehide'));

  expect(tracedCalls()).toBe(0);
  expect(sentBatches()).toEqual([]);
});

it('stops for the tab when the server says the allowance is used up', async () => {
  fetchMock.mockResolvedValue({ status: 402, ok: false, headers: { get: () => '120' } });
  startTelemetry();

  window.dispatchEvent(new Event('pagehide'));
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(Number(sessionStorage.getItem('larabug:telemetry-paused-until'))).toBeGreaterThan(Date.now() + 100_000);

  fetchMock.mockClear();
  startTelemetry();

  await window.fetch('/api/orders');
  window.dispatchEvent(new Event('pagehide'));

  expect(tracedCalls()).toBe(0);
  expect(sentBatches()).toEqual([]);
});

it('keeps a call on the view it started in when the page navigates before it ends', async () => {
  let answer: (value: unknown) => void = () => undefined;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  startTelemetry();

  const pending = window.fetch('/api/slow');
  window.history.pushState({}, '', '/orders/7');
  answer({ status: 200, ok: true, headers: { get: () => null } });
  await pending;

  window.dispatchEvent(new Event('pagehide'));

  const [load, navigation] = sentBatches().pop().body.page_views;

  expect(load.calls.map((call: any) => call.url)).toEqual(['/api/slow']);
  expect(navigation.calls).toEqual([]);
});
