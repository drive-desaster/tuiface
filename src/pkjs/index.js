var Clay = require('@rebble/clay');
var clayConfig = require('./config.json');
var clay = new Clay(clayConfig);

var WEATHER_CACHE_MAX_AGE_MS = 30 * 60 * 1000;

// A failed fetch is otherwise not retried until the next :00/:30 tick, which
// leaves the watch blank for up to 30 minutes after a launch-time blip.
var WEATHER_MAX_RETRIES = 2;
var WEATHER_RETRY_DELAY_MS = 15 * 1000;

// The UV complication shows the peak over the coming window, not a calendar
// day max (which is mostly about the past by evening) and not the instant
// value (which reads 0 whenever the sun is low).
var UV_WINDOW_HOURS = 12;

// --- Weather refresh modes (string form because Clay stores values as strings).
// MODE_AUTO    → phone GPS, fetch on every watch tick (today's behavior).
// MODE_DAILY   → phone GPS, fetch once per day at WEATHER_TIME.
// MODE_MANUAL  → fixed city resolved via Open-Meteo Geocoding, fetched once
//                per day at WEATHER_TIME (no GPS lookup ever).
var MODE_AUTO = '0';
var MODE_DAILY = '1';
var MODE_MANUAL = '2';

// localStorage keys for daily-mode bookkeeping.
var LS_DAILY_FETCH_DATE = 'weather-daily-fetch-date';   // YYYY-M-D of last fetch
var LS_MANUAL_COORDS = 'weather-manual-coords';         // {query, lat, lon, name}

// Timer handle for the scheduled daily fetch (Daily / Manual modes).
var dailyFetchTimer = null;

function retryWeather(attempt, reason) {
  if (attempt >= WEATHER_MAX_RETRIES) {
    console.log('Weather fetch failed (' + reason + '); retries exhausted');
    return;
  }
  console.log(
      'Weather fetch failed (' + reason + '); retrying in ' + (WEATHER_RETRY_DELAY_MS / 1000) +
      's');
  setTimeout(function() { getWeather(attempt + 1); }, WEATHER_RETRY_DELAY_MS);
}

function sendWeatherDict(dict, logLabel) {
  try {
    localStorage.setItem('weather-cache', JSON.stringify({payload: dict, fetchedAt: Date.now()}));
  } catch (e) {
    console.log('Error writing weather cache: ' + e);
  }
  // In Daily / Manual modes, mark today as fetched so appmessage ticks and
  // pkjs restarts don't trigger another fetch until tomorrow.
  var mode = getMode();
  if (mode === MODE_DAILY || mode === MODE_MANUAL) {
    markFetchedToday();
  }
  Pebble.sendAppMessage(
      dict, function(e) { console.log(logLabel + ' sent successfully!'); },
      function(e) { console.log('Error sending: ' + JSON.stringify(e)); });
}

function readFreshWeatherCache() {
  try {
    var cache = JSON.parse(localStorage.getItem('weather-cache'));
    if (cache && cache.payload && (Date.now() - cache.fetchedAt) < WEATHER_CACHE_MAX_AGE_MS) {
      return cache.payload;
    }
  } catch (e) {
    console.log('Error reading weather cache: ' + e);
  }
  return null;
}

// --- Settings helpers ---

function readClaySettings() {
  try {
    return JSON.parse(localStorage.getItem('clay-settings')) || {};
  } catch (e) {
    console.log('Error reading clay settings: ' + e);
    return {};
  }
}

function getMode() {
  return readClaySettings()['WEATHER_MODE'] || MODE_AUTO;
}

function getDailyTime() {
  return readClaySettings()['WEATHER_TIME'] || '07:00';
}

function getManualLocation() {
  return (readClaySettings()['WEATHER_LOCATION'] || '').trim();
}

// --- Daily-mode bookkeeping ---

function todayKey() {
  var d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function alreadyFetchedToday() {
  try {
    return localStorage.getItem(LS_DAILY_FETCH_DATE) === todayKey();
  } catch (e) {
    return false;
  }
}

function markFetchedToday() {
  try {
    localStorage.setItem(LS_DAILY_FETCH_DATE, todayKey());
  } catch (e) {
    console.log('Error writing daily fetch marker: ' + e);
  }
}

// Returns true if the current wall-clock time is at or past today's configured
// fetch time. Used to gate Daily / Manual fetches before HH:MM.
function isPastFetchTime() {
  var parts = getDailyTime().split(':');
  var hh = parseInt(parts[0], 10);
  var mm = parseInt(parts[1], 10);
  if (isNaN(hh) || hh < 0 || hh > 23 || isNaN(mm) || mm < 0 || mm > 59) {
    return false;
  }
  var now = new Date();
  var target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  return now.getTime() >= target.getTime();
}

// Returns ms until the next occurrence of HH:MM (today if still upcoming, else
// tomorrow). Invalid HH:MM defaults to 07:00.
function msUntilNextHHMM(timeStr) {
  var parts = (timeStr || '07:00').split(':');
  var hh = parseInt(parts[0], 10);
  var mm = parseInt(parts[1], 10);
  if (isNaN(hh) || hh < 0 || hh > 23 || isNaN(mm) || mm < 0 || mm > 59) {
    console.log('Invalid WEATHER_TIME "' + timeStr + '"; defaulting to 07:00');
    hh = 7;
    mm = 0;
  }
  var now = new Date();
  var next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime() - now.getTime();
}

function scheduleDailyFetch() {
  if (dailyFetchTimer) {
    clearTimeout(dailyFetchTimer);
    dailyFetchTimer = null;
  }
  var t = getDailyTime();
  var delay = msUntilNextHHMM(t);
  var mins = Math.round(delay / 60000);
  var next = new Date(Date.now() + delay);
  console.log('Scheduling next daily fetch in ' + mins + 'min (target ' + t +
              ', at ' + next.toISOString() + ')');
  dailyFetchTimer = setTimeout(function() {
    console.log('Daily fetch timer fired');
    // force=true bypasses the alreadyFetchedToday gate; the timer itself is
    // the trigger the user asked for.
    getWeather(0, true);
    scheduleDailyFetch();
  }, delay);
}

function cancelDailyFetch() {
  if (dailyFetchTimer) {
    clearTimeout(dailyFetchTimer);
    dailyFetchTimer = null;
    console.log('Cancelled scheduled daily fetch');
  }
}

// --- Manual location: Open-Meteo Geocoding (one-shot per city change) ---

function readManualCoordsCache(query) {
  try {
    var c = JSON.parse(localStorage.getItem(LS_MANUAL_COORDS));
    if (c && c.query === query && typeof c.lat === 'number' && typeof c.lon === 'number') {
      return c;
    }
  } catch (e) {}
  return null;
}

function writeManualCoordsCache(query, lat, lon, name) {
  try {
    localStorage.setItem(LS_MANUAL_COORDS, JSON.stringify({
      query: query, lat: lat, lon: lon, name: name || query, savedAt: Date.now()
    }));
  } catch (e) {
    console.log('Error writing manual coords cache: ' + e);
  }
}

function geocodeLocation(query, callback) {
  var url = 'https://geocoding-api.open-meteo.com/v1/search?name=' +
            encodeURIComponent(query) + '&count=1&language=en&format=json';
  var xhr = new XMLHttpRequest();
  xhr.onload = function() {
    if (xhr.status === 200) {
      try {
        var json = JSON.parse(xhr.responseText);
        if (json.results && json.results.length > 0) {
          var r = json.results[0];
          callback(null, r.latitude, r.longitude, r.name);
        } else {
          callback(new Error('no geocoding results for "' + query + '"'));
        }
      } catch (e) {
        callback(new Error('geocode parse error: ' + e));
      }
    } else {
      callback(new Error('geocode HTTP ' + xhr.status));
    }
  };
  xhr.onerror = function() { callback(new Error('geocode network error')); };
  xhr.ontimeout = function() { callback(new Error('geocode timeout')); };
  xhr.open('GET', url);
  xhr.timeout = 10000;
  xhr.send();
}

// --- Coordinate resolution ---

// Resolves lat/lon based on the current mode. callback(err, lat, lon).
function resolveCoords(callback) {
  var mode = getMode();

  if (mode === MODE_MANUAL) {
    var query = getManualLocation();
    if (!query) {
      callback(new Error('manual location is empty — set "Manual location" in settings'));
      return;
    }
    var cached = readManualCoordsCache(query);
    if (cached) {
      console.log('Manual coords cache hit for "' + query + '" → ' +
                  cached.lat + ',' + cached.lon + ' (' + cached.name + ')');
      callback(null, cached.lat, cached.lon);
      return;
    }
    console.log('Geocoding manual location: "' + query + '"');
    geocodeLocation(query, function(err, lat, lon, name) {
      if (err) {
        callback(err);
        return;
      }
      console.log('Geocoded "' + query + '" → ' + lat + ',' + lon + ' (' + name + ')');
      writeManualCoordsCache(query, lat, lon, name);
      callback(null, lat, lon);
    });
    return;
  }

  // Auto and Daily: phone GPS.
  navigator.geolocation.getCurrentPosition(
    function(position) {
      callback(null, position.coords.latitude, position.coords.longitude);
    },
    function(err) {
      callback(new Error('geolocation: ' + (err.message || ('code ' + err.code))));
    },
    {timeout: 15000, maximumAge: 60000}
  );
}

// --- Weather fetch (URL build, parse, AQI) ---

function doWeatherFetch(lat, lon, tempUnit, attempt) {
  var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon +
      '&current_weather=true&timezone=auto&temperature_unit=' + tempUnit +
      '&hourly=uv_index&forecast_hours=' + UV_WINDOW_HOURS;

  var xhr = new XMLHttpRequest();
  xhr.onload = function() {
    if (xhr.status === 200) {
      try {
        var json = JSON.parse(this.responseText);
        var temp = Math.round(json.current_weather.temperature);
        var code = json.current_weather.weathercode;
        // -1 is the watch-side "no data" sentinel (renders as "--").
        // forecast_hours already windows the hourly data to the next
        // UV_WINDOW_HOURS starting at the current hour; the timestamp guard
        // keeps us honest if the API ever returns a wider range.
        var uv = -1;
        if (json.hourly && json.hourly.uv_index && json.hourly.time) {
          var windowStart = Date.now() - 3600 * 1000;  // include the in-progress hour
          var windowEnd = Date.now() + UV_WINDOW_HOURS * 3600 * 1000;
          for (var i = 0; i < json.hourly.uv_index.length; i++) {
            var v = json.hourly.uv_index[i];
            var t = new Date(json.hourly.time[i]).getTime();
            if (typeof v === 'number' && t >= windowStart && t <= windowEnd && v > uv) {
              uv = v;
            }
          }
          if (uv >= 0) uv = Math.round(uv);
        }

        var cond = 'SUN';
        if (code === 0) {
          cond = 'SUN';
        } else if (code >= 1 && code <= 3) {
          cond = 'CLD';
        } else if (code === 45 || code === 48) {
          cond = 'FOG';
        } else if (
            (code >= 51 && code <= 55) || (code >= 61 && code <= 65) ||
            (code >= 80 && code <= 82)) {
          cond = 'RAIN';
        } else if ((code >= 71 && code <= 77) || (code >= 85 && code <= 86)) {
          cond = 'SNOW';
        } else if (code >= 95) {
          cond = 'TSTM';
        } else {
          cond = 'CLD';
        }

        // Fetch AQI from Air Quality API
        var aqiUrl = 'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=' + lat +
            '&longitude=' + lon + '&current=us_aqi';
        var aqiXhr = new XMLHttpRequest();
        aqiXhr.onload = function() {
          var aqi = -1;
          if (aqiXhr.status === 200) {
            try {
              var aqiJson = JSON.parse(this.responseText);
              if (aqiJson.current && aqiJson.current.us_aqi !== undefined) {
                aqi = Math.round(aqiJson.current.us_aqi);
              }
            } catch (e) {
              console.log('Error parsing AQI: ' + e);
            }
          }

          sendWeatherDict(
              {
                'WEATHER_TEMP': temp,
                'WEATHER_COND': cond,
                'WEATHER_AQI': aqi,
                'WEATHER_UV': uv
              },
              'Weather, AQI & UV');
        };
        aqiXhr.onerror = function() {
          sendWeatherDict(
              {
                'WEATHER_TEMP': temp,
                'WEATHER_COND': cond,
                'WEATHER_AQI': -1,
                'WEATHER_UV': uv
              },
              'Weather & UV (no AQI)');
        };
        aqiXhr.ontimeout = aqiXhr.onerror;
        aqiXhr.open('GET', aqiUrl);
        aqiXhr.timeout = 10000;
        aqiXhr.send();

      } catch (e) {
        retryWeather(attempt, 'parse error: ' + e);
      }
    } else {
      retryWeather(attempt, 'HTTP status ' + xhr.status);
    }
  };
  xhr.onerror = function() { retryWeather(attempt, 'network error'); };
  xhr.ontimeout = function() { retryWeather(attempt, 'timeout'); };
  xhr.open('GET', url);
  xhr.timeout = 10000;
  xhr.send();
}

// --- Public entry point ---

function getWeather(attempt, force) {
  attempt = attempt || 0;
  force = !!force;

  var mode = getMode();
  var settings = readClaySettings();
  var units = settings['SETTINGS_UNITS'] || '0';
  var tempUnit = (units === '1' || units === 1) ? 'celsius' : 'fahrenheit';

  // Daily / Manual: honor the "once a day at HH:MM" contract. If we've
  // already fetched today and the caller didn't force it, send the cached
  // payload instead of fetching again. Likewise, before today's fetch time
  // we just send the cached payload and wait for the scheduled tick.
  if (!force && mode !== MODE_AUTO) {
    if (alreadyFetchedToday()) {
      console.log('Mode ' + mode + ': already fetched today; sending cached payload');
      sendCachedPayload();
      return;
    }
    if (!isPastFetchTime()) {
      console.log('Mode ' + mode + ': before fetch time; sending cached payload');
      sendCachedPayload();
      return;
    }
    // Past fetch time, not yet fetched today → fall through and fetch now.
  }

  resolveCoords(function(err, lat, lon) {
    if (err) {
      retryWeather(attempt, err.message);
      return;
    }
    doWeatherFetch(lat, lon, tempUnit, attempt);
  });
}

function sendCachedPayload() {
  var cached = readFreshWeatherCache();
  if (!cached) {
    console.log('No cached weather payload to send');
    return;
  }
  Pebble.sendAppMessage(
      cached,
      function(e) { console.log('Cached weather sent successfully!'); },
      function(e) { console.log('Error sending cached: ' + JSON.stringify(e)); });
}

// --- Event handlers ---

Pebble.addEventListener('ready', function(e) {
  console.log('PebbleKit JS ready!');
  var mode = getMode();

  // Schedule the daily fetch in Daily / Manual modes. Recomputed on every
  // ready so pkjs restarts (phone reboot, BT reconnect) don't lose the
  // schedule.
  if (mode === MODE_DAILY || mode === MODE_MANUAL) {
    scheduleDailyFetch();
  }

  var cached = readFreshWeatherCache();
  if (cached) {
    // The watchface relaunches every time the user navigates back to it;
    // don't hit the network if the last fetch is still fresh. Resend the
    // cached payload so a watch with cleared storage still gets data.
    console.log('Weather cache fresh, resending cached payload');
    Pebble.sendAppMessage(
        cached, function(e) { console.log('Cached weather sent successfully!'); },
        function(e) { console.log('Error sending: ' + JSON.stringify(e)); });
    return;
  }

  // No fresh cache. In Auto mode, always fetch. In Daily / Manual, fetch
  // only if past the configured time; otherwise wait for the daily timer.
  if (mode === MODE_AUTO || isPastFetchTime()) {
    getWeather(0, true);  // force on first launch / cache-miss bootstrap
  } else {
    console.log('Mode ' + mode + ': no cache and before fetch time; waiting for scheduled fetch');
  }
});

Pebble.addEventListener('appmessage', function(e) {
  // The watch asks on launch when its persisted cache is stale, and on a
  // fixed :00/:30 cadence regardless of cache age. In Auto mode that's
  // exactly what we want. In Daily / Manual mode, getWeather() gates the
  // fetch — it will only fetch if today hasn't been fetched yet AND the
  // configured fetch time has arrived; otherwise it sends the cached
  // payload so the watch's persist layer stays warm.
  console.log('AppMessage received!');
  getWeather();
});

// Clay fires this when the user closes the configuration webview. Settings
// have already been written to localStorage by Clay at this point.
Pebble.addEventListener('webviewclosed', function(e) {
  if (!e || !e.response) return;
  console.log('Settings saved');
  var mode = getMode();

  if (mode === MODE_DAILY || mode === MODE_MANUAL) {
    scheduleDailyFetch();   // reschedule with the (possibly new) time
    getWeather(0, true);    // force a fetch with the new settings now
  } else {
    cancelDailyFetch();
    getWeather();           // immediate GPS fetch
  }
});
