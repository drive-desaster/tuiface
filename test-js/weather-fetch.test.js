// Tests for the weather-fetch path in src/pkjs/index.js.
//
// Where test-js/weather-mode.test.js covers settings + scheduling +
// resolveCoords, this file covers the *fetch* path: doWeatherFetch's
// WMO-code → condition mapping, AQI/UV parsing, all the error paths,
// retryWeather's exhaustion behavior, the daily timer lifecycle, the
// cached-payload helpers, and the three Pebble event handlers
// (ready / appmessage / webviewclosed).
//
// Mocks: same vm-sandbox pattern. XMLHttpRequest is replaced per-test
// with a queue-capturing class so each XHR can be driven manually;
// setTimeout is overridden with a tracking variant so retry timing can
// be inspected without actually waiting.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..');
const INDEX_JS = path.join(REPO_ROOT, 'src', 'pkjs', 'index.js');
const INDEX_SRC = fs.readFileSync(INDEX_JS, 'utf8');

class MockXHR {
  constructor() {
    this.responseText = '';
    this.status = 0;
    this.timeout = 0;
    this.method = null;
    this.url = null;
    this.onload = null;
    this.onerror = null;
    this.ontimeout = null;
  }
  open(method, url) {
    this.method = method;
    this.url = url;
  }
  send() {
    // Subclasses / per-test replacements drive the response.
  }
}

function makePebbleMock() {
  const listeners = {};
  const sent = [];
  return {
    listeners,
    sent,
    addEventListener(name, fn) {
      (listeners[name] || (listeners[name] = [])).push(fn);
    },
    sendAppMessage(dict) {
      sent.push(dict);
    },
    trigger(name, payload) {
      const fns = listeners[name] || [];
      fns.forEach((fn) => fn(payload));
    },
  };
}

function makeLocalStorage() {
  const data = Object.create(null);
  return {
    data,
    getItem(k) {
      return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
    },
    setItem(k, v) {
      data[k] = String(v);
    },
    removeItem(k) {
      delete data[k];
    },
    clear() {
      for (const k of Object.keys(data)) delete data[k];
    },
    key(i) {
      return Object.keys(data)[i] || null;
    },
    get length() {
      return Object.keys(data).length;
    },
  };
}

// Make a sandbox. `setTimeoutTracker` (optional) is an array that will
// receive {delay, callback} entries every time the script schedules a
// timer, so tests can assert scheduling without actually waiting.
function loadSandbox(opts = {}) {
  const localStorage = opts.localStorage || makeLocalStorage();
  const pebble = opts.pebble || makePebbleMock();
  const xmlHttpRequestCtor = opts.XMLHttpRequest || MockXHR;
  const timerTracker = opts.setTimeoutTracker || null;

  // setTimeout in the sandbox records into the tracker instead of firing
  // (and immediately clears any earlier "fake" timer handle so
  // scheduleDailyFetch's clearTimeout path works).
  function trackedSetTimeout(fn, delay /*, ...args */) {
    if (timerTracker) timerTracker.push({delay, fn});
    // Return a non-null handle so the script's `clearTimeout` is a no-op
    // that doesn't crash; the tracker is the source of truth.
    return 1;
  }
  function trackedClearTimeout(handle) {
    /* no-op: tests inspect the tracker directly */
  }

  const sandbox = {
    console,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    Date,
    JSON,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    Error,
    ArrayBuffer: globalThis.ArrayBuffer,
    XMLHttpRequest: xmlHttpRequestCtor,
    localStorage,
    navigator: opts.navigator || {
      geolocation: {
        getCurrentPosition(success) {
          success({coords: {latitude: 0, longitude: 0}});
        },
      },
    },
    Pebble: pebble,
    require(name) {
      if (name === '@rebble/clay') return opts.Clay || class { constructor() {} };
      if (name === './config.json') return {};
      throw new Error('Unexpected require: ' + name);
    },
    __dirname: path.dirname(INDEX_JS),
    __filename: INDEX_JS,
  };

  vm.createContext(sandbox);
  vm.runInContext(INDEX_SRC, sandbox, {filename: INDEX_JS});
  return sandbox;
}

function setClaySettings(sb, settings) {
  sb.localStorage.setItem('clay-settings', JSON.stringify(settings || {}));
}

// XHR factory that captures every constructed instance into `out`, in
// order. Tests then drive the response of each one.
function capturingXHR(out) {
  return class extends MockXHR {
    constructor() {
      super();
      out.push(this);
    }
  };
}

// Build a mock weather-XHR success response (no hourly UV data).
function weatherBody(temp, code) {
  return JSON.stringify({
    current_weather: {temperature: temp, weathercode: code},
    hourly: {uv_index: [], time: []},
  });
}

// Convenience: a UTC-aligned hourly UV list (one entry per hour).
function uvHourly(values) {
  const startMs = Date.now() - 3600 * 1000;
  const times = values.map((_, i) => new Date(startMs + i * 3600 * 1000).toISOString().slice(0, 16));
  return JSON.stringify({
    current_weather: {temperature: 70, weathercode: 0},
    hourly: {uv_index: values, time: times},
  });
}

// --- doWeatherFetch: weather code → cond mapping ---
//
// doWeatherFetch maps the Open-Meteo `weathercode` to one of 5
// condition strings: SUN / CLD / FOG / RAIN / SNOW / TSTM. Cover each
// range plus the explicit single-code branches.

test('doWeatherFetch: code 0 → SUN', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);

  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);

  // Weather XHR responds
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70, 0);
  xhrs[0].onload();

  // AQI XHR responds (UV window has no entries → uv stays -1)
  xhrs[1].status = 200;
  xhrs[1].responseText = JSON.stringify({current: {us_aqi: 50}});
  xhrs[1].onload();

  const sent = sb.Pebble.sent[0];
  assert.equal(sent.WEATHER_COND, 'SUN');
  assert.equal(sent.WEATHER_TEMP, 70);
});

test('doWeatherFetch: codes 1-3 → CLD', () => {
  for (const code of [1, 2, 3]) {
    const sb = loadSandbox();
    const xhrs = [];
    sb.XMLHttpRequest = capturingXHR(xhrs);
    sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
    xhrs[0].status = 200;
    xhrs[0].responseText = weatherBody(70, code);
    xhrs[0].onload();
    xhrs[1].status = 200;
    xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
    xhrs[1].onload();
    assert.equal(sb.Pebble.sent[0].WEATHER_COND, 'CLD', 'code ' + code);
  }
});

test('doWeatherFetch: codes 45, 48 → FOG', () => {
  for (const code of [45, 48]) {
    const sb = loadSandbox();
    const xhrs = [];
    sb.XMLHttpRequest = capturingXHR(xhrs);
    sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
    xhrs[0].status = 200;
    xhrs[0].responseText = weatherBody(70, code);
    xhrs[0].onload();
    xhrs[1].status = 200;
    xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
    xhrs[1].onload();
    assert.equal(sb.Pebble.sent[0].WEATHER_COND, 'FOG', 'code ' + code);
  }
});

test('doWeatherFetch: drizzle + rain + rain-showers codes → RAIN', () => {
  const codes = [51, 53, 55, 61, 63, 65, 80, 81, 82];
  for (const code of codes) {
    const sb = loadSandbox();
    const xhrs = [];
    sb.XMLHttpRequest = capturingXHR(xhrs);
    sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
    xhrs[0].status = 200;
    xhrs[0].responseText = weatherBody(70, code);
    xhrs[0].onload();
    xhrs[1].status = 200;
    xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
    xhrs[1].onload();
    assert.equal(sb.Pebble.sent[0].WEATHER_COND, 'RAIN', 'code ' + code);
  }
});

test('doWeatherFetch: snow fall + snow showers codes → SNOW', () => {
  const codes = [71, 73, 75, 77, 85, 86];
  for (const code of codes) {
    const sb = loadSandbox();
    const xhrs = [];
    sb.XMLHttpRequest = capturingXHR(xhrs);
    sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
    xhrs[0].status = 200;
    xhrs[0].responseText = weatherBody(70, code);
    xhrs[0].onload();
    xhrs[1].status = 200;
    xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
    xhrs[1].onload();
    assert.equal(sb.Pebble.sent[0].WEATHER_COND, 'SNOW', 'code ' + code);
  }
});

test('doWeatherFetch: codes >= 95 → TSTM', () => {
  for (const code of [95, 96, 99]) {
    const sb = loadSandbox();
    const xhrs = [];
    sb.XMLHttpRequest = capturingXHR(xhrs);
    sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
    xhrs[0].status = 200;
    xhrs[0].responseText = weatherBody(70, code);
    xhrs[0].onload();
    xhrs[1].status = 200;
    xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
    xhrs[1].onload();
    assert.equal(sb.Pebble.sent[0].WEATHER_COND, 'TSTM', 'code ' + code);
  }
});

test('doWeatherFetch: unhandled code falls back to CLD', () => {
  // Code 4 (no longer in the WMO table) and other gaps fall through to CLD.
  for (const code of [4, 10, 50, 60, 70, 90, 94]) {
    const sb = loadSandbox();
    const xhrs = [];
    sb.XMLHttpRequest = capturingXHR(xhrs);
    sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
    xhrs[0].status = 200;
    xhrs[0].responseText = weatherBody(70, code);
    xhrs[0].onload();
    xhrs[1].status = 200;
    xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
    xhrs[1].onload();
    assert.equal(sb.Pebble.sent[0].WEATHER_COND, 'CLD', 'code ' + code);
  }
});

test('doWeatherFetch: temperature is rounded', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70.6, 0);
  xhrs[0].onload();
  xhrs[1].status = 200;
  xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_TEMP, 71);
});

test('doWeatherFetch: URLs use the configured lat/lon and unit', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(40.7, -74.0, 'celsius', 0);
  assert.match(xhrs[0].url, /latitude=40\.7/);
  assert.match(xhrs[0].url, /longitude=-74/);
  assert.match(xhrs[0].url, /temperature_unit=celsius/);

  // Drive the weather XHR to success so the AQI XHR is constructed;
  // then check the AQI URL too.
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70, 0);
  xhrs[0].onload();
  assert.match(xhrs[1].url, /latitude=40\.7.*longitude=-74/);

  // Finish without sending: drop the AQI response silently.
  xhrs[1].status = 0;
  xhrs[1].onerror();
});

// --- doWeatherFetch: AQI handling ---

test('doWeatherFetch: AQI 200 with valid us_aqi → rounded value', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70, 0);
  xhrs[0].onload();
  xhrs[1].status = 200;
  xhrs[1].responseText = JSON.stringify({current: {us_aqi: 42.7}});
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_AQI, 43);
});

test('doWeatherFetch: AQI 200 with no current object → -1', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70, 0);
  xhrs[0].onload();
  xhrs[1].status = 200;
  xhrs[1].responseText = JSON.stringify({});
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_AQI, -1);
});

test('doWeatherFetch: AQI 200 with malformed JSON → -1, still sends', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70, 0);
  xhrs[0].onload();
  xhrs[1].status = 200;
  xhrs[1].responseText = '{not json';
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_AQI, -1);
});

test('doWeatherFetch: AQI non-200 (e.g. 500) → -1, still sends', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70, 0);
  xhrs[0].onload();
  xhrs[1].status = 500;
  xhrs[1].responseText = 'boom';
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_AQI, -1);
});

test('doWeatherFetch: AQI network error → -1, still sends', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70, 0);
  xhrs[0].onload();
  xhrs[1].status = 0;
  xhrs[1].onerror();
  assert.equal(sb.Pebble.sent[0].WEATHER_AQI, -1);
  assert.equal(sb.Pebble.sent[0].WEATHER_TEMP, 70);
});

test('doWeatherFetch: AQI timeout → -1, still sends', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = weatherBody(70, 0);
  xhrs[0].onload();
  xhrs[1].status = 0;
  xhrs[1].ontimeout();
  assert.equal(sb.Pebble.sent[0].WEATHER_AQI, -1);
});

// --- doWeatherFetch: UV windowing ---

test('doWeatherFetch: UV is the peak over the next 12h, ignoring out-of-window values', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  // The window runs from (now - 1h) to (now + 12h), i.e. 14 hourly
  // indices. Pad values to fill the window (peak 9), then push a 99
  // sentinel at hour 14 (now + 13h) which the windowing must drop.
  const inWindow = [0, 1, 2, 5, 8, 9, 8, 7, 6, 5, 4, 3, 0, 0];
  const farValues = inWindow.concat([99, 99, 99, 99, 99]);
  xhrs[0].status = 200;
  xhrs[0].responseText = uvHourly(farValues);
  xhrs[0].onload();
  xhrs[1].status = 200;
  xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_UV, 9);
});

test('doWeatherFetch: UV stays -1 if all hourly entries are outside the window', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  // Hourly times are all in the past (well outside the forward window).
  // Build a list with timestamps from a week ago so all entries are < now.
  const startMs = Date.now() - 7 * 24 * 3600 * 1000;
  const times = [];
  const values = [];
  for (let i = 0; i < 12; i++) {
    times.push(new Date(startMs + i * 3600 * 1000).toISOString().slice(0, 16));
    values.push(5);
  }
  xhrs[0].status = 200;
  xhrs[0].responseText = JSON.stringify({
    current_weather: {temperature: 70, weathercode: 0},
    hourly: {uv_index: values, time: times},
  });
  xhrs[0].onload();
  xhrs[1].status = 200;
  xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_UV, -1);
});

test('doWeatherFetch: non-numeric UV entries are ignored', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  const startMs = Date.now() - 3600 * 1000;
  const times = [0, 1, 2].map((i) => new Date(startMs + i * 3600 * 1000).toISOString().slice(0, 16));
  xhrs[0].status = 200;
  xhrs[0].responseText = JSON.stringify({
    current_weather: {temperature: 70, weathercode: 0},
    hourly: {uv_index: [null, 'bad', 4], time: times},
  });
  xhrs[0].onload();
  xhrs[1].status = 200;
  xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_UV, 4);
});

test('doWeatherFetch: missing hourly block → UV stays -1', () => {
  const sb = loadSandbox();
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = JSON.stringify({current_weather: {temperature: 70, weathercode: 0}});
  xhrs[0].onload();
  xhrs[1].status = 200;
  xhrs[1].responseText = JSON.stringify({current: {us_aqi: 10}});
  xhrs[1].onload();
  assert.equal(sb.Pebble.sent[0].WEATHER_UV, -1);
});

// --- doWeatherFetch: error paths ---

test('doWeatherFetch: HTTP non-200 on weather → calls retryWeather', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 500;
  xhrs[0].onload();
  assert.equal(sb.Pebble.sent.length, 0, 'no payload should be sent on failure');
  assert.equal(timers.length, 1, 'should schedule one retry');
  assert.equal(timers[0].delay, 15000);
});

test('doWeatherFetch: weather network error → calls retryWeather', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 0;
  xhrs[0].onerror();
  assert.equal(timers.length, 1);
});

test('doWeatherFetch: weather timeout → calls retryWeather', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 0;
  xhrs[0].ontimeout();
  assert.equal(timers.length, 1);
});

test('doWeatherFetch: weather JSON parse error → calls retryWeather', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);
  sb.doWeatherFetch(0, 0, 'fahrenheit', 0);
  xhrs[0].status = 200;
  xhrs[0].responseText = '{not valid';
  xhrs[0].onload();
  assert.equal(sb.Pebble.sent.length, 0);
  assert.equal(timers.length, 1);
});

// --- retryWeather ---

test('retryWeather: attempt >= max retries → does not schedule', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  sb.retryWeather(99, 'test');  // any attempt >= 2
  assert.equal(timers.length, 0);
});

test('retryWeather: attempt < max retries → schedules with 15s delay', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  sb.retryWeather(0, 'network error');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 15000);
  assert.equal(typeof timers[0].fn, 'function');
});

test('retryWeather: attempt=1 schedules, attempt=2 does not', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  sb.retryWeather(0, 'first');
  sb.retryWeather(1, 'second');
  // Both schedule — the second retry is allowed because 1 < 2.
  assert.equal(timers.length, 2);
  sb.retryWeather(2, 'third');
  assert.equal(timers.length, 2, 'third attempt is exhausted');
});

// --- scheduleDailyFetch / cancelDailyFetch ---

test('scheduleDailyFetch: schedules a timer at msUntilNextHHMM', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  sb.scheduleDailyFetch();
  assert.equal(timers.length, 1);
  assert.ok(timers[0].delay > 0);
  assert.ok(timers[0].delay < 25 * 60 * 60 * 1000);
});

test('scheduleDailyFetch: cancelling clears the timer', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  sb.scheduleDailyFetch();
  assert.equal(timers.length, 1);
  sb.cancelDailyFetch();
  // Re-scheduling after cancel should add a fresh entry (the previous
  // timer handle is forgotten). We can't directly inspect the timer
  // handle since the sandbox's clearTimeout is a no-op, but the
  // function must not throw and a follow-up schedule must add a new
  // entry.
  sb.scheduleDailyFetch();
  assert.equal(timers.length, 2);
});

test('cancelDailyFetch: safe to call with no timer scheduled', () => {
  const sb = loadSandbox();
  // Must not throw.
  sb.cancelDailyFetch();
});

// --- sendCachedPayload ---

test('sendCachedPayload: empty cache → does nothing', () => {
  const sb = loadSandbox();
  sb.sendCachedPayload();
  assert.equal(sb.Pebble.sent.length, 0);
});

test('sendCachedPayload: stale cache (>30 min) → does nothing', () => {
  const sb = loadSandbox();
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now() - 31 * 60 * 1000}));
  sb.sendCachedPayload();
  assert.equal(sb.Pebble.sent.length, 0);
});

test('sendCachedPayload: fresh cache → sends the cached payload', () => {
  const sb = loadSandbox();
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({
        payload: {'WEATHER_TEMP': 70, 'WEATHER_COND': 'SUN'},
        fetchedAt: Date.now(),
      }));
  sb.sendCachedPayload();
  assert.equal(sb.Pebble.sent.length, 1);
  assert.equal(sb.Pebble.sent[0].WEATHER_TEMP, 70);
  assert.equal(sb.Pebble.sent[0].WEATHER_COND, 'SUN');
});

// --- getWeather error path ---

test('getWeather: resolveCoords error → calls retryWeather, no sendAppMessage', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  sb.navigator.geolocation.getCurrentPosition = (_success, error) => {
    error({code: 1, message: 'denied'});
  };
  sb.getWeather(0, true);
  assert.equal(sb.Pebble.sent.length, 0);
  assert.equal(timers.length, 1, 'should schedule a retry');
});

test('getWeather: Manual + geocode error → calls retryWeather', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  setClaySettings(sb, {'WEATHER_MODE': '2', 'WEATHER_LOCATION': 'Atlantis'});

  const xhrs = [];
  sb.XMLHttpRequest = capturingXHR(xhrs);

  sb.getWeather(0, true);

  // Geocode XHR responds with network error → resolveCoords callback fires with err.
  xhrs[0].status = 0;
  xhrs[0].onerror();

  assert.equal(sb.Pebble.sent.length, 0);
  assert.equal(timers.length, 1, 'should schedule a retry');
});

// --- "ready" event handler ---

test('ready: fresh cache → resends cached payload, no fetch', () => {
  const sb = loadSandbox();
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));

  sb.Pebble.trigger('ready', {});

  assert.equal(sb.Pebble.sent.length, 1);
  assert.equal(sb.Pebble.sent[0].WEATHER_TEMP, 70);
});

test('ready: no cache + Auto → triggers an immediate fetch (force=true)', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '0'});

  let resolveCalled = false;
  sb.navigator.geolocation.getCurrentPosition = (success) => {
    resolveCalled = true;
    success({coords: {latitude: 1, longitude: 2}});
  };

  sb.Pebble.trigger('ready', {});

  assert.ok(resolveCalled, 'Auto mode with no cache must kick off a fetch');
});

test('ready: no cache + Daily past fetch time → triggers an immediate fetch', () => {
  const sb = loadSandbox();
  // 00:00 has already passed today (almost always true).
  const now = new Date();
  if (now.getHours() === 0 && now.getMinutes() === 0) {
    return;  // skip the rare midnight test
  }
  setClaySettings(sb, {'WEATHER_MODE': '1', 'WEATHER_TIME': '00:00'});

  let resolveCalled = false;
  sb.navigator.geolocation.getCurrentPosition = (success) => {
    resolveCalled = true;
    success({coords: {latitude: 1, longitude: 2}});
  };

  sb.Pebble.trigger('ready', {});

  assert.ok(resolveCalled, 'Daily past fetch time must kick off a fetch');
});

test('ready: no cache + Daily before fetch time → does NOT fetch', () => {
  const sb = loadSandbox();
  // 23:59 is in the future for almost every run.
  const now = new Date();
  if (now.getHours() === 23 && now.getMinutes() >= 59) {
    return;
  }
  setClaySettings(sb, {'WEATHER_MODE': '1', 'WEATHER_TIME': '23:59'});

  let resolveCalled = false;
  sb.navigator.geolocation.getCurrentPosition = () => {
    resolveCalled = true;
  };

  sb.Pebble.trigger('ready', {});

  assert.equal(resolveCalled, false, 'must wait for the daily timer');
});

test('ready: no cache + Manual before fetch time → does NOT fetch (no GPS either)', () => {
  const sb = loadSandbox();
  const now = new Date();
  if (now.getHours() === 23 && now.getMinutes() >= 59) {
    return;
  }
  setClaySettings(sb, {
    'WEATHER_MODE': '2',
    'WEATHER_TIME': '23:59',
    'WEATHER_LOCATION': 'Berlin',
  });

  let gpsCalled = false;
  sb.navigator.geolocation.getCurrentPosition = () => {
    gpsCalled = true;
  };

  sb.Pebble.trigger('ready', {});

  assert.equal(gpsCalled, false);
});

test('ready: Daily mode → schedules the daily fetch timer', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  setClaySettings(sb, {'WEATHER_MODE': '1', 'WEATHER_TIME': '07:00'});
  // Also need a fresh cache so the fetch path doesn't fire.
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));

  sb.Pebble.trigger('ready', {});

  assert.ok(timers.length >= 1, 'Daily mode must schedule a fetch timer');
});

test('ready: Manual mode → schedules the daily fetch timer', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  setClaySettings(sb, {
    'WEATHER_MODE': '2',
    'WEATHER_TIME': '07:00',
    'WEATHER_LOCATION': 'Berlin',
  });
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));

  sb.Pebble.trigger('ready', {});

  assert.ok(timers.length >= 1, 'Manual mode must schedule a fetch timer');
});

test('ready: Auto mode → does NOT schedule a daily timer', () => {
  const timers = [];
  const sb = loadSandbox({setTimeoutTracker: timers});
  setClaySettings(sb, {'WEATHER_MODE': '0'});
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));

  sb.Pebble.trigger('ready', {});

  assert.equal(timers.length, 0, 'Auto mode must not schedule a daily timer');
});

// --- "appmessage" event handler ---

test('appmessage: calls getWeather (Auto mode falls through to GPS)', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '0'});

  let resolveCalled = false;
  sb.navigator.geolocation.getCurrentPosition = (success) => {
    resolveCalled = true;
    success({coords: {latitude: 1, longitude: 2}});
  };

  sb.Pebble.trigger('appmessage', {payload: {}});

  assert.ok(resolveCalled);
});

test('appmessage: in Daily mode before fetch time, sends cached payload (no GPS)', () => {
  const sb = loadSandbox();
  const now = new Date();
  if (now.getHours() === 23 && now.getMinutes() >= 59) {
    return;
  }
  setClaySettings(sb, {'WEATHER_MODE': '1', 'WEATHER_TIME': '23:59'});
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));

  let gpsCalled = false;
  sb.navigator.geolocation.getCurrentPosition = () => {
    gpsCalled = true;
  };

  sb.Pebble.trigger('appmessage', {payload: {}});

  assert.equal(gpsCalled, false);
  assert.equal(sb.Pebble.sent.length, 1);
  assert.equal(sb.Pebble.sent[0].WEATHER_TEMP, 70);
});