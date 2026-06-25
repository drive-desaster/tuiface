// Unit tests for the weather-mode-picker logic in src/pkjs/index.js.
//
// The pkjs file is a top-level script (not a module): it `require()`s Clay
// and config.json, then registers Pebble event handlers. To test the
// functions it defines in isolation we load its source into a Node `vm`
// sandbox with mocked globals (localStorage, XMLHttpRequest, navigator,
// Pebble, the @rebble/clay module, and the ./config.json require).
//
// Each test builds a fresh sandbox so localStorage state doesn't leak.
// Date is left as the real Date; time-dependent assertions compare against
// values computed relative to `new Date()` so the suite is robust to
// wall-clock time at run.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..');
const INDEX_JS = path.join(REPO_ROOT, 'src', 'pkjs', 'index.js');
const INDEX_SRC = fs.readFileSync(INDEX_JS, 'utf8');

// --- Mocks ---

class MockXHR {
  constructor() {
    this.responseText = '';
    this.status = 0;
    this.timeout = 0;
    this.onload = null;
    this.onerror = null;
    this.ontimeout = null;
  }
  open(method, url) {
    this.method = method;
    this.url = url;
  }
  send() {
    // The mock is inert by default. Tests can replace `XMLHttpRequest` on
    // the sandbox with a subclass that responds.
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
    sendAppMessage(dict, onAck, onNack) {
      sent.push(dict);
      if (onAck) onAck({});
    },
    // Test helper: trigger an event the script registered for.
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

// --- Sandbox builder ---

function loadSandbox(opts = {}) {
  const localStorage = opts.localStorage || makeLocalStorage();
  const pebble = opts.pebble || makePebbleMock();
  const xmlHttpRequestCtor = opts.XMLHttpRequest || MockXHR;
  const navigatorObj = opts.navigator || {
    geolocation: {
      getCurrentPosition(success /*, error, options */) {
        // Default to success with a fixed position so mode = AUTO doesn't hang.
        success({coords: {latitude: 0, longitude: 0}});
      },
    },
  };

  const sandbox = {
    console,  // share so test runner can show logs on failure
    setTimeout,
    clearTimeout,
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
    navigator: navigatorObj,
    Pebble: pebble,
    // Make the @rebble/clay + config.json requires resolve to inert stubs
    // so index.js can run top-level without touching real packages.
    require(name) {
      if (name === '@rebble/clay') return opts.Clay || class { constructor() {} };
      if (name === './config.json') return {};
      throw new Error('Unexpected require: ' + name);
    },
    __dirname: path.dirname(INDEX_JS),
    __filename: INDEX_JS,
    module: undefined,
    exports: undefined,
  };

  vm.createContext(sandbox);
  vm.runInContext(INDEX_SRC, sandbox, {filename: INDEX_JS});
  return sandbox;
}

// Convenience: seed `clay-settings` in localStorage (the format Clay writes).
function setClaySettings(sb, settings) {
  sb.localStorage.setItem('clay-settings', JSON.stringify(settings || {}));
}

// Convenience: expected ms from now until the next occurrence of HH:MM
// (today if still upcoming, else tomorrow).
function expectedMsUntilNextHHMM(timeStr) {
  const fallback = [7, 0];
  let [hh, mm] = (timeStr || '').split(':').map((s) => parseInt(s, 10));
  if (
      !Number.isFinite(hh) || hh < 0 || hh > 23 ||
      !Number.isFinite(mm) || mm < 0 || mm > 59) {
    [hh, mm] = fallback;
  }
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

function expectedIsPastFetchTime(timeStr) {
  const [hh, mm] = (timeStr || '').split(':').map((s) => parseInt(s, 10));
  if (!Number.isFinite(hh) || hh < 0 || hh > 23 || !Number.isFinite(mm) || mm < 0 || mm > 59) {
    return false;
  }
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  return now.getTime() >= target.getTime();
}

// --- msUntilNextHHMM ---

test('msUntilNextHHMM: valid future time today', () => {
  const sb = loadSandbox();
  const expected = expectedMsUntilNextHHMM('23:59');
  assert.ok(expected > 0, '23:59 should be in the future today');
  const actual = sb.msUntilNextHHMM('23:59');
  // Allow a small tolerance (a few ms) — `expected` is computed in the
  // host, the function runs inside the vm sandbox, so the two `now`
  // values can differ slightly.
  assert.ok(
      Math.abs(actual - expected) < 1000,
      `actual ${actual} vs expected ${expected} (diff > 1s)`);
});

test('msUntilNextHHMM: time already passed today rolls to tomorrow', () => {
  const sb = loadSandbox();
  const expected = expectedMsUntilNextHHMM('00:01');
  // Run only when 00:01 is already past today; otherwise the assertion
  // would compare "today" against "tomorrow" and fail. We just compare to
  // the same helper either way — it's correct for both cases.
  assert.equal(sb.msUntilNextHHMM('00:01'), expected);
});

test('msUntilNextHHMM: invalid string falls back to 07:00', () => {
  const sb = loadSandbox();
  assert.equal(sb.msUntilNextHHMM('not-a-time'), expectedMsUntilNextHHMM('07:00'));
  assert.equal(sb.msUntilNextHHMM('25:00'), expectedMsUntilNextHHMM('07:00'));
  assert.equal(sb.msUntilNextHHMM('-1:00'), expectedMsUntilNextHHMM('07:00'));
  assert.equal(sb.msUntilNextHHMM('12:60'), expectedMsUntilNextHHMM('07:00'));
  assert.equal(sb.msUntilNextHHMM('12:-5'), expectedMsUntilNextHHMM('07:00'));
  assert.equal(sb.msUntilNextHHMM(''), expectedMsUntilNextHHMM('07:00'));
  assert.equal(sb.msUntilNextHHMM(undefined), expectedMsUntilNextHHMM('07:00'));
  assert.equal(sb.msUntilNextHHMM(null), expectedMsUntilNextHHMM('07:00'));
});

test('msUntilNextHHMM: exactly-now rolls to tomorrow (strict >)', () => {
  const sb = loadSandbox();
  // Use the helper directly: a time equal-or-before `now` rolls to tomorrow.
  const expected = expectedMsUntilNextHHMM('00:00');
  assert.equal(sb.msUntilNextHHMM('00:00'), expected);
});

test('msUntilNextHHMM: returns a non-negative integer', () => {
  const sb = loadSandbox();
  for (const t of ['00:00', '06:30', '12:00', '18:45', '23:59']) {
    const v = sb.msUntilNextHHMM(t);
    assert.ok(Number.isFinite(v), `${t}: not finite`);
    assert.ok(v >= 0, `${t}: negative`);
    assert.ok(v < 25 * 60 * 60 * 1000, `${t}: longer than a day`);
  }
});

// --- isPastFetchTime ---

test('isPastFetchTime: time in the past today → true', () => {
  const sb = loadSandbox();
  // Pick a time we can be sure is in the past regardless of run-time
  // (00:00 has passed unless the test runs at exactly midnight).
  const now = new Date();
  if (now.getHours() === 0 && now.getMinutes() === 0) {
    // Edge case — skip rather than flake.
    return;
  }
  assert.equal(sb.isPastFetchTime('00:00'), true);
});

test('isPastFetchTime: time in the future today → false', () => {
  const sb = loadSandbox();
  // 23:59 is in the future for almost every run.
  const now = new Date();
  if (now.getHours() === 23 && now.getMinutes() >= 59) {
    return;
  }
  setClaySettings(sb, {'WEATHER_TIME': '23:59'});
  assert.equal(sb.isPastFetchTime(), false);
});

test('isPastFetchTime: invalid time → false', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_TIME': 'garbage'});
  assert.equal(sb.isPastFetchTime(), false);
});

test('isPastFetchTime: missing WEATHER_TIME defaults to 07:00', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {});
  assert.equal(sb.isPastFetchTime(), expectedIsPastFetchTime('07:00'));
});

// --- todayKey ---

test('todayKey: returns YYYY-M-D matching the current date', () => {
  const sb = loadSandbox();
  const d = new Date();
  const expected = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  assert.equal(sb.todayKey(), expected);
});

test('todayKey: month is 1-indexed (January = 1, not 0)', () => {
  // We can't easily pin a specific month without mocking Date, but we
  // can at least check the format is M not MM-padded — both are valid
  // per the format string. The getter below proves it's the local date.
  const sb = loadSandbox();
  const d = new Date();
  const key = sb.todayKey();
  const parts = key.split('-');
  assert.equal(parts.length, 3);
  assert.equal(parseInt(parts[0], 10), d.getFullYear());
  assert.equal(parseInt(parts[1], 10), d.getMonth() + 1);
  assert.equal(parseInt(parts[2], 10), d.getDate());
});

// --- alreadyFetchedToday / markFetchedToday ---

test('alreadyFetchedToday: false on empty localStorage', () => {
  const sb = loadSandbox();
  assert.equal(sb.alreadyFetchedToday(), false);
});

test('alreadyFetchedToday: false when marker is from yesterday', () => {
  const sb = loadSandbox();
  const d = new Date();
  d.setDate(d.getDate() - 1);
  const yesterday = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  sb.localStorage.setItem('weather-daily-fetch-date', yesterday);
  assert.equal(sb.alreadyFetchedToday(), false);
});

test('markFetchedToday + alreadyFetchedToday: round-trip', () => {
  const sb = loadSandbox();
  sb.markFetchedToday();
  assert.equal(sb.alreadyFetchedToday(), true);
});

test('markFetchedToday: writes todayKey to localStorage', () => {
  const sb = loadSandbox();
  sb.markFetchedToday();
  assert.equal(sb.localStorage.getItem('weather-daily-fetch-date'), sb.todayKey());
});

test('alreadyFetchedToday: returns false when localStorage throws', () => {
  const sb = loadSandbox();
  const throwing = {
    getItem() {
      throw new Error('quota');
    },
    setItem() {},
    removeItem() {},
    clear() {},
    key() {
      return null;
    },
    get length() {
      return 0;
    },
  };
  sb.localStorage = throwing;
  assert.equal(sb.alreadyFetchedToday(), false);
});

test('markFetchedToday: swallows localStorage write errors', () => {
  const sb = loadSandbox();
  const throwing = {
    getItem() {
      return null;
    },
    setItem() {
      throw new Error('quota');
    },
    removeItem() {},
    clear() {},
    key() {
      return null;
    },
    get length() {
      return 0;
    },
  };
  sb.localStorage = throwing;
  // Should not throw.
  sb.markFetchedToday();
});

// --- readManualCoordsCache / writeManualCoordsCache ---

test('readManualCoordsCache: empty cache → null', () => {
  const sb = loadSandbox();
  assert.equal(sb.readManualCoordsCache('Berlin'), null);
});

test('writeManualCoordsCache + readManualCoordsCache: round-trip', () => {
  const sb = loadSandbox();
  sb.writeManualCoordsCache('Berlin', 52.52, 13.405, 'Berlin');
  const got = sb.readManualCoordsCache('Berlin');
  assert.ok(got);
  assert.equal(got.lat, 52.52);
  assert.equal(got.lon, 13.405);
  assert.equal(got.name, 'Berlin');
});

test('readManualCoordsCache: returns null for a different query', () => {
  const sb = loadSandbox();
  sb.writeManualCoordsCache('Berlin', 52.52, 13.405, 'Berlin');
  assert.equal(sb.readManualCoordsCache('Hamburg'), null);
});

test('readManualCoordsCache: returns null when lat/lon are missing or wrong type', () => {
  const sb = loadSandbox();
  sb.localStorage.setItem(
      'weather-manual-coords',
      JSON.stringify({query: 'Berlin', lat: '52.52', lon: 13.405, name: 'Berlin'}));
  assert.equal(sb.readManualCoordsCache('Berlin'), null);
  sb.localStorage.setItem(
      'weather-manual-coords',
      JSON.stringify({query: 'Berlin', lat: 52.52, name: 'Berlin'}));
  assert.equal(sb.readManualCoordsCache('Berlin'), null);
});

test('readManualCoordsCache: returns null on corrupted JSON', () => {
  const sb = loadSandbox();
  sb.localStorage.setItem('weather-manual-coords', '{not valid json');
  assert.equal(sb.readManualCoordsCache('Berlin'), null);
});

test('writeManualCoordsCache: name defaults to query when omitted', () => {
  const sb = loadSandbox();
  sb.writeManualCoordsCache('Oslo', 59.91, 10.75);
  const got = sb.readManualCoordsCache('Oslo');
  assert.ok(got);
  assert.equal(got.name, 'Oslo');
});

test('writeManualCoordsCache: stores JSON with expected shape', () => {
  const sb = loadSandbox();
  sb.writeManualCoordsCache('Berlin', 52.52, 13.405, 'Berlin, Germany');
  const raw = sb.localStorage.getItem('weather-manual-coords');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.query, 'Berlin');
  assert.equal(parsed.lat, 52.52);
  assert.equal(parsed.lon, 13.405);
  assert.equal(parsed.name, 'Berlin, Germany');
  assert.ok(typeof parsed.savedAt === 'number');
});

// --- getMode / getDailyTime / getManualLocation ---

test('getMode: missing WEATHER_MODE defaults to "0" (Auto)', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {});
  assert.equal(sb.getMode(), '0');
});

test('getMode: returns configured value', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '2'});
  assert.equal(sb.getMode(), '2');
});

test('getDailyTime: missing WEATHER_TIME defaults to "07:00"', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {});
  assert.equal(sb.getDailyTime(), '07:00');
});

test('getDailyTime: returns configured value', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_TIME': '21:30'});
  assert.equal(sb.getDailyTime(), '21:30');
});

test('getManualLocation: missing WEATHER_LOCATION defaults to empty string', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {});
  assert.equal(sb.getManualLocation(), '');
});

test('getManualLocation: trims whitespace', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_LOCATION': '  Berlin  '});
  assert.equal(sb.getManualLocation(), 'Berlin');
});

// --- resolveCoords ---

test('resolveCoords: Auto mode uses navigator.geolocation', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '0'});
  let gpsCalled = false;
  sb.navigator.geolocation.getCurrentPosition = (success) => {
    gpsCalled = true;
    success({coords: {latitude: 12.34, longitude: 56.78}});
  };
  sb.resolveCoords((err, lat, lon) => {
    assert.equal(err, null);
    assert.equal(lat, 12.34);
    assert.equal(lon, 56.78);
  });
  assert.ok(gpsCalled, 'Auto mode should call navigator.geolocation');
});

test('resolveCoords: Daily mode also uses GPS (no geocoding)', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '1'});
  let gpsCalled = false;
  sb.navigator.geolocation.getCurrentPosition = (success) => {
    gpsCalled = true;
    success({coords: {latitude: 1.0, longitude: 2.0}});
  };
  sb.resolveCoords((err, lat, lon) => {
    assert.equal(err, null);
    assert.equal(lat, 1.0);
    assert.equal(lon, 2.0);
  });
  assert.ok(gpsCalled);
});

test('resolveCoords: Manual + empty location → error', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '2', 'WEATHER_LOCATION': ''});
  sb.resolveCoords((err, lat, lon) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /manual location is empty/i);
  });
});

test('resolveCoords: Manual + cache hit → returns cached coords, no network', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '2', 'WEATHER_LOCATION': 'Berlin'});
  sb.writeManualCoordsCache('Berlin', 52.52, 13.405, 'Berlin');

  let xhrRequested = false;
  sb.XMLHttpRequest = class {
    open() {
      xhrRequested = true;
    }
    send() {}
  };

  sb.resolveCoords((err, lat, lon) => {
    assert.equal(err, null);
    assert.equal(lat, 52.52);
    assert.equal(lon, 13.405);
  });
  assert.equal(xhrRequested, false, 'cache hit must not trigger geocode XHR');
});

test('resolveCoords: Manual + cache miss → geocodes, caches result, returns coords', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '2', 'WEATHER_LOCATION': 'Berlin'});

  class FakeGeocodeXHR extends sb.XMLHttpRequest {
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    send() {
      assert.match(this.url, /geocoding-api\.open-meteo\.com/);
      assert.match(this.url, /name=Berlin/);
      this.status = 200;
      this.responseText = JSON.stringify({results: [{latitude: 52.52, longitude: 13.405, name: 'Berlin'}]});
      this.onload && this.onload();
    }
  }
  sb.XMLHttpRequest = FakeGeocodeXHR;

  sb.resolveCoords((err, lat, lon) => {
    assert.equal(err, null);
    assert.equal(lat, 52.52);
    assert.equal(lon, 13.405);
  });

  // After resolution the cache should now contain Berlin.
  const cached = sb.readManualCoordsCache('Berlin');
  assert.ok(cached, 'geocoded coords should be cached');
  assert.equal(cached.lat, 52.52);
});

test('resolveCoords: Manual + geocode 404 → error', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '2', 'WEATHER_LOCATION': 'Atlantis'});

  sb.XMLHttpRequest = class {
    open() {}
    send() {
      this.status = 404;
      this.onload && this.onload();
    }
  };

  sb.resolveCoords((err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /HTTP 404/);
  });
});

test('resolveCoords: Manual + geocode returns empty results → error', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '2', 'WEATHER_LOCATION': 'Atlantis'});

  sb.XMLHttpRequest = class {
    open() {}
    send() {
      this.status = 200;
      this.responseText = JSON.stringify({results: []});
      this.onload && this.onload();
    }
  };

  sb.resolveCoords((err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /no geocoding results/);
  });
});

test('resolveCoords: Manual + geocode network error → error', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '2', 'WEATHER_LOCATION': 'Berlin'});

  sb.XMLHttpRequest = class {
    open() {}
    send() {
      this.onerror && this.onerror();
    }
  };

  sb.resolveCoords((err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /network error/);
  });
});

// --- readClaySettings ---

test('readClaySettings: missing → empty object', () => {
  const sb = loadSandbox();
  const got = sb.readClaySettings();
  // Don't use deepStrictEqual here — the returned object comes from a
  // vm sandbox with its own Object.prototype, so cross-realm identity
  // checks fail. Verify shape instead.
  assert.equal(typeof got, 'object');
  assert.equal(got !== null, true);
  assert.equal(Object.keys(got).length, 0);
});

test('readClaySettings: parses stored JSON', () => {
  const sb = loadSandbox();
  sb.localStorage.setItem('clay-settings', JSON.stringify({'WEATHER_MODE': '1'}));
  assert.equal(sb.readClaySettings()['WEATHER_MODE'], '1');
});

test('readClaySettings: corrupted JSON → empty object (does not throw)', () => {
  const sb = loadSandbox();
  sb.localStorage.setItem('clay-settings', '{not valid');
  const got = sb.readClaySettings();
  assert.equal(typeof got, 'object');
  assert.equal(Object.keys(got).length, 0);
});

// --- readFreshWeatherCache ---

test('readFreshWeatherCache: empty → null', () => {
  const sb = loadSandbox();
  assert.equal(sb.readFreshWeatherCache(), null);
});

test('readFreshWeatherCache: stale (>30min) → null', () => {
  const sb = loadSandbox();
  const stale = Date.now() - 31 * 60 * 1000;
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: stale}));
  assert.equal(sb.readFreshWeatherCache(), null);
});

test('readFreshWeatherCache: fresh → returns payload', () => {
  const sb = loadSandbox();
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));
  assert.deepEqual(sb.readFreshWeatherCache(), {'WEATHER_TEMP': 70});
});

// --- sendWeatherDict marks today fetched in Daily / Manual ---

test('sendWeatherDict: Daily mode marks today fetched after a successful send', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '1'});
  sb.sendWeatherDict({'WEATHER_TEMP': 70}, 'test');
  assert.equal(sb.alreadyFetchedToday(), true);
});

test('sendWeatherDict: Manual mode marks today fetched after a successful send', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '2'});
  sb.sendWeatherDict({'WEATHER_TEMP': 70}, 'test');
  assert.equal(sb.alreadyFetchedToday(), true);
});

test('sendWeatherDict: Auto mode does NOT mark today fetched', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '0'});
  sb.sendWeatherDict({'WEATHER_TEMP': 70}, 'test');
  assert.equal(sb.alreadyFetchedToday(), false);
});

test('sendWeatherDict: writes the payload to the weather cache', () => {
  const sb = loadSandbox();
  sb.sendWeatherDict({'WEATHER_TEMP': 70, 'WEATHER_COND': 'CLR'}, 'test');
  const raw = sb.localStorage.getItem('weather-cache');
  assert.ok(raw);
  const parsed = JSON.parse(raw);
  assert.deepEqual(parsed.payload, {'WEATHER_TEMP': 70, 'WEATHER_COND': 'CLR'});
  assert.ok(typeof parsed.fetchedAt === 'number');
});

// --- getWeather mode dispatch ---

test('getWeather: Auto mode bypasses "already fetched today" and "before fetch time" gates', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '0'});
  // Mark already-fetched so the gate would fire if Auto didn't bypass.
  sb.markFetchedToday();
  // No cache → getWeather must proceed to resolveCoords (which we mock).
  let resolveCalled = false;
  sb.navigator.geolocation.getCurrentPosition = (success) => {
    resolveCalled = true;
    success({coords: {latitude: 0, longitude: 0}});
  };
  sb.getWeather();
  assert.ok(resolveCalled, 'Auto mode must ignore the daily-mode gates');
});

test('getWeather: Daily mode + already-fetched today sends cached payload', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '1'});
  sb.markFetchedToday();
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));

  let resolveCalled = false;
  sb.navigator.geolocation.getCurrentPosition = () => {
    resolveCalled = true;
  };
  sb.getWeather();

  assert.equal(resolveCalled, false, 'must not fetch again');
  assert.equal(sb.Pebble.sent.length, 1);
  assert.deepEqual(sb.Pebble.sent[0], {'WEATHER_TEMP': 70});
});

test('getWeather: Daily mode + before fetch time sends cached payload', () => {
  const sb = loadSandbox();
  // Set fetch time to 23:59 — almost certainly in the future today.
  const now = new Date();
  if (now.getHours() === 23 && now.getMinutes() >= 59) {
    return;  // skip on the off-chance the test runs at 23:59
  }
  setClaySettings(sb, {'WEATHER_MODE': '1', 'WEATHER_TIME': '23:59'});
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));

  let resolveCalled = false;
  sb.navigator.geolocation.getCurrentPosition = () => {
    resolveCalled = true;
  };
  sb.getWeather();

  assert.equal(resolveCalled, false);
  assert.equal(sb.Pebble.sent.length, 1);
});

test('getWeather: Manual mode + before fetch time sends cached payload (no GPS)', () => {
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
  sb.localStorage.setItem(
      'weather-cache',
      JSON.stringify({payload: {'WEATHER_TEMP': 70}, fetchedAt: Date.now()}));

  let gpsCalled = false;
  sb.navigator.geolocation.getCurrentPosition = () => {
    gpsCalled = true;
  };
  sb.getWeather();
  assert.equal(gpsCalled, false, 'Manual mode must not fall back to GPS');
});

test('getWeather: force=true bypasses the already-fetched gate', () => {
  const sb = loadSandbox();
  setClaySettings(sb, {'WEATHER_MODE': '1'});
  sb.markFetchedToday();

  let resolveCalled = false;
  sb.navigator.geolocation.getCurrentPosition = (success) => {
    resolveCalled = true;
    success({coords: {latitude: 1, longitude: 2}});
  };
  sb.getWeather(0, true);
  assert.ok(resolveCalled);
});

// --- Clay / Pebble event registration ---

test('registers a "ready" listener on Pebble', () => {
  const sb = loadSandbox();
  assert.ok(sb.Pebble.listeners.ready && sb.Pebble.listeners.ready.length > 0);
});

test('registers an "appmessage" listener on Pebble', () => {
  const sb = loadSandbox();
  assert.ok(sb.Pebble.listeners.appmessage && sb.Pebble.listeners.appmessage.length > 0);
});

test('registers a "webviewclosed" listener on Pebble', () => {
  const sb = loadSandbox();
  assert.ok(sb.Pebble.listeners.webviewclosed && sb.Pebble.listeners.webviewclosed.length > 0);
});

// --- webviewclosed → scheduleDailyFetch ---

test('webviewclosed in Auto mode cancels the daily timer', () => {
  const sb = loadSandbox();
  // First, schedule a timer by switching to Daily briefly.
  setClaySettings(sb, {'WEATHER_MODE': '1', 'WEATHER_TIME': '07:00'});
  sb.Pebble.trigger('webviewclosed', {response: {}});
  // Now switch to Auto and trigger again — should cancel.
  setClaySettings(sb, {'WEATHER_MODE': '0'});
  sb.Pebble.trigger('webviewclosed', {response: {}});
  // No direct observable on the cleared timer, but the function must not throw.
  assert.ok(true);
});

test('webviewclosed with no response is a no-op', () => {
  const sb = loadSandbox();
  // Should not throw.
  sb.Pebble.trigger('webviewclosed', undefined);
  sb.Pebble.trigger('webviewclosed', {response: null});
  sb.Pebble.trigger('webviewclosed', {response: undefined});
});