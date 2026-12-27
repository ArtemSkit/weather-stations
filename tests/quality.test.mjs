import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const [
  html,
  serviceWorker,
  manifestText,
  leafletCss,
  leafletJs,
  leafletMap,
  leafletLicense,
  layersImage,
  layersRetinaImage,
  markerImage
] = await Promise.all([
  readFile(new URL('index.html', root), 'utf8'),
  readFile(new URL('sw.js', root), 'utf8'),
  readFile(new URL('manifest.json', root), 'utf8'),
  readFile(new URL('leaflet.css', root)),
  readFile(new URL('leaflet.js', root), 'utf8'),
  readFile(new URL('leaflet.js.map', root), 'utf8'),
  readFile(new URL('LEAFLET-LICENSE.txt', root), 'utf8'),
  readFile(new URL('images/layers.png', root)),
  readFile(new URL('images/layers-2x.png', root)),
  readFile(new URL('images/marker-icon.png', root))
]);
const manifest = JSON.parse(manifestText);
const leafletSourceMap = JSON.parse(leafletMap);

/** Extract one named function while ignoring braces inside strings and comments. */
function extractFunction(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `function ${name} should exist`);
  // Find the brace after the parameter list, not a brace in a default such as
  // `options = {}`; every source function uses the `) {` house style.
  const bodyMarker = html.indexOf(') {', start);
  assert.notEqual(bodyMarker, -1, `function ${name} should have a body`);
  const bodyStart = bodyMarker + 2;
  const body = html.slice(bodyStart);
  const tokens = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|[{}]/g;
  let depth = 0;

  for (const token of body.matchAll(tokens)) {
    if (token[1]) continue;
    if (token[0] === '{') depth++;
    if (token[0] === '}' && --depth === 0) {
      return html.slice(start, bodyStart + token.index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

/** Load the service worker into a small event-driven harness for routing tests. */
function loadServiceWorker({ cachesImpl, fetchImpl = async () => ({ ok: true, clone() {} }) }) {
  const listeners = new Map();
  const self = {
    location: { href: 'https://example.test/weather/sw.js', origin: 'https://example.test' },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener(type, handler) { listeners.set(type, handler); }
  };
  class RequestStub {
    constructor(input, options = {}) {
      this.url = new URL(input, self.location.href).href;
      this.cache = options.cache;
    }
  }
  vm.runInNewContext(serviceWorker, {
    self,
    caches: cachesImpl,
    fetch: fetchImpl,
    Request: RequestStub,
    Response,
    URL,
    Set,
    console: { info() {}, warn() {} }
  });
  return listeners;
}

test('inline scripts compile and document IDs remain unique', () => {
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(match => match[1]);
  assert.equal(scripts.length, 3);
  scripts.forEach(script => new Function(script));

  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'duplicate HTML IDs break label and event targeting');
  const idSet = new Set(ids);
  for (const [, references] of html.matchAll(/\saria-(?:labelledby|describedby)="([^"]+)"/g)) {
    // (A reference built in script, "fc-wk-tab-' + i + '", is checked by its own tests.)
    if (references.includes("'")) continue;
    for (const id of references.split(/\s+/)) {
      assert.ok(idSet.has(id), `missing ARIA target #${id}`);
    }
  }
  // Every element the scripts look up must exist, or a handler silently never binds.
  for (const [, id] of html.matchAll(/getElementById\('([^']+)'\)/g)) {
    assert.ok(idSet.has(id), `script looks up missing element #${id}`);
  }
});

test('a failed newer search keeps the area that is loading or shown', async () => {
  const log = [];
  let resolveFetch, rejectFetch;
  const h = new Function('fetchStations', 'log', `
    let searchGeneration = 0, areaGeneration = 0, stationOpenGeneration = 0;
    let settledSearch = 0, areaLoading = null;
    let refreshTimer = null, activeStationId = null, activeMarkerEl = null;
    let stationMarkers = [], appZoom = null;
    function userZoom() { return 0; }
    const popupPanel = { style: {} };
    const overlayText = {};
    const map = { getContainer: () => ({ classList: { add() {}, remove() {} } }), getZoom: () => 4 };
    function clearAlerts() {}
    function clearStations() { stationMarkers = []; }
    function moveMapTo() {}
    function plotStations() { stationMarkers = [1, 2]; log.push('plotted'); }
    function setStatus(state, text) { log.push('status:' + state + ':' + text); }
    function showOverlay(m) { log.push('overlay:' + m); }
    function hideOverlay() { log.push('overlay hidden'); }
    function showToast(m) { log.push('toast:' + m); }
    function loadAlertsForArea() { log.push('alerts'); }
    function setForecastPoint() { log.push('forecast point'); }
    function clearForecastPoint() { log.push('forecast cleared'); }
    let stationsByDistance = [];
    function loadNowWeather() {}
    function clearNowWeather() {}
    function clearAlertFocus() {}
    function liveSearchLanded() {}
    ${extractFunction('stationCountLabel')}
    ${extractFunction('mayUpdateSearchUi')}
    ${extractFunction('reportSearchError')}
    async ${extractFunction('loadStationsAt')}
    return { loadStationsAt, reportSearchError, newSearch: () => ++searchGeneration };
  `)(() => new Promise((resolve, reject) => { resolveFetch = resolve; rejectFetch = reject; }), log);

  // Search A reaches the map; while its stations load, search B starts geocoding.
  const loadA = h.loadStationsAt(1, 2, h.newSearch());
  h.newSearch();
  resolveFetch({ features: [] });
  assert.equal(await loadA, true, 'A still owns the map — no newer area exists');
  assert.ok(log.includes('plotted') && log.includes('alerts'));
  assert.ok(!log.includes('overlay hidden'), 'B (still geocoding) keeps its loading overlay');

  // B then fails before reaching the map: the status describes what is shown.
  h.reportSearchError('ZIP code "00000" not found');
  assert.deepEqual(log.slice(-3), ['toast:ZIP code "00000" not found', 'overlay hidden', 'status:ok:2 STATIONS']);

  // Reverse order: C reaches the map, D starts and FAILS while C still loads.
  // The map is still loading C, so it stays "loading" (no false ERROR)…
  log.length = 0;
  const loadC = h.loadStationsAt(3, 4, h.newSearch());
  h.newSearch();
  h.reportSearchError('Location access denied.');
  assert.deepEqual(log.slice(-3), ['toast:Location access denied.', 'overlay:Fetching weather stations…', 'status:loading:FETCHING STATIONS…']);
  // …and when C's stations land, the status shows them.
  resolveFetch({ features: [] });
  assert.equal(await loadC, true);
  assert.deepEqual(log.slice(-3), ['status:ok:2 STATIONS', 'overlay hidden', 'alerts']);

  // If such a still-shown area FAILS instead, its reason is reported (not silent).
  log.length = 0;
  const loadE = h.loadStationsAt(5, 6, h.newSearch());
  h.newSearch();
  h.reportSearchError('ZIP code "11111" not found');
  rejectFetch(new Error('No NOAA stations here — coverage is US only'));
  await assert.rejects(loadE);
  assert.deepEqual(log.slice(-3), ['toast:No NOAA stations here — coverage is US only', 'overlay hidden', 'status:error:ERROR']);
});

test('the ?station deep link follows the same area rule as searches', () => {
  const deepLink = html.slice(html.indexOf('if (stationParam) {'), html.indexOf('/* ── Other params ── */'));
  assert.match(deepLink, /const area = \+\+areaGeneration;/);
  assert.match(deepLink, /if \(area !== areaGeneration\) return;/);
  assert.match(deepLink, /if \(mayUpdateSearchUi\(gen\)\) \{/);
  // Its own failure is reported even after a newer search failed (no stuck overlay).
  assert.match(deepLink, /if \(gen !== searchGeneration && !\(area === areaGeneration && mayUpdateSearchUi\(gen\)\)\) return;/);
  assert.match(deepLink, /areaLoading = \{ status: 'LOADING STATION…'/);
  // Its zoom is the app's choice: the next search may zoom out from it.
  assert.match(deepLink, /moveMapTo\(lat, lng, 10\);\s*appZoom = 10;/);
  // Closing the panel only returns focus for keyboard use (no surprise map pan).
  assert.match(html, /e\.currentTarget\.matches\(':focus-visible'\)/);
});

test('hidden tabs pause alert polling and hard-reloaded tabs still get updates', () => {
  assert.match(extractFunction('refreshAlerts'), /if \(document\.hidden\) \{ alertsRefreshMissed = true; return; \}/);
  assert.match(html, /if \(reg\.waiting && hasActiveWorker\(\)\) announceUpdate\(\);/);
  // One live region for progress (the status bar), and no manifest fetch on file://.
  assert.match(html, /<div id="map-overlay">/);
  assert.match(html, /if \(location\.protocol !== 'file:'\) \{\s*const manifestLink/);
  assert.doesNotMatch(html, /<link rel="manifest"/);
});

test('links opened in a hidden tab still load (no flyTo on a 0×0 map)', () => {
  const calls = [];
  const fakeMap = size => ({
    getSize: () => size, getZoom: () => 6,
    setView: () => calls.push('setView'),
    flyTo: () => calls.push('flyTo')
  });
  const makeMove = (size, reduced = false) => vm.runInNewContext(`(${extractFunction('moveMapTo')})`, {
    map: fakeMap(size), prefersReducedMotion: { matches: reduced }
  });
  makeMove({ x: 0, y: 0 })(1, 2, 10);       // laid out while hidden: flyTo would throw NaN
  makeMove({ x: 800, y: 600 })(1, 2, 10);   // normal: animate
  makeMove({ x: 800, y: 600 }, true)(1, 2, 10);
  makeMove({ x: 800, y: 600 })(1, 2, 6);    // same zoom: just move, no flight dipping out
  assert.deepEqual(calls, ['setView', 'flyTo', 'setView', 'setView']);
  // …and the map re-measures itself once it is actually shown.
  assert.match(html, /new ResizeObserver\(\(\) => map\.invalidateSize\(\)\)/);
});

test('the search pin never blocks clicks on a station next to it', () => {
  // Only the 📍 takes clicks; its 90×52 marker box (label included) lets them
  // through to station badges underneath, and pin mode lets the 📍 through too.
  assert.match(extractFunction('buildPinIcon'), /className: 'dropped-pin-marker', iconSize: \[90, 52\]/);
  assert.match(html, /\.leaflet-marker-icon\.dropped-pin-marker\.leaflet-interactive \{ pointer-events: none; \}\s*\.dropped-pin-icon \{ pointer-events: auto; \}/);
  assert.match(html, /#map\.tap-mode \.dropped-pin-icon \{ pointer-events: none; \}/);
  // Station badges are drawn above the pin: one under the 📍 is still clickable.
  assert.match(extractFunction('showSearchPin'), /draggable: true,[\s\S]*?zIndexOffset: -1000,/);
  assert.match(html, /\.dropped-pin-coords \{[^}]*pointer-events: none;/);
});

test('search pin works by drop, click, tap, and keyboard', () => {
  // The pin is placed on a real `drop` (Escape-cancelled drags never fire it).
  const pinSection = html.slice(html.indexOf("dragPinBtn.addEventListener('dragstart'"),
                                html.indexOf('function triggerPinSearch('));
  assert.match(pinSection, /document\.addEventListener\('drop', e => \{[\s\S]*?placeDragPin\(/);
  assert.doesNotMatch(pinSection.slice(pinSection.indexOf("addEventListener('dragend'")).split('});')[0],
    /placeDragPin/, 'dragend must not place the pin');
  assert.match(pinSection, /setData\('text\/plain', ''\)/, 'Firefox needs drag data to start a drag');

  // Leaflet fires 'add' inside addTo(), so the key handler must bind directly.
  const pin = extractFunction('showSearchPin');
  assert.doesNotMatch(pin, /\.on\('add'/);
  assert.match(pin, /getElement\(\)\.addEventListener\('keydown'/);
  // Placing a pin searches there; showing one (for a found address) doesn't.
  assert.match(extractFunction('placeDragPin'), /showSearchPin\(lat, lng\);\s*triggerPinSearch\(lat, lng\);/);
  assert.doesNotMatch(pin.slice(0, pin.indexOf("on('dragend'")), /triggerPinSearch/);

  // Click/tap-to-place is wired for both pin buttons and passes through alert areas.
  assert.match(pinSection, /dragPinBtn\.addEventListener\('click'/);
  assert.match(pinSection, /tapPinBtn\.addEventListener\('click'/);
  assert.match(html, /#map\.tap-mode \.wx-alert-area,\s*#map\.tap-mode \.live-area-label,\s*#map\.tap-mode \.leaflet-marker-icon \{ pointer-events: none; \}/);
  // Keyboard users finish with Enter on the focused map; other searches end the mode.
  assert.match(pinSection, /mapEl\.addEventListener\('keydown'[\s\S]*?e\.key !== 'Enter'/);
  assert.match(extractFunction('doSearch'), /setTapMode\(false\);/);
  assert.match(extractFunction('placeDragPin'), /setTapMode\(false\);/);
  assert.doesNotMatch(html, /window\._wxmap|window\.placeDragPin/);
});

test('request timeout remains active while a JSON response body is read', async () => {
  const fetchImpl = async (_url, { signal }) => ({
    ok: true,
    status: 200,
    json: () => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('body aborted');
        error.name = 'AbortError';
        reject(error);
      });
    })
  });
  const fetchJsonWithTimeout = new Function('fetch', `
    async ${extractFunction('fetchJsonWithTimeout')}
    return fetchJsonWithTimeout;
  `)(fetchImpl);

  await assert.rejects(
    fetchJsonWithTimeout('https://example.test/slow.json', {}, 5),
    /Request timed out/
  );
});

test('API-provided NWS links cannot redirect browser fetches to another origin', () => {
  const isTrustedNwsApiUrl = new Function(`
    ${extractFunction('isTrustedNwsApiUrl')}
    return isTrustedNwsApiUrl;
  `)();

  assert.equal(isTrustedNwsApiUrl(
    'https://api.weather.gov/zones/forecast/TXZ205', '/zones/'), true);
  assert.equal(isTrustedNwsApiUrl(
    'https://api.weather.gov/gridpoints/EWX/155,90/forecast/hourly', '/gridpoints/'), true);
  assert.equal(isTrustedNwsApiUrl('http://api.weather.gov/zones/forecast/TXZ205', '/zones/'), false);
  assert.equal(isTrustedNwsApiUrl('https://api.weather.gov.evil.test/zones/x', '/zones/'), false);
  assert.equal(isTrustedNwsApiUrl('https://user@api.weather.gov/zones/x', '/zones/'), false);
  assert.equal(isTrustedNwsApiUrl('http://127.0.0.1/zones/x', '/zones/'), false);
  assert.equal(isTrustedNwsApiUrl('not a URL', '/zones/'), false);
  assert.match(extractFunction('fetchForecastPoP'),
    /isTrustedNwsApiUrl\(hourlyUrl, '\/gridpoints\/'\)/);
  assert.match(extractFunction('fetchZoneGeometry'),
    /isTrustedNwsApiUrl\(url, '\/zones\/'\)/);
  assert.match(extractFunction('fetchStations'),
    /isTrustedNwsApiUrl\(stationsUrl, '\/gridpoints\/'\)/);
});

test('station lookup uses the documented gridpoint flow and shares its /points answer', async () => {
  const requested = [];
  const alertStateCache = new Map();
  let nearby = [{ id: 'near' }], pages = [], pointExtra = {};
  const fetchStations = new Function('fetchJsonWithTimeout', 'alertStateCache', 'isTrustedNwsApiUrl', `
    const ALERT_STATE_CACHE_LIMIT = 100;
    function setBoundedCache(cache, key, value) { cache.set(key, value); }
    ${extractFunction('pointStateCode')}
    async ${extractFunction('fetchStations')}
    return fetchStations;
  `)(async url => {
    requested.push(url);
    return url.includes('/points/')
      ? { response: { ok: true, status: 200 }, data: { properties: {
          observationStations: 'https://api.weather.gov/gridpoints/LWX/95,71/stations',
          relativeLocation: { properties: { state: 'VA' } }, ...pointExtra } } }
      : { response: { ok: true, status: 200 }, data: url.includes('/gridpoints/') ? { features: nearby } : pages.shift() };
  }, alertStateCache, (url, path) => url.startsWith('https://api.weather.gov' + path));

  assert.deepEqual((await fetchStations(38.8867, -77.0947)).features, [{ id: 'near' }]);
  assert.deepEqual(requested, [
    'https://api.weather.gov/points/38.8867,-77.0947',
    'https://api.weather.gov/gridpoints/LWX/95,71/stations'
  ]);
  assert.equal(alertStateCache.get('38.8867,-77.0947'), 'VA', 'alerts must not re-request /points');

  // An office whose own list is empty (Anchorage's): the whole state's, page by page —
  // never following a link off NOAA's API. Only its airport stations (four-letter names),
  // as in an office's own list: private ones and webcams mostly never report.
  const next = 'https://api.weather.gov/stations?state%5B0%5D=VA&limit=500&cursor=x';
  const named = (...ids) => ids.map(stationIdentifier => ({ properties: { stationIdentifier } }));
  nearby = [];
  pages = [{ features: named('KDCA', 'VEIAPANC', '0025W'), pagination: { next } },
           { features: named('KIAD', 'AP123'), pagination: { next: 'https://evil.example/stations' } }];
  requested.length = 0;
  assert.deepEqual((await fetchStations(38.8867, -77.0947)).features.map(f => f.properties.stationIdentifier), ['KDCA', 'KIAD']);
  assert.deepEqual(requested.slice(2), ['https://api.weather.gov/stations?state=VA&limit=500', next]);
  // A spot on the water is in a sea zone (PK: Alaska's waters), which has no station
  // list: the nearest town's state has. Its alerts are still the sea's.
  pointExtra = { forecastZone: 'https://api.weather.gov/zones/forecast/PKZ740', relativeLocation: { properties: { state: 'AK' } } };
  pages = [{ features: named('PANC') }];
  requested.length = 0;
  assert.equal((await fetchStations(61.15, -150.3)).features.length, 1);
  assert.equal(requested[2], 'https://api.weather.gov/stations?state=AK&limit=500');
  assert.equal(alertStateCache.get('61.1500,-150.3000'), 'PK');
  // On land its own county decides, even when the nearest town is across the state line.
  pointExtra = { county: 'https://api.weather.gov/zones/county/MOC095', relativeLocation: { properties: { state: 'KS' } } };
  pages = [];
  requested.length = 0;
  await fetchStations(39.1, -94.6);
  assert.equal(requested[2], 'https://api.weather.gov/stations?state=MO&limit=500');
  // No list linked at all (American Samoa): the territory's own, straight away.
  pointExtra = { observationStations: null, county: 'https://api.weather.gov/zones/county/ASC010' };
  pages = [{ features: named('NSTU', '001AS') }];
  requested.length = 0;
  assert.deepEqual((await fetchStations(-14.2756, -170.702)).features.map(f => f.properties.stationIdentifier), ['NSTU']);
  assert.deepEqual(requested.slice(1), ['https://api.weather.gov/stations?state=AS&limit=500']);
  // …but a link off NOAA's API is refused, and so is a point with neither a list nor a state.
  requested.length = 0;
  pointExtra = { observationStations: 'https://evil.example/stations' };
  await assert.rejects(fetchStations(40, -105), /no station list/);
  pointExtra = { observationStations: null, relativeLocation: null };
  await assert.rejects(fetchStations(40, -105), /no station list/);
  assert.ok(requested.every(url => url.includes('/points/')), 'nothing else was asked for');
  // Still nothing: the search says so instead of leaving a bare map.
  assert.match(extractFunction('loadStationsAt'), /if \(!stationMarkers\.length\) showToast\(/);
});

test('a value the feed left out is read from the station\'s own report', () => {
  const fill = vm.runInNewContext(`(${extractFunction('fillFromRawReport')})`, { String });
  const read = (rawMessage, props = {}) => {
    const p = { temperature: { value: null }, barometricPressure: { value: null }, rawMessage, ...props };
    fill(p);
    return [p.temperature.value, p.barometricPressure.value && +(p.barometricPressure.value / 3386.389).toFixed(2)];
  };
  // Denver, December 27, 2026: to the tenth from the remarks, the altimeter from the report.
  assert.deepEqual(read('KDEN 270253Z 16012KT 10SM CLR M06/M15 A3033 RMK AO2 SLP302 T10561150 50004'), [-5.6, 30.33]);
  assert.deepEqual(read('KAPA 270253Z 16012KT 1/2SM FG 06/M15 A2992 RMK AO2 T00561150'), [5.6, 29.92]);
  // Whole degrees without them ("1/2SM" and a runway's "R06L/2000FT" are no temperature).
  assert.deepEqual(read('KBJC 270253Z 16012KT 1/2SM R06L/2000FT FG M02/ A3001'), [-2, 30.01]);
  assert.deepEqual(read('KBJC 270253Z 16012KT 10SM CLR 21/08'), [21, null]);
  assert.deepEqual(read(''), [null, null]);
  assert.deepEqual(read(undefined), [null, null]);
  // What the feed did send stays.
  assert.deepEqual(read('KDEN 270253Z M06/M15 A3033', { temperature: { value: 0 }, barometricPressure: { value: 3386.389 * 30 } }), [0, 30]);
  assert.doesNotThrow(() => fill(undefined));
  assert.match(extractFunction('fetchObservations'), /fillFromRawReport\(data\?\.properties\);\s*return data;/);
});

test('manifest paths are portable and app versions stay synchronized', () => {
  assert.equal(manifest.id, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.start_url, './index.html');
  assert.equal(manifest.shortcuts[0].url, './index.html');

  const workerVersion = serviceWorker.match(/const APP_VERSION = '([^']+)'/)?.[1];
  const pageVersion = html.match(/const APP_VERSION_FALLBACK = '([^']+)'/)?.[1];
  assert.equal(pageVersion, workerVersion);
});

test('service worker owns only WX.MAP caches and precaches required runtime assets', () => {
  assert.match(serviceWorker, /OWNED_CACHE_PATTERN\.test\(k\) && k !== CACHE_NAME/);
  assert.match(serviceWorker, /cache\.addAll\(SHELL_REQUESTS\)/);
  assert.doesNotMatch(serviceWorker, /cache\.addAll\(SHELL_URLS\)\.catch/);
  assert.match(serviceWorker, /SHELL_ASSET_URLS\.has\(requestUrl\.href\)/);
  assert.match(serviceWorker, /const cache = await caches\.open\(CACHE_NAME\);\s*const cached = await cache\.match\(req\)/);
  assert.doesNotMatch(serviceWorker, /await caches\.match\(req\)/);
  assert.match(serviceWorker, /'\.\/leaflet\.css'/);
  assert.match(serviceWorker, /'\.\/leaflet\.js'/);
  assert.match(serviceWorker, /'\.\/LEAFLET-LICENSE\.txt'/);
  assert.match(serviceWorker, /cache\.match\('\.\/index\.html'\)/);
  assert.match(serviceWorker, /await cache\.put\(req/);
  assert.doesNotMatch(serviceWorker, /networkFirst/);
});

test('service worker installs atomically, isolates cache cleanup, and allowlists routing', async () => {
  const installListeners = loadServiceWorker({
    cachesImpl: { open: async () => ({ addAll: async () => { throw new Error('missing shell file'); } }) }
  });
  let installWork;
  installListeners.get('install')({ waitUntil(promise) { installWork = promise; } });
  await assert.rejects(installWork, /missing shell file/);

  let installedRequests = [];
  const freshInstallListeners = loadServiceWorker({
    cachesImpl: {
      open: async () => ({
        addAll: async requests => { installedRequests = requests; }
      })
    }
  });
  freshInstallListeners.get('install')({ waitUntil(promise) { installWork = promise; } });
  await installWork;
  assert.ok(installedRequests.length > 0);
  assert.ok(
    installedRequests.every(request => request.cache === 'reload'),
    'every release asset must bypass stale entries in the browser HTTP cache'
  );

  const deleted = [];
  const matchedRequests = [];
  const cache = {
    addAll: async () => {},
    match: async request => { matchedRequests.push(request); return { ok: true }; },
    put: async () => {}
  };
  const listeners = loadServiceWorker({
    cachesImpl: {
      open: async () => cache,
      keys: async () => [
        'wxmap-v3',
        'wxmap-v1.0.6',
        'wxmap-weather-stations-v1.24.1',
        'wxmap-weather-stations-v1.24.0',
        'wxmap-weather-stations-v1.23.5',
        'wxmap-weather-stations-v1.23.4',
        'wxmap-weather-stations-v1.23.3',
        'wxmap-weather-stations-v1.23.2',
        'wxmap-weather-stations-v1.23.1',
        'wxmap-weather-stations-v1.23.0',
        'wxmap-weather-stations-v1.22.3',
        'wxmap-weather-stations-v1.22.2',
        'wxmap-weather-stations-v1.22.1',
        'wxmap-weather-stations-v1.22.0',
        'wxmap-weather-stations-v1.21.2',
        'wxmap-weather-stations-v1.21.1',
        'wxmap-weather-stations-v1.21.0',
        'wxmap-weather-stations-v1.20.1',
        'wxmap-weather-stations-v1.20.0',
        'wxmap-weather-stations-v1.19.0',
        'wxmap-weather-stations-v1.18.2',
        'wxmap-weather-stations-v1.18.1',
        'wxmap-weather-stations-v1.18.0',
        'wxmap-weather-stations-v1.17.1',
        'wxmap-weather-stations-v1.17.0',
        'wxmap-weather-stations-v1.16.7',
        'wxmap-weather-stations-v1.16.6',
        'wxmap-weather-stations-v1.16.5',
        'wxmap-weather-stations-v1.16.4',
        'wxmap-weather-stations-v1.16.3',
        'wxmap-weather-stations-v1.16.2',
        'wxmap-weather-stations-v1.16.1',
        'wxmap-weather-stations-v1.16.0',
        'wxmap-weather-stations-v1.15.0',
        'wxmap-weather-stations-v1.14.2',
        'wxmap-weather-stations-v1.14.1',
        'wxmap-weather-stations-v1.14.0',
        'wxmap-weather-stations-v1.13.7',
        'wxmap-weather-stations-v1.13.6',
        'wxmap-weather-stations-v1.13.5',
        'wxmap-weather-stations-v1.13.4',
        'wxmap-weather-stations-v1.13.3',
        'wxmap-weather-stations-v1.13.2',
        'wxmap-weather-stations-v1.13.1',
        'wxmap-weather-stations-v1.13.0',
        'wxmap-weather-stations-v1.12.1',
        'wxmap-weather-stations-v1.12.0',
        'wxmap-weather-stations-v1.11.0',
        'wxmap-weather-stations-v1.10.2',
        'wxmap-weather-stations-v1.10.1',
        'wxmap-weather-stations-v1.10.0',
        'wxmap-weather-stations-v1.9.4',
        'wxmap-weather-stations-v1.9.3',
        'wxmap-weather-stations-v1.9.2',
        'wxmap-weather-stations-v1.9.1',
        'wxmap-weather-stations-v1.9.0',
        'wxmap-weather-stations-v1.8.0',
        'wxmap-weather-stations-v1.7.0',
        'wxmap-weather-stations-v1.6.4',
        'wxmap-weather-stations-v1.6.3',
        'wxmap-weather-stations-v1.6.2',
        'wxmap-weather-stations-v1.6.1',
        'wxmap-weather-stations-v1.6.0',
        'wxmap-weather-stations-v1.5.2',
        'wxmap-weather-stations-v1.5.1',
        'wxmap-weather-stations-v1.5.0',
        'wxmap-weather-stations-v1.4.0',
        'wxmap-weather-stations-v1.3.3',
        'wxmap-weather-stations-v1.3.2',
        'wxmap-weather-stations-v1.3.1',
        'wxmap-weather-stations-v1.3.0',
        'wxmap-weather-stations-v1.2.3',
        'wxmap-weather-stations-v1.2.2',
        'wxmap-weather-stations-v1.2.1',
        'wxmap-weather-stations-v1.2.0',
        'wxmap-weather-stations-v1.1.32',
        'wxmap-weather-stations-v1.1.31',
        'wxmap-weather-stations-v1.1.30',
        'wxmap-weather-stations-v1.1.29',
        'wxmap-weather-stations-v1.1.28',
        'wxmap-weather-stations-v1.1.27',
        'wxmap-weather-stations-v1.1.26',
        'wxmap-weather-stations-v1.1.25',
        'wxmap-weather-stations-v1.1.24',
        'wxmap-weather-stations-v1.1.23',
        'wxmap-weather-stations-v1.1.22',
        'wxmap-weather-stations-v1.1.21',
        'wxmap-weather-stations-v1.1.20',
        'wxmap-weather-stations-v1.1.19',
        'wxmap-weather-stations-v1.1.18',
        'wxmap-weather-stations-v1.1.17',
        'wxmap-weather-stations-v1.1.16',
        'wxmap-weather-stations-v1.1.15',
        'wxmap-weather-stations-v1.1.14',
        'wxmap-weather-stations-v1.1.13',
        'wxmap-weather-stations-v1.1.12',
        'wxmap-weather-stations-v1.1.11',
        'wxmap-weather-stations-v1.1.10',
        'wxmap-weather-stations-v1.1.9',
        'wxmap-weather-stations-v1.1.8',
        'wxmap-weather-stations-v1.1.7',
        'wxmap-weather-stations-v1.1.6',
        'wxmap-weather-stations-v1.1.5',
        'wxmap-weather-stations-v1.1.4',
        'wxmap-weather-stations-v1.1.3',
        'wxmap-weather-stations-v1.1.2',
        'wxmap-weather-stations-v1.1.1',
        'wxmap-weather-stations-v1.1.0',
        'wxmap-weather-stations-v1.0.8',
        'wxmap-weather-stations-v1.0.7',
        'wxmap-weather-stations-v1.0.5',
        'wxmap-weather-stations-video-v1.0.0',
        'another-app-v1'
      ],
      delete: async name => { deleted.push(name); }
    }
  });
  let activateWork;
  listeners.get('activate')({ waitUntil(promise) { activateWork = promise; } });
  await activateWork;
  // Both sides sorted the same (as text): "v1.1.10" sorts before "v1.1.2".
  assert.deepEqual(deleted.sort(), [
    'wxmap-v1.0.6',
    'wxmap-v3',
    'wxmap-weather-stations-v1.0.5',
    'wxmap-weather-stations-v1.0.7',
    'wxmap-weather-stations-v1.0.8',
    'wxmap-weather-stations-v1.1.0',
    'wxmap-weather-stations-v1.1.1',
    'wxmap-weather-stations-v1.1.2',
    'wxmap-weather-stations-v1.1.3',
    'wxmap-weather-stations-v1.1.4',
    'wxmap-weather-stations-v1.1.5',
    'wxmap-weather-stations-v1.1.6',
    'wxmap-weather-stations-v1.1.7',
    'wxmap-weather-stations-v1.1.8',
    'wxmap-weather-stations-v1.1.9',
    'wxmap-weather-stations-v1.1.10',
    'wxmap-weather-stations-v1.1.11',
    'wxmap-weather-stations-v1.1.12',
    'wxmap-weather-stations-v1.1.13',
    'wxmap-weather-stations-v1.1.14',
    'wxmap-weather-stations-v1.1.15',
    'wxmap-weather-stations-v1.1.16',
    'wxmap-weather-stations-v1.1.17',
    'wxmap-weather-stations-v1.1.18',
    'wxmap-weather-stations-v1.1.19',
    'wxmap-weather-stations-v1.1.20',
    'wxmap-weather-stations-v1.1.21',
    'wxmap-weather-stations-v1.1.22',
    'wxmap-weather-stations-v1.1.23',
    'wxmap-weather-stations-v1.1.24',
    'wxmap-weather-stations-v1.1.25',
    'wxmap-weather-stations-v1.1.26',
    'wxmap-weather-stations-v1.1.27',
    'wxmap-weather-stations-v1.1.28',
    'wxmap-weather-stations-v1.1.29',
    'wxmap-weather-stations-v1.1.30',
    'wxmap-weather-stations-v1.1.31',
    'wxmap-weather-stations-v1.1.32',
    'wxmap-weather-stations-v1.2.0',
    'wxmap-weather-stations-v1.2.1',
    'wxmap-weather-stations-v1.2.2',
    'wxmap-weather-stations-v1.2.3',
    'wxmap-weather-stations-v1.3.0',
    'wxmap-weather-stations-v1.3.1',
    'wxmap-weather-stations-v1.3.2',
    'wxmap-weather-stations-v1.3.3',
    'wxmap-weather-stations-v1.4.0',
    'wxmap-weather-stations-v1.5.0',
    'wxmap-weather-stations-v1.5.1',
    'wxmap-weather-stations-v1.5.2',
    'wxmap-weather-stations-v1.6.0',
    'wxmap-weather-stations-v1.6.1',
    'wxmap-weather-stations-v1.6.2',
    'wxmap-weather-stations-v1.6.3',
    'wxmap-weather-stations-v1.6.4',
    'wxmap-weather-stations-v1.7.0',
    'wxmap-weather-stations-v1.8.0',
    'wxmap-weather-stations-v1.9.0',
    'wxmap-weather-stations-v1.9.1',
    'wxmap-weather-stations-v1.9.2',
    'wxmap-weather-stations-v1.9.3',
    'wxmap-weather-stations-v1.9.4',
    'wxmap-weather-stations-v1.10.0',
    'wxmap-weather-stations-v1.10.1',
    'wxmap-weather-stations-v1.10.2',
    'wxmap-weather-stations-v1.11.0',
    'wxmap-weather-stations-v1.12.0',
    'wxmap-weather-stations-v1.12.1',
    'wxmap-weather-stations-v1.13.0',
    'wxmap-weather-stations-v1.13.1',
    'wxmap-weather-stations-v1.13.2',
    'wxmap-weather-stations-v1.13.3',
    'wxmap-weather-stations-v1.13.4',
    'wxmap-weather-stations-v1.13.5',
    'wxmap-weather-stations-v1.13.6',
    'wxmap-weather-stations-v1.13.7',
    'wxmap-weather-stations-v1.14.0',
    'wxmap-weather-stations-v1.14.1',
    'wxmap-weather-stations-v1.14.2',
    'wxmap-weather-stations-v1.15.0',
    'wxmap-weather-stations-v1.16.0',
    'wxmap-weather-stations-v1.16.1',
    'wxmap-weather-stations-v1.16.2',
    'wxmap-weather-stations-v1.16.3',
    'wxmap-weather-stations-v1.16.4',
    'wxmap-weather-stations-v1.16.5',
    'wxmap-weather-stations-v1.16.6',
    'wxmap-weather-stations-v1.16.7',
    'wxmap-weather-stations-v1.17.0',
    'wxmap-weather-stations-v1.17.1',
    'wxmap-weather-stations-v1.18.0',
    'wxmap-weather-stations-v1.18.1',
    'wxmap-weather-stations-v1.18.2',
    'wxmap-weather-stations-v1.19.0',
    'wxmap-weather-stations-v1.20.0',
    'wxmap-weather-stations-v1.20.1',
    'wxmap-weather-stations-v1.21.0',
    'wxmap-weather-stations-v1.21.1',
    'wxmap-weather-stations-v1.21.2',
    'wxmap-weather-stations-v1.22.0',
    'wxmap-weather-stations-v1.22.1',
    'wxmap-weather-stations-v1.22.2',
    'wxmap-weather-stations-v1.22.3',
    'wxmap-weather-stations-v1.23.0',
    'wxmap-weather-stations-v1.23.1',
    'wxmap-weather-stations-v1.23.2',
    'wxmap-weather-stations-v1.23.3',
    'wxmap-weather-stations-v1.23.4',
    'wxmap-weather-stations-v1.23.5',
    'wxmap-weather-stations-v1.24.0'
  ].sort());

  const routed = request => {
    let response;
    listeners.get('fetch')({ request, respondWith(value) { response = value; } });
    return response;
  };
  assert.equal(routed({ method: 'GET', mode: 'cors', url: 'https://example.test/weather/private.json' }), undefined);
  assert.equal(routed({ method: 'GET', mode: 'cors', url: 'https://api.weather.gov/alerts' }), undefined);
  assert.ok(routed({ method: 'GET', mode: 'cors', url: 'https://example.test/weather/leaflet.js' }));
  assert.ok(routed({ method: 'GET', mode: 'navigate', url: 'https://example.test/weather/index.html?zip=80202' }));
  assert.ok(routed({ method: 'GET', mode: 'navigate', url: 'https://example.test/weather/?lat=1&long=2' }));
  // Other pages in scope must reach the network instead of the app shell.
  assert.equal(routed({ method: 'GET', mode: 'navigate', url: 'https://example.test/weather/typo.html' }), undefined);
  assert.equal(routed({ method: 'GET', mode: 'navigate', url: 'https://example.test/weather/sw.js' }), undefined);
  // A #fragment must not hide an exact shell asset.
  assert.ok(routed({ method: 'GET', mode: 'cors', url: 'https://example.test/weather/leaflet.js#x' }));

  const licenseRequest = {
    method: 'GET', mode: 'navigate', url: 'https://example.test/weather/LEAFLET-LICENSE.txt'
  };
  await routed(licenseRequest);
  assert.ok(
    matchedRequests.includes(licenseRequest),
    'a direct license navigation must return the notice rather than the HTML app shell'
  );

  // A host that redirects /index.html → / leaves a "redirected" precache entry,
  // which browsers reject for navigations; the worker must serve a clean copy.
  const redirectedShell = new Response('<!doctype html>', { status: 200 });
  Object.defineProperty(redirectedShell, 'redirected', { value: true });
  const shellListeners = loadServiceWorker({
    cachesImpl: { open: async () => ({ match: async () => redirectedShell }) }
  });
  let shellResponse;
  shellListeners.get('fetch')({
    request: { method: 'GET', mode: 'navigate', url: 'https://example.test/weather/' },
    respondWith(value) { shellResponse = value; }
  });
  const served = await shellResponse;
  assert.equal(served.redirected, false);
  assert.equal(await served.text(), '<!doctype html>');
});

test('update flow survives file:// and blocked service-worker access', () => {
  // Reading navigator.serviceWorker is wrapped so a throwing getter or file:// page
  // cannot abort the registration script (and the version badge with it).
  assert.match(html, /const swContainer = \(\(\) => \{\s*try \{[\s\S]*?location\.protocol === 'file:'/);
  assert.doesNotMatch(html, /'serviceWorker' in navigator|navigator\.serviceWorker\.(controller|register|addEventListener)/);
});

/** Run the page's real update-flow block (if (swContainer) {...}) with stub objects. */
async function runUpdateFlow({ controller, active = null, waiting = null, installing = null }) {
  const start = html.indexOf('if (swContainer) {');
  const block = html.slice(start, html.indexOf('} else {', start) + 1);
  const handlers = {};
  const reg = { active, waiting, installing, addEventListener() {}, update: async () => {} };
  const swContainer = {
    controller,
    addEventListener: (type, fn) => { handlers[type] = fn; },
    register: async () => reg
  };
  const state = { reloads: 0, announced: 0 };
  const window = {
    location: { reload: () => { state.reloads++; } },
    dispatchEvent: () => { state.announced++; },
    addEventListener() {}
  };
  vm.runInNewContext(block, {
    swContainer, window, CustomEvent: class {},
    document: { addEventListener() {}, visibilityState: 'visible' },
    console: { info() {}, warn() {}, error() {} },
    setInterval() {}, setTimeout() {}, Date
  });
  await new Promise(resolve => setImmediate(resolve));   // let register() resolve
  return { state, change: () => handlers.controllerchange(), accept: () => window.__wxActivateUpdate() };
}

test('round-4 UI fixes: popups, keyboard panel, iOS zoom, cookies, fonts', () => {
  // A closed popup lingers in the DOM for Leaflet's 200 ms fade; ask the tracked owner.
  const openAlertPopupElement = vm.runInNewContext(
    `((activeAlertAreaOwner, livePopup = null) => (${extractFunction('openAlertPopupElement')})())`);
  assert.equal(openAlertPopupElement(null), null);
  const el = {};
  assert.equal(openAlertPopupElement({ getPopup: () => ({ getElement: () => el }) }), el);
  // A live-alert popup (14C) obeys the same Escape / click-away rules while open.
  assert.equal(openAlertPopupElement(null, { isOpen: () => true, getElement: () => el }), el);
  assert.equal(openAlertPopupElement(null, { isOpen: () => false, getElement: () => el }), null);
  assert.doesNotMatch(extractFunction('handleAlertPopupClickAway') + extractFunction('handleAlertPopupEscape'),
    /querySelector/);
  assert.match(extractFunction('addAlertGeometryToMap'), /autoPan: true, autoPanPadding: \[16, 16\]/);

  // Keyboard users can open a station (Leaflet never maps Enter to a marker click)
  // and close the panel with Escape.
  const marker = extractFunction('makeStationMarker');
  assert.match(marker, /openStation\(id, name, iconEl\);[\s\S]*?popupCloseBtn\.focus\(\);/);
  assert.match(marker, /if \(!e\.repeat\) openFromKeyboard\(\);/);
  assert.match(marker, /addEventListener\('keyup', e => \{\s*if \(e\.key === ' '\)/);
  // One page-wide guard: a held Enter "clicks" a focused button only once (FIND,
  // the pin button, alert toggles, and the panel's close button after a marker).
  assert.match(html, /document\.addEventListener\('keydown', e => \{\s*if \(e\.key === 'Enter' && e\.repeat && e\.target\.closest\?\.\('button'\)\) e\.preventDefault\(\);\s*\}, true\);/);
  // Border-colour-only focus styles add a transparent outline ON FOCUS for High
  // Contrast (in the base rule it would show on every unfocused control).
  for (const sel of ['.search-bar input {', '#drag-pin {', '#interval-input {']) {
    const base = html.slice(html.indexOf(sel), html.indexOf('}', html.indexOf(sel)));
    assert.match(base, /outline: none;/, sel);
    assert.doesNotMatch(base, /outline: 2px solid transparent/, `${sel} would ring every unfocused control`);
  }
  for (const sel of ['.search-bar input:focus', '#drag-pin:focus', '#interval-input:focus']) {
    const rule = html.slice(html.indexOf(sel), html.indexOf('}', html.indexOf(sel)));
    assert.match(rule, /outline: 2px solid transparent;/, sel);
  }
  // One Escape, one action: the alert popup handler skips a consumed key.
  assert.match(extractFunction('handleAlertPopupEscape'), /if \(event\.defaultPrevented\) return;/);
  assert.match(html, /popupPanel\.addEventListener\('keydown', e => \{\s*if \(e\.key !== 'Escape'\) return;/);

  assert.match(html, /\.weather-item-value \.na \{/);                 // the N/A span is a child
  assert.match(html, /#interval-input \{[^}]*font-size: 16px !important;/);   // no iOS zoom
  // Desktop: the refresh controls are big enough to read and hit.
  assert.match(html, /\.interval-wrap \{[^}]*font-size: 0\.7rem;/);
  assert.match(html, /#interval-input \{\s*width: 52px; height: 24px;[^}]*font-size: 0\.75rem;/);
  assert.match(html, /try \{\s*if \(document\.cookie\.includes\('wxmap_geocodio_key='\)\)/);
  assert.match(html, /rel="stylesheet" media="print" onload="this\.media='all'"/);
  assert.match(html, /<link rel="preconnect" href="https:\/\/fonts\.gstatic\.com" crossorigin>/);
});

test('update flow reloads only pages that were running an older release', async () => {
  // First visit: the worker's initial claim must not reload (no flash).
  const first = await runUpdateFlow({ controller: null });
  first.change();
  assert.equal(first.state.reloads, 0);
  // …but a later update accepted in another window does reload it.
  first.change();
  assert.equal(first.state.reloads, 1);

  // An update already installing as the page loads ("updatefound" has passed) is announced
  // once it is in — a first install isn't.
  for (const [active, announced] of [[{}, 1], [null, 0]]) {
    const worker = { state: 'installing', addEventListener: (type, fn) => { worker.changed = fn; } };
    const early = await runUpdateFlow({ controller: null, active, installing: worker });
    worker.state = 'installed';
    worker.changed();
    assert.equal(early.state.announced, announced);
  }

  // Controlled page: an update taking over reloads exactly once.
  const normal = await runUpdateFlow({ controller: {}, active: {} });
  normal.change();
  normal.change();
  assert.equal(normal.state.reloads, 1);

  // Hard-reloaded page (uncontrolled, worker active): a new worker that activates
  // on its own must not reload it; an update the user accepts here must.
  const hard = await runUpdateFlow({ controller: null, active: {}, waiting: { postMessage() {} } });
  assert.equal(hard.state.announced, 1, 'a waiting update is still announced');
  hard.change();
  assert.equal(hard.state.reloads, 0);
  const hardAccepted = await runUpdateFlow({ controller: null, active: {}, waiting: { postMessage() {} } });
  hardAccepted.accept();
  hardAccepted.change();
  assert.equal(hardAccepted.state.reloads, 1);

  // The new worker already took over on its own (no waiting worker left): the
  // banner's REFRESH NOW must still work instead of silently doing nothing.
  const selfActivated = await runUpdateFlow({ controller: {}, active: {}, waiting: null });
  selfActivated.accept();
  assert.equal(selfActivated.state.reloads, 1);
});

test('rain chance uses the hour in progress, not an hour that already ended', async () => {
  const hour = 3_600_000, now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const forecastPoPCache = new Map();
  const fetchForecastPoP = new Function('fetchJsonWithTimeout', 'forecastPoPCache', `
    const FORECAST_TTL_MS = 600000, FORECAST_FAILURE_TTL_MS = 120000, FORECAST_CACHE_LIMIT = 100;
    function setBoundedCache(cache, key, value) { cache.set(key, value); }
    function isTrustedNwsApiUrl() { return true; }
    ${extractFunction('cachedForecastPoP')}
    async ${extractFunction('fetchForecastPoP')}
    return fetchForecastPoP;
  `)(async url => url.includes('/points/')
    ? { response: { ok: true }, data: { properties: { forecastHourly: 'https://api.weather.gov/gridpoints/X/1,1/forecast/hourly' } } }
    : { response: { ok: true }, data: { properties: { periods: [
        // An older forecast still starts with the hour that just ended.
        { endTime: iso(now - 60_000), probabilityOfPrecipitation: { value: 90 } },
        { endTime: iso(now + 60_000), probabilityOfPrecipitation: { value: 10 } },
        { endTime: iso(now + hour), probabilityOfPrecipitation: { value: 30 } }
      ] } } }, forecastPoPCache);

  assert.equal(await fetchForecastPoP(39.7, -105, 'KDEN'), 10);
  // Cached only until that hour ends (one minute away), not the usual 10 minutes.
  assert.ok(forecastPoPCache.get('KDEN').ttl <= 60_000);
  assert.ok(forecastPoPCache.get('KDEN').ttl > 0);
  // The hour's end is stored, so the panel's first render can drop it once over.
  assert.equal(forecastPoPCache.get('KDEN').end, Date.parse(iso(now + 60_000)));
  // The TTL comes from Number.isFinite, not `|| 10 min`: an hour ending right now
  // (difference 0) must not be cached for ten minutes.
  assert.match(extractFunction('fetchForecastPoP'), /Number\.isFinite\(periodEnd\) \? periodEnd - Date\.now\(\) : FORECAST_TTL_MS/);
});

test('the iOS home-screen icon is a 180 px PNG (iOS takes no SVG there)', async () => {
  const [, path] = html.match(/<link rel="apple-touch-icon" href="\.\/([^"]+\.png)">/);
  const png = await readFile(new URL(path, root));
  assert.equal(png.toString('latin1', 1, 4), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180, 180]);
});

test('shared coordinate links never use exponent notation', () => {
  let written = '';
  const push = vm.runInNewContext(`(() => { ${extractFunction('normalizeSearchText')} ${extractFunction('pushQueryParam')} return pushQueryParam; })()`, {
    URLSearchParams, String, Number,
    window: { location: { pathname: '/' }, history: { replaceState: (s, t, url) => { written = url; } } }
  });
  push('coords', '0.0000001, 5', { lat: 0.0000001, lon: 5 });
  assert.equal(written, '/?lat=0&long=5');   // String(1e-7) would write "1e-7"
  push('coords', '39.7392, -104.9903', { lat: 39.7392, lon: -104.9903 });
  assert.equal(written, '/?lat=39.7392&long=-104.9903');
});

test('Enter that confirms an IME composition does not start a search', () => {
  // Safari ends the composition before keydown, so keyCode 229 is checked too.
  assert.match(html, /zipInput\.addEventListener\('keydown', e => \{\s*if \(e\.isComposing \|\| e\.keyCode === 229\) return;/);
});

test('the alert banner stays clear of the map controls and the station panel', () => {
  // Desktop: above the bottom-left zoom control and the LIVE ALERTS button above it;
  // beside an open panel in narrow windows.
  assert.match(html, /#alert-banner \{[^}]*max-height: max\(4rem, calc\(100% - 16px - 150px\)\);/);
  assert.match(html, /main\.sheet-open #alert-banner \{ max-width: calc\(100% - 16px - 314px - 32px\); \}/);
  // Phones: above the bottom-left controls and Locate Me, full width even with the sheet open.
  assert.match(html, /max-height: max\(4rem, calc\(100% - 8px - 160px - var\(--safe-bottom\)\)\);/);
  // …which sit low in the corner (zoom just above the version badge, the LIVE
  // ALERTS row just above the zoom) instead of halfway up the screen.
  assert.match(html, /\.leaflet-control-zoom \{ margin-bottom: calc\(38px \+ var\(--safe-bottom\)\) !important; \}\s*\.leaflet-bottom \.live-alerts-ctl \{ margin-bottom: 6px; \}/);
  assert.doesNotMatch(html, /margin-bottom: calc\(88px/);
  // An open or hovered station inside a warning keeps readable dark text.
  assert.match(html, /\.station-marker\.alerted:hover,\s*\.station-marker\.alerted\.active \{ color: var\(--bg\); \}/);
  // A rebuilt banner keeps keyboard focus (on the same control, else the summary
  // chip), its scroll position and what was open; the dead install-prompt hook is gone.
  const render = extractFunction('renderAlertBanner');
  assert.ok(render.indexOf('const focusKey = alertBannerFocusKey();') <
            render.lastIndexOf('alertBanner.innerHTML ='), 'focus must be noted before the rebuild');
  assert.match(render, /alertBanner\.scrollTop = scrollTop;\s*if \(focusKey !== null\) restoreAlertBannerFocus\(focusKey\);/);
  assert.match(extractFunction('restoreAlertBannerFocus'), /\(match \|\| alertBanner\.querySelector\('\[data-role="toggle"\]'\)\)\?\.focus\(\);/);
  // Focus rings on the banner's buttons are drawn inside (the banner clips).
  assert.match(html, /\.alert-summary:focus-visible,\s*\.alert-card-head:focus-visible,\s*\.alert-group-head:focus-visible,\s*\.alert-zoom:focus-visible,\s*(\/\*[\s\S]*?\*\/\s*)?\.alert-card-body:focus-visible \{ outline: 2px solid var\(--text\); outline-offset: -3px; \}/);
  assert.doesNotMatch(html, /pwaInstallPrompt/);
  // The phone override must come AFTER the desktop side-by-side rule to win.
  const desktopRule = html.indexOf('main.sheet-open #alert-banner { max-width: calc(');
  const phoneRule = html.search(/main\.sheet-open #alert-banner \{\s*max-width: none;\s*max-height: max\(4rem, calc\(100% - 8px - var\(--sheet-h, 70vh\) - 74px\)\);/);
  const mobileBlock = html.indexOf('@media (pointer: coarse), (max-width: 640px) {');
  assert.ok(desktopRule > 0 && mobileBlock > desktopRule && phoneRule > mobileBlock);
  // With the sheet open on phones, Locate Me is drawn above the banner.
  assert.match(html, /main\.sheet-open #fab-locate \{[^}]*z-index: 1150;/);
  // Delete on either pin button (touch devices only show the tap-pin) removes the pin.
  assert.match(html, /\[dragPinBtn, tapPinBtn\]\.forEach\(btn => btn\.addEventListener\('keydown'/);
});

test('ZIP lookup falls back to Photon when Nominatim cannot be reached', async () => {
  const requested = [];
  const zipToCoords = new Function('fetchJsonWithTimeout', `
    async ${extractFunction('zipToCoordsViaPhoton')}
    async ${extractFunction('zipToCoords')}
    return zipToCoords;
  `)(async url => {
    requested.push(url);
    // Nominatim's CDN answering without CORS surfaces as a network error.
    if (url.includes('nominatim')) throw new TypeError('Failed to fetch');
    return { response: { ok: true }, data: { features: [
      { properties: { countrycode: 'MX' }, geometry: { coordinates: [-99, 19] } },
      { properties: { countrycode: 'US' }, geometry: { coordinates: [-104.99, 39.75] } }
    ] } };
  });
  assert.deepEqual({ ...await zipToCoords('80202-1234') }, { lat: 39.75, lon: -104.99 });
  assert.match(requested[1], /^https:\/\/photon\.komoot\.io\/api\/\?q=80202&osm_tag=place:postcode/);
});

test('alert popups pan clear of the banner and panel, and their × never covers text', () => {
  // Content leaves room for the enlarged close button (32px; 44px on touch).
  assert.match(html, /\.wx-alert-popup \.leaflet-popup-content \{[^}]*margin: 14px 40px 14px 16px;/);
  assert.match(html, /\.wx-alert-popup \.leaflet-popup-content \{ margin-right: 52px; \}/);

  let folds = 0;   // how often the latest run folded the alert list
  /** Run prepareAlertPopupPan for a click at (x, y) on a given layout. */
  const run = ({ x, y, map, panelStyle = 'absolute', panelRect, bannerBottom = 260, closes = false, drag = false }) => {
    const options = {};
    const area = {}, owner = { getPopup: () => ({ options }) };
    const banner = new Set(['visible', 'expanded']);
    folds = 0;
    vm.runInNewContext(`(() => { ${extractFunction('fitAlertPopup')} ${extractFunction('endsMapDrag')} return ${extractFunction('prepareAlertPopupPan')}; })()`, {
      alertAreaOwners: new Map([[area, owner]]), activeAlertAreaOwner: closes ? owner : null,
      pressStartedInMap: true, map: { dragging: { moved: () => drag } },
      setAlertBannerExpanded: (expanded, remember) => { assert.deepEqual([expanded, remember], [false, false]); folds++; banner.delete('expanded'); },
      document: { getElementById: () => ({ getBoundingClientRect: () => map }) },
      alertBanner: { classList: { contains: c => banner.has(c) },
                     getBoundingClientRect: () => ({ bottom: banner.has('expanded') ? bannerBottom : 160, right: 346 }) },
      popupPanel: { style: { display: 'block' }, getBoundingClientRect: () => panelRect },
      getComputedStyle: () => ({ position: panelStyle }),
      Math
    })({ target: { closest: () => area }, clientX: x, clientY: y, detail: 1 });
    return { ...options, topLeft: [...options.autoPanPaddingTopLeft || []], bottomRight: [...options.autoPanPaddingBottomRight || []] };
  };
  const desktop = { top: 100, bottom: 700, left: 0, right: 1000, width: 1000, height: 600 };
  const panel = { left: 670, top: 116, bottom: 500 };

  // A click under the banner pans below it; near the panel, left of it.
  const near = run({ x: 200, y: 400, map: desktop, panelRect: panel });
  assert.deepEqual(near.topLeft, [16, 168]);
  assert.deepEqual(near.bottomRight, [338, 16]);
  assert.equal(near.maxWidth, 320);
  // A click far from both (right side, low down) doesn't pan for nothing.
  const far = run({ x: 600, y: 690, map: desktop, panelRect: { left: 670, top: 116, bottom: 200 } });
  assert.deepEqual(far.topLeft, [16, 16]);
  assert.deepEqual(far.bottomRight, [16, 16]);
  // Near the right edge of a narrow map Leaflet pushes the popup left, into the
  // banner's column, so the banner padding must apply after all.
  const narrow = { top: 100, bottom: 700, left: 0, right: 700, width: 700, height: 600 };
  const pushed = run({ x: 600, y: 690, map: narrow, panelRect: { left: 690, top: 116, bottom: 120 } });
  assert.deepEqual(pushed.topLeft, [16, 168]);
  // The panel's right padding pushes the popup left too: here the click alone
  // (560 - 200 = 360) clears the banner, but after the push (1100 - 438 - 400 = 262)
  // it doesn't — so the right padding must be computed before the banner check.
  const wide = { top: 100, bottom: 700, left: 0, right: 1100, width: 1100, height: 600 };
  const viaPanel = run({ x: 560, y: 450, map: wide, panelRect: { left: 670, top: 116, bottom: 500 } });
  assert.deepEqual(viaPanel.bottomRight, [438, 16]);
  assert.deepEqual(viaPanel.topLeft, [16, 168]);

  // A list longer than half the map: beside it when the map is wide enough, else the
  // list folds to its summary line and the popup goes under that.
  assert.deepEqual([run({ x: 200, y: 400, map: desktop, panelRect: { left: 990, top: 116, bottom: 120 }, bannerBottom: 640 }).topLeft, folds], [[354, 16], 0]);
  const long = { x: 200, y: 400, map: narrow, panelRect: { left: 690, top: 116, bottom: 120 }, bannerBottom: 640 };
  assert.deepEqual([run(long).topLeft, folds], [[16, 68], 1]);
  // …but not for a click that opens nothing: one that closes this popup, or ends a drag.
  assert.deepEqual([run({ ...long, closes: true }).topLeft, folds], [[], 0]);
  assert.deepEqual([run({ ...long, drag: true }).topLeft, folds], [[], 0]);

  // Phone: full-width banner, bottom sheet, and a popup narrow enough that its ×
  // stays on a 360px screen.
  const phone = run({ x: 300, y: 150, map: { top: 95, bottom: 740, left: 0, right: 360, width: 360, height: 645 },
                      panelStyle: 'fixed', panelRect: { left: 0, top: 400, bottom: 740 }, bannerBottom: 180 });
  assert.equal(phone.maxWidth, 256);
  assert.deepEqual(phone.topLeft, [16, 93]);
  // The sheet would need 348px, but padding never exceeds half the map (322.5).
  assert.deepEqual(phone.bottomRight, [16, 322.5]);
  assert.ok(phone.maxHeight >= 120 && phone.maxHeight <= 645 - 93 - 322.5);

  assert.match(html, /document\.addEventListener\('click', prepareAlertPopupPan, \{ capture: true \}\);/);
});

test('older Safari and safe areas: close button, focus ring, map controls, tiles', () => {
  // matches(':focus-visible') throws before Safari 15.4 — the × must still close.
  assert.match(html, /try \{ fromKeyboard = e\.currentTarget\.matches\(':focus-visible'\); \} catch/);
  assert.match(html, /#fab-locate:focus \{ outline: 2px solid var\(--text\);/);
  assert.match(html, /\.leaflet-left \.leaflet-control \{ margin-left: calc\(10px \+ var\(--safe-left\)\) !important; \}/);
  assert.match(html, /L\.tileLayer\('https:\/\/tile\.openstreetmap\.org\/\{z\}\/\{x\}\/\{y\}\.png'/);
});

test('ZIP fallback: when it runs, and what it accepts', async () => {
  /** zipToCoords with a fake network: `nominatim` and `photon` return {ok,status,data} or throw. */
  const make = ({ nominatim, photon }) => {
    const calls = [];
    const fn = new Function('fetchJsonWithTimeout', `
      async ${extractFunction('zipToCoordsViaPhoton')}
      async ${extractFunction('zipToCoords')}
      return zipToCoords;
    `)(async url => {
      calls.push(url.includes('nominatim') ? 'nominatim' : 'photon');
      const r = url.includes('nominatim') ? nominatim() : photon();
      return { response: { ok: r.ok, status: r.status }, data: r.data };
    });
    return { fn, calls };
  };
  const us = (name, lon, lat) => ({ properties: { countrycode: 'US', name }, geometry: { coordinates: [lon, lat] } });

  // A real "not found" from Nominatim is final — no second lookup.
  const empty = make({ nominatim: () => ({ ok: true, data: [] }), photon: () => ({ ok: true, data: { features: [] } }) });
  await assert.rejects(empty.fn('00000'), /not found/);
  assert.deepEqual(empty.calls, ['nominatim']);

  // A rate limit / server error falls back to Photon, which must match the exact ZIP.
  const limited = make({ nominatim: () => ({ ok: false, status: 429 }),
    photon: () => ({ ok: true, data: { features: [us('12346', -1, 1), us('12345', -73.9, 42.8)] } }) });
  assert.deepEqual({ ...await limited.fn('12345') }, { lat: 42.8, lon: -73.9 });
  assert.deepEqual(limited.calls, ['nominatim', 'photon']);

  // Photon without a US match → not found (no foreign or merely similar code).
  const none = make({ nominatim: () => ({ ok: false, status: 503 }),
    photon: () => ({ ok: true, data: { features: [{ properties: { countrycode: 'ES', name: '10001' }, geometry: { coordinates: [2, 40] } }] } }) });
  await assert.rejects(none.fn('10001'), /not found/);
  assert.match(extractFunction('zipToCoordsViaPhoton'), /limit=50/);
});

test('round-9 fixes: narrow header, drag vs click, pin-mode banner, colours, Locate privacy', () => {
  assert.match(html, /\.search-bar input \{\s*flex: 1;\s*min-width: 0;/);
  // Drag vs click: run the real handler with Leaflet's "moved" flag still set.
  let closed = 0;
  const handler = pressInMap => vm.runInNewContext(`${extractFunction('endsMapDrag')} (${extractFunction('handleAlertPopupClickAway')})`, {
    pressStartedInMap: pressInMap,
    map: { dragging: { moved: () => true }, closePopup: () => { closed++; } },
    openAlertPopupElement: () => ({ contains: () => false }),
    alertAreaOwners: new Map(), activeAlertAreaOwner: {}, livePopup: null
  });
  const click = detail => ({ detail, target: { closest: () => null }, stopPropagation() {} });
  handler(true)(click(1));    // the click that ends a pan of the map: ignored
  assert.equal(closed, 0);
  handler(false)(click(1));   // a later click on the banner/panel/header: closes
  assert.equal(closed, 1);
  handler(true)(click(0));    // a keyboard "click" is never a drag: closes
  assert.equal(closed, 2);
  assert.match(html, /pressStartedInMap = map\.getContainer\(\)\.contains\(e\.target\);/);
  // Pin mode: panel and alert banner move below the pin-mode banner's real height.
  assert.match(html, /main:has\(#tap-place-banner\.active\) #popup-panel \{\s*top: calc\(var\(--tap-banner-h, 48px\) \+ 16px\);\s*max-height: calc\(100% - var\(--tap-banner-h, 48px\) - 32px\);/);
  assert.match(html, /main:has\(#tap-place-banner\.active\) #alert-banner \{\s*top: calc\(var\(--tap-banner-h, 48px\) \+ 16px\);/);
  // The phone versions must sit inside the mobile block, after the desktop ones.
  const mobileBlockAt = html.indexOf('@media (pointer: coarse), (max-width: 640px) {');
  const desktopPinAt = html.search(/main:has\(#tap-place-banner\.active\) #alert-banner \{\s*top: calc\(var\(--tap-banner-h, 48px\)/);
  const phonePinAt = html.search(/main:has\(#tap-place-banner\.active\) #alert-banner \{\s*top: calc\(var\(--tap-banner-h, 74px\) \+ 8px\);/);
  const phoneSheetPinAt = html.search(/main\.sheet-open:has\(#tap-place-banner\.active\) #alert-banner \{\s*max-height: max\(4rem, calc\(100% - var\(--tap-banner-h, 74px\) - 8px - var\(--sheet-h, 70vh\) - 74px\)\);/);
  assert.ok(desktopPinAt > 0 && desktopPinAt < mobileBlockAt, 'desktop pin rule before the mobile block');
  // The block closes at the first two-space-indented "}" line after it opens
  // (CRLF-tolerant, since a Windows checkout may convert line endings).
  const mobileBlockEnd = mobileBlockAt + html.slice(mobileBlockAt).search(/\r?\n  \}\r?\n/);
  assert.ok(phonePinAt > mobileBlockAt && phoneSheetPinAt > mobileBlockAt &&
            phonePinAt < mobileBlockEnd && phoneSheetPinAt < mobileBlockEnd, 'phone pin rules inside the mobile block');
  // Pin mode measures its banner with the text in before the first paint (no jump).
  assert.match(extractFunction('setTapMode'),
    /tapPlaceBanner\.textContent = TAP_BANNER_TEXT;\s*mapEl\.parentElement\.style\.setProperty\('--tap-banner-h'/);
  // The phone sheet's own cap is the one inside the mobile #popup-panel rule.
  const sheetRule = html.slice(html.indexOf('#popup-panel {', mobileBlockAt), html.indexOf('}', html.indexOf('#popup-panel {', mobileBlockAt)));
  assert.match(sheetRule, /max-height: 70vh !important;/);
  // Measured only once its text is in (no two-step move when the mode turns on).
  assert.match(html, /if \(!tapPlaceBanner\.textContent\) return;\s*mapEl\.parentElement\.style\.setProperty\('--tap-banner-h', `\$\{tapPlaceBanner\.offsetHeight\}px`\);/);
  assert.match(html, /max-height: 70vh !important;/);
  // The press tracker must see every press first (capture phase, on document).
  assert.match(html, /document\.addEventListener\('pointerdown', e => \{\s*pressStartedInMap = [^}]*\}, \{ capture: true \}\);/);
  // Alert text uses a lighter shade (≥4.5:1 for every hue) than the polygon.
  const add = extractFunction('addAlertGeometryToMap');
  assert.match(add, /const textColor = `hsl\(\$\{hue\}, 85%, 72%\)`;/);
  assert.match(add, /alertAreaPopupHtml\(props, textColor\)/);
  // Locate Me keeps the exact GPS fix out of the URL/history (3 decimals ≈ 110 m).
  assert.match(html, /placeDragPin\(\+lat\.toFixed\(3\), \+lng\.toFixed\(3\)\);/);
  // Older Safari keeps a visible focus ring on Locate Me.
  assert.match(html, /#fab-locate:focus:not\(:focus-visible\) \{ outline: none; \}/);
});

test('refresh interval input: exponent forms, empty field, clamping', () => {
  // Run the real change handler against a stub input.
  const start = html.indexOf("intervalInput.addEventListener('change', () => {");
  const body = html.slice(start, html.indexOf('\n});', start) + 4);
  const apply = value => {
    const ctx = { intervalInput: { value, addEventListener: (_t, fn) => { ctx.fn = fn; } },
      refreshInterval: 60_000, activeStationId: null, refreshTimer: null,
      MIN_REFRESH_SECONDS: 10, MAX_REFRESH_SECONDS: 3600, Math, Number };
    vm.runInNewContext(body, ctx);
    ctx.fn();
    return ctx.refreshInterval / 1000;
  };
  assert.equal(apply('1e3'), 1000, '"1e3" is a valid 1000, not 1');
  assert.equal(apply(''), 60, 'a cleared field keeps the current rate');
  assert.equal(apply('abc'), 60);
  assert.equal(apply('5'), 10);
  assert.equal(apply('99999'), 3600);
  // At max/min zoom the useless + or − looks disabled (our colour override is
  // !important, so Leaflet's own greyed-out style needs restoring), and the
  // pin-mode banner keeps its text out of a landscape notch.
  assert.match(html, /\.leaflet-control-zoom a\.leaflet-disabled \{ color: var\(--text-muted\) !important; cursor: default; \}/);
  assert.match(html, /padding: 7px calc\(12px \+ var\(--safe-right\)\) 7px calc\(12px \+ var\(--safe-left\)\);/);
  // The touch pin button centres its icon like the desktop one.
  assert.match(html, /#tap-pin-btn \{ display: flex !important; align-items: center; justify-content: center; padding: 0; \}/);
});

test('the sky row shows the main cloud deck, not just the lowest layer', () => {
  // Pull the layer-picking lines out of renderWeather and run them.
  const src = extractFunction('renderWeather');
  const pick = src.slice(src.indexOf('const coverRank'), src.indexOf('const cloudAmt'));
  const choose = layers => vm.runInNewContext(`(() => { const p = { cloudLayers: ${JSON.stringify(layers)} }; ${pick}; return layer; })()`);
  // A live case: FEW 460 m, BKN 610 m, OVC 790 m → overcast, not "Few".
  assert.equal(choose([{ amount: 'FEW', base: { value: 460 } }, { amount: 'BKN', base: { value: 610 } },
                       { amount: 'OVC', base: { value: 790 } }]).amount, 'OVC');
  // Tie → the lowest layer (it sets the ceiling).
  assert.equal(choose([{ amount: 'BKN', base: { value: 300 } }, { amount: 'BKN', base: { value: 900 } }]).base.value, 300);
  assert.equal(choose([]), undefined);
  assert.match(html, /Precip Chance \(this hr\)/);
});

// escapeHtml's regexes contain quote characters that extractFunction's simple
// tokenizer would read as strings, so take it with a plain match instead.
const escapeHtmlSource = html.match(/function escapeHtml\(s\) \{[\s\S]*?\r?\n\}/)[0];
/** The forecast rows' sun, air and pressure helpers, to run in a vm alongside the renderers. */
const forecastExtrasSource = ['sunTimes', 'isoOffsetMinutes', 'clockLabel', 'durationLabel', 'utcHourKey',
  'hasAir', 'hasPressure', 'aqiCategory', 'aqiHtml', 'hpaToInHg', 'forecastRowExtras', 'sunBands',
  'heatIndexF', 'forecastHeatIndex', 'heatCategory', 'feelsPath', 'sunIsUp'].map(extractFunction).join('\n');
/** The hour strip's helpers (the HOURLY tab's glance), for the same vms. */
const hourStripSource = ['STRIP_COL', 'STRIP_CURVE', 'STRIP_COMPASS', 'STRIP_ROWS', 'STRIP_PAD_TOP', 'weekNum']
  .map(name => html.match(new RegExp(`const ${name}\\s*=.*;`))[0]).join('\n') + '\n' +
  ['smoothPath', 'stripLineHtml', 'renderHourStrip'].map(extractFunction).join('\n');

test('station panel shows what weather.gov would: rounding, calm, clear, feels-like, pressure', () => {
  // Run the real renderWeather (and its helpers) against a stub page.
  const consts = ['toFixedClean', 'cToF', 'kmhToMph', 'mToMi', 'mToFt', 'paToInHg']
    .map(name => html.match(new RegExp(`const ${name} = [\\s\\S]*?;\\r?\\n(?=\\r?\\n|/\\*\\*|const )`))[0]).join('\n');
  const elements = {};
  const render = vm.runInNewContext(`(() => {
    ${consts}
    ${escapeHtmlSource}
    ${extractFunction('val')}
    ${extractFunction('degToCompass')}
    ${extractFunction('formatTime')}
    ${extractFunction('setBoundedCache')}
    const GUST_CARRY_MS = 15 * 60_000, GUST_MEMORY_LIMIT = 50;
    const recentGusts = new Map();
    ${extractFunction('shownGust')}
    ${extractFunction('renderWeather')}
    return renderWeather;
  })()`, {
    document: { getElementById: id => (elements[id] ||= {}) },
    popupPanel: { style: {} }, Date, Math, String, Number
  });
  const obs = props => render({ properties: { timestamp: new Date().toISOString(), ...props } }, 'KTST', 'Test');
  const body = () => elements['popup-body'].innerHTML.replace(/\s+/g, ' ');

  // KDEN-like: whole °C, 6 kt wind, OVC026 reported as 792.48 m.
  obs({ temperature: { value: 13 }, windSpeed: { value: 11.124 }, windDirection: { value: 350 },
        cloudLayers: [{ amount: 'FEW', base: { value: 457.2 } }, { amount: 'OVC', base: { value: 792.48 } }] });
  assert.match(body(), /55<sup>°F<\/sup>/);
  assert.match(body(), /13<sup>°C<\/sup>/);
  assert.match(body(), /7 mph/);
  assert.match(body(), /Overcast @ 2600 ft/);

  // Gusts: shown when reported; "None" when the wind isn't gusting (N/A only with
  // no wind data); a gust from the last 15 minutes carries over a report that
  // leaves it out (the 5-minute reports often do), with its age.
  const gustRow = () => body().match(/Gusts<\/div> <div class="weather-item-value">(.*?)<\/div>/)[1];
  const at = min => new Date(Date.parse('2026-10-02T03:00:00Z') + min * 60_000).toISOString();
  obs({ timestamp: at(0), windSpeed: { value: 33.3 }, windGust: { value: 48.2 } });
  assert.equal(gustRow(), '30 mph');
  obs({ timestamp: at(5), windSpeed: { value: 37 }, windGust: { value: null } });
  assert.match(gustRow(), /^30 mph<br><span[^>]*>5 min ago<\/span>$/);
  obs({ timestamp: at(20), windSpeed: { value: 37 }, windGust: { value: null } });
  assert.equal(gustRow(), '<span class="na">None</span>', 'over 15 minutes old: no longer shown');
  obs({ timestamp: at(21), windGust: { value: null } });
  assert.equal(gustRow(), '<span class="na">N/A</span>', 'no wind data at all');

  // PANC-like calm (00000KT) and an automated CLR with its 3810 m placeholder.
  obs({ windSpeed: { value: 0 }, windDirection: { value: 0 }, cloudLayers: [{ amount: 'CLR', base: { value: 3810 } }] });
  assert.match(body(), /Calm/);
  assert.doesNotMatch(body(), /from N/);
  assert.match(body(), /Clear\s*</);
  assert.doesNotMatch(body(), /12500/);

  // Visibility as reported: 1/4 SM (402.34 m) and 3/4 SM, 10 SM as whole miles.
  obs({ visibility: { value: 402.34 } });
  assert.match(body(), /0\.25 mi/);
  obs({ visibility: { value: 1207.01 } });
  assert.match(body(), /0\.75 mi/);
  obs({ visibility: { value: 5632.7 } });   // 5-minute reports send 3.5 mi
  assert.match(body(), />3\.5 mi/);
  obs({ visibility: { value: 16093.44 } });
  assert.match(body(), />10 mi/);

  // Fog hides the sky: VV is a vertical visibility, not a cloud base.
  obs({ cloudLayers: [{ amount: 'VV', base: { value: 60.96 } }] });
  assert.match(body(), /Obscured · vert\. vis\. 200 ft/);

  // KPHX-like mild heat index (73°F) is not shown; a real one (90°F) is.
  obs({ temperature: { value: 23 }, heatIndex: { value: 22.9 } });
  assert.doesNotMatch(body(), /Heat Index/);
  obs({ temperature: { value: 32.2 }, heatIndex: { value: 36 } });
  assert.match(body(), /Heat Index/);

  // KLXV-like: altimeter setting 102675 Pa (30.32) wins over sea-level 101730 Pa.
  obs({ barometricPressure: { value: 102675 }, seaLevelPressure: { value: 101730 } });
  assert.match(body(), /30\.32 inHg/);

  // Present weather in words, and dropped when it repeats the description.
  obs({ textDescription: 'Light Rain', presentWeather: [{ intensity: 'light', weather: 'rain', rawString: '-RA' }] });
  assert.doesNotMatch(body(), /-RA|light rain<\/span>/i);
  obs({ textDescription: 'Mist', presentWeather: [{ intensity: 'light', weather: 'rain', rawString: '-RA' }] });
  assert.match(body(), /light rain/);

  // Cutoffs follow the °F shown: 26.6°C reads 80°F (heat index), 10.2°C reads 50°F.
  obs({ temperature: { value: 26.6 }, heatIndex: { value: 27.5 } });
  assert.match(body(), /Heat Index/);
  obs({ temperature: { value: 10.2 }, windSpeed: { value: 9.3 }, windChill: { value: 9 } });
  assert.match(body(), /Wind Chill/);
  // 2 kt (shown as 2 mph) is below the 3 mph wind-chill cutoff.
  obs({ temperature: { value: 3 }, windSpeed: { value: 3.7 }, windChill: { value: 2 } });
  assert.doesNotMatch(body(), /Wind Chill/);
  obs({ temperature: { value: 3 }, windSpeed: { value: 5.5 }, windChill: { value: 1 } });
  assert.match(body(), /Wind Chill/);
  // 4.5 km/h is shown as 3 mph, so the shown wind meets the 3 mph cutoff too.
  obs({ temperature: { value: 3 }, windSpeed: { value: 4.5 }, windChill: { value: 1 } });
  assert.match(body(), /Wind Chill/);
  // "Fog/Mist" vs fog_mist is the same thing — not repeated.
  obs({ textDescription: 'Fog/Mist', presentWeather: [{ weather: 'fog_mist' }] });
  assert.doesNotMatch(body(), /fog mist/);
  // Showers read in plain English.
  obs({ textDescription: 'Mist', presentWeather: [{ intensity: 'light', modifier: 'showers', weather: 'rain' }] });
  assert.match(body(), /light rain showers/);
  // NWS joins two items with "and" (KMKE-like) — still the same thing.
  obs({ textDescription: 'Light Rain and Fog/Mist',
        presentWeather: [{ intensity: 'light', weather: 'rain' }, { weather: 'fog_mist' }] });
  assert.doesNotMatch(body(), /fog mist/);
  // Showers seen only nearby (VCSH) say so.
  obs({ textDescription: ' Rain', presentWeather: [{ modifier: 'showers', weather: 'rain', inVicinity: true }] });
  assert.match(body(), /rain showers in vicinity/);
  // NWS words for BCFG and UP (KPKB-, KAIO-like) match, so they are not repeated.
  obs({ textDescription: 'Fog/Mist and Patchy Fog', presentWeather: [{ weather: 'fog_mist' }, { modifier: 'patches', weather: 'fog' }] });
  assert.doesNotMatch(body(), /patch|fog mist/);
  obs({ textDescription: 'Light Unknown Precipitation', presentWeather: [{ intensity: 'light', weather: 'unknown' }] });
  assert.doesNotMatch(body(), /light unknown/);
  // A 3-hour-old report gets an age.
  render({ properties: { timestamp: new Date(Date.now() - 3 * 3_600_000).toISOString() } }, 'KTST', 'Test');
  assert.match(elements['update-time'].textContent, /3 h old/);
  // A two-day-old "latest" report says so.
  render({ properties: { timestamp: new Date(Date.now() - 49 * 3_600_000).toISOString() } }, 'KTST', 'Test');
  assert.match(elements['update-time'].textContent, /2 days old/);
});

/** What finds the subject of a "…Statement" (alertSubject and the helpers it needs). */
const alertSubjectSource = [html.match(/const LITTLE_WORDS = .*;/)[0],
  ...['unwrapAlertText', 'clipWords', 'calmCapitals', 'typeNamesHazard', 'alertSubject'].map(extractFunction)].join('\n');

test('a weather statement says what it is about', () => {
  const { alertSubject, shortAlertLabel } = vm.runInNewContext(`(() => { ${alertSubjectSource}
    ${html.match(/const ALERT_SHORT_LABELS = \{[\s\S]*?\n\};/)[0]}
    ${extractFunction('shortAlertLabel')} return { alertSubject, shortAlertLabel }; })()`);
  const about = (description, headline, event = 'Special Weather Statement') =>
    alertSubject({ event, description, headline: event + ' issued December 26 at 7:57PM by NWS',
                   parameters: headline ? { NWSheadline: [].concat(headline) } : {} });
  // The forecaster's headline: the hazard (its places and end time are shown anyway), out of capitals.
  assert.equal(about('Text.', 'A STRONG THUNDERSTORM WILL IMPACT DENVER...ADAMS AND WELD COUNTIES UNTIL 615 PM MST'), 'Strong Thunderstorm');
  assert.equal(about('Text.', 'AN AREA OF HEAVY SNOW WILL AFFECT THE FOOTHILLS'), 'Area of Heavy Snow');
  assert.equal(about('Text.', 'A FEW ICY SPOTS POSSIBLE UNTIL 9 AM MST'), 'A Few Icy Spots Possible until 9 AM MST');
  assert.equal(about('Text.', 'Snow showers with wind gusts to 40 mph this morning'), 'Snow showers with wind gusts to 40 mph this morning');
  // No headline: the text's first sentence, over its wrapped lines (not cut at "St." or "a.m.").
  assert.equal(about('Patchy dense fog and freezing fog will affect portions of the\nvalley through the evening hours. Slow down.'), 'Patchy dense fog and freezing fog');
  assert.equal(about('Slick roads near St. Paul until 9 a.m. today. Slow down.'), 'Slick roads near St. Paul until 9 a.m. today');
  // Lines that only repeat the type and its times say nothing: the next ones are used.
  assert.equal(about('* WHAT...Life-threatening rip currents.\n\n* WHERE...The coast.', 'HIGH RIP CURRENT RISK REMAINS IN EFFECT THROUGH MONDAY', 'Rip Current Statement'), 'Life-threatening rip currents');
  assert.equal(about('...MINOR COASTAL FLOODING DURING HIGH\nTIDE...\n...HIGH SURF ADVISORY FOR NORTH SHORES...\n\nTides run high.',
    'HIGH SURF ADVISORY IN EFFECT UNTIL 6 PM... ...COASTAL FLOOD STATEMENT IN EFFECT UNTIL 2 AM', 'Coastal Flood Statement'), 'Minor Coastal Flooding During High Tide');
  // One text for several products: this one's part.
  assert.equal(about('* WHAT...For the High Surf Advisory, large breaking waves of 9 to\n12 ft. For the Coastal Flood Statement, isolated minor coastal\nflooding.', '', 'Coastal Flood Statement'), 'Isolated minor coastal flooding');
  assert.equal(about('A Marine Weather Statement has been issued for the following areas...\nCoastal waters...\n\n* At 106 AM PST, Doppler radar indicated a strong thunderstorm,\ncapable of producing winds to 30 knots.', '', 'Marine Weather Statement'), 'Strong thunderstorm');
  // Another product's news in the same headline is not its subject (a real one).
  assert.equal(about('* WHAT...Dangerous rip currents and breaking waves expected.', ['COASTAL FLOOD ADVISORY WILL EXPIRE AT NOON PST TODAY... ...BEACH HAZARDS STATEMENT IN EFFECT THROUGH LATE TONIGHT'],
    'Beach Hazards Statement'), 'Dangerous rip currents and breaking waves expected');
  // Every hazard the "* WHAT" line names, not only its first sentence's (a real one).
  assert.equal(about('* WHAT...Minor coastal flooding possible. Dangerous rip currents\nand breaking waves due to elevated surf expected.\n\n* WHERE...Beaches.', '', 'Beach Hazards Statement'),
    'Minor coastal flooding possible. Dangerous rip currents and breaking waves due to elevated surf expected');
  // …without the part about a product in effect, when it has one.
  assert.equal(about('* WHAT...Large breaking waves. The High Surf Warning remains in effect.', '', 'Beach Hazards Statement'), 'Large breaking waves');
  // A headline closed with two dots ends there all the same.
  assert.equal(about('...MINOR COASTAL FLOODING DURING HIGH TIDE.. ...HIGH SURF WARNING FOR NORTH SHORES...\n\nTides run high.', '', 'Coastal Flood Statement'), 'Minor Coastal Flooding During High Tide');
  // Only a "…Statement" needs one: other types say what they are, and their text may
  // open with a formality ("The following message is transmitted at the request of…").
  for (const event of ['Civil Emergency Message', 'Evacuation Immediate', 'Air Quality Alert', 'Hydrologic Outlook']) {
    assert.equal(about('The following message is transmitted at the request of the county.', '', event), '', event);
  }
  // Long ones end at a telling word; the chip on the map is shorter still.
  const long = about('Text.', 'POTENTIAL WINTER TRAVEL HAZARD FOR THE MOUNTAINS AND THE FOOTHILLS AS WELL AS THE PLAINS NORTH AND EAST OF THE CITY LATE THIS EVENING');
  assert.ok(long.length <= 111 && long.endsWith('…'), long);
  assert.equal(shortAlertLabel('Special Weather Statement', long), 'POTENTIAL WINTER TRAVEL…');
  assert.equal(shortAlertLabel('Special Weather Statement', 'Line of Strong Thunderstorms'), 'STRONG THUNDERSTORMS');
  assert.equal(shortAlertLabel('Marine Weather Statement', 'Strong Thunderstorm over the Waters'), 'STRONG THUNDERSTORM…', 'never ends at a little word');
  assert.equal(shortAlertLabel('Special Weather Statement'), 'WX STATEMENT', 'until its subject is known');
  assert.equal(shortAlertLabel('Special Weather Statement', 'Areas of dense fog have been reported'), 'DENSE FOG…');
  assert.equal(shortAlertLabel('Special Weather Statement', 'Thunderstorms no longer expected this evening'), 'THUNDERSTORMS NO LONGER…', 'keeps its "no"');
  // The danger, not only what brings it (a real one)…
  for (const cause of ['Rainfall will Continue to Lead', 'Heavy Rainfall will Lead']) {
    assert.equal(shortAlertLabel('Special Weather Statement', cause + ' to an Increased Threat of Landslides in Western Washington'), 'THREAT OF LANDSLIDES…');
  }
  assert.equal(shortAlertLabel('Special Weather Statement', 'Increased threat of landslides continues this week'), 'THREAT OF LANDSLIDES…');
  // …unless there is none, or it only comes on top of a hazard already named.
  assert.equal(shortAlertLabel('Special Weather Statement', 'Showers will end with no increased threat of flooding'), 'SHOWERS…');
  assert.equal(shortAlertLabel('Special Weather Statement', 'Rainfall is not expected to lead to an increased risk of flooding'), 'RAINFALL…');
  assert.equal(shortAlertLabel('Special Weather Statement', 'Drier weather will end the increased threat of landslides'), 'DRIER WEATHER…');
  assert.equal(shortAlertLabel('Special Weather Statement', 'Dense fog and an increased risk of slick roads'), 'DENSE FOG AND AN INCREASED…');
  assert.equal(shortAlertLabel('Special Weather Statement', 'Strong storms will move through tonight with an increased risk of flooding'), 'STRONG STORMS…');
  assert.equal(shortAlertLabel('Marine Weather Statement', 'Showers and thunderstorms over the harbor'), 'SHOWERS AND THUNDERSTORMS…');
  assert.equal(shortAlertLabel('Special Weather Statement', 'Showers and thunderstorms will bring gusty winds'), 'SHOWERS AND THUNDERSTORMS…', 'never only the showers');
  // These names say it better than the start of a sentence would ("INCREASED RISK…").
  assert.equal(shortAlertLabel('Rip Current Statement', 'Life-threatening rip currents'), 'RIP CURRENT STATEMENT');
  assert.equal(shortAlertLabel('Beach Hazards Statement', 'Increased risk for sneaker waves'), 'BEACH HAZARDS');
  // A type that names its hazard needs no subject; no text at all gives none (and no crash).
  assert.equal(about('A strong storm is near.', 'FLOOD WATCH IN EFFECT', 'Flood Watch'), '');
  assert.equal(about(null), '');
  assert.equal(alertSubject(undefined), '');
  assert.equal(alertSubject({ event: 'Special Weather Statement', parameters: null, description: '...' }), '');
});

test('a live alert takes what it is about from its NWS record', async () => {
  // A loaded record brings the whole answer (for the popup) and what it is about; the
  // list and the chips on the map are then redrawn to say it.
  const got = { alertRecordCache: new Map(), alertRecordInFlight: new Map(), alertRecordFailedAt: new Map(), ALERT_RECORD_CACHE_LIMIT: 9,
    setBoundedCache: (cache, key, value) => cache.set(key, value), isTrustedNwsApiUrl: () => true, redraws: 0,
    scheduleLiveBannerRefresh: () => { got.redraws++; },
    fetchJsonWithTimeout: async () => ({ response: { ok: true }, data: { properties: { event: 'Special Weather Statement',
      headline: 'H', description: 'A snow squall will affect the foothills.', areaDesc: 'Boulder' } } }) };
  assert.equal(await vm.runInNewContext(`${alertSubjectSource} async ${extractFunction('loadAlertRecord')} loadAlertRecord('s9', 'u')`, got), true);
  assert.deepEqual([got.alertRecordCache.get('s9').subject, got.alertRecordCache.get('s9').props.areaDesc, got.redraws], ['Snow squall', 'Boulder', 1]);
  assert.match(extractFunction('scheduleLiveBannerRefresh'), /renderLiveBanner\(\);\s*renderLiveLabels\(\);/);
  // The popup of a live alert: at once with what the map knows, then with that record —
  // unless another popup has taken its place.
  const pops = [];
  let arrived;
  const popKit = { livePopup: null, livePopupCapId: null, userMovedMap: false, map: {}, alertRecordCache: new Map(), liveAlertTextColor: () => 'red', fitAlertPopup() {},
    alertAreaPopupHtml: p => p.event + '|' + (p.description || ''), loadAlertRecord: () => new Promise(resolve => { arrived = resolve; }),
    L: { popup: options => { const pop = { options, setLatLng: () => pop, setContent: text => { pop.text = text; return pop; }, on() {}, openOn() {} }; pops.push(pop); return pop; } } };
  const openPop = vm.runInNewContext(`(${extractFunction('openLiveAlertPopup')})`, popKit);
  const statement = { prod_type: 'Special Weather Statement', cap_id: 's9', url: 'u' };
  openPop(statement, {}, {});
  assert.equal(pops[0].text, 'Special Weather Statement|');
  popKit.alertRecordCache.set('s9', { props: { event: 'Special Weather Statement', description: 'Snow squall' } });
  arrived(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pops[0].text, 'Special Weather Statement|Snow squall');
  assert.equal(pops[0].options.autoPan, true, 'the map makes room for the longer text');
  popKit.alertRecordCache.clear();
  openPop(statement, {}, {});
  popKit.userMovedMap = true;
  popKit.alertRecordCache.set('s9', { props: { event: 'moved', description: 'in time' } });
  arrived(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([pops[1].text, pops[1].options.autoPan], ['moved|in time', false], '…but never jumps back under the user');
  popKit.alertRecordCache.clear();
  openPop(statement, {}, {});
  popKit.livePopup = {};
  popKit.alertRecordCache.set('s9', { props: { event: 'late', description: 'late' } });
  arrived(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pops[2].text, 'Special Weather Statement|', 'a popup no longer shown is left alone');
  openPop(statement, {}, {});
  assert.equal(pops[3].text, 'late|late', 'a record already loaded is shown at once');
  // The searched area's own labels say it as well, and the highlight's.
  assert.match(extractFunction('drawAlertArea'), /shortAlertLabel\(p\.event, alertSubject\(p\)\)/);
  assert.match(html, /const event = \(card\.querySelector\('\.alert-about'\) \|\| card\.querySelector\('\.alert-event'\)\)\?\.textContent/);
});

test('alert times never invent an end and show a future start', () => {
  const helpers = `
    ${escapeHtmlSource}
    ${extractFunction('formatWhen')}
    ${extractFunction('alertEndText')}
    ${alertSubjectSource}`;
  const popup = vm.runInNewContext(`(() => { ${helpers} ${extractFunction('alertAreaPopupHtml')} return alertAreaPopupHtml; })()`, { Date });
  // A flood warning "until further notice": ends null, expires = next update.
  const flood = { event: 'Flood Warning', onset: '2026-10-01T08:00:00-05:00', ends: null,
                  expires: '2026-10-01T20:00:00-05:00' };
  const whenIn = vm.runInNewContext(`(() => { ${extractFunction('formatWhen')} return formatWhen; })()`, { Date });
  assert.match(popup(flood, 'red'), /&rarr; <b>further notice<\/b>/);
  // A set end is shown as-is.
  const ends = '2026-10-02T06:00:00-05:00';
  assert.ok(popup({ ...flood, ends }, 'red').includes(`&rarr; <b>${whenIn(ends)}</b>`));
  // A short statement without `ends` simply lasts until its message expires.
  const statement = popup({ ...flood, event: 'Special Weather Statement' }, 'red');
  assert.doesNotMatch(statement, /further notice|until/);
  assert.ok(statement.includes(whenIn(flood.expires)));
  // …and says what it is about right under its name (escaped: it comes from the feed).
  const about = popup({ ...flood, event: 'Special Weather Statement', description: 'Patchy <b>dense fog</b> will affect the valley.' }, 'red');
  assert.match(about, /Special Weather Statement<\/span>\s*<div class="wx-alert-pop-about">Patchy &lt;b&gt;dense fog&lt;\/b&gt;<\/div>/);
  assert.doesNotMatch(popup({ ...flood, description: 'The river is rising.' }, 'red'), /wx-alert-pop-about/);

  // Run the real banner: a warning starting tomorrow with no set end.
  const banner = { className: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0,
                   contains: () => false, querySelector: () => null, classList: { toggle() {}, contains: () => true } };
  const bannerCtx = {
    Date, String, Set, Map, alertBanner: banner, document: {}, alertBannerCollapsed: false,
    openAlertGroups: new Set(), openAlertCards: new Set(), alertRecordCache: new Map(),
    alertRecordWanted: new Set(['b']), alertRecordInFlight: new Map(), alertRecordFailedAt: new Map(),
    ALERT_CLASS_RANK: { crit: 0, warn: 1, watch: 2, info: 3 },
    ALERT_SEV_WEIGHT: {}, ALERT_URGENCY_WEIGHT: {}, ALERT_CERTAINTY_WEIGHT: {},
    liveAlertsOn: false, liveAlertColor: () => '#00FF7F'
  };
  const render = vm.runInNewContext(`(() => {
    ${helpers}
    ${extractFunction('alertClass')}
    ${extractFunction('compareAlertDanger')}
    ${extractFunction('sortAlerts')}
    ${extractFunction('alertWhenHtml')}
    ${extractFunction('alertPlacesText')}
    ${extractFunction('alertId')}
    ${extractFunction('alertAreaDesc')}
    ${extractFunction('alertAbout')}
    ${extractFunction('alertAboutHtml')}
    ${extractFunction('alertRecordPending')}
    ${extractFunction('alertSwatchHtml')}
    ${extractFunction('alertCardHtml')}
    ${extractFunction('alertGroupHtml')}
    ${extractFunction('alertBannerFocusKey')}
    ${extractFunction('updateAlertScrollHint')}
    ${extractFunction('renderAlertBanner')}
    return renderAlertBanner;
  })()`, bannerCtx);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  render([{ id: 'a', properties: { ...flood, onset: tomorrow } }]);
  assert.match(banner.innerHTML, /<span class="alert-when">from [^<]+<\/span> <span class="alert-when">until further notice<\/span>/);
  assert.equal(banner.className, 'visible expanded', 'expanded on arrival');
  assert.doesNotMatch(banner.innerHTML, /alert-swatch/, 'no map colour to match while live alerts are off');
  // With live alerts on, each alert's name carries its colour on the map (and in the key).
  bannerCtx.liveAlertsOn = true;
  render([{ id: 'a', properties: { ...flood, onset: tomorrow } }]);
  assert.match(banner.innerHTML, /<span class="alert-event"><span class="alert-swatch" aria-hidden="true" style="background:#00FF7F"><\/span>/);
  bannerCtx.liveAlertsOn = false;

  // Once the user collapses it, later renders (refreshes, new searches) keep it collapsed.
  bannerCtx.alertBannerCollapsed = true;
  render([{ id: 'a', properties: flood }]);
  assert.equal(banner.className, 'visible');
  assert.match(banner.innerHTML, /data-role="toggle" aria-expanded="false"/);
  // Live mode lists the alerts in view; their cards fetch the NWS text when opened.
  render([{ id: 'b', properties: { event: 'Flood Warning', ends: tomorrow,
    detailsUrl: 'https://api.weather.gov/alerts/urn:oid:x"><b>' } }], true);
  assert.match(banner.innerHTML, /1 alert in view · Flood Warning/);
  assert.match(banner.innerHTML, /<div class="alert-card-body" data-details-url="https:\/\/api\.weather\.gov\/alerts\/urn:oid:x&quot;&gt;&lt;b&gt;">/);
  assert.match(banner.innerHTML, /Loading the full NWS text…/);
  assert.match(banner.innerHTML, /<span class="alert-places">Finding the places…<\/span>/);
  // Only while its lookup is queued or running: otherwise no places line at all.
  bannerCtx.alertRecordWanted.clear();
  render([{ id: 'b', properties: { event: 'Flood Warning', ends: tomorrow,
    detailsUrl: 'https://api.weather.gov/alerts/urn:oid:x' } }], true);
  assert.doesNotMatch(banner.innerHTML, /Finding the places|alert-places/);
  // A card rebuilt after its lookup failed (none on its way) says so — not "Loading…".
  bannerCtx.alertRecordFailedAt.set('b', Date.now());
  render([{ id: 'b', properties: { event: 'Flood Warning', ends: tomorrow,
    detailsUrl: 'https://api.weather.gov/alerts/urn:oid:x' } }], true);
  assert.match(banner.innerHTML, /Couldn&#39;t load the details — close and reopen the card to try again\./);
  assert.doesNotMatch(banner.innerHTML, /Loading the full NWS text/);
  // …while one on its way still says "Loading…".
  bannerCtx.alertRecordWanted.add('b');
  render([{ id: 'b', properties: { event: 'Flood Warning', ends: tomorrow,
    detailsUrl: 'https://api.weather.gov/alerts/urn:oid:x' } }], true);
  assert.match(banner.innerHTML, /Loading the full NWS text…/);
  // A record that loaded without any text is done: it says so, never "Loading…".
  bannerCtx.alertRecordWanted.clear();
  bannerCtx.alertRecordFailedAt.clear();
  bannerCtx.alertRecordCache.set('b', { headline: '', detail: '', areaDesc: 'Denver' });
  render([{ id: 'b', properties: { event: 'Flood Warning', ends: tomorrow,
    detailsUrl: 'https://api.weather.gov/alerts/urn:oid:x' } }], true);
  assert.match(banner.innerHTML, /<p class="alert-desc">No further details were published for this alert\.<\/p>/);
  assert.doesNotMatch(banner.innerHTML, /data-details-url|Loading the full NWS text/);
  bannerCtx.alertRecordCache.delete('b');

  // A "…Statement" says what it is about: in the summary line and on its card…
  const sps = (id, hazard) => ({ id, properties: { id, event: 'Special Weather Statement', expires: tomorrow, areaDesc: 'Boulder',
    parameters: { NWSheadline: [hazard + ' WILL IMPACT BOULDER COUNTY UNTIL 6 PM MST'] } } });
  bannerCtx.alertBannerCollapsed = false;
  render([sps('s1', 'A STRONG THUNDERSTORM')]);
  assert.match(banner.innerHTML, /1 alert · Strong Thunderstorm<\/span>/);
  assert.match(banner.innerHTML, /<span class="alert-event">Special Weather Statement<\/span><span class="alert-about">Strong Thunderstorm<\/span>/);
  // …a group names the first few subjects (each once)…
  render([sps('s1', 'A STRONG THUNDERSTORM'), sps('s2', 'A SNOW SQUALL'), sps('s3', 'A SNOW SQUALL')]);
  assert.match(banner.innerHTML, /3 alerts<\/span><\/span><\/span><span class="alert-about">Strong Thunderstorm · Snow Squall<\/span>/);
  // …briefly…
  render([sps('s1', 'A STRONG THUNDERSTORM'), sps('s2', 'VERY DENSE FREEZING FOG WITH BLACK ICE ON BRIDGES AND UNTREATED COUNTY ROADS')]);
  assert.match(banner.innerHTML, /<span class="alert-about">Strong Thunderstorm · Very Dense Freezing Fog with Black Ice on Bridges…<\/span>/);
  // …and a live one takes it from its NWS record, once that is loaded.
  const live = { id: 's4', properties: { event: 'Special Weather Statement', expires: tomorrow, detailsUrl: 'https://api.weather.gov/alerts/s4' } };
  render([live], true);
  assert.match(banner.innerHTML, /1 alert in view · Special Weather Statement<\/span>/);
  assert.doesNotMatch(banner.innerHTML, /alert-about/);
  bannerCtx.alertRecordCache.set('s4', { headline: '', detail: 'Text', areaDesc: 'Boulder', subject: 'Snow Squall' });
  render([live], true);
  assert.match(banner.innerHTML, /1 alert in view · Snow Squall<\/span>/);
  assert.match(banner.innerHTML, /<span class="alert-about">Snow Squall<\/span>/);
  // (It comes from the feed: never as HTML.)
  bannerCtx.alertRecordCache.set('s4', { headline: '', detail: 'Text', areaDesc: 'Boulder', subject: '<img src=x>' });
  render([live], true);
  assert.match(banner.innerHTML, /<span class="alert-about">&lt;img src=x&gt;<\/span>/);
  assert.doesNotMatch(banner.innerHTML, /<img/);
  bannerCtx.alertRecordCache.delete('s4');

  // Where each alert applies is on its header; same-type alerts fold into one
  // group row (count, shared time, their places) that opens to their cards, each
  // opening first to "Show this area on the map" for that one alert (no
  // group-wide zoom); a type with one alert stays a plain card. The banner ends
  // with the "more below" bar shown while the list continues.
  bannerCtx.alertBannerCollapsed = false;
  const heat = (id, area) => ({ id, properties: { id, event: 'Extreme Heat Warning', severity: 'Severe',
    ends: tomorrow, areaDesc: area } });
  render([heat('h1', 'Pima; Pinal'), heat('h2', 'Maricopa'), heat('h3', 'Yuma; La Paz'),
          { id: 'a1', properties: { id: 'a1', event: 'Heat Advisory', ends: tomorrow, areaDesc: 'Mohave' } }]);
  const out = banner.innerHTML;
  assert.match(out, /4 alerts · Extreme Heat Warning/);
  assert.match(out, /<div class="alert-group alert-\w+" data-group="Extreme Heat Warning">/);
  assert.match(out, /<span class="alert-group-count"><span aria-hidden="true">×3<\/span><span class="sr-only">3 alerts<\/span><\/span>/);
  assert.match(out, /<span class="alert-places">Pima · Pinal · Maricopa \+2 more<\/span>/);
  assert.doesNotMatch(out, /zoom-group|Show all/);
  assert.equal((out.match(/data-role="card"/g) || []).length, 4, 'every alert keeps its own card');
  assert.match(out, /data-alert-id="a1"[\s\S]*?<span class="alert-places">Mohave<\/span>/);
  assert.equal((out.match(/<div class="alert-card-body"><button class="alert-zoom" type="button" data-role="zoom">📍 Show this area on the map<\/button>/g) || []).length, 4);
  assert.doesNotMatch(out, /data-group="Heat Advisory"/, 'a single alert is a plain card');
  assert.match(out, /<div class="alert-more" aria-hidden="true">▾ More alerts below<\/div>$/);
  // Background record loads: one request per alert at a time (an opened card
  // shares it), and a failed one rests for 5 minutes before the loader retries.
  const load = extractFunction('loadAlertRecord');
  assert.match(load, /if \(alertRecordInFlight\.has\(id\)\) return alertRecordInFlight\.get\(id\);/);
  // A failed lookup redraws the list too, so no header keeps "Finding the places…".
  assert.match(load, /setBoundedCache\(alertRecordFailedAt, id, Date\.now\(\), ALERT_RECORD_CACHE_LIMIT\);[\s\S]*?scheduleLiveBannerRefresh\(\);\s*return false;/);
  assert.match(extractFunction('queueAlertRecords'), /Date\.now\(\) - \(alertRecordFailedAt\.get\(id\) \?\? -Infinity\) < ALERT_RECORD_RETRY_MS/);
  // No record to load (blank or foreign link): never queued, so never "Finding the places…".
  assert.match(extractFunction('queueAlertRecords'), /if \(!isTrustedNwsApiUrl\(url, '\/alerts\/'\)\) continue;/);
  // Live records: always the same top 60 alerts — not the next 60 each time a
  // record arrives (which never ends past the cache's size) — and the statements,
  // which say what they are about even while the list is folded away.
  const prefetch = { liveAlertsOn: true, alertBannerCollapsed: false, asked: [], alertRecordCache: new Map(),
    queueAlertRecords: items => { prefetch.asked = [...new Set(Array.from(items, item => item.id))]; }, sortAlerts: list => list };
  prefetch.liveBannerFeatures = [...Array(100).keys()].map(i => ({ id: 'w' + i, properties: { event: 'Flood Warning', detailsUrl: 'u' } }))
    .concat({ id: 's1', properties: { event: 'Marine Weather Statement', detailsUrl: 'u' } });
  vm.runInNewContext(`${html.match(/const LIVE_RECORDS_PREFETCH = .*/)[0]}
    ${extractFunction('typeNamesHazard')} ${extractFunction('alertId')}
    ${extractFunction('prefetchLiveAlertRecords')}; this.run = prefetchLiveAlertRecords;`, prefetch);
  prefetch.run();
  assert.deepEqual([prefetch.asked.length, prefetch.asked[0], prefetch.asked[59], prefetch.asked[60]], [61, 'w0', 'w59', 's1']);
  prefetch.alertBannerCollapsed = true;
  prefetch.run();
  assert.deepEqual(prefetch.asked, ['s1']);
  assert.match(extractFunction('loadAlertCardDetails'), /updateAlertScrollHint\(\);\s*\/\/ the card's new height/);
  // The bar says "More alerts below" only while another alert (a card or a group)
  // starts past the banner's bottom edge (under the bar's ~28 px); when only the rest
  // of the opened alert is left to scroll to, it says so. Cards in a closed group
  // (no boxes) don't count.
  const hint = (tops, { hidden = [] } = {}) => {
    const bar = { textContent: '▾ More alerts below' };
    const els = tops.map((top, i) => ({ getClientRects: () => (hidden.includes(i) ? [] : [{}]), getBoundingClientRect: () => ({ top }) }));
    const classes = new Set(['expanded']);
    const ctx = { alertBanner: {
      scrollHeight: 900, clientHeight: 400, scrollTop: 0,
      classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
      querySelector: sel => (sel === '.alert-more' ? bar : null),
      querySelectorAll: () => els,
      getBoundingClientRect: () => ({ bottom: 500 }) } };
    vm.runInNewContext(`${extractFunction('updateAlertScrollHint')} updateAlertScrollHint();`, ctx);
    return [classes.has('has-more'), bar.textContent];
  };
  assert.deepEqual(hint([100, 300, 520]), [true, '▾ More alerts below'], 'a card starts below the edge');
  assert.deepEqual(hint([100, 300, 480]), [true, '▾ More alerts below'], 'one starts under the bar');
  assert.deepEqual(hint([100, 300]), [true, '▾ More of this alert below'], 'only the opened card\'s text is left');
  assert.deepEqual(hint([100, 300, 520], { hidden: [2] }), [true, '▾ More of this alert below'], 'a closed group\'s card is no alert below');
  // "Show this area on the map" then picks the area out once the map has landed
  // (a newer zoom wins): glow, moving dashed outline, a flash and its name — gone
  // after a few seconds or at a click on the map, and never taking clicks.
  const zoom = extractFunction('zoomToAlert');
  assert.match(zoom, /const seq = \+\+alertFocusSeq;[\s\S]*if \(shown \|\| seq !== alertFocusSeq\) return;[\s\S]*showAlertFocus\(shapes, label, center\);/);
  // (Listening only once the short flight has begun: a glide it cuts short ends
  // with a "moveend" of its own.)
  assert.match(zoom, /map\.flyToBounds\(bounds, \{ \.\.\.options, duration: ALERT_FOCUS_FLIGHT_S \}\);[\s\S]*?map\.once\('moveend', show\);/);
  assert.match(html, /const ALERT_FOCUS_FLIGHT_S = 0\.6;/);
  // Its zoom is the app's choice, not the user's: the next search may zoom out from it.
  assert.match(zoom, /shown = true;\s*appZoom = map\.getZoom\(\);/);
  // On phones (the banner a strip across the top) the open list would cover the
  // area: it folds first — not remembered for reloads — and the room left for the
  // banner is measured after.
  assert.match(zoom, /let box = alertBanner\.getBoundingClientRect\(\);\s*const column = [^\n]*\n[\s\S]*?if \(!column && alertBanner\.classList\.contains\('expanded'\)\) \{\s*setAlertBannerExpanded\(false, false\);\s*box = alertBanner\.getBoundingClientRect\(\);\s*\}\s*const topLeft = column/);
  const classes = new Set(['visible', 'expanded']), attrs = {}, stored = {};
  const bannerKit = { alertBannerCollapsed: false, liveAlertsOn: false, ALERT_BANNER_COLLAPSED_KEY: 'k', hints: 0, focused: 0,
    document: { activeElement: 'a card' },
    alertBanner: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
                   contains: el => el === 'a card',
                   querySelector: () => ({ setAttribute: (k, v) => { attrs[k] = v; }, focus: () => { assert.ok(classes.has('expanded'), 'before its card is hidden'); bannerKit.focused++; } }) },
    localStorage: { setItem: (k, v) => { stored[k] = v; } } };
  const fold = vm.runInNewContext(`${extractFunction('setAlertBannerExpanded')}
    function updateAlertScrollHint() { hints++; }
    () => setAlertBannerExpanded(false, false)   // folded for the user (Show this area on the map)`, bannerKit);
  fold();
  assert.equal(classes.has('expanded'), false);
  assert.equal(attrs['aria-expanded'], 'false');
  assert.equal(bannerKit.alertBannerCollapsed, true, 'later renders keep it folded');
  assert.deepEqual(Object.keys(stored), [], 'but a reload brings back the user\'s own setting');
  assert.equal(bannerKit.hints, 1);
  assert.equal(bannerKit.focused, 1, 'keyboard focus in the list goes to its summary button');
  bannerKit.document.activeElement = 'the map';
  fold();
  assert.equal(bannerKit.focused, 1, 'focus elsewhere is left alone');
  // The summary button is the user's own choice: remembered.
  assert.match(html, /if \(role === 'toggle'\) \{\s*setAlertBannerExpanded\(!alertBanner\.classList\.contains\('expanded'\), true\);/);
  // A new search takes it away too.
  assert.match(extractFunction('loadStationsAt'), /clearStations\(\);\s*clearAlertFocus\(\);/);
  const focus = extractFunction('showAlertFocus');
  assert.match(focus, /className: 'alert-focus-halo'[\s\S]*className: 'alert-focus-line'[\s\S]*dashArray: '10 8'/);
  assert.match(focus, /map\.on\('click', clearAlertFocus\);[\s\S]*alertFocusPanes\.forEach\(pane => pane\.classList\.add\('fading'\)\);[\s\S]*setTimeout\(clearAlertFocus, ALERT_FOCUS_FADE_MS\)/);
  assert.match(focus, /pane: 'alertFocusLabel'/);
  assert.match(extractFunction('clearAlertFocus'), /alertFocusSeq\+\+;[\s\S]*alertFocusLayer\.clearLayers\(\);[\s\S]*map\.off\('click', clearAlertFocus\);/);
  assert.match(html, /\.leaflet-alertFocus-pane,\s*\.leaflet-alertFocusLabel-pane \{ pointer-events: none; transition: opacity 0\.8s ease; \}/);
  // What the user opened stays open when the list is rebuilt.
  bannerCtx.openAlertGroups.add('Extreme Heat Warning');
  bannerCtx.openAlertCards.add('h2');
  render([heat('h1', 'Pima'), heat('h2', 'Maricopa')]);
  assert.match(banner.innerHTML, /<div class="alert-group alert-\w+ open"/);
  assert.match(banner.innerHTML, /<div class="alert-card alert-\w+ open" data-alert-id="h2">/);
});

test('the hidden toast never makes the page taller than the window', () => {
  // An absolute box parked 80px below the screen let focus() scroll the whole app.
  assert.match(html, /#toast \{[^}]*position: fixed;/);
});

test('vendored Leaflet and its license match the pinned release', () => {
  const digest = value => createHash('sha256').update(value).digest('base64');
  assert.equal(digest(leafletCss), 'p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=');
  assert.equal(digest(leafletJs), '20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=');
  assert.equal(digest(layersImage), 'Hbvp0CjikvNvy6j4s6KNXokydU/CIVuaxp5M3s9RB8Y=');
  assert.equal(digest(layersRetinaImage), 'Bm2sqFDY/77wB68AsG6sABVyje4nnFHzy2xxbffELt8=');
  assert.equal(digest(markerImage), 'V0w6XMqF9BFAhbaEFZbWLwDXyJLHsD8oy/owHesdxDc=');
  assert.match(leafletJs.slice(0, 200), /Leaflet 1\.9\.4/);
  assert.equal(leafletSourceMap.version, 3);
  assert.ok(leafletSourceMap.sources.includes('../src/map/Map.js'));
  assert.match(leafletLicense, /BSD 2-Clause License/);
  assert.match(leafletLicense, /Copyright \(c\) 2010-2023, Volodymyr Agafonkin/);
  assert.match(leafletLicense, /Redistributions of source code must retain/);
  assert.match(leafletLicense, /THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"/);
  assert.match(html, /href="\.\/leaflet\.css"/);
  assert.match(html, /src="\.\/leaflet\.js"/);
  assert.match(html, /href="\.\/LEAFLET-LICENSE\.txt"[^>]*rel="license noopener"/);
  assert.doesNotMatch(html, /unpkg\.com\/leaflet/);
});

test('alert popup opens only on click and keeps readable typography', () => {
  const addGeometry = extractFunction('addAlertGeometryToMap');
  assert.match(addGeometry, /className: 'wx-alert-area'/);
  assert.match(addGeometry, /layer\.bindPopup\(/);
  assert.doesNotMatch(addGeometry, /layer\.on\(/);
  assert.doesNotMatch(addGeometry, /mouseover|mouseout|pointerleave|popupPinned/);
  assert.doesNotMatch(html, /alertPopupDismissedAt|alertPopupHoverSuppressed|shouldSuppressAlertPopupHover/);
  assert.match(html, /\.wx-alert-pop-head \{ font-size: 0\.875rem/);
  assert.match(html, /\.wx-alert-pop-area \{ font-size: 0\.85rem/);
  assert.match(html, /\.wx-alert-popup \.leaflet-popup-tip \{[^}]*pointer-events:\s*none/s,
    'the decorative tip must not intercept an exact second click at the popup anchor');
  assert.match(html, /\.wx-alert-popup a\.leaflet-popup-close-button:focus-visible/);
});

test('alert banner text is phone-readable and NWS hard wraps are unwrapped', () => {
  // Banner body text must stay at least as large as the alert-area popup text.
  assert.match(html, /\.alert-desc \{[^}]*font-size: 0\.85rem/s);
  assert.match(html, /\.alert-headline \{[^}]*font-size: 0\.9rem/s);

  const unwrapAlertText = vm.runInNewContext(`(${extractFunction('unwrapAlertText')})`);
  // Typical NWS product: lines wrapped mid-sentence, paragraphs split by blank lines.
  const raw = '* WHAT...Southwest winds 15 to 25 mph with gusts up to 45 mph\r\n' +
    'expected.\r\n\r\n* WHERE...Portions of central and\n  eastern Virginia.\n\n\n' +
    'Use extra caution\nwhen driving.\n* Secure outdoor objects.';
  assert.equal(unwrapAlertText(raw),
    '* WHAT...Southwest winds 15 to 25 mph with gusts up to 45 mph expected.\n\n' +
    '* WHERE...Portions of central and eastern Virginia.\n\n' +
    'Use extra caution when driving.\n* Secure outdoor objects.');
  assert.equal(unwrapAlertText(null), '');
  // A word wrapped at its hyphen is joined whole; "north- and east-facing" keeps its space.
  assert.equal(unwrapAlertText('Highest surf on west-\nfacing beaches, north-\nand east-facing ones.'),
    'Highest surf on west-facing beaches, north- and east-facing ones.');
  // The NWS "&&" end-of-section marker is not shown to readers.
  assert.equal(unwrapAlertText('Stay indoors.\n\n&&\n\nMore later.'), 'Stay indoors.\n\nMore later.');

  // The banner must unwrap both parts before joining them.
  assert.match(extractFunction('alertCardHtml'), /\.map\(unwrapAlertText\)/);
});

test('alert popup selection toggles, switches areas, and closes on click-away or Escape', () => {
  let activePopup = null;
  let closeCount = 0;
  // The handlers ask which popup is open (tracked state), never the DOM.
  const openAlertPopupElement = () => activePopup;
  const mapStub = { closePopup: () => { closeCount++; } };
  const activeAreaElement = {};
  const siblingAreaElement = {};
  const differentAreaElement = {};
  const activeAlertAreaOwner = {};
  const differentAlertAreaOwner = {};
  const alertAreaOwners = new WeakMap([
    [activeAreaElement, activeAlertAreaOwner],
    [siblingAreaElement, activeAlertAreaOwner],
    [differentAreaElement, differentAlertAreaOwner]
  ]);
  const clickAway = new Function('openAlertPopupElement', 'map', 'alertAreaOwners', 'activeAlertAreaOwner', 'livePopup', `
    ${extractFunction('endsMapDrag')}
    ${extractFunction('handleAlertPopupClickAway')}
    return handleAlertPopupClickAway;
  `)(openAlertPopupElement, mapStub, alertAreaOwners, activeAlertAreaOwner, null);

  const makeEvent = ({ insidePopup = false, alertArea = null } = {}) => ({
    target: {
      insidePopup,
      closest: selector => selector === '.wx-alert-area' ? alertArea : null
    },
    propagationStopped: false,
    stopPropagation() { this.propagationStopped = true; }
  });

  // With no popup, an area click must continue to Leaflet and open it normally.
  const initialAreaClick = makeEvent({ alertArea: activeAreaElement });
  clickAway(initialAreaClick);
  assert.equal(closeCount, 0);
  assert.equal(initialAreaClick.propagationStopped, false);

  activePopup = { contains: target => target.insidePopup };
  const insideClick = makeEvent({ insidePopup: true });
  clickAway(insideClick);
  assert.equal(closeCount, 0);

  const sameAreaClick = makeEvent({ alertArea: activeAreaElement });
  clickAway(sameAreaClick);
  assert.equal(closeCount, 1);
  assert.equal(sameAreaClick.propagationStopped, true);

  // One logical NWS alert can render as several SVG paths (for example, a
  // collection of county zones). Clicking any sibling path must still toggle it.
  const siblingAreaClick = makeEvent({ alertArea: siblingAreaElement });
  clickAway(siblingAreaClick);
  assert.equal(closeCount, 2);
  assert.equal(siblingAreaClick.propagationStopped, true);

  // A different area click must reach Leaflet, which atomically replaces the old
  // popup and anchors the new one at this click location.
  const differentAreaClick = makeEvent({ alertArea: differentAreaElement });
  clickAway(differentAreaClick);
  assert.equal(closeCount, 2);
  assert.equal(differentAreaClick.propagationStopped, false);

  const ordinaryClickAway = makeEvent();
  clickAway(ordinaryClickAway);
  assert.equal(closeCount, 3);
  assert.equal(ordinaryClickAway.propagationStopped, false);

  const handleEscape = new Function('openAlertPopupElement', 'map', `
    ${extractFunction('handleAlertPopupEscape')}
    return handleAlertPopupEscape;
  `)(openAlertPopupElement, mapStub);
  const keyEvent = key => ({ key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
  handleEscape(keyEvent('Enter'));
  assert.equal(closeCount, 3);
  const consumed = keyEvent('Escape');
  handleEscape(consumed);
  assert.equal(closeCount, 4);
  // Closing the popup consumes the key, so pin mode's Escape handler skips it.
  assert.equal(consumed.defaultPrevented, true);
  activePopup = null;
  const unused = keyEvent('Escape');
  handleEscape(unused);
  assert.equal(closeCount, 4);
  assert.equal(unused.defaultPrevented, false);
  assert.match(html, /e\.key === 'Escape' && tapModeActive && !e\.defaultPrevented/);

  assert.match(html, /document\.addEventListener\('click', handleAlertPopupClickAway, \{ capture: true \}\)/);
  assert.match(html, /document\.addEventListener\('keydown', handleAlertPopupEscape\)/);
  const addGeometry = extractFunction('addAlertGeometryToMap');
  assert.match(addGeometry, /alertAreaOwners\.set\(areaElement, layer\)/);
  assert.match(addGeometry, /activeAlertAreaOwner = layer/);
  assert.match(addGeometry, /areaLayer\.on\('popupopen'/);
  assert.match(addGeometry, /areaLayer\.on\('popupclose'/);

  // Leaflet wraps a GeoJSON GeometryCollection in an intermediate FeatureGroup.
  // Every nested Path must be associated with the one logical alert owner.
  const firstAreaElement = {};
  const secondAreaElement = {};
  const tooltipBindings = [];
  const makeAreaPath = element => {
    const handlers = {};
    return {
      handlers,
      bindTooltip: () => { tooltipBindings.push(element); },
      getElement: () => element,
      on: (eventName, handler) => { handlers[eventName] = handler; }
    };
  };
  const firstAreaPath = makeAreaPath(firstAreaElement);
  const secondAreaPath = makeAreaPath(secondAreaElement);
  const nestedGeometryLayer = {
    eachLayer: visitor => [firstAreaPath, secondAreaPath].forEach(visitor)
  };
  const logicalAlertLayer = {
    bindPopup() {},
    eachLayer: visitor => visitor(nestedGeometryLayer)
  };
  const nestedAreaOwners = new WeakMap();
  const trackedAreas = [];
  const geometryHarness = new Function(
    'L', 'alertAreaGroup', 'alertAreaLayers', 'alertAreaOwners',
    'alertAreaPopupHtml', 'escapeHtml', 'restackAlertAreaLayers',
    'activeAlertAreaOwner', `
      ${addGeometry}
      return {
        addAlertGeometryToMap,
        getActiveOwner: () => activeAlertAreaOwner
      };
    `
  )(
    { geoJSON: () => logicalAlertLayer },
    { addLayer() {} },
    trackedAreas,
    nestedAreaOwners,
    () => '',
    value => value,
    () => {},
    null
  );

  assert.doesNotThrow(() => geometryHarness.addAlertGeometryToMap(
    { type: 'GeometryCollection', geometries: [] }, {}, '#00d4ff', 'WATCH'
  ));
  assert.equal(nestedAreaOwners.get(firstAreaElement), logicalAlertLayer);
  assert.equal(nestedAreaOwners.get(secondAreaElement), logicalAlertLayer);
  assert.deepEqual(tooltipBindings, [firstAreaElement],
    'one logical alert should render one permanent label, not one per child zone');
  firstAreaPath.handlers.popupopen();
  assert.equal(geometryHarness.getActiveOwner(), logicalAlertLayer);
  firstAreaPath.handlers.popupclose();
  assert.equal(geometryHarness.getActiveOwner(), null);
  // One Leaflet can draw but not label (an empty part) is kept track of all the same,
  // or nothing would ever take it off the map again.
  firstAreaPath.bindTooltip = () => { throw new Error('latlngs not passed'); };
  assert.throws(() => geometryHarness.addAlertGeometryToMap({ type: 'MultiPolygon', coordinates: [] }, {}, 0, 'WATCH', false));
  assert.deepEqual(trackedAreas.map(entry => entry.complete), [true, false], 'and whether an outline is missing');
});

test('watches rank below warnings even when the NWS rates them Extreme', () => {
  const alertClass = vm.runInNewContext(`(${extractFunction('alertClass')})`);
  // Live NWS data rates Tornado Watch "Extreme" and Flood Watch "Severe".
  assert.equal(alertClass({ event: 'Tornado Watch', severity: 'Extreme' }), 'watch');
  assert.equal(alertClass({ event: 'Flood Watch', severity: 'Severe' }), 'watch');
  assert.equal(alertClass({ event: 'Flood Warning', severity: 'Severe' }), 'warn');
  assert.equal(alertClass({ event: 'Tornado Warning', severity: 'Extreme' }), 'crit');
  assert.equal(alertClass({ event: 'Extreme Cold Statement', severity: 'Severe' }), 'warn');
  assert.equal(alertClass({ event: 'Wind Advisory', severity: 'Moderate' }), 'info');
});

test('alert areas stack smaller footprints on top and use danger to break area ties', () => {
  const factory = new Function(`
    const ALERT_CLASS_RANK = { crit: 0, warn: 1, watch: 2, info: 3 };
    const ALERT_SEV_WEIGHT = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 };
    const ALERT_URGENCY_WEIGHT = { Immediate: 0, Expected: 1, Future: 2, Past: 3, Unknown: 4 };
    const ALERT_CERTAINTY_WEIGHT = { Observed: 0, Likely: 1, Possible: 2, Unlikely: 3, Unknown: 4 };
    ${extractFunction('alertClass')}
    ${extractFunction('compareAlertDanger')}
    ${extractFunction('alertGeometryArea')}
    const alertAreaSizes = new WeakMap();
    ${extractFunction('alertAreaSize')}
    ${extractFunction('compareAlertAreaStack')}
    return { alertGeometryArea, compareAlertAreaStack };
  `);
  const { alertGeometryArea, compareAlertAreaStack } = factory();
  const square = size => ({
    type: 'Polygon',
    coordinates: [[[0, 0], [size, 0], [size, size], [0, size], [0, 0]]]
  });
  const flashFloodWarning = {
    props: { event: 'Flash Flood Warning', severity: 'Severe' },
    geometry: square(10)
  };
  const floodWatch = {
    props: { event: 'Flood Watch', severity: 'Severe' },
    geometry: square(10)
  };
  assert.deepEqual(
    [flashFloodWarning, floodWatch].sort(compareAlertAreaStack),
    [floodWatch, flashFloodWarning],
    'danger priority must decide which equal-size footprint finishes on top'
  );

  const floodAdvisory = {
    props: { event: 'Flood Advisory', severity: 'Minor', urgency: 'Expected' },
    geometry: square(2)
  };
  assert.deepEqual(
    [floodAdvisory, floodWatch].sort(compareAlertAreaStack),
    [floodWatch, floodAdvisory],
    'the smaller advisory must remain clickable above a large watch'
  );

  const largeWarning = { props: { event: 'Flood Warning', severity: 'Severe' }, geometry: square(8) };
  const smallWarning = { props: { event: 'Flood Warning', severity: 'Severe' }, geometry: square(2) };
  assert.deepEqual(
    [smallWarning, largeWarning].sort(compareAlertAreaStack),
    [largeWarning, smallWarning],
    'smaller footprint must finish on top when danger priority is equal'
  );

  const futureWarning = {
    props: { event: 'Flood Warning', severity: 'Severe', urgency: 'Future' },
    geometry: square(8)
  };
  const immediateWarning = {
    props: { event: 'Flood Warning', severity: 'Severe', urgency: 'Immediate' },
    geometry: square(8)
  };
  assert.deepEqual(
    [immediateWarning, futureWarning].sort(compareAlertAreaStack),
    [futureWarning, immediateWarning],
    'greater urgency must decide which equal-size warning finishes on top'
  );

  const observedWarning = {
    props: { event: 'Flood Warning', severity: 'Severe', urgency: 'Immediate', certainty: 'Observed' },
    geometry: square(8)
  };
  const possibleWarning = {
    props: { event: 'Flood Warning', severity: 'Severe', urgency: 'Immediate', certainty: 'Possible' },
    geometry: square(8)
  };
  assert.deepEqual(
    [observedWarning, possibleWarning].sort(compareAlertAreaStack),
    [possibleWarning, observedWarning],
    'greater certainty must decide which otherwise-equal warning finishes on top'
  );

  const stableTieA = {
    props: { event: 'Coastal Flood Warning', severity: 'Severe', urgency: 'Immediate', certainty: 'Likely' },
    geometry: square(8)
  };
  const stableTieB = {
    props: { event: 'River Flood Warning', severity: 'Severe', urgency: 'Immediate', certainty: 'Likely' },
    geometry: square(8)
  };
  assert.notEqual(compareAlertAreaStack(stableTieA, stableTieB), 0,
    'equal-risk asynchronous layers need a stable final order');

  const polygonWithHole = {
    type: 'Polygon',
    coordinates: [square(10).coordinates[0], square(2).coordinates[0]]
  };
  assert.equal(alertGeometryArea(polygonWithHole), 96);

  const addGeometry = extractFunction('addAlertGeometryToMap');
  assert.match(addGeometry, /alertAreaLayers\.push/);
  assert.match(addGeometry, /restackAlertAreaLayers\(\)/);
});

test('nearby inline alert polygons are merged without adding unrelated regional alerts', async () => {
  const factory = new Function(`
    ${extractFunction('alertGeometryBounds')}
    ${extractFunction('pointInPolygon')}
    ${extractFunction('alertPolygons')}
    ${extractFunction('pointInAlertPolygon')}
    ${extractFunction('geometryIntersectsBounds')}
    ${extractFunction('mergeVisibleAlerts')}
    return { alertGeometryBounds, geometryIntersectsBounds, mergeVisibleAlerts };
  `);
  const { alertGeometryBounds, geometryIntersectsBounds, mergeVisibleAlerts } = factory();
  const polygon = (west, south, east, north) => ({
    type: 'Polygon',
    coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]]
  });
  const viewport = { west: -105.3, south: 39.5, east: -104.6, north: 40.1 };
  const pointWatch = { id: 'watch', properties: { event: 'Flood Watch' }, geometry: null };
  const nearbyAdvisory = {
    id: 'advisory', properties: { event: 'Flood Advisory' },
    geometry: polygon(-105.1, 39.7, -104.8, 40)
  };
  const farWarning = {
    id: 'far', properties: { event: 'Tornado Warning' },
    geometry: polygon(-101, 31, -100.5, 31.5)
  };
  const regionalZoneOnly = {
    id: 'zone-only', properties: { event: 'Wind Advisory' }, geometry: null
  };

  assert.deepEqual(alertGeometryBounds(nearbyAdvisory.geometry), {
    west: -105.1, south: 39.7, east: -104.8, north: 40
  });
  assert.equal(geometryIntersectsBounds(nearbyAdvisory.geometry, viewport), true);
  assert.equal(geometryIntersectsBounds(farWarning.geometry, viewport), false);

  const triangleOutsideViewport = {
    type: 'Polygon',
    coordinates: [[[0, 0], [4, 0], [0, 4], [0, 0]]]
  };
  assert.equal(
    geometryIntersectsBounds(triangleOutsideViewport, { west: 3, south: 3, east: 4, north: 4 }),
    false,
    'overlapping bounding boxes must not include a polygon that misses the viewport'
  );

  const viewportInsideHole = {
    type: 'Polygon',
    coordinates: [
      [[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]],
      [[-2, -2], [2, -2], [2, 2], [-2, 2], [-2, -2]]
    ]
  };
  assert.equal(
    geometryIntersectsBounds(viewportInsideHole, { west: -1, south: -1, east: 1, north: 1 }),
    false,
    'a viewport entirely inside a polygon hole must not include that alert'
  );

  const thinCrossingPolygon = polygon(-2, -0.1, 2, 0.1);
  assert.equal(
    geometryIntersectsBounds(thinCrossingPolygon, { west: -0.5, south: -0.5, east: 0.5, north: 0.5 }),
    true,
    'edge crossings must count even when neither shape contains a vertex of the other'
  );
  assert.deepEqual(
    mergeVisibleAlerts(
      [pointWatch],
      [pointWatch, nearbyAdvisory, farWarning, regionalZoneOnly],
      viewport
    ).map(alert => alert.id),
    ['watch', 'advisory']
  );

  const fetchAlerts = extractFunction('fetchAlerts');
  assert.match(fetchAlerts, /fetchPointAlerts/);
  assert.match(fetchAlerts, /fetchAlertState/);
  assert.match(fetchAlerts, /fetchStateAlerts/);
  assert.match(fetchAlerts, /mergeVisibleAlerts/);
  // The circle around a city on a state line: the alerts of both states count.
  const asked = [];
  const load = vm.runInNewContext(`(() => { ${extractFunction('stationState')} async ${fetchAlerts} return { fetchAlerts, stationState }; })()`, {
    fetchPointAlerts: async () => ['own'], fetchAlertState: async () => 'MO',
    fetchStateAlerts: async states => { asked.push(states); return null; }, mergeVisibleAlerts: () => []
  });
  const states = ['MOC047', 'KSC091', 'KSC045'].map(county =>
    load.stationState({ properties: { county: 'https://api.weather.gov/zones/county/' + county } }));
  assert.deepEqual(states, ['MO', 'KS', 'KS']);
  assert.equal(load.stationState({ properties: {} }), '');
  assert.deepEqual([...await load.fetchAlerts(39.1, -94.58, { states })], ['own']);
  await load.fetchAlerts(39.1, -94.58, {});
  await load.fetchAlerts(39.1, -94.58, { states: ['KS'] });   // (the place's own state counts even with no station in it)
  assert.deepEqual(asked, ['KS,MO', 'MO', 'KS,MO']);
  assert.match(extractFunction('fetchStateAlerts'), /alerts\/active\?area=\$\{encodeURIComponent\(state\)\}/);
});

test('concurrent alert index lookups share one in-flight state request', async () => {
  let requestCount = 0;
  let resolveRequest;
  const pendingRequest = new Promise(resolve => { resolveRequest = resolve; });
  const harness = new Function('fetchJsonWithTimeout', `
    const stateAlertsCache = new Map();
    const stateAlertsRequests = new Map();
    const ALERTS_TTL_MS = 120000;
    const STATE_ALERTS_CACHE_LIMIT = 10;
    function setBoundedCache(cache, key, value) { cache.set(key, value); }
    ${extractFunction('isDisplayableAlert')}
    ${extractFunction('isAlertUnexpired')}
    async ${extractFunction('fetchStateAlerts')}
    return { fetchStateAlerts, pendingCount: () => stateAlertsRequests.size };
  `)(() => {
    requestCount++;
    return pendingRequest;
  });

  const first = harness.fetchStateAlerts('CO');
  const second = harness.fetchStateAlerts('CO');
  assert.equal(requestCount, 1);
  assert.equal(harness.pendingCount(), 1);

  const alert = { id: 'alert-1', properties: { event: 'Flood Advisory' } };
  resolveRequest({ response: { ok: true }, data: { features: [alert] } });
  assert.deepEqual(await first, [alert]);
  assert.deepEqual(await second, [alert]);
  assert.equal(harness.pendingCount(), 0);

  assert.match(html, /const pointAlertsRequests\s*= new Map\(\)/);
  assert.match(html, /const alertStateRequests\s*= new Map\(\)/);
});

test('alert feeds discard malformed feature entries at the network boundary', async () => {
  const validAlert = { id: 'valid', properties: { event: 'Flood Advisory' } };
  const harness = new Function('fetchJsonWithTimeout', `
    const pointAlertsCache = new Map();
    const pointAlertsRequests = new Map();
    const ALERTS_TTL_MS = 120000;
    const ALERTS_CACHE_LIMIT = 50;
    function setBoundedCache(cache, key, value) { cache.set(key, value); }
    ${extractFunction('isDisplayableAlert')}
    async ${extractFunction('fetchPointAlerts')}
    return { fetchPointAlerts };
  `)(async () => ({
    response: { ok: true, status: 200 },
    data: { features: [
      null, {}, { properties: null }, validAlert,
      // NWS test/exercise traffic must never be shown as a real alert.
      { id: 'test', properties: { event: 'Test Message', status: 'Test' } },
      { id: 'drill', properties: { event: 'Tornado Warning', status: 'Exercise' } }
    ] }
  }));

  assert.deepEqual(await harness.fetchPointAlerts(39.7, -105), [validAlert]);
});

test('cancelled alerts and border points are handled like the live NWS feed', () => {
  const isDisplayableAlert = vm.runInNewContext(`(${extractFunction('isDisplayableAlert')})`);
  // Real cancellation shape: still in /alerts/active, still named "Flood Watch".
  assert.equal(isDisplayableAlert({ properties: {
    event: 'Flood Watch', status: 'Actual', messageType: 'Alert', response: 'AllClear',
    urgency: 'Past', headline: 'The Flood Watch has been cancelled.' } }), false);
  assert.equal(isDisplayableAlert({ properties: { event: 'Tornado Warning', messageType: 'Cancel' } }), false);
  assert.equal(isDisplayableAlert({ properties: {
    event: 'Flood Watch', status: 'Actual', messageType: 'Update', response: 'Prepare' } }), true);

  // 42.0,-71.4 is in Rhode Island, but its nearest town is in Massachusetts.
  const pointStateCode = vm.runInNewContext(`(${extractFunction('pointStateCode')})`);
  assert.equal(pointStateCode({
    county: 'https://api.weather.gov/zones/county/RIC007',
    forecastZone: 'https://api.weather.gov/zones/forecast/RIZ001',
    relativeLocation: { properties: { state: 'MA' } } }), 'RI');
  assert.equal(pointStateCode({ relativeLocation: { properties: { state: 'CO' } } }), 'CO');
  assert.equal(pointStateCode({}), null);
});

test('a new area cancels zone lookups queued for the old one', async () => {
  const fetched = [];
  const harness = new Function('fetchJsonWithTimeout', `
    const zoneGeomCache = new Map();
    const ZONE_GEOM_CACHE_LIMIT = 200;
    const ZONE_FETCH_CONCURRENCY = 1;            // one at a time, so the rest queue
    const zoneFetchQueue = [];
    let zoneFetchActive = 0;
    function setBoundedCache(cache, key, value) { cache.set(key, value); }
    ${extractFunction('isTrustedNwsApiUrl')}
    ${extractFunction('drainZoneFetchQueue')}
    ${extractFunction('fetchZoneGeometry')}
    return { fetchZoneGeometry, cancelQueued: () => zoneFetchQueue.splice(0).forEach(t => t.cancel()),
             cached: url => zoneGeomCache.has(url) };
  `)(async url => { fetched.push(url); return { response: { ok: true }, data: { geometry: { type: 'Polygon' } } }; });

  const zone = n => `https://api.weather.gov/zones/forecast/Z${n}`;
  const first = harness.fetchZoneGeometry(zone(1));    // starts immediately
  const queued = harness.fetchZoneGeometry(zone(2));   // waits behind it
  harness.cancelQueued();
  assert.equal(await queued, undefined, 'a cancelled lookup resolves as a transient miss');
  assert.equal(harness.cached(zone(2)), false, 'and is not cached');
  await first;
  assert.deepEqual(fetched, [zone(1)]);
  assert.match(extractFunction('clearAlerts'), /zoneFetchQueue\.splice\(0\)\.forEach\(task => task\.cancel\(\)\)/);
});

test('alert cache expires before the next refresh tick', () => {
  // The cache clock starts when a fetch finishes, so a TTL equal to the refresh
  // interval would serve the previous result on every other tick.
  assert.match(html, /const ALERTS_TTL_MS = ALERTS_REFRESH_MS - 30 \* 1000;/);
  assert.match(extractFunction('loadAlertsForArea'), /setInterval\(refreshAlerts, ALERTS_REFRESH_MS\)/);
});

test('state-alert fallback is recent, unexpired, and limited to transient failures', async () => {
  let now = 200000;
  let responseStatus = 503;
  let responseFeatures = [];
  const activeAlert = { id: 'active', properties: { expires: new Date(300000).toISOString() } };
  const expiredAlert = { id: 'expired', properties: { expires: new Date(100000).toISOString() } };
  const staleAlerts = [activeAlert, expiredAlert];
  let requestCount = 0;
  const harness = new Function('fetchJsonWithTimeout', 'staleAlerts', 'Date', `
    const stateAlertsCache = new Map([['CO', { alerts: staleAlerts, ts: 1 }]]);
    const stateAlertsRequests = new Map();
    const ALERTS_TTL_MS = 120000;
    const STATE_ALERTS_STALE_MAX_MS = 1800000;
    const STATE_ALERTS_CACHE_LIMIT = 10;
    function setBoundedCache(cache, key, value) { cache.set(key, value); }
    ${extractFunction('isDisplayableAlert')}
    ${extractFunction('isAlertUnexpired')}
    async ${extractFunction('fetchStateAlerts')}
    return {
      fetchStateAlerts,
      cachedTimestamp: () => stateAlertsCache.get('CO').ts
    };
  `)(async () => {
    requestCount++;
    return {
      response: { ok: responseStatus === 200, status: responseStatus },
      data: { features: responseFeatures }
    };
  }, staleAlerts, { now: () => now, parse: Date.parse });

  const alerts = await harness.fetchStateAlerts('CO');
  assert.equal(requestCount, 1);
  assert.deepEqual(alerts, [activeAlert]);
  assert.equal(harness.cachedTimestamp(), 1,
    'stale data must remain expired so the next refresh retries the network');

  responseStatus = 404;
  assert.equal(await harness.fetchStateAlerts('CO'), null,
    'permanent client errors must not preserve an unverifiable regional feed');

  responseStatus = 503;
  now = 2000000;
  assert.equal(await harness.fetchStateAlerts('CO'), null,
    'even transient failures must not preserve regional data indefinitely');

  responseStatus = 200;
  responseFeatures = [null, {}, activeAlert];
  assert.deepEqual(await harness.fetchStateAlerts('CO'), [activeAlert],
    'successful state feeds must not cache malformed feature entries');
});

test('warning polygon containment excludes holes and non-warning products', () => {
  const factory = new Function(`
    ${extractFunction('pointInPolygon')}
    ${extractFunction('alertPolygons')}
    ${extractFunction('pointInAlertPolygon')}
    return { pointInAlertPolygon, alertPolygons };
  `);
  const { pointInAlertPolygon, alertPolygons } = factory();
  const outer = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
  const hole = [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]];
  assert.equal(pointInAlertPolygon(2, 2, [outer, hole]), true);
  assert.equal(pointInAlertPolygon(5, 5, [outer, hole]), false);
  assert.equal(pointInAlertPolygon(12, 5, [outer, hole]), false);
  assert.deepEqual(alertPolygons({ geometry: { type: 'Polygon', coordinates: [outer, hole] } }), [[outer, hole]]);

  const flagging = extractFunction('flagStationsInAlerts');
  assert.match(flagging, /event\.includes\('warning'\)/);
});

test('search URLs round-trip once-encoded and only after a successful lookup', () => {
  // Run the app's own pushQueryParam and read the URL back the way page load does.
  let written = '';
  const pushQueryParam = vm.runInNewContext(`(${extractFunction('pushQueryParam')})`, {
    URLSearchParams, String, Number,
    window: { location: { pathname: '/app/' }, history: { replaceState: (_s, _t, url) => { written = url; } } }
  });
  for (const value of ['300 E Green St, Pasadena, CA', '50% + rain & snow', 'Montréal']) {
    pushQueryParam('address', value, { lat: 39.7392, lon: -104.9903 });
    const link = new URLSearchParams(written.split('?')[1]);
    assert.equal(link.get('addr'), value);
    // …with the spot it was found at, so the link can't open another town's street.
    assert.deepEqual([link.get('lat'), link.get('long')], ['39.7392', '-104.9903']);
  }
  assert.match(html, /if \(lat && lon && !addr\) \{/);
  // The spot is used only when both numbers are whole: "104.9903W" read as +104.99 is China.
  const spotOf = (lat, lon) => { let place = 'none';
    vm.runInNewContext(`${extractFunction('normalizeSearchText')} ${extractFunction('detectInputType')} ${extractFunction('parseCoords')}
      ${html.match(/const said = [\s\S]*?: undefined\);/)[0]}`, { lat, lon, doSearch: known => { place = known && { ...known }; } });
    return place; };
  assert.deepEqual(spotOf('39.7392', '-104.9903'), { lat: 39.7392, lon: -104.9903 });
  for (const [lat, lon] of [['39.7392N', '104.9903W'], ['39,7', '-104,9'], ['95', '-104.9'], [null, null], ['39.7', '']]) {
    assert.equal(spotOf(lat, lon), undefined, lat + ' / ' + lon);
  }
  assert.doesNotMatch(html, /decodeURIComponent\(params|safeDecodeParam/);

  // Only a search that loaded stations may replace the shareable link.
  const search = extractFunction('doSearch');
  assert.match(search, /if \(await loadStationsAt\(place\.lat, place\.lon, gen\)\) pushQueryParam\(type, raw, place\);/);
  assert.match(extractFunction('triggerPinSearch'),
    /loadStationsAt\(lat, lng, gen\)\.then\(loaded => \{\s*if \(loaded\) pushQueryParam\('coords', coordStr, parseCoords\(coordStr\)\);/);
  assert.equal((html.match(/pushQueryParam\(/g) || []).length, 3, 'definition + the two guarded calls only');
  // …and broken ?zip / ?lat links are rejected instead of becoming address searches.
  assert.match(html, /if \(detectInputType\(zipInput\.value\) === 'zip'\) doSearch\(\);/);
});

test('longitudes from a neighbouring world copy are wrapped before use', () => {
  // Leaflet reports e.g. 261.6 after panning sideways; Photon (400) and NOAA (404) reject it.
  assert.match(extractFunction('doSearch'), /map\.getCenter\(\)\.wrap\(\)/);
  assert.match(extractFunction('placeDragPin'), /\(\{ lat, lng \} = L\.latLng\(lat, lng\)\.wrap\(\)\);/);
  assert.match(extractFunction('showSearchPin'), /getLatLng\(\)\.wrap\(\)/);
  assert.match(extractFunction('fetchSuggestions'), /map\.getCenter\(\)\.wrap\(\)/);
});

test('station panel state survives junk input and overlapping requests', () => {
  // A cleared interval field keeps the current rate instead of the fastest one.
  assert.match(html, /Number\.isNaN\(parsed\) \? refreshInterval \/ 1000/);
  // Only the open panel's request may clear the "refreshing" pulse.
  assert.match(extractFunction('refreshStationData'),
    /finally \{[\s\S]*?if \(isActiveStation\(stationId, generation\)\) dotEl\.classList\.remove\('refreshing'\);/);
  assert.doesNotMatch(html, /stationRefreshActivityCount/);
});

test('address lookup uses key-less Photon and keeps only US matches', async () => {
  // The Geocodio key prompt is gone for good, and any stored key is wiped on startup.
  assert.doesNotMatch(html, /api\.geocod\.io|modal-api-key|ensureGeocodioApiKey/);
  assert.match(html, /localStorage\.removeItem\('wxmap_geocodio_key'\)/);

  const requested = [];
  let features = [];
  // extractFunction() starts at the `function` keyword, so restore `async`.
  const addressViaPhoton = vm.runInNewContext(`(async ${extractFunction('addressViaPhoton')})`, {
    encodeURIComponent,
    Number,
    fetchJsonWithTimeout: async url => {
      requested.push(url);
      return { response: { ok: true }, data: { features } };
    }
  });

  // A foreign candidate ranked first must be skipped in favour of the US one.
  features = [
    { properties: { countrycode: 'FR' }, geometry: { coordinates: [2.35, 48.85] } },
    { properties: { countrycode: 'US' }, geometry: { coordinates: [-84.25, 38.21] } }
  ];
  const near = { lat: 39.74, lon: -104.99 };
  assert.deepEqual({ ...await addressViaPhoton('paris ky', near) }, { lat: 38.21, lon: -84.25 });
  assert.match(requested[0], /^https:\/\/photon\.komoot\.io\/api\/\?q=paris%20ky&/);
  // Results are biased toward the map, or common names return no US match at all.
  // …but only coarsely (1 decimal, about 11 km): never the exact position.
  assert.match(requested[0], /&lat=39\.7&lon=-105\.0$/);

  features = [{ properties: { countrycode: 'FR' }, geometry: { coordinates: [2.35, 48.85] } }];
  assert.equal(await addressViaPhoton('paris', near), null);
});

test('house numbers go to Nominatim first, names to Photon first, each backed by the other', async () => {
  // Photon misses most US house numbers (and can drop a house such as "1437 Bannock St …
  // 80202" entirely), while Nominatim has the Census ranges; Photon ranks names better.
  const make = ({ nominatim, photon }) => {
    const calls = [];
    const fn = new Function('fetchJsonWithTimeout', `
      ${html.match(/const HOUSE_NUMBER_RE = .*;/)[0]}
      async ${extractFunction('addressViaNominatim')}
      async ${extractFunction('addressViaPhoton')}
      async ${extractFunction('addressToCoords')}
      return addressToCoords;
    `)(async url => {
      const which = url.includes('nominatim') ? 'nominatim' : 'photon';
      calls.push({ which, url });
      const r = (which === 'nominatim' ? nominatim : photon)();
      return { response: { ok: r.ok !== false, status: r.status }, data: r.data };
    });
    return { fn, calls };
  };
  const house  = () => ({ data: [{ lat: '39.7392358', lon: '-104.9902510' }] });
  const street = () => ({ data: { features: [{ properties: { countrycode: 'US' }, geometry: { coordinates: [-104.99, 39.74] } }] } });
  const none   = { nominatim: () => ({ data: [] }), photon: () => ({ data: { features: [] } }) };
  const near   = { lat: 39.74, lon: -104.99 };

  // A house number: Nominatim's exact house, and Photon isn't asked at all.
  let s = make({ nominatim: house, photon: street });
  assert.deepEqual({ ...await s.fn('1437 Bannock St, Denver, Colorado, 80202', near) },
    { lat: 39.7392358, lon: -104.990251 });
  assert.deepEqual(s.calls.map(c => c.which), ['nominatim']);
  // US and territories only; the map bias is a coarse box, never the exact position.
  assert.match(s.calls[0].url, /&countrycodes=us,pr,vi,gu,as,mp&viewbox=-106\.0,40\.7,-104\.0,38\.7$/);

  // Nominatim ranks by fame: of its candidates, the one nearest the map wins
  // ("100 Main St" with the map on Denver: not Cambridge, MA). Bad rows are skipped.
  s = make({ nominatim: () => ({ data: [
    { lat: '42.36', lon: '-71.08' }, { lat: 'x', lon: '-105.0' }, { lat: '40.17', lon: '-105.10' },
    { lat: '39.61', lon: '-105.02' }] }), photon: street });
  assert.deepEqual({ ...await s.fn('100 Main St', near) }, { lat: 39.61, lon: -105.02 });
  assert.match(s.calls[0].url, /&limit=10&/);

  // A plain name: Photon first.
  s = make({ nominatim: house, photon: street });
  assert.deepEqual({ ...await s.fn('Bannock St, Denver', near) }, { lat: 39.74, lon: -104.99 });
  assert.deepEqual(s.calls.map(c => c.which), ['photon']);
  // "3rd Street" doesn't start with a house number; Queens' "37-12 75th St" does.
  s = make({ nominatim: house, photon: street });
  await s.fn('3rd Street, Boulder', near);
  assert.deepEqual(s.calls.map(c => c.which), ['photon']);
  s = make({ nominatim: house, photon: street });
  await s.fn('37-12 75th St, Queens, NY', near);
  assert.deepEqual(s.calls.map(c => c.which), ['nominatim']);
  s = make({ nominatim: house, photon: street });
  await s.fn('37‐12 75th St, Queens, NY', near);   // a pasted typographic hyphen
  assert.deepEqual(s.calls.map(c => c.which), ['nominatim']);
  // Detroit's "8 Mile Rd" is a road name, not house 8 on "Mile Rd"…
  s = make({ nominatim: house, photon: street });
  await s.fn('8 Mile Rd, Detroit', near);
  assert.deepEqual(s.calls.map(c => c.which), ['photon']);
  for (const road of ['12 Mile Road', '7 Mile, Detroit', '8 Mile', '8 Mile Ro', '8 Mile R']) {
    s = make({ nominatim: house, photon: street });
    await s.fn(road, near);
    assert.deepEqual(s.calls.map(c => c.which), ['photon'], road);
  }
  // …but a house on it still counts, and so does one on a street merely
  // starting with "Mile".
  for (const home of ['1200 8 Mile Rd, Detroit', '45 Mile Creek Rd, Old Lyme, CT', '8 Miles Ave']) {
    s = make({ nominatim: house, photon: street });
    await s.fn(home, near);
    assert.deepEqual(s.calls.map(c => c.which), ['nominatim'], home);
  }

  // Nothing at the first, or the first unreachable: the other one answers.
  s = make({ nominatim: () => ({ data: [] }), photon: street });
  assert.deepEqual({ ...await s.fn('1109 n highlnd st arlington va', near) }, { lat: 39.74, lon: -104.99 });
  assert.deepEqual(s.calls.map(c => c.which), ['nominatim', 'photon']);
  s = make({ nominatim: () => ({ ok: false, status: 429 }), photon: street });
  assert.ok(await s.fn('1600 Glenarm Pl', near));

  // Neither finds it → "not found"; a failure that may have hidden it → that failure.
  await assert.rejects(make(none).fn('99999 Nowhere Rd', near), /not found/);
  await assert.rejects(make({ ...none, nominatim: () => ({ ok: false, status: 503 }) }).fn('1 Main St', near),
    /request failed/);
});

test('address suggestions: US places from Photon, with the typed house number kept', async () => {
  const feature = (properties, coordinates = [-104.99, 39.74]) =>
    ({ properties: { countrycode: 'US', ...properties }, geometry: { coordinates } });
  let features = [];
  const requested = [];
  const fetchSuggestions = new Function('fetchJsonWithTimeout', 'map', `
    ${html.match(/const HOUSE_NUMBER_RE = .*;/)[0]}
    ${html.match(/const SUGGEST_MIN_CHARS = \d+;/)[0]}
    ${html.match(/const SUGGEST_MAX\s+= \d+;/)[0]}
    ${html.match(/const SUGGEST_US_BBOX = '[^']+';/)[0]}
    ${extractFunction('suggestionFromFeature')}
    async ${extractFunction('fetchSuggestions')}
    return fetchSuggestions;
  `)(async url => { requested.push(url); return { response: { ok: true }, data: { features } }; },
     { getCenter: () => ({ wrap: () => ({ lat: 39.7392, lng: -104.9903 }) }) });

  features = [
    feature({ type: 'street', osm_key: 'highway', name: 'Bannock Street', city: 'Denver', state: 'Colorado', postcode: '80204' }),
    // Photon lists one street per piece of road: shown once.
    feature({ type: 'street', osm_key: 'highway', name: 'Bannock Street', city: 'Denver', state: 'Colorado', postcode: '80204' }),
    feature({ type: 'house', osm_key: 'highway', osm_value: 'bus_stop', name: 'Bannock at 14th' }),        // stop: noise
    feature({ type: 'street', name: 'Bannock Street', countrycode: 'MX' }),                                // not US
    feature({ type: 'house', osm_key: 'tourism', name: 'Denver Zoo', housenumber: '2300',
      street: 'Steele Street', city: 'Denver', state: 'Colorado', postcode: '80205' }, [-104.95, 39.75]),
    feature({ type: 'city', osm_key: 'place', name: 'Golden', state: 'Colorado' }, [-105.22, 39.76])
  ];
  const list = await fetchSuggestions('1437 Bann');
  // The house number stays out of the request (it drowns Photon's street match);
  // the bias is coarse and the search box is the US.
  assert.match(requested[0], /\?q=Bann&limit=10&lang=en&lat=39\.7&lon=-105\.0&bbox=-180,15,-64,72$/);
  assert.deepEqual(list.map(s => s.text), [
    // Photon's postcode is for its piece of the street, not the house: left off.
    '1437 Bannock Street, Denver, Colorado',
    'Denver Zoo, 2300 Steele Street, Denver, Colorado 80205',
    'Golden, Colorado'
  ]);
  // The street still needs its house found (by the normal search); the rest are placed.
  assert.equal(list[0].place, null);
  assert.deepEqual({ ...list[1].place }, { lat: 39.75, lon: -104.95 });

  // "8 Mile" is the road's own name: the whole of it is asked for.
  features = [];
  await fetchSuggestions('8 Mile Rd');
  assert.match(requested.at(-1), /\?q=8%20Mile%20Rd&/);
  // Whether the 8 reads as a house number ("8 Mile Detroit") or not ("8 Mile Ro"),
  // the road is still the road — never "8 8 Mile Road" — while a house on it keeps
  // its own number.
  features = [feature({ type: 'street', name: '8 Mile Road', city: 'Detroit', state: 'Michigan', postcode: '48203' })];
  for (const typed of ['8 Mile Ro', '8 Mile Detroit']) {
    const [road] = await fetchSuggestions(typed);
    assert.equal(road.text, '8 Mile Road, Detroit, Michigan 48203', typed);
    assert.ok(road.place, typed);
  }
  // Half-typed, the road's whole name is asked for (so Photon finds 8 Mile, not 7 Mile)…
  await fetchSuggestions('8 Mile Ro');
  assert.match(requested.at(-1), /\?q=8%20Mile%20Ro&/);
  // …and OSM's "West 8 Mile Road" is that road too, not house 8 on it.
  features = [feature({ type: 'street', name: 'West 8 Mile Road', city: 'Ferndale', state: 'Michigan' })];
  const [west] = await fetchSuggestions('8 Mile Detroit');
  assert.equal(west.text, 'West 8 Mile Road, Ferndale, Michigan');
  assert.ok(west.place);
  features = [feature({ type: 'street', name: '8 Mile Road', city: 'Detroit', state: 'Michigan', postcode: '48203' })];
  const [onRoad] = await fetchSuggestions('1200 8 Mile');
  assert.equal(onRoad.text, '1200 8 Mile Road, Detroit, Michigan');
  assert.equal(onRoad.place, null);

  // Without a house number a street is placed directly; too little text asks nothing.
  features = [feature({ type: 'street', name: 'Glenarm Place', city: 'Denver', state: 'Colorado' })];
  assert.equal((await fetchSuggestions('Glenarm'))[0].main, 'Glenarm Place');
  assert.ok((await fetchSuggestions('Glenarm'))[0].place);
  requested.length = 0;
  assert.deepEqual(await fetchSuggestions('12 Gl'), []);
  assert.equal(requested.length, 0);
});

test('address suggestions: wiring, keyboard and stale answers', () => {
  // A combobox: the list is announced and steered from the field.
  assert.match(html, /role="combobox"\s+aria-autocomplete="list"\s+aria-expanded="false"\s+aria-controls="addr-suggest"/);
  assert.match(html, /<ul id="addr-suggest" role="listbox"[^>]*hidden><\/ul>/);
  assert.match(extractFunction('renderSuggestions'), /aria-activedescendant/);
  // Only addresses ask, after a pause; a newer keystroke, search or blur drops the answer.
  const onInput = html.slice(html.indexOf("zipInput.addEventListener('input'"));
  assert.match(onInput, /if \(detectInputType\(text\) !== 'address'\) \{ closeSuggestions\(\); return; \}/);
  assert.match(onInput, /if \(request !== suggestRequest \|\| document\.activeElement !== zipInput\) return;/);
  assert.match(extractFunction('closeSuggestions'), /clearTimeout\(suggestTimer\);\s*suggestTimer = 0;\s*suggestRequest\+\+;/);
  assert.match(extractFunction('doSearch'), /^function doSearch\(knownPlace\) \{\s*\/\/.*\s*closeSuggestions\(\);/);
  assert.match(html, /zipInput\.addEventListener\('blur', closeSuggestions\);/);
  // A click on a row lands before the field loses focus.
  assert.match(html, /suggestList\.addEventListener\('mousedown', e => e\.preventDefault\(\)\);/);
  // FIND must not hand its click event to doSearch as a place.
  assert.match(html, /searchBtn\.addEventListener\('click', \(\) => doSearch\(\)\);/);
  // Enter picks the highlighted row, else searches the text as typed.
  assert.match(html, /if \(suggestActive >= 0\) pickSuggestion\(suggestActive\);\s*else doSearch\(\);/);
  // A fresh answer drops a highlight moved through the old list meanwhile (it would
  // point past the new rows: a crash in renderSuggestions, and Enter doing nothing).
  assert.match(onInput, /suggestTimer = 0;[^\n]*\s*suggestions = list;[\s\S]{0,200}?suggestActive = -1;\s*renderSuggestions\(\);/);
  // Esc also stops a lookup that hasn't shown its list yet; a closed list leaves none pending.
  assert.match(html, /\} else if \(e\.key === 'Escape' && \(!suggestList\.hidden \|\| suggestTimer\)\) \{/);
  // A pin or Locate Me search replaces the field's text, so it closes the list too.
  assert.match(extractFunction('triggerPinSearch'), /closeSuggestions\(\);\s*zipInput\.value = coordStr;/);

  // Arrow keys cycle through the rows and back to "none" at either end.
  const move = vm.runInNewContext(`(() => {
    let suggestions = [1, 2, 3], suggestActive = -1;
    const renderSuggestions = () => {};
    ${extractFunction('moveSuggestionHighlight')}
    return step => { moveSuggestionHighlight(step); return suggestActive; };
  })()`);
  assert.deepEqual([1, 1, 1, 1, 1].map(step => move(step)), [0, 1, 2, -1, 0]);
  assert.deepEqual([-1, -1, -1].map(step => move(step)), [-1, 2, 1]);

  // The list hangs over the map: the header rises above the banners only while it's open.
  assert.match(html, /header:has\(#addr-suggest:not\(\[hidden\]\)\) \{ z-index: 1160; \}/);
});

test('address suggestions: a typing session, run for real', async () => {
  // The real input handler, closeSuggestions and arrow-key code, with the network
  // and the typing-pause timer under the test's control.
  const handlers = {};
  const zipInput = { value: '', addEventListener: (type, fn) => { handlers[type] = fn; } };
  const timers = new Map();
  let timerId = 0;
  const pending = [];   // suggestion requests still on their way: { text, answer }
  const ctx = vm.createContext({
    zipInput,
    suggestList: { hidden: true },
    document: { activeElement: zipInput },
    detectInputType: text => (/^\d{5}$/.test(text) ? 'zip' : 'address'),
    fetchSuggestions: text => new Promise(answer => pending.push({ text, answer })),
    setTimeout: fn => { timers.set(++timerId, fn); return timerId; },
    clearTimeout: id => timers.delete(id)
  });
  const start = html.indexOf("zipInput.addEventListener('input'");
  vm.runInContext(`
    ${html.match(/const SUGGEST_DELAY_MS\s+= \d+;/)[0]}
    let suggestTimer = 0, suggestRequest = 0, suggestions = [], suggestActive = -1;
    function renderSuggestions() { suggestList.hidden = !suggestions.length; }
    ${extractFunction('closeSuggestions')}
    ${extractFunction('moveSuggestionHighlight')}
    ${html.slice(start, html.indexOf("zipInput.addEventListener('blur'", start))}
    this.state = () => ({ pending: suggestTimer !== 0, rows: suggestions.length, active: suggestActive });
    this.move = moveSuggestionHighlight;
    this.blur = closeSuggestions;
  `, ctx);
  const type = text => { zipInput.value = text; handlers.input(); };
  // The typing pause ends: its request goes out (and waits in `pending`).
  const pause = () => { const [id, fn] = [...timers][timers.size - 1]; timers.delete(id); return fn(); };
  // A copy made here: objects from the vm context fail deepEqual's prototype check.
  const state = () => ({ ...ctx.state() });
  const rows = n => Array.from({ length: n }, (_, i) => ({ text: 'row ' + i }));

  type('Main');
  assert.equal(state().pending, true, 'a lookup waits for the typing pause');
  let done = pause();
  pending.shift().answer(rows(6));
  await done;
  assert.deepEqual(state(), { pending: false, rows: 6, active: -1 });

  // Typing on keeps the old list up; arrows move through it while the next loads.
  type('Main S');
  ctx.move(1); ctx.move(1); ctx.move(1);
  assert.equal(state().active, 2);
  done = pause();
  pending.shift().answer(rows(2));
  await done;
  assert.deepEqual(state(), { pending: false, rows: 2, active: -1 }, 'the old highlight must not survive');

  // An answer overtaken by newer typing is ignored; the newer lookup stays pending.
  type('Main St');
  const older = pause();
  type('Main Str');
  pending.shift().answer(rows(5));
  await older;
  assert.deepEqual(state(), { pending: true, rows: 2, active: -1 });
  done = pause();
  pending.shift().answer(rows(3));
  await done;
  assert.deepEqual(state(), { pending: false, rows: 3, active: -1 });

  // Leaving the field mid-lookup: the late answer never opens the list.
  type('Elm');
  done = pause();
  ctx.blur();
  pending.shift().answer(rows(4));
  await done;
  assert.deepEqual(state(), { pending: false, rows: 0, active: -1 });

  // Focus moved away without a blur reaching the field: the answer is still dropped.
  type('Oak');
  done = pause();
  ctx.document.activeElement = {};
  pending.shift().answer(rows(4));
  await done;
  assert.equal(state().rows, 0);
  ctx.document.activeElement = zipInput;

  // Turning the text into a ZIP cancels the lookup waiting for its pause, and
  // leaves nothing pending (so Esc isn't held back).
  type('Pine');
  assert.equal(state().pending, true);
  type('80202');
  assert.deepEqual(state(), { pending: false, rows: 0, active: -1 });
  assert.equal(timers.size, 0);
});

test('a found address is marked with the search pin', () => {
  const search = extractFunction('doSearch');
  assert.match(search, /if \(type === 'address'\) showSearchPin\(place\.lat, place\.lon\);\s*else removeDragPin\(\);/);
  // A picked suggestion that is already placed skips the second lookup, but still
  // shows the loading overlay like every other search.
  assert.match(search, /\} else if \(knownPlace\) \{[\s\S]{0,240}?showOverlay\([^)]*\);\s*place = knownPlace;/);
});

test('station panel shows readings promptly and formats them cleanly', () => {
  const toFixedClean = vm.runInNewContext(
    html.match(/const toFixedClean = (\(n, digits\) => \{[\s\S]*?\n\});/)[1]);
  assert.equal(toFixedClean(-0.04, 1), '0.0', 'tiny negatives must not render as "-0.0"');
  assert.equal(toFixedClean(-1.25, 1), '-1.3');

  // The (slow, separate) forecast lookup is not awaited by the refresh itself — see
  // the behavioural test 'a slow rain-chance lookup never holds up the next refresh'.
  assert.doesNotMatch(extractFunction('refreshStationData'), /await fetchForecastPoP/);
  assert.match(html, /const FORECAST_FAILURE_TTL_MS = 2 \* 60 \* 1000;/);

  // The refresh interval is clamped so setInterval can't overflow into a tight loop.
  assert.match(html, /id="interval-input"[\s\S]*?max="3600"/);
  assert.match(html, /const MAX_REFRESH_SECONDS = 3600;/);

  // Malformed station entries are skipped instead of aborting the whole plot.
  assert.match(extractFunction('plotStations'), /Number\.isFinite\(la\) && Number\.isFinite\(lng\)/);
});

test('every search path allocates or receives a generation before awaiting', () => {
  const search = extractFunction('doSearch');
  assert.ok(search.indexOf('const gen = ++searchGeneration') < search.indexOf('await zipToCoords'));
  assert.match(search, /loadStationsAt\(place\.lat, place\.lon, gen\)/);
  assert.match(search, /catch \(e\) \{\s*if \(gen !== searchGeneration\) return;/);

  // loadStationsAt never allocates its own generation: every caller passes one.
  const stationLoader = extractFunction('loadStationsAt');
  assert.match(stationLoader, /^function loadStationsAt\(lat, lon, gen\)/);
  assert.match(stationLoader, /const area = \+\+areaGeneration;/);
  assert.match(stationLoader, /if \(area !== areaGeneration\) return false;/);
  assert.match(stationLoader, /if \(mayUpdateSearchUi\(gen\)\) \{\s*settledSearch = searchGeneration;\s*setStatus\(/);
  assert.doesNotMatch(html, /loadStationsAt\(\s*\w+\s*,\s*\w+\s*\)/,
    'every call site must pass its pre-allocated generation');

  const locateHandler = html.slice(html.indexOf("fabLocate.addEventListener('click'"));
  assert.match(locateHandler, /locateGen  = \+\+searchGeneration;[\s\S]*?startLocating\(\);[\s\S]*?navigator\.geolocation\.getCurrentPosition/);
  // Pressed again while busy: a search made meanwhile no longer keeps its answer out.
  assert.match(locateHandler, /=== 'true'\) \{\s*if \(locateGen !== searchGeneration\) startLocating\(\);\s*return;/);
  // An address being typed when the answer comes in stays in the field.
  assert.match(locateHandler, /document\.activeElement === zipInput && typed !== locateText\) zipInput\.value = typed;/);
  // Every outcome (success, error, or the watchdog for a prompt that never answers)
  // releases the button first, then honours a newer search.
  assert.match(locateHandler, /function settle\(\) \{[\s\S]*?fabLocate\.removeAttribute\('aria-disabled'\);/);
  // A late success is still used (unless superseded); a late error is not re-reported.
  assert.match(locateHandler, /settle\(\);\s*if \(locateGen !== searchGeneration\) return;/);
  assert.match(locateHandler, /err => \{\s*if \(!settle\(\)\) return;\s*if \(locateGen !== searchGeneration\) return;/);
  assert.match(locateHandler, /const watchdog = setTimeout\(\(\) => \{\s*if \(!settle\(\) \|\| locateGen !== searchGeneration\) return;/);
});

test('a station that never reports says so and is not polled; the old time is cleared', async () => {
  // Runs the real panel code with a fake page, live timers and a scripted feed.
  function makePanel(fetchObservations, hidden = false) {
    const elements = {};
    const classSet = () => { const s = new Set(); return { add: (...c) => c.forEach(x => s.add(x)), remove: (...c) => c.forEach(x => s.delete(x)),
      toggle: (c, on) => (on ? s.add(c) : s.delete(c)), contains: c => s.has(c) }; };
    const el = id => (elements[id] ||= { textContent: 'OBS: 05:15 AM MDT', innerHTML: '', style: {}, classList: classSet(),
      // The loading skeleton is the only thing querySelector needs to find.
      querySelector(sel) { return sel === '.station-loading' && this.innerHTML.includes('station-loading') ? {} : null; } });
    const doc = { hidden, getElementById: el };
    const live = new Set();
    let nextTimer = 1;
    const panel = vm.runInNewContext(`(() => {
      let refreshTimer = null, activeMarkerEl = null, stationOpenGeneration = 0, activeStationId = null,
          activeStationName = null, stationRefreshRequest = null, stationRefreshMissed = false,
          stationNoDataGeneration = 0, refreshInterval = 60000;
      function syncNowWxExpanded() {}   // (the weather now's state: not under test here)
      ${escapeHtmlSource}
      ${extractFunction('isActiveStation')}
      async ${extractFunction('refreshStationData')}
      async ${extractFunction('doStationRefresh')}
      async ${extractFunction('openStation')}
      // What the visibilitychange catch-up does once the tab is shown again.
      const tick = () => doStationRefresh(activeStationId, stationOpenGeneration);
      return { openStation, tick };
    })()`, {
      document: doc, popupPanel: { style: {} }, forecastPoPCache: new Map(), fetchObservations,
      setInterval: () => { live.add(nextTimer); return nextTimer++; }, clearInterval: id => live.delete(id),
      renderWeather: () => { el('popup-body').innerHTML = 'readings'; el('update-time').textContent = 'OBS: now'; }
    });
    el('update-time');   // the previous station's time is showing
    return { ...panel, elements, doc, live };
  }
  const notFound = id => Object.assign(new Error(`Station "${id}" not found or has no recent observations`), { status: 404 });

  // Visible tab: the 404 is shown (not "retrying…") and no timer is started.
  let p = makePanel(async id => {
    assert.equal(p.elements['update-time'].textContent, '—', 'old time cleared before the request');
    throw notFound(id);
  });
  await p.openStation('PAJC', 'Test', null);
  assert.match(p.elements['popup-body'].innerHTML, /not found or has no recent observations/);
  assert.doesNotMatch(p.elements['popup-body'].innerHTML, /retrying/);
  assert.equal(p.live.size, 0, 'a permanent 404 must not be polled');
  assert.equal(p.elements['update-indicator'].style.display, 'none', 'no "LIVE · N s" for a station that is not polled');

  // Hidden tab: the timer starts before the first fetch; the catch-up 404 stops it.
  p = makePanel(async id => { throw notFound(id); }, true);
  await p.openStation('PAJC', 'Test', null);
  assert.equal(p.live.size, 1);
  p.doc.hidden = false;
  await p.tick();
  assert.equal(p.live.size, 0);

  // A passing outage on first load still says "retrying…" and keeps polling.
  p = makePanel(async () => { throw new Error('NOAA observations API returned HTTP 500'); });
  await p.openStation('KORD', 'Test', null);
  assert.match(p.elements['popup-body'].innerHTML, /retrying/);
  assert.equal(p.live.size, 1);

  // A 404 after data has shown is a failed refresh: data kept, error flagged, still polled.
  let calls = 0;
  p = makePanel(async id => { if (calls++) throw notFound(id); return {}; });
  await p.openStation('KORD', 'Test', null);
  await p.tick();
  assert.equal(p.elements['popup-body'].innerHTML, 'readings');
  // The shown reading keeps its time (and so its age); the dot turns red.
  assert.equal(p.elements['update-time'].textContent, 'OBS: now · update failed');
  assert.ok(p.elements['update-dot'].classList.contains('stale'));
  await p.tick();   // a second failure doesn't repeat the note
  assert.equal(p.elements['update-time'].textContent, 'OBS: now · update failed');
  assert.equal(p.live.size, 1);

  // The next good refresh clears the red dot and the note.
  calls = 0;
  p = makePanel(async () => { if (++calls === 2) throw new Error('NOAA observations API returned HTTP 500'); return {}; });
  await p.openStation('KORD', 'Test', null);
  await p.tick();
  assert.ok(p.elements['update-dot'].classList.contains('stale'));
  await p.tick();
  assert.ok(!p.elements['update-dot'].classList.contains('stale'));
  assert.equal(p.elements['update-time'].textContent, 'OBS: now');

  // Opening another station after a no-data one shows the LIVE interval again.
  calls = 0;
  p = makePanel(async id => { if (++calls === 1) throw notFound(id); return {}; });
  await p.openStation('PAJC', 'Test', null);
  assert.equal(p.elements['update-indicator'].style.display, 'none');
  await p.openStation('KORD', 'Test', null);
  assert.equal(p.elements['update-indicator'].style.display, '');
});

test('station refreshes bind to one panel lifetime and zone fetches share a global limit', () => {
  const refresh = extractFunction('doStationRefresh');
  assert.match(refresh, /isActiveStation\(stationId, generation\)/);
  assert.match(refresh, /stationRefreshRequest\.generation === generation/);
  assert.match(extractFunction('openStation'), /const generation = \+\+stationOpenGeneration/);

  const zoneFetch = extractFunction('fetchZoneGeometry');
  assert.match(zoneFetch, /zoneFetchQueue\.unshift/);
  assert.match(extractFunction('drainZoneFetchQueue'), /zoneFetchActive < ZONE_FETCH_CONCURRENCY/);
  assert.doesNotMatch(html, /function mapWithConcurrency/);
});

test('zone geometry caches permanent absence but retries transient failures', async () => {
  const requestCounts = new Map();
  const fetchJsonWithTimeout = async url => {
    requestCounts.set(url, (requestCounts.get(url) || 0) + 1);
    if (url.endsWith('/missing')) {
      return { response: { ok: false, status: 404 }, data: {} };
    }
    if (url.endsWith('/busy')) {
      return { response: { ok: false, status: 503 }, data: {} };
    }
    return {
      response: { ok: true, status: 200 },
      data: { geometry: { type: 'Polygon', coordinates: [] } }
    };
  };
  const zoneHarness = new Function('fetchJsonWithTimeout', `
    const zoneGeomCache = new Map();
    const ZONE_GEOM_CACHE_LIMIT = 200;
    const ZONE_FETCH_CONCURRENCY = 6;
    const zoneFetchQueue = [];
    let zoneFetchActive = 0;
    function setBoundedCache(cache, key, value) { cache.set(key, value); }
    ${extractFunction('isTrustedNwsApiUrl')}
    ${extractFunction('drainZoneFetchQueue')}
    ${extractFunction('fetchZoneGeometry')}
    return { fetchZoneGeometry };
  `)(fetchJsonWithTimeout);

  const missingUrl = 'https://api.weather.gov/zones/forecast/missing';
  assert.equal(await zoneHarness.fetchZoneGeometry(missingUrl), null);
  assert.equal(await zoneHarness.fetchZoneGeometry(missingUrl), null);
  assert.equal(requestCounts.get(missingUrl), 1, 'permanent absence should stay cached');

  const busyUrl = 'https://api.weather.gov/zones/forecast/busy';
  assert.equal(await zoneHarness.fetchZoneGeometry(busyUrl), undefined);
  assert.equal(await zoneHarness.fetchZoneGeometry(busyUrl), undefined);
  assert.equal(requestCounts.get(busyUrl), 2, 'transient failures should be retried');

  const blockedUrl = 'http://127.0.0.1/zones/private';
  assert.equal(await zoneHarness.fetchZoneGeometry(blockedUrl), null);
  assert.equal(requestCounts.has(blockedUrl), false, 'untrusted zone origins must never be fetched');
});

test('only transient zone geometry failures are retried without resetting an unchanged alert banner', async () => {
  const drawnGeometries = [];
  const renderHarness = new Function('fetchZoneGeometry', 'addAlertGeometryToMap', `
    let alertAreaSeq = 0;
    let alertAreasNeedRetry = false;
    const alertAreaLayers = [];
    function alertHue() { return 0; }
    function shortAlertLabel() { return 'WATCH'; }
    function alertSubject() { return ''; }
    ${extractFunction('drawAlertArea')}
    ${extractFunction('renderAlertAreas')}
    return {
      renderAlertAreas,
      needsRetry: () => alertAreasNeedRetry
    };
  `)(
    url => Promise.resolve(
      url.endsWith('/good') ? { type: 'Polygon', coordinates: [] } :
        url.endsWith('/retry') ? undefined : null
    ),
    geometry => { drawnGeometries.push(geometry); }
  );

  renderHarness.renderAlertAreas([{
    id: 'watch-1',
    properties: {
      event: 'Flood Watch',
      affectedZones: ['https://example.test/good', 'https://example.test/retry']
    },
    geometry: null
  }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renderHarness.needsRetry(), true);
  assert.equal(drawnGeometries[0].geometries.length, 1);

  // A permanent 4xx/no-geometry result is intentionally cached as null. It should
  // not force a redraw on every refresh because another request cannot repair it.
  renderHarness.renderAlertAreas([{
    id: 'watch-1',
    properties: {
      event: 'Flood Watch',
      affectedZones: ['https://example.test/good', 'https://example.test/permanent']
    },
    geometry: null
  }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renderHarness.needsRetry(), false);
  assert.equal(drawnGeometries[1].geometries.length, 1);

  const refreshHarness = new Function('alerts', `
    let currentLat = 1;
    let currentLon = 2;
    let lastAlertSignature = 'unchanged';
    let alertAreasNeedRetry = true;
    let areaRenderCount = 0;
    async function fetchAlerts() { return alerts; }
    function alertsSignature() { return 'unchanged'; }
    function renderAlertAreas() { areaRenderCount++; }
    let shownAlerts = [];
    function keepAlertPopupClear() {}
    ${extractFunction('showAlerts')}
    let currentViewport = null;
    const document = { hidden: false };
    async ${extractFunction('refreshAlerts')}
    return { refreshAlerts, areaRenderCount: () => areaRenderCount };
  `)([{ id: 'watch-1' }]);

  await refreshHarness.refreshAlerts();
  assert.equal(refreshHarness.areaRenderCount(), 1);
});

test('alerts that arrive later leave the areas already drawn, and an open popup, alone', async () => {
  const zones = new Map([['z/ok', { type: 'Polygon', coordinates: [] }], ['z/busy', undefined]]);
  const kit = new Function('fetchZoneGeometry', `
    let alertAreaSeq = 0, alertAreasNeedRetry = false, activeAlertAreaOwner = null, made = 0;
    const alertAreaLayers = [];
    // Like Leaflet: a layer taken off the map closes its popup.
    const drop = layer => { if (activeAlertAreaOwner === layer) activeAlertAreaOwner = null; };
    const alertAreaGroup = { removeLayer: drop, clearLayers: () => drop(activeAlertAreaOwner) };
    const alertHue = () => 0, shortAlertLabel = () => '', alertSubject = () => '';
    function addAlertGeometryToMap(geometry, props, hue, label, complete = true) {
      alertAreaLayers.push({ layer: { n: ++made }, props, geometry, complete });
    }
    ${extractFunction('drawAlertArea')}
    ${extractFunction('clearAlertAreas')}
    ${extractFunction('renderAlertAreas')}
    return { renderAlertAreas, clearAlertAreas, open: i => { activeAlertAreaOwner = alertAreaLayers[i].layer; },
      openLayer: () => activeAlertAreaOwner?.n ?? null, needsRetry: () => alertAreasNeedRetry,
      drawn: () => alertAreaLayers.map(entry => entry.props.id + '#' + entry.layer.n) };
  `)(url => Promise.resolve(zones.get(url)));
  const inline = id => ({ properties: { id }, geometry: { type: 'Polygon', coordinates: [] } });
  const zoned = (id, ...affectedZones) => ({ properties: { id, affectedZones }, geometry: null });
  const render = async features => {
    kit.renderAlertAreas(features);
    await new Promise(resolve => setImmediate(resolve));
  };

  // The place's own alerts first, one open; then the whole state's list with them in it.
  await render([inline('a'), zoned('b', 'z/ok')]);
  assert.deepEqual(kit.drawn(), ['a#1', 'b#2']);
  kit.open(1);
  await render([inline('a'), zoned('b', 'z/ok'), inline('c')]);
  assert.deepEqual(kit.drawn(), ['a#1', 'b#2', 'c#3'], 'only the new one is drawn');
  assert.equal(kit.openLayer(), 2, 'its popup stays open');
  // An alert that is over goes, with its popup.
  await render([inline('a')]);
  assert.deepEqual([kit.drawn(), kit.openLayer()], [['a#1'], null]);

  // Outlines still loading when the next list arrives are drawn once, not twice.
  kit.renderAlertAreas([inline('a'), zoned('b', 'z/ok')]);
  await render([inline('a'), zoned('b', 'z/ok')]);
  assert.deepEqual(kit.drawn(), ['a#1', 'b#4']);

  // One drawn with an outline missing stays until it is drawn again…
  await render([zoned('d', 'z/ok', 'z/busy')]);
  assert.deepEqual([kit.drawn(), kit.needsRetry()], [['d#5'], true]);
  kit.renderAlertAreas([zoned('d', 'z/ok', 'z/busy')]);
  assert.deepEqual(kit.drawn(), ['d#5'], 'on the map while it is asked for again');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([kit.drawn(), kit.needsRetry()], [['d#6'], true]);
  // …which waits while its popup is open…
  kit.open(0);
  zones.set('z/busy', zones.get('z/ok'));
  await render([zoned('d', 'z/ok', 'z/busy'), inline('e')]);
  assert.deepEqual([kit.drawn(), kit.openLayer(), kit.needsRetry()], [['d#6', 'e#7'], 6, true]);
  // …until that is closed.
  kit.open(1);
  await render([zoned('d', 'z/ok', 'z/busy'), inline('e')]);
  assert.deepEqual([kit.drawn(), kit.openLayer(), kit.needsRetry()], [['e#7', 'd#8'], 7, false]);

  // A new search clears everything, and outlines still on their way are dropped.
  kit.renderAlertAreas([inline('e'), zoned('f', 'z/ok')]);
  kit.clearAlertAreas();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([kit.drawn(), kit.openLayer()], [[], null]);
});

test('an open area popup moves clear of an alert list that grew over it', () => {
  const calls = [];
  const text = { scrollTop: 60 };
  const popup = { options: {}, getLatLng: () => 'spot', update: () => { calls.push('update'); text.scrollTop = 0; },   // (as Leaflet does)
    getElement: () => ({ getBoundingClientRect: () => ({ left: 20, right: 350, top: 300, bottom: 700 }), querySelector: () => text }) };
  const kit = { activeAlertAreaOwner: { getPopup: () => popup }, livePopup: null, userMovedMap: false, bottom: 290, right: 367,
    alertBanner: { getBoundingClientRect: () => ({ left: 8, right: kit.right, top: 108, bottom: kit.bottom }) },
    map: { getContainer: () => ({ getBoundingClientRect: () => ({ left: 0, top: 100 }) }), latLngToContainerPoint: () => ({ x: 180, y: 620 }) },
    fitAlertPopup: (options, x, y) => calls.push([options === popup.options, x, y]) };
  const keepClear = vm.runInNewContext(`(${extractFunction('keepAlertPopupClear')})`, kit);
  keepClear();
  assert.deepEqual(calls, [], 'the map stays put while nothing is covered');
  Object.assign(kit, { bottom: 470, right: 15 });
  keepClear();
  assert.deepEqual(calls, [], '…nor by a list beside it');
  Object.assign(kit, { right: 367, userMovedMap: true });
  keepClear();
  assert.deepEqual(calls, [], 'nor once the user has moved the map: it would jump back');
  kit.userMovedMap = false;
  keepClear();
  assert.deepEqual(calls, [[true, 180, 720], 'update']);
  assert.equal(text.scrollTop, 60, 'the reader keeps their place in the text');
  kit.activeAlertAreaOwner = null;
  keepClear();
  assert.equal(calls.length, 2, 'no popup open');
  kit.livePopup = popup;
  keepClear();
  assert.equal(calls.length, 4, 'a live alert\'s popup too');
  // Once the list is redrawn, in both modes (and after an alert that is over has gone).
  assert.match(extractFunction('showAlerts'), /renderAlertBanner\(alerts\);[\s\S]*renderAlertAreas\(alerts\);\s*keepAlertPopupClear\(\);/);
  assert.match(extractFunction('renderLiveBanner'), /renderAlertBanner\(features, true\);\s*keepAlertPopupClear\(\);/);
  // Moved by the user: a drag, a zoom or the arrow keys since the popup opened (not the
  // popup's own auto-pan).
  const on = {}, moved = vm.runInNewContext(`${html.match(/let userMovedMap = false;[\s\S]*?map\.on\('popupopen'[^\n]*/)[0]} () => userMovedMap`,
    { map: { on: (names, run) => names.split(' ').forEach(name => { on[name] = run; }), getContainer: () => 'the map' } });
  assert.deepEqual(Object.keys(on).sort(), ['dragstart', 'keydown', 'popupopen', 'zoomstart']);
  const press = (key, target) => on.keydown({ originalEvent: { key, target } });
  on.dragstart();
  assert.equal(moved(), true);
  on.popupopen();
  assert.equal(moved(), false);
  press('Tab', 'the map');
  press('ArrowDown', 'the popup\'s text');
  assert.equal(moved(), false, 'neither moves the map');
  press('ArrowDown', 'the map');
  assert.equal(moved(), true);
});

test('a first alert load is dropped only when its area is replaced', async () => {
  let resolveFetch;
  const shown = [];
  let timers = 0;
  const harness = new Function('fetchAlerts', 'showAlerts', `
    let alertLoadToken = null, currentLat = null, currentLon = null, alertsTimer = null;
    const ALERTS_REFRESH_MS = 1, ALERTS_OWN_FIRST_MS = 2000;
    let ownAsked = 0;
    let lastAlertSignature = null, ownTimer = null;
    const setTimeout = fn => { ownTimer = fn; };
    const fetchPointAlerts = async () => { ownAsked++; return [{ id: 'own' }]; };
    const alertsSignature = alerts => alerts.map(a => a.id).join('|');
    const console = { error() {} };
    const draw = showAlerts;
    showAlerts = alerts => { lastAlertSignature = alertsSignature(alerts); draw(alerts); };
    function refreshAlerts() {}
    function clearInterval() {}
    function setInterval() { return ++globalThis.__timers; }
    let currentViewport = null;
    function alertViewportBounds() { return null; }
    async ${extractFunction('loadAlertsForArea')}
    return { loadAlertsForArea, replaceArea: () => { alertLoadToken = null; }, ownFirst: () => ownTimer(), ownAsked: () => ownAsked };
  `)(() => new Promise(resolve => { resolveFetch = resolve; }), alerts => shown.push(alerts));
  globalThis.__timers = 0;

  // A later search that fails before loading stations never touches the token,
  // so the area still on screen must get its alerts and refresh loop.
  const kept = harness.loadAlertsForArea(1, 2);
  resolveFetch([{ id: 'kept' }]);
  await kept;
  assert.deepEqual(shown, [[{ id: 'kept' }]]);
  timers = globalThis.__timers;
  assert.equal(timers, 1);
  harness.ownFirst();   // (the wait ends later on: nothing is asked again)
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.ownAsked(), 0);

  // A state list that takes its time: the place's own alerts are shown meanwhile.
  const slow = harness.loadAlertsForArea(1, 2);
  harness.ownFirst();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(shown.pop(), [{ id: 'own' }]);
  resolveFetch([{ id: 'own' }, { id: 'nearby' }]);
  await slow;
  assert.equal(shown.pop().length, 2);
  timers = globalThis.__timers;

  // …and when they turn out to be all there are, they aren't drawn twice.
  const same = harness.loadAlertsForArea(1, 2);
  harness.ownFirst();
  await new Promise(resolve => setImmediate(resolve));
  resolveFetch([{ id: 'own' }]);
  await same;
  assert.deepEqual([shown.length, shown.pop()], [2, [{ id: 'own' }]]);
  timers = globalThis.__timers;

  // A newer area (clearAlerts) invalidates the in-flight load: nothing is drawn —
  // neither the old place's own alerts…
  const early = harness.loadAlertsForArea(3, 4);
  harness.replaceArea();
  harness.ownFirst();
  await new Promise(resolve => setImmediate(resolve));
  resolveFetch([{ id: 'stale' }]);
  await early;
  assert.equal(shown.length, 1);
  // …nor its state's, whether its own were on show by then…
  const later = harness.loadAlertsForArea(3, 4);
  harness.ownFirst();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(shown.pop(), [{ id: 'own' }]);
  harness.replaceArea();
  resolveFetch([{ id: 'stale' }]);
  await later;
  assert.equal(shown.length, 1);
  // …or not.
  const dropped = harness.loadAlertsForArea(3, 4);
  harness.replaceArea();
  resolveFetch([{ id: 'stale' }]);
  await dropped;
  assert.equal(shown.length, 1);
  assert.equal(globalThis.__timers, timers, 'a replaced load must not start a refresh loop');
  delete globalThis.__timers;
});

test('a feed outage drops alerts whose hazard has ended', async () => {
  const redrawn = [];
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const harness = new Function('showAlerts', 'initial', `
    let currentLat = 1, currentLon = 2, lastAlertSignature = 'x';
    let alertAreasNeedRetry = false;
    let shownAlerts = initial;
    const console = { error() {} };
    async function fetchAlerts() { return null; }   // feed unreachable
    ${extractFunction('isAlertUnexpired')}
    let currentViewport = null;
    const document = { hidden: false };
    async ${extractFunction('refreshAlerts')}
    return { refreshAlerts };
  `)(alerts => redrawn.push(alerts), [
    { id: 'ended', properties: { ends: past } },
    { id: 'active', properties: { ends: future } }
  ]);

  await harness.refreshAlerts();
  assert.deepEqual(redrawn.map(list => list.map(f => f.id)), [['active']]);
});

test('alert refresh commits its signature only after rendering succeeds', async () => {
  const refreshHarness = new Function('alerts', `
    let currentLat = 1;
    let currentLon = 2;
    let lastAlertSignature = 'old';
    let alertAreasNeedRetry = false;
    const liveAlertsOn = false;
    let bannerDraws = 0;
    async function fetchAlerts() { return alerts; }
    function alertsSignature() { return 'new'; }
    function renderAlertBanner() { bannerDraws++; throw new Error('malformed alert'); }
    function flagStationsInAlerts() {}
    function renderAlertAreas() {}
    const console = { error() {} };
    let shownAlerts = [];
    ${extractFunction('isAlertUnexpired')}
    function keepAlertPopupClear() {}
    ${extractFunction('showAlerts')}
    let currentViewport = null;
    const document = { hidden: false };
    async ${extractFunction('refreshAlerts')}
    return { refreshAlerts, signature: () => lastAlertSignature, bannerDraws: () => bannerDraws };
  `)([{ id: 'watch-1' }]);

  await refreshHarness.refreshAlerts();
  assert.equal(refreshHarness.bannerDraws(), 1);
  assert.equal(refreshHarness.signature(), 'old');
});

test('dismissing an update cannot schedule an automatic reload', () => {
  const updateHandler = html.slice(
    html.indexOf("window.addEventListener('wx-app-update-ready'"),
    html.indexOf("window.addEventListener('appinstalled'")
  );
  assert.match(updateHandler, /dismissBtn\.onclick/);
  assert.doesNotMatch(updateHandler, /setTimeout|auto-applying|display-mode: standalone/);
});

// timeout: a backtracking regex would hang the suite instead of failing it.
test('search input classification: ZIP+4 without hyphen, and mistyped ZIPs are not addresses', { timeout: 5000 }, () => {
  const detect = vm.runInNewContext(`(() => { ${extractFunction('normalizeSearchText')} ${extractFunction('detectInputType')} return detectInputType; })()`);
  assert.equal(detect('80202'), 'zip');
  assert.equal(detect('90210-1234'), 'zip');
  assert.equal(detect(' 902101234 '), 'zip');
  assert.equal(detect('80202 1234'), 'zip');
  // "8020" as an address matches some house number far away — reject it instead.
  assert.equal(detect('8020'), 'badzip');
  assert.equal(detect('802021'), 'badzip');
  assert.equal(detect('123-45-6789'), 'badzip');
  // Coordinates typed with a space instead of a comma are coordinates (as an
  // address, such a pair matched a street in Tacoma, WA).
  assert.equal(detect('39.74 -104.99'), 'coords');
  assert.equal(detect('39 -105'), 'coords');
  assert.equal(detect('39.74-104.99'), 'badzip');
  // A mistyped ZIP+4 is not a coordinate pair; signed / dot-first numbers are.
  assert.equal(detect('80202 123'), 'badzip');
  assert.equal(detect('8020 1234'), 'badzip');
  assert.equal(detect('+39.7 -105.0'), 'coords');
  assert.equal(detect('.5 .5'), 'coords');
  assert.equal(detect('39., -105.'), 'coords');
  assert.equal(detect('0039.7, -105.0'), 'coords');      // leading zeros, as before
  assert.equal(detect('39.74 −104.99'), 'coords');  // pasted Unicode minus
  assert.equal(detect('39.74, –104.99'), 'coords'); // en dash
  // Degree-style coordinates went to Photon and loaded Tacoma, WA: reject instead.
  assert.equal(detect('39.74°N 104.99°W'), 'badzip');
  assert.equal(detect('39.74 N, 104.99 W'), 'badzip');
  assert.equal(detect('news'), 'address');            // N/S/E/W letters need a digit
  // Utah-style grid addresses are real addresses, not coordinates.
  assert.equal(detect('200 S 300 E'), 'address');
  assert.equal(detect('350 S 200 E'), 'address');
  assert.equal(detect('2100 E'), 'address');
  // A 0-leading ZIP typo is a ZIP problem, not "invalid coordinates".
  assert.equal(detect('00601 12'), 'badzip');
  assert.equal(detect('00601'), 'zip');
  assert.equal(detect('02138 Cambridge MA'), 'address');   // ZIP + city is an address
  assert.equal(detect('02138, MA'), 'address');
  // Copied tuples / arrays are coordinates, not an address that lands in Tacoma.
  assert.equal(detect('(39.74, -104.99)'), 'coords');
  assert.equal(detect('[39.74, -104.99]'), 'coords');
  assert.equal(detect('( 39.74 , -104.99 )'), 'coords');
  // Half-copied brackets or a ";" separator: rejected, not geocoded to Tacoma.
  assert.equal(detect('(39.74, -104.99'), 'badzip');
  assert.equal(detect('39.74;-104.99'), 'badzip');
  for (const t of ['39.74/-104.99', '39.74:-104.99', '{39.74, -104.99}']) assert.equal(detect(t), 'badzip', t);
  for (const a of ['1/2 Main St', '24/7 Market', '4-H Club Rd']) assert.equal(detect(a), 'address', a);
  // Whole-degree coordinates with glued letters; spaced grid addresses stay.
  assert.equal(detect('39N 105W'), 'badzip');
  assert.equal(detect('N39 W105'), 'badzip');
  for (const a of ['1300 S', '33 W', '10 S 5 E', '100 N 200 W', '80202 Denver CO']) {
    assert.equal(detect(a), 'address', a);
  }
  assert.equal(detect('(80202)'), 'zip');
  assert.equal(detect('00039.7, -105.0'), 'coords');
  // Linear time: a crafted deep link with a huge bracketed input must not hang.
  const norm = vm.runInNewContext(`(() => { ${extractFunction('normalizeSearchText')} return normalizeSearchText; })()`);
  const t0 = Date.now();
  norm('(' + ' '.repeat(30000));
  assert.ok(Date.now() - t0 < 200, 'normalizeSearchText must not backtrack');
  assert.match(extractFunction('doSearch'), /zipToCoords\(normalizeSearchText\(raw\)\)/);
  // Non-breaking hyphen pasted from Word/Docs works as a minus.
  assert.equal(detect('39.74 ‑104.99'), 'coords');
  const parse = vm.runInNewContext(`(() => { ${extractFunction('normalizeSearchText')} ${extractFunction('parseCoords')} return parseCoords; })()`);
  assert.deepEqual({ ...parse(' 39.74   -104.99 ') }, { lat: 39.74, lon: -104.99 });
  assert.deepEqual({ ...parse('39.74 , -104.99') }, { lat: 39.74, lon: -104.99 });
  assert.deepEqual({ ...parse('[39.74, -104.99]') }, { lat: 39.74, lon: -104.99 });
  assert.deepEqual({ ...parse('39.74 −104.99') }, { lat: 39.74, lon: -104.99 });
  assert.equal(detect('39.7, -105.0'), 'coords');
  assert.equal(detect('1600 Pennsylvania Ave'), 'address');
  assert.match(extractFunction('doSearch'), /type === 'badzip'\) \{\s*(\/\/.*\s*)?throw new Error\('Not a valid ZIP code/);
});

test('a station inside a warning says so to screen readers, not just with a red ring', () => {
  // Run the real flagging with a fake marker: one warning polygon that contains it.
  const outer = { title: '', setAttribute(k, v) { this[k] = v; } };
  const badge = { title: 'KDEN — Denver', dataset: { label: 'KDEN — Denver' },
                  classList: { on: false, toggle(c, v) { this.on = v; } }, closest: () => outer };
  const flag = inside => vm.runInNewContext(`(() => { ${extractFunction('flagStationsInAlerts')} return flagStationsInAlerts; })()`, {
    stationRecords: [{ el: badge, lat: 39.7, lng: -105 }],
    alertPolygons: () => [[]], pointInAlertPolygon: () => inside
  })([{ properties: { event: 'Flood Warning' } }]);
  flag(true);
  assert.equal(badge.title, 'KDEN — Denver — inside an active warning area');
  assert.equal(outer.title, badge.title);
  assert.equal(outer['aria-label'], badge.title, 'the focusable Leaflet box is what gets announced');
  flag(false);
  assert.equal(outer.title, 'KDEN — Denver');
  assert.equal(outer['aria-label'], 'KDEN — Denver');
  assert.match(extractFunction('makeStationMarker'), /markerEl\.setAttribute\('aria-label', label\);/);
  assert.match(extractFunction('makeStationMarker'), /iconEl\.dataset\.label = label;/);
});

test('alerts come before the map for keyboard users and small text keeps its contrast', () => {
  // Tab order follows the DOM: the alert banner must precede the map's many markers.
  assert.ok(html.indexOf('<div id="alert-banner"') < html.indexOf('<div id="map"'));
  assert.match(html, /\.overlay-text \{[^}]*color: var\(--text\);/);
  assert.match(html, /\.leaflet-tooltip\.alert-area-label \{[^}]*background: rgba\(10,14,23,0\.92\);/);
  // Very narrow screens: the badge rises above the one-line credits (no wrapping
  // into the Locate Me button).
  assert.match(html, /@media \(max-width: 340px\) \{\s*#app-version \{ bottom: calc\(20px \+ var\(--safe-bottom\)\); \}/);
  assert.doesNotMatch(html, /max-width: calc\(100vw - 84px/);
});

test('the version badge links to the GitHub repository in a new tab', () => {
  assert.match(html, /<a id="app-version" href="https:\/\/github\.com\/ArtemSkit\/weather-stations" target="_blank"\s+rel="noopener noreferrer" title="WX\.MAP on GitHub"><\/a>/);
  // It takes taps now (no click-through), and shows a keyboard focus ring.
  assert.doesNotMatch(html.match(/#app-version \{[^}]*\}/)[0], /pointer-events: none/);
  assert.match(html, /#app-version:focus-visible \{ outline: 2px solid var\(--text\); outline-offset: 2px; \}/);
  // The label names the link for screen readers, with the running version.
  const label = {};
  const badge = { setAttribute: (k, v) => { label[k] = v; } };
  vm.runInNewContext(`(${extractFunction('setVersionBadge')})('1.2.3')`, { document: { getElementById: () => badge } });
  assert.equal(badge.textContent, 'v1.2.3');
  assert.equal(label['aria-label'], 'WX.MAP version 1.2.3 — source code on GitHub (opens a new tab)');
});

test('Locate Me hides instead of covering the header when the sheet leaves no room', () => {
  assert.match(html, /const room = window\.innerHeight - mainEl\.getBoundingClientRect\(\)\.top - sheetH;\s*mainEl\.classList\.toggle\('sheet-crowded', room < 74\);/);
  assert.match(html, /sheetSpaceObserver\.observe\(mainEl\);/);
  assert.match(html, /window\.addEventListener\('resize', syncSheetSpace\);/);
  // initMobile runs outside the main script's closure: it must look the button up itself.
  assert.doesNotMatch(extractFunction('initMobile'), /\bfabLocate\b/);
  // The hiding rule must live inside the phone/sheet media block only.
  const rule = html.indexOf('main.sheet-open.sheet-crowded #fab-locate { visibility: hidden; }');
  const mobileBlock = html.indexOf('@media (pointer: coarse), (max-width: 640px) {');
  assert.ok(mobileBlock > 0 && rule > mobileBlock && rule < html.indexOf('</style>'));
  assert.equal(html.indexOf('#fab-locate { visibility: hidden; }'), html.lastIndexOf('#fab-locate { visibility: hidden; }'));
});

test('phone layout leaves room: sheet sized to the visible screen, toast above the map controls, pin mode closes the sheet', () => {
  assert.match(html, /max-height: 70vh !important;[^\n]*\s*(?:\/\*[\s\S]*?\*\/\s*)?max-height: 70dvh !important;/);
  // The toast sits above the LIVE ALERTS row (and so above Locate Me), never on it.
  assert.match(html, /#toast \{ bottom: calc\(145px \+ var\(--safe-bottom\)\); max-width: calc\(100vw - 108px - var\(--safe-left\) - var\(--safe-right\)\); \}\s*@media \(max-width: 340px\) \{\s*#toast \{ bottom: calc\(159px \+ var\(--safe-bottom\)\); \}/);
  assert.match(extractFunction('setTapMode'),
    /if \(active && popupPanel\.style\.display === 'block' && getComputedStyle\(popupPanel\)\.position === 'fixed'\) \{\s*closeStationPanel\(false\);/);
  // NWS renamed Excessive Heat to Extreme Heat in 2025: the short label follows.
  assert.match(html, /'extreme heat warning': 'EXTREME HEAT'/);
  assert.doesNotMatch(html, /excessive heat/i);
});

test('with the phone sheet open, the toast clears the lifted Locate Me button', () => {
  // Only while Locate Me is shown (not crowded), and inside the side safe areas.
  assert.match(html, /main\.sheet-open:not\(\.sheet-crowded\) ~ #toast \{\s*left: calc\(50% - 33px \+ \(var\(--safe-left\) - var\(--safe-right\)\) \/ 2\);\s*max-width: calc\(100vw - 82px - var\(--safe-left\) - var\(--safe-right\)\);/);
  assert.doesNotMatch(html, /\+ 74px\) !important/, 'lifting the toast higher pushed it onto the search bar');
  // The comment no longer claims User-Agent is a forbidden header.
  assert.doesNotMatch(html, /User-Agent is a forbidden fetch header/);
});

test('a cached rain chance is not shown after its forecast hour is over', async () => {
  const shown = [];
  const run = vm.runInNewContext(`(() => {
    let activeStationId = 'KSEA', stationOpenGeneration = 1, activeStationName = 'Test';
    ${extractFunction('isActiveStation')}
    return async ${extractFunction('refreshStationData')};
  })()`, {
    document: { getElementById: () => ({ classList: { add() {}, remove() {} }, textContent: '' }) },
    fetchObservations: async () => ({}),   // no geometry: no new forecast lookup
    renderWeather: (data, id, name, pop) => shown.push(pop),
    forecastPoPCache: new Map([
      ['KSEA', { pop: 60, ts: Date.now() - 6 * 3_600_000, ttl: 600_000, end: Date.now() - 5 * 3_600_000 }]
    ])
  });
  await run('KSEA', 1);
  assert.deepEqual(shown, [null], 'a 6-hour-old "this hr" value must not be shown');
});

test('network failures read as a plain message, and "no forecast grid" is not retried every 2 minutes', async () => {
  const fetchJson = fetchImpl => vm.runInNewContext(`(() => { return async ${extractFunction('fetchJsonWithTimeout')}; })()`,
    { fetch: fetchImpl, AbortController, setTimeout, clearTimeout });
  // Offline: fetch rejects with the browser's own TypeError text.
  await assert.rejects(fetchJson(async () => { throw new TypeError('Failed to fetch'); })('https://x'),
    /^Error: Network error — check your connection and try again$/);
  // Captive portal: an OK HTML page instead of JSON.
  await assert.rejects(fetchJson(async () => ({ ok: true, json: async () => { throw new SyntaxError("Unexpected token '<'"); } }))('https://x'),
    /Network error/);

  const cache = new Map();
  const fetchForecastPoP = new Function('fetchJsonWithTimeout', 'forecastPoPCache', `
    const FORECAST_TTL_MS = 600000, FORECAST_FAILURE_TTL_MS = 120000, FORECAST_CACHE_LIMIT = 100;
    function setBoundedCache(c, k, v) { c.set(k, v); }
    function isTrustedNwsApiUrl() { return true; }
    ${extractFunction('cachedForecastPoP')}
    async ${extractFunction('fetchForecastPoP')}
    return fetchForecastPoP;
  `)(async () => ({ response: { ok: false, status: 404 }, data: null }), cache);
  assert.equal(await fetchForecastPoP(27.0, -90.0, 'PLAT1'), null);
  assert.equal(cache.get('PLAT1').ttl, 600000, 'outside the forecast grid is a lasting answer');

  // Locate Me explains the HTTPS requirement instead of a "denied" it can't fix.
  assert.match(html, /if \(window\.isSecureContext === false\) \{\s*showToast\('Locate Me needs the app to be opened over HTTPS/);
});

test('a ?station link places the marker at the station record, not the rounded observation point', async () => {
  const point = reply => vm.runInNewContext(`(() => async ${extractFunction('fetchStationPoint')})()`,
    { fetchJsonWithTimeout: reply, encodeURIComponent, Array, Number });
  assert.deepEqual([...await point(async () => ({ response: { ok: true }, data: { geometry: { coordinates: [-73.76393, 40.63915] } } }))('KJFK')],
    [-73.76393, 40.63915]);
  // Any failure falls back (null) to the observation's own point.
  assert.equal(await point(async () => { throw new Error('Network error'); })('KJFK'), null);
  assert.equal(await point(async () => ({ response: { ok: false }, data: null }))('KJFK'), null);
  assert.match(html, /const \[lng, lat\] = sitePoint \|\| data\?\.geometry\?\.coordinates \|\| \[\];/);
  // A station that exists but hasn't reported lately is still plotted (its panel says
  // so, as from the map); only a station with no site and no readings is an error.
  assert.match(html, /fetchObservations\(stationParam\)\.catch\(e => \{ if \(e\.status !== 404\) throw e; noReadings = e; return null; \}\)/);
  assert.match(html, /if \(!data && !sitePoint\) throw noReadings \|\| new Error\('No coordinates in station response'\);/);
  // The optional record must not hold the deep link for the default 15 s.
  assert.match(extractFunction('fetchStationPoint'), /encodeURIComponent\(stationId\)\}`, \{\}, 4000\)/);
});

test('a passing forecast failure keeps the current hour\'s rain chance', async () => {
  const now = Date.now();
  const cache = new Map([['KSEA', { pop: 40, ts: now - 11 * 60_000, ttl: 600_000, end: now + 30 * 60_000 }]]);
  const fetchForecastPoP = new Function('fetchJsonWithTimeout', 'forecastPoPCache', `
    const FORECAST_TTL_MS = 600000, FORECAST_FAILURE_TTL_MS = 120000, FORECAST_CACHE_LIMIT = 100;
    function setBoundedCache(c, k, v) { c.set(k, v); }
    function isTrustedNwsApiUrl() { return true; }
    ${extractFunction('cachedForecastPoP')}
    async ${extractFunction('fetchForecastPoP')}
    return fetchForecastPoP;
  `)(async () => ({ response: { ok: false, status: 503 }, data: null }), cache);
  // The hour has 30 minutes left: a 503 must not blank the row.
  assert.equal(await fetchForecastPoP(47.4, -122.3, 'KSEA'), 40);
  assert.equal(cache.get('KSEA').ttl, 120000, 'retried soon');
  // Once that hour is over, a failure means "no value".
  cache.set('KSEA', { pop: 40, ts: now - 11 * 60_000, ttl: 600_000, end: now - 1 });
  assert.equal(await fetchForecastPoP(47.4, -122.3, 'KSEA'), null);
});

test('a slow rain-chance lookup never holds up the next refresh', async () => {
  const shown = [];
  let resolveForecast;
  let forecastCalls = 0;
  const dot = { cls: new Set(), classList: { add(c) { dot.cls.add(c); }, remove(...c) { c.forEach(x => dot.cls.delete(x)); } } };
  let observation = 1;
  const ctx = vm.createContext({
    document: { getElementById: id => (id === 'update-dot' ? dot : { classList: { add() {}, remove() {} }, textContent: '' }) },
    fetchObservations: async () => ({ obs: observation++, geometry: { coordinates: [-105, 39.7] } }),
    fetchForecastPoP: () => { forecastCalls++; return new Promise(r => { resolveForecast = r; }); },   // hangs
    renderWeather: (data, id, name, pop) => shown.push([data.obs, pop]),
    forecastPoPCache: new Map(), Set, Array, Number, Date
  });
  const run = vm.runInContext(`(() => {
    let activeStationId = 'KDEN', stationOpenGeneration = 1, activeStationName = 'Test';
    ${extractFunction('isActiveStation')}
    let shownStation = null;
    const forecastPending = new Set();
    async ${extractFunction('refreshStationForecast')}
    async ${extractFunction('refreshStationData')}
    return refreshStationData;
  })()`, ctx);

  await run('KDEN', 1);   // returns although the forecast never answered
  assert.ok(!dot.cls.has('refreshing'), 'no yellow pulse once the readings are shown');
  await run('KDEN', 1);   // the next tick fetches a new observation right away
  assert.deepEqual(shown.map(s => s[0]), [1, 2]);
  assert.equal(forecastCalls, 1, 'one forecast lookup at a time per station');

  // When the forecast finally answers, the NEWEST observation is re-rendered with it.
  resolveForecast(55);
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(shown.at(-1), [2, 55]);
});

test('a late rain chance reaches a reopened panel and keeps an "update failed" note', async () => {
  const shown = [];
  let resolveForecast;
  const timeEl = { textContent: '' };
  const ctx = vm.createContext({
    document: { getElementById: id => (id === 'update-time' ? timeEl : { classList: { add() {}, remove() {} }, textContent: '' }) },
    fetchObservations: async () => ({ geometry: { coordinates: [-105, 39.7] } }),
    fetchForecastPoP: () => new Promise(r => { resolveForecast = r; }),
    renderWeather: (data, id, name, pop) => { shown.push(pop); timeEl.textContent = 'OBS: 1'; },
    forecastPoPCache: new Map(), Set, Array, Number, Date
  });
  const panel = vm.runInContext(`(() => {
    let activeStationId = 'KDEN', stationOpenGeneration = 1, activeStationName = 'Test';
    ${extractFunction('isActiveStation')}
    let shownStation = null;
    const forecastPending = new Set();
    async ${extractFunction('refreshStationForecast')}
    async ${extractFunction('refreshStationData')}
    return { refresh: refreshStationData, reopen: g => { stationOpenGeneration = g; } };
  })()`, ctx);

  await panel.refresh('KDEN', 1);   // opening 1: forecast lookup starts and hangs
  panel.reopen(3);                  // closed and reopened while it loads
  await panel.refresh('KDEN', 3);   // its own lookup is skipped (one per station)
  timeEl.textContent = 'OBS: 1 · update failed';   // and a later refresh failed
  resolveForecast(70);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(shown.at(-1), 70, 'the reopened panel gets the rain chance');
  assert.equal(timeEl.textContent, 'OBS: 1 · update failed', 'the failure note survives the re-render');
});

test('keyboard: the focused map shows a ring and a held Enter searches once', () => {
  // main clips overflow and the tile panes (z-index 400) would cover an inside
  // outline, so the ring is a layer above the tiles and below the controls (800).
  assert.match(html, /#map:focus-visible::after \{[^}]*z-index: 799;[^}]*box-shadow: inset 0 0 0 2px var\(--accent\);/);
  // High Contrast mode drops box-shadow; the transparent outline becomes the ring.
  assert.match(html, /#map:focus-visible::after \{[^}]*outline: 2px solid transparent; outline-offset: -2px;/);
  assert.match(html, /\} else if \(e\.key === 'Enter' && !e\.repeat\) \{[\s\S]{0,200}?else doSearch\(\);/);
  // On a touch screen every search (Enter, FIND, a suggestion) puts the on-screen
  // keyboard away — but not one with nothing typed, where typing comes next.
  assert.match(extractFunction('doSearch'), /if \(!raw\) \{[^}]*return;\s*\}[^;]*if \(window\.matchMedia\('\(pointer: coarse\)'\)\.matches\) zipInput\.blur\(\);/);
  assert.match(html, /enterkeyhint="search"/);
});

test('search radius: nearby stations only, and the circle edge keeps clear of markers where the gaps allow', () => {
  const pick = vm.runInNewContext(`(() => {
    const SEARCH_RADIUS_MI = 50, SEARCH_MIN_STATIONS = 8, SEARCH_STRETCH = 1.25, SEARCH_INWARD = 0.7;
    ${extractFunction('milesBetween')}
    ${extractFunction('selectStationsInRadius')}
    return selectStationsInRadius;
  })()`);
  // Stations due north of (40, -105) at the given distances (1° of latitude ≈ 69.09 mi).
  const at = miles => ({ geometry: { coordinates: [-105, 40 + miles / 69.09] }, properties: {} });
  // 10% of the radius: a 14 px marker + gap on a ~200 px circle (desktop).
  const CLEAR = 0.1;
  const run = (list, clearance = CLEAR) => pick(40, -105, list.map(at), clearance);
  /** Every station inside the edge is shown, so "within N mi" is true. */
  const check = (list, r) => {
    const hiddenInside = list.filter(d => d < r.edgeMi - 0.1).length - r.inside.length;
    assert.equal(hiddenInside, 0, '"within N mi" must be true: no hidden station inside the edge');
  };

  // Plenty nearby with a clear gap after 49 mi: everything within 50 mi.
  let list = [5, 10, 15, 20, 25, 30, 35, 40, 45, 49, 80, 120];
  let r = run(list);
  assert.equal(r.inside.length, 10);
  assert.ok(r.edgeMi - 49 >= CLEAR * r.edgeMi - 0.01, 'room past the last station');
  check(list, r);

  // Sparse area: the nearest 8 even beyond 50 mi.
  list = [20, 60, 70, 75, 90, 100, 110, 130, 180, 250];
  r = run(list);
  assert.equal(r.inside.length, 8);
  assert.ok(r.edgeMi >= 130 / (1 - CLEAR) - 0.5 && r.edgeMi < 180);
  check(list, r);

  // The real Weatherford list: tight steps around 50 mi. The edge moves to a spot
  // with room (in or out, near 50 mi first) instead of crossing a marker.
  list = [10, 18, 25, 31, 38, 41, 44, 46.3, 50.2, 51.7, 53, 54.5, 57, 66, 70, 75, 81];
  r = run(list);
  assert.ok(r.edgeMi - r.inside.at(-1).mi >= CLEAR * r.edgeMi - 0.01, `room: ${JSON.stringify(r.inside.at(-1).mi)} → ${r.edgeMi}`);
  assert.ok(r.edgeMi >= 40 && r.edgeMi <= 66, `edge ${r.edgeMi}`);
  check(list, r);

  // A phone's smaller circle needs more room (18% of the radius) than this list has
  // anywhere near 50 mi: the edge then takes the widest gap in range (57 → 66 mi),
  // right up to the first station left out (which isn't drawn).
  r = run(list, 0.18);
  assert.ok(Math.abs(r.inside.at(-1).mi - 57) < 0.05);   // (great-circle vs. flat 69.09 mi/°)
  assert.ok(r.edgeMi > 65 && r.edgeMi < 66, `edge ${r.edgeMi}`);
  check(list, r);

  // Dense list (one station every mile to 200 mi): no room anywhere, so the widest
  // gap in range is used — the circle neither collapses nor runs away.
  list = Array.from({ length: 200 }, (_, i) => i + 1);
  r = run(list);
  assert.ok(r.edgeMi >= 35 && r.edgeMi <= 63, `edge ${r.edgeMi}`);
  check(list, r);

  // Nothing beyond the last station: just past it.
  r = run([10, 20]);
  assert.equal(r.inside.length, 2);
  assert.ok(r.edgeMi > 20);
  const none = run([]);
  assert.equal(none.inside.length, 0);
  assert.equal(none.edgeMi, 50);

  // No stations: no "0 stations" circle. Markers go on the circle's copy of the
  // world (western Aleutians), while the warning check keeps NWS's longitudes.
  const plot = extractFunction('plotStations');
  assert.match(plot, /if \(!inside\.length\) return undefined;\s*return \{ \.\.\.drawSearchRadius\([^)]*\),\s*states: \[\.\.\.new Set\(inside\.map\(\(\{ f \}\) => stationState\(f\)\)\.filter\(Boolean\)\)\] \};/);
  assert.match(plot, /const onScreenLng = lng \+ 360 \* Math\.round\(\(lon - lng\) \/ 360\);[\s\S]*makeStationMarker\([^)]*onScreenLng\)[\s\S]*stationRecords\.push\(\{ el, lat: la, lng \}\)/);
  // A map smaller than the fit padding is centred, not fitted at a nonsense zoom.
  const fitCalls = [], smallMap = {
    appZoom: 7,
    SEARCH_FIT_PAD_X: 80, SEARCH_FIT_PAD_Y: 136, SEARCH_FIT_TOP: 96, SEARCH_FIT_EDGE: 40, SEARCH_FIT_MAX_ZOOM: 11,
    prefersReducedMotion: { matches: false },
    map: { getSize: () => ({ x: 400, y: 120 }), setView: (at, zoom) => fitCalls.push('setView ' + zoom), flyToBounds: () => fitCalls.push('fly') }
  };
  const fit = vm.runInNewContext(`(${extractFunction('fitSearchRadius')})`, smallMap);
  assert.equal(fit({}, 40, -105, 12), false);
  assert.equal(smallMap.appZoom, 7, 'a zoom the user chose');
  assert.equal(fit({}, 40, -105), false);
  assert.deepEqual(fitCalls, ['setView 12', 'setView 8']);
  assert.equal(smallMap.appZoom, 8, 'the app\'s own: the next search may zoom out from it');

  // Never zoom OUT to fit: a user already closer in keeps their zoom (the map
  // just centres on the point); one further out still zooms in to the circle.
  const views = [];
  const fitAt = (userZoom, fitZoom) => vm.runInNewContext(`(${extractFunction('fitSearchRadius')})`, {
    SEARCH_FIT_PAD_X: 80, SEARCH_FIT_PAD_Y: 136, SEARCH_FIT_TOP: 96, SEARCH_FIT_EDGE: 40, SEARCH_FIT_MAX_ZOOM: 11,
    prefersReducedMotion: { matches: false }, L: { point: (x, y) => ({ x, y }) },
    map: { getSize: () => ({ x: 1200, y: 800 }), getBoundsZoom: () => fitZoom,
           setView: (c, z) => views.push(['setView', z]), flyToBounds: () => views.push(['fly']) }
  })({}, 40, -105, userZoom);
  assert.equal(fitAt(14, 9), false);
  assert.equal(fitAt(4, 9), true);
  assert.deepEqual(views, [['setView', 14], ['fly']]);
  const loadAt = extractFunction('loadStationsAt');
  // The zoom the last search was fitted at is the app's, not the user's: the next may
  // zoom out from it — once its circle is known, not by dipping out and back in first.
  // (Read again once the stations are in: `then` is a zoom made while they loaded.)
  const startAt = (zoom, appZoom, then) => vm.runInNewContext(`let appZoom = ${appZoom}, zoomNow = ${zoom}, moved;
    ${extractFunction('userZoom')}
    const lat = 40, lon = -105, map = { getZoom: () => zoomNow }, moveMapTo = (a, b, z) => { moved = zoomNow = z; };
    ${loadAt.match(/const zoom = map\.getZoom\(\)[\s\S]*?moveMapTo\(lat, lon, startZoom\);/)[0]}
    zoomNow = ${then} ?? zoomNow;
    [moved, userZoom(), appZoom].join();`);
  assert.equal(startAt(10, 10), '10,0,10', 'at the zoom the app chose: stays there, free to zoom out');
  assert.equal(startAt(14, 10), '14,14,10', 'the user zoomed in: kept');
  assert.equal(startAt(4, null), '8,0,8');
  assert.equal(startAt(6, 6), '8,0,8');
  assert.equal(startAt(7, 7), '7,0,7', 'a phone\'s circle fits at 7: no dip in to 8 and back out');
  assert.equal(startAt(7, 9), '7,7,9', 'a 7 the user chose is still theirs');
  assert.equal(startAt(8.6, 8), '9,0,9', 'a flight cut short: not a zoom the user chose');
  assert.equal(startAt(4, null, 13), '8,13,8', 'zoomed in while the stations loaded: kept too');
  assert.equal(startAt(4, null, 6.3), '8,0,8', 'still flying as they came in');
  assert.match(loadAt, /plotStations\(data, lat, lon, userZoom\(\)\)/);
  assert.match(extractFunction('fitSearchRadius'), /return false; \}\s*appZoom = fitZoom;/);

  // The dimming appears once the map has landed (mid-flight Leaflet only scales
  // the old drawing), reaches past the screen while dragging, and covers every
  // world copy on screen; reduced motion means no glide either.
  const draw = extractFunction('drawSearchRadius');
  assert.match(draw, /started = true;\s*mask\.addTo\(searchRadiusLayer\)\.bringToBack\(\);/);
  assert.doesNotMatch(draw, /fillOpacity: [\d.]+, interactive: false\s*\}\)\.addTo/);
  assert.match(draw, /setTimeout\(\(\) => \{ if \(!document\.hidden\) startGrow\(\); \}, 2000\);/);
  assert.match(html, /L\.svg\(\{ pane: 'searchRadius', padding: 0\.5 \}\)/);
  assert.match(html, /const SEARCH_MASK_OUTER = \[\[-85, -1800\], \[85, -1800\], \[85, 1800\], \[-85, 1800\]\];/);
  assert.match(extractFunction('fitSearchRadius'), /map\.fitBounds\(bounds, \{ \.\.\.options, animate: false \}\)/);
  // A light dimming; the RADIUS switch hides the whole circle (CSS only, so it
  // comes back intact), shows only while a circle is drawn, and is remembered.
  assert.match(draw, /fillColor: '#101826', fillOpacity: 0\.2,/);
  assert.match(draw, /searchRadius = circle;\s*map\.getContainer\(\)\.classList\.add\('has-search-radius'\);/);
  assert.match(extractFunction('clearSearchRadius'), /classList\.remove\('has-search-radius'\)/);
  assert.match(html, /#search-radius-btn \{ display: none; \}\s*#map\.has-search-radius #search-radius-btn \{ display: inline-flex; \}/);
  assert.match(html, /#map\.radius-off \.leaflet-searchRadius-pane,\s*#map\.radius-off \.search-radius-label \{ display: none; \}/);
  // Narrow phones: just the ring, so the row never wraps into the banner's space.
  assert.match(html, /@media \(max-width: 389px\) \{\s*#search-radius-btn \.radius-text \{\s*position: absolute; width: 1px; height: 1px; overflow: hidden;/);
  assert.match(html, /<span class="ring" aria-hidden="true"><\/span><span class="radius-text">RADIUS<\/span>/);
  // The switch stays put while a new search loads, and goes when the search fails.
  assert.match(loadAt, /clearStations\(\);[\s\S]*?classList\.add\('has-search-radius'\);\s*setStatus\('loading'/);
  assert.match(loadAt, /if \(area === areaGeneration\) \{\s*areaLoading = null;\s*map\.getContainer\(\)\.classList\.remove\('has-search-radius'\);/);
  const toggleRadius = extractFunction('setSearchRadiusShown');
  assert.match(toggleRadius, /classList\.toggle\('radius-off', !shown\)/);
  assert.match(toggleRadius, /try \{ localStorage\.setItem\(SEARCH_RADIUS_HIDDEN_KEY, shown \? '0' : '1'\); \} catch/);
  // Alerts are looked for in the circle's own box (2 radii wide), not the fit box.
  assert.match(draw, /const area = L\.latLng\(lat, lon\)\.toBounds\(2 \* r\);\s*return \{ west: area\.getWest\(\)/);
});

/** A stand-in for Leaflet's polygon, and a layer holding shapes (see liveChipSpots). */
class ChipPolygon { constructor(latlngs) { this.latlngs = latlngs; } getLatLngs() { return this.latlngs; } }
const chipLayer = (...shapes) => ({ eachLayer: fn => shapes.forEach(fn) });
const rect = (s, w, n, e) => new ChipPolygon([[{ lat: s, lng: w }, { lat: s, lng: e }, { lat: n, lng: e }, { lat: n, lng: w }]]);

test('live alert chips sit inside their own area: scattered parts, holes, the view', () => {
  const spots = (layer, view = [20, -130, 50, -80]) => vm.runInNewContext(`${extractFunction('liveChipSpots')}
    liveChipSpots([{ layer }], { getSouth: () => ${view[0]}, getWest: () => ${view[1]}, getNorth: () => ${view[2]}, getEast: () => ${view[3]} })`,
    { layer, Math, L: { Polygon: ChipPolygon, LineUtil: { isFlat: ring => !Array.isArray(ring[0]) } } });
  const inside = (spot, [s, w, n, e]) => spot.lat > s && spot.lat < n && spot.lng > w && spot.lng < e;
  // Two parts far apart (one zone of scattered bits): the middle of the box round
  // them is in neither, but every spot is inside one, the larger part's first.
  const west = [40, -100, 44, -96], east = [40, -84, 41, -83];
  const two = new ChipPolygon([rect(...west).getLatLngs(), rect(...east).getLatLngs()]);
  const found = Array.from(spots(chipLayer(two)));
  assert.ok(found.length > 0 && found.every(sp => inside(sp, west) || inside(sp, east)));
  assert.ok(inside(found[0], west), 'the roomier part first');
  // A ring round a hole (a lake): never in the hole.
  const ring = new ChipPolygon([rect(40, -100, 44, -96).getLatLngs()[0], rect(41, -99, 43, -97).getLatLngs()[0]]);
  assert.ok(Array.from(spots(chipLayer(ring))).every(sp => !inside(sp, [41, -99, 43, -97])));
  // Only the part in view counts; a shape out of view gives no spot.
  assert.ok(Array.from(spots(chipLayer(rect(40, -100, 44, -96)), [42, -98, 50, -80])).every(sp => sp.lat > 42 && sp.w >= -98));
  assert.equal(spots(chipLayer(rect(10, -100, 12, -96))).length, 0);
  // Other shapes (a line) are skipped.
  assert.equal(spots(chipLayer({ getLatLngs: () => [{ lat: 40, lng: -100 }, { lat: 44, lng: -96 }] })).length, 0);
});

test('live alert chips: one for neighbouring alerts of a type, the most serious first', () => {
  // A plain map: 20 px a degree, the view 1000 × 600 px from 50°N 130°W.
  const toPt = ll => (Array.isArray(ll) ? toPt({ lat: ll[0], lng: ll[1] }) : { x: (ll.lng + 130) * 20, y: (50 - ll.lat) * 20 });
  const point = (x, y) => ({ x, y, equals: o => o.x === x && o.y === y });
  const bounds = (s, w, n, e) => ({ getSouth: () => s, getWest: () => w, getNorth: () => n, getEast: () => e,
    getNorthEast: () => ({ lat: n, lng: e }), getSouthWest: () => ({ lat: s, lng: w }),
    getCenter: () => ({ lat: (s + n) / 2, lng: (w + e) / 2 }) });
  const chips = [];
  const ctx = {
    liveAlertsOn: true, Math, Map,
    LIVE_SIG_RANK: { S: 0, Y: 1, A: 2, W: 3 },
    liveChipLit: null, lit: [], clicked: [],
    highlightLiveAlert: (id, on) => ctx.lit.push(id + (on ? ' on' : ' off')),
    clickLiveAlert: (props, e) => ctx.clicked.push(props.cap_id + ' @' + e.latlng),
    liveLabelLayer: { clearLayers: () => { chips.length = 0; } },
    liveLabelObstacles: () => [], liveObstacleKey: () => '', liveLabelObstaclesSeen: '',
    shortAlertLabel: (type, subject) => (subject || type).toUpperCase(), alertRecordCache: new Map(), liveAlertTextColor: () => '#fff', liveAlertColor: () => '#483D8B', escapeHtml: s => s,
    map: { getBounds: () => bounds(20, -130, 50, -80), latLngToContainerPoint: ll => point(toPt(ll).x, toPt(ll).y),
           getSize: () => point(1000, 600), containerPointToLatLng: p => ({ lat: 50 - p.y / 20, lng: p.x / 20 - 130 }),
           getContainer: () => ({}) },
    L: { point, latLngBounds: ([s, w], [n, e]) => bounds(s, w, n, e), Polygon: ChipPolygon,
         LineUtil: { isFlat: ring => !Array.isArray(ring[0]) },
         DomUtil: { create: () => ({ style: {}, set innerHTML(h) { this.w = h.replace(/<[^>]+>/g, '').length * 11 + 14; }, get offsetWidth() { return this.w; }, remove() {} }) },
         tooltip: options => { const chip = { interactive: options.interactive, on: {} }; return { setLatLng(at) { chip.at = at; return this; },
           setContent(html) { chip.text = html.replace(/<[^>]+>/g, ''); return this; },
           on(type, fn) { chip.on[type] = fn; return this; }, addTo() { chips.push(chip); return this; } }; } }
  };
  // Alerts as the map service gives them: id → its props and the pieces in view
  // (each a rectangle, drawn as one polygon).
  const alert = (id, type, sig, s, w, n, e, ...more) => [id, { props: { cap_id: id, prod_type: type, sig },
    pieces: [[s, w, n, e], ...more].map(b => ({ bounds: bounds(...b), layer: chipLayer(rect(...b)) })) }];
  ctx.liveAlertsDrawnInView = () => new Map([
    alert('h3', 'Heat Advisory', 'Y', 34, -121, 37, -119.5),   // a run of three, each touching the next
    alert('h1', 'Heat Advisory', 'Y', 40, -124, 43, -121),     // (the largest, h1, gets their chip)
    alert('h2', 'Heat Advisory', 'Y', 37, -122, 40, -120),
    alert('h5', 'Heat Advisory', 'Y', 43.5, -110, 45, -108),   // not touching them: its own
    alert('h4', 'Heat Advisory', 'Y', 30, -96, 32, -94),       // far away: its own
    alert('f1', 'Flood Warning', 'W', 39.5, -121, 40, -115),   // another kind overlapping h2: its own
    // An alert's zones far apart, and another of its kind between them touching
    // neither: two areas, two chips (a box round the first would swallow it).
    alert('s1', 'Gale Watch', 'A', 46, -128, 47, -126, [22, -84, 23, -82]),
    alert('s2', 'Gale Watch', 'A', 30, -104, 31, -102)
  ]);
  const consts = html.match(/const LIVE_LABEL_LIMIT\s*=.*;/)[0];
  vm.runInNewContext(`${consts}\n${extractFunction('liveChipSpots')}\n${extractFunction('renderLiveLabels')}\nrenderLiveLabels();\nglobalThis.render = renderLiveLabels;`, ctx);
  assert.deepEqual(chips.map(c => c.text).sort(),
    ['FLOOD WARNING', 'GALE WATCH', 'GALE WATCH', 'HEAT ADVISORY', 'HEAT ADVISORY', 'HEAT ADVISORY']);
  // The run shares the chip of its largest; the separate two keep their own.
  const heat = chips.filter(c => c.text === 'HEAT ADVISORY').map(c => c.at.lng);
  assert.deepEqual(heat.sort((a, b) => a - b), [-122.5, -109, -95]);
  // Each chip can be clicked and hovered, like its alert's area: a click opens that
  // alert's popup where it landed, a hover lights the alert up and leaving puts it
  // out — and a chip redrawn from under the pointer (no mouseout) puts it out too.
  const runChip = chips.find(c => c.text === 'HEAT ADVISORY' && c.at.lng === -122.5);
  assert.ok(chips.every(c => c.interactive === true));
  runChip.on.click({ latlng: 'here' });
  assert.deepEqual(ctx.clicked, ['h1 @here']);
  runChip.on.mouseover();
  runChip.on.mouseout();
  runChip.on.mouseover();
  assert.equal(ctx.liveChipLit, 'h1');
  // Its first one's chip blocked (here by something over the map at h1), the next
  // of the run takes it: the run is still named, by h2.
  ctx.liveLabelObstacles = () => [{ left: 100, right: 200, top: 150, bottom: 190 }];
  ctx.render();
  assert.deepEqual(ctx.lit, ['h1 on', 'h1 off', 'h1 on', 'h1 off']);   // the redraw put h1's light out
  assert.equal(ctx.liveChipLit, null);
  const moved = chips.filter(c => c.text === 'HEAT ADVISORY').map(c => c.at.lng);
  // A chip whose first spot is taken (a Freeze Warning under a Gale Warning's chip)
  // tries other spots inside its own area instead of going without one.
  const saved = ctx.liveAlertsDrawnInView;
  ctx.liveLabelObstacles = () => [];
  ctx.liveAlertsDrawnInView = () => new Map([
    alert('g1', 'Gale Warning', 'W', 43, -125, 47, -95),     // the larger: its chip first, mid-view
    alert('z1', 'Freeze Warning', 'W', 42, -116, 48, -104)   // the same middle, but room below it
  ]);
  ctx.render();
  const freeze = chips.find(c => c.text === 'FREEZE WARNING');
  assert.ok(freeze, 'the Freeze Warning keeps a chip');
  assert.ok(freeze.at.lat > 42 && freeze.at.lat < 48 && freeze.at.lng > -116 && freeze.at.lng < -104, 'inside its own area');
  assert.ok(Math.abs(freeze.at.lat - 45) * 20 >= 22, 'clear of the Gale Warning chip');
  // Two statements side by side about different things: a chip each, saying what;
  // about the same thing (or neither known yet), one chip for both.
  ctx.liveAlertsDrawnInView = () => new Map([
    alert('p1', 'Special Weather Statement', 'S', 40, -120, 45, -110),
    alert('p2', 'Special Weather Statement', 'S', 40, -110, 45, -100)
  ]);
  ctx.render();
  assert.deepEqual(chips.map(c => c.text), ['SPECIAL WEATHER STATEMENT']);
  ctx.alertRecordCache.set('p1', { subject: 'Snow Squall' }).set('p2', { subject: 'Dense Fog' });
  ctx.render();
  assert.deepEqual(chips.map(c => c.text).sort(), ['DENSE FOG', 'SNOW SQUALL']);
  ctx.alertRecordCache.set('p2', { subject: 'Snow Squall' });
  ctx.render();
  assert.deepEqual(chips.map(c => c.text), ['SNOW SQUALL']);
  ctx.liveAlertsDrawnInView = saved;
  assert.deepEqual(moved.sort((a, b) => a - b), [-121, -109, -95]);
});

test('live alerts: NWS colours, readable popup text, one view request at a time', () => {
  const colours = vm.runInNewContext(`(() => {
    ${html.match(/const LIVE_ALERT_COLORS = \{[\s\S]*?\n\};/)[0]}
    ${extractFunction('alertHue')}
    ${extractFunction('liveAlertColor')}
    ${extractFunction('liveAlertTextColor')}
    return { liveAlertColor, liveAlertTextColor };
  })()`);
  assert.equal(colours.liveAlertColor('Tornado Warning'), '#FF0000');
  assert.equal(colours.liveAlertColor('Extreme Heat Warning'), '#C71585');
  assert.match(colours.liveAlertColor('Something New'), /^hsl\(\d+, 70%, 60%\)$/);
  // A type named like a built-in object key gets a hashed colour, not a function.
  assert.match(colours.liveAlertColor('constructor'), /^hsl\(/);
  assert.match(colours.liveAlertTextColor('toString'), /^hsl\(/);
  // Dark NWS colours are lightened for text on the dark popup.
  assert.equal(colours.liveAlertTextColor('Flash Flood Warning'), 'rgb(197, 128, 128)');

  const load = extractFunction('loadLiveAlerts');
  // An answer is dropped once a newer one is drawn (or live alerts are off); an
  // older view's answer that arrives first is still drawn. Only the newest
  // request's failure is reported, and retries wait while the page is hidden.
  assert.match(load, /if \(seq <= liveAppliedSeq \|\| !liveAlertsOn\) return;/, 'answers older than the drawn one are dropped');
  assert.match(load, /liveAppliedSeq = seq;\s*liveAnswered = true;\s*if \(newest\) liveViewPending = false;/);
  assert.match(load, /catch \(error\) \{\s*if \(seq !== liveAlertsSeq \|\| !liveAlertsOn\) return;/, 'only the newest failure counts');
  assert.match(load, /liveRetryTimer = setTimeout\(refreshLiveAlerts, 30_000\);/);
  assert.match(extractFunction('setLiveAlerts'), /liveAlertsSeq\+\+;[^\n]*\n\s*liveAppliedSeq = liveAlertsSeq;/, 'switching off drops answers on their way');
  // Never a misleading count while the view's own answer is on its way.
  assert.match(html, /map\.on\('moveend', \(\) => \{\s*if \(!liveAlertsOn\) return;[\s\S]*?liveViewPending = true;/);
  assert.match(extractFunction('renderLiveLegend'), /liveViewPending \? '· …' : `· \$\{total\}`/);
  assert.match(load, /const detail = liveAlertTolerance\(map\.getZoom\(\)\);[^\n]*\n\s*const tolerance = detail\.toFixed\(6\);[\s\S]*maxAllowableOffset: tolerance/, 'outlines simplified to the zoom');
  const toggle = extractFunction('setLiveAlerts');
  // The searched area's polygons are hidden with a class (kept intact), and the
  // full-map canvas is hidden when off so it can't catch their clicks. It is never
  // removed: Leaflet's canvas, added back after removal, draws nothing new until
  // the map moves (live alerts switched back on looked empty).
  assert.match(toggle, /classList\.toggle\('live-alerts-on', on\)/);
  assert.doesNotMatch(toggle, /removeLayer\(alertAreaGroup\)/);
  assert.doesNotMatch(toggle, /removeLayer\(liveAlertsRenderer\)/);
  assert.match(html, /#map:not\(\.live-alerts-on\) \.leaflet-liveAlerts-pane \{ display: none; \}/);
  assert.match(html, /#map\.live-alerts-on \.wx-alert-area \{ display: none; \}/);
  // (Its labels keep their size: one drawn while hidden would come back off-centre.)
  assert.match(html, /#map\.live-alerts-on \.alert-area-label:not\(\.live-area-label\) \{ visibility: hidden; \}/);
  // Live mode: name chips on the live areas, and the banner lists the alerts in
  // view (rebuilt only when that set changes), following every move of the map.
  assert.match(html, /map\.on\('moveend', \(\) => \{\s*if \(!liveAlertsOn\) return;[\s\S]*?liveViewPending = true;[^\n]*\n\s*liveViewGen\+\+;[^\n]*\n\s*renderLiveView\(\);/);
  // (The banner first: the chips are placed clear of it at its new size.)
  assert.match(extractFunction('renderLiveView'), /renderLiveLegend\(\);\s*renderLiveBanner\(\);[^\n]*\n\s*renderLiveLabels\(\);/);
  assert.match(extractFunction('toggleLiveAlertType'), /renderLiveBanner\(\);[^\n]*\n\s*renderLiveLabels\(\);/);
  assert.match(extractFunction('renderLiveBanner'), /if \(signature === liveBannerSignature\) return;[\s\S]*renderAlertBanner\(features, true\);/);
  // (Held while the moved view's answer is on its way: no shrink-and-refill.)
  assert.match(extractFunction('renderLiveBanner'), /if \(!liveAlertsOn \|\| liveViewPending\) return;/);
  assert.match(extractFunction('renderLiveLabels'), /className: 'alert-area-label live-area-label'/);
  // A chip on a sliver at the view's edge is nudged in whole, not cut in half.
  assert.match(extractFunction('renderLiveLabels'), /L\.point\(Math\.min\(Math\.max\(x, half \+ 4\), size\.x - half - 4\), Math\.min\(Math\.max\(y, 14\), size\.y - 14\)\)[\s\S]*?containerPointToLatLng\(pt\)/);
  // Chip widths are measured (the wide type defeats a guess), on a probe removed after.
  assert.match(extractFunction('renderLiveLabels'), /probe\.innerHTML = chipHtml\(type, text\); halves\.set\(text, probe\.offsetWidth \/ 2\);[\s\S]*probe\.remove\(\);\s*\}$/);
  // Each chip leads with a swatch of its area's own colour (the text is lightened),
  // kept in High Contrast mode too (it pairs the chip with its area's colour on the map).
  assert.match(html, /\.live-chip-swatch \{[^}]*forced-color-adjust: none;/);
  assert.match(extractFunction('renderLiveLabels'), /<span class="live-chip-swatch" aria-hidden="true" style="background:\$\{liveAlertColor\(type\)\}"><\/span>/);
  // Fixed elements (the station panel, locate, the badge) count as shown: no offsetParent test.
  assert.match(extractFunction('liveLabelObstacles'), /document\.getElementById\('fab-locate'\), document\.getElementById\('app-version'\)\]\s*\.filter\(el => el && el\.getClientRects\(\)\.length\)/);
  assert.match(extractFunction('renderLiveLabels'), /const obstacles = liveLabelObstacles\(\);\s*liveLabelObstaclesSeen = liveObstacleKey\(obstacles\);/);
  // The pin-mode banner too (by id: its const comes later), re-checked as pin mode
  // turns on or off (it also moves the panel) and as the banner's text arrives.
  assert.match(extractFunction('liveLabelObstacles'), /document\.getElementById\('tap-place-banner'\),/);
  assert.match(extractFunction('setTapMode'), /replaceLiveLabelsIfCrowded\(\);\s*\}$/);
  assert.match(html, /\}\)\.observe\(tapPlaceBanner\);\s*\/\/[^\n]*\n\s*liveLabelSpace\.observe\(tapPlaceBanner\);/);
  // …and are placed again whenever the station panel opens, closes or changes size,
  // or the map buttons' control does (its colour key opening, the buttons folding).
  assert.match(html, /new LiveAlertsControl\(\)\.addTo\(map\);\s*\/\/[^\n]*\n\s*liveLabelSpace\.observe\(document\.querySelector\('\.live-alerts-ctl'\)\);/);
  // (And the alert banner: shown, grown or shrunk by a refresh or a new search.)
  assert.match(html, /const liveLabelSpace = new ResizeObserver\(replaceLiveLabelsIfCrowded\);\s*liveLabelSpace\.observe\(popupPanel\);\s*liveLabelSpace\.observe\(alertBanner\);[^\n]*\n\s*popupPanel\.addEventListener\('animationend', e => \{ if \(e\.target === popupPanel\) replaceLiveLabelsIfCrowded\(\); \}\);/);
  // …but only when something they avoid moved: a new LIVE ALERTS count resizes the
  // control right after a view update has placed them, and that needs no second go.
  const crowd = { liveAlertsOn: true, boxes: [{ left: 0, top: 500, right: 120.4, bottom: 540 }], placed: 0, Math };
  vm.runInNewContext(`${html.match(/const liveObstacleKey = [\s\S]*?\.join\(';'\);/)[0]}
    let liveLabelObstaclesSeen = '';
    const liveLabelObstacles = () => boxes;
    const renderLiveLabels = () => { placed++; liveLabelObstaclesSeen = liveObstacleKey(liveLabelObstacles()); };
    ${extractFunction('replaceLiveLabelsIfCrowded')}
    replaceLiveLabelsIfCrowded();                                  // first look: placed
    replaceLiveLabelsIfCrowded();                                  // nothing moved: not again
    boxes = [{ left: 0, top: 500, right: 120.2, bottom: 540 }];
    replaceLiveLabelsIfCrowded();                                  // under a pixel: not again
    boxes = [{ left: 0, top: 480, right: 120, bottom: 540 }];
    replaceLiveLabelsIfCrowded();                                  // the key grew: placed
    liveAlertsOn = false; boxes = [];
    replaceLiveLabelsIfCrowded();                                  // live alerts off: nothing`, crowd);
  assert.equal(crowd.placed, 2);
  // …while the searched area's alerts keep updating underneath without replacing
  // it, and switching live mode off brings the searched area's banner back.
  assert.match(extractFunction('showAlerts'), /if \(!liveAlertsOn\) renderAlertBanner\(alerts\);/);
  assert.match(toggle, /renderAlertBanner\(shownAlerts\);/);
  // On or off is remembered: a reload brings live alerts back as they were left.
  assert.match(toggle, /liveAlertsOn = on;[\s\S]*?localStorage\.setItem\(LIVE_ALERTS_ON_KEY, on \? '1' : '0'\)/);
  // …waiting for the opening search's area when the app opens on a place to search
  // (no wasted download of the starting view: start-up moves are ignored), or
  // LIVE_DEFERRED_LOAD_MS at most.
  assert.match(html, /if \(localStorage\.getItem\(LIVE_ALERTS_ON_KEY\) === '1'\) \{[\s\S]*?setLiveAlerts\(true, \['station', 'lat', 'zip', 'addr'\]\.some\(key => opening\.has\(key\)\)\);/);
  assert.match(toggle, /liveWaitsForSearch = waitForSearch;\s*if \(waitForSearch\) \{[\s\S]*?setTimeout\(\(\) => liveDeferredLoad\(since\), LIVE_DEFERRED_LOAD_MS\);\s*\}\s*else loadLiveAlerts\(\);/);
  // The fallback keeps waiting while the opening search is still finding the
  // place (a slow lookup), up to a limit; once the area is drawn the load comes
  // soon (or at the landing of the fit's flight).
  const deferred = vm.runInNewContext(`(() => {
    let loads = 0, timers = [], now = 0;
    const LIVE_DEFERRED_MAX_MS = 20000;
    let liveWaitsForSearch = true, settledSearch = 0, searchGeneration = 1, liveMoveTimer = 0;
    const Date = { now: () => now };
    const setTimeout = fn => { timers.push(fn); return timers.length; };
    function loadLiveAlerts() { loads++; }
    ${extractFunction('liveDeferredLoad')}
    return {
      run: () => liveDeferredLoad(0), tick: ms => { now += ms; const fn = timers.shift(); fn && fn(); },
      settle: () => { settledSearch = searchGeneration; }, get loads() { return loads; }, get pending() { return timers.length; }
    };
  })()`);
  deferred.run();
  assert.equal(deferred.loads, 0, 'still looking the place up: keep waiting');
  assert.equal(deferred.pending, 1);
  deferred.settle();           // the lookup ended (the search failed or landed elsewhere)
  deferred.tick(1000);
  assert.equal(deferred.loads, 1);
  assert.match(extractFunction('liveSearchLanded'), /setTimeout\(\(\) => \{ if \(!mapMoving\) loadLiveAlerts\(\); \}, 350\);/);
  assert.match(html, /map\.on\('moveend', \(\) => \{\s*if \(!liveAlertsOn\) return;[^\n]*\n[^\n]*\n\s*if \(liveWaitsForSearch\) return;/);
  assert.match(extractFunction('loadStationsAt'), /plotStations\(data, lat, lon, userZoom\(\)\);[^\n]*[\s\S]*?liveSearchLanded\(\);/);
  // Pin mode: a tap on an alert area places the pin instead of opening a popup.
  const pieces = extractFunction('addLivePiece');
  assert.match(pieces, /layer\.on\('click', e => clickLiveAlert\(props, e\)\);/);
  assert.match(extractFunction('clickLiveAlert'), /if \(tapModeActive\) return;[\s\S]*openLiveAlertPopup\(props, e\.latlng, e\.originalEvent\)/);
  // A name chip stands for its alert too (also off its area): its popup on a click,
  // the alert lit up on hover — and a light left on by a redrawn chip put out.
  const chipCode = extractFunction('renderLiveLabels');
  // (In a pane under the markers, 600: a chip over a station or the search pin
  // would otherwise take its clicks, hover and drag.)
  assert.match(html, /map\.createPane\('liveLabels'\)\.style\.zIndex = 590;/);
  assert.match(chipCode, /L\.tooltip\(\{ pane: 'liveLabels', permanent: true, direction: 'center', interactive: true,/);
  assert.match(chipCode, /interactive: true,[\s\S]*?\.on\('click', e => clickLiveAlert\(props, e\)\)\s*\.on\('mouseover', \(\) => \{ liveChipLit = props\.cap_id; highlightLiveAlert\(props\.cap_id, true\); \}\)\s*\.on\('mouseout', \(\) => \{ liveChipLit = null; highlightLiveAlert\(props\.cap_id, false\); \}\)/);
  assert.match(chipCode, /^function renderLiveLabels\(\) \{\s*\/\/[^\n]*\n\s*if \(liveChipLit\) \{ highlightLiveAlert\(liveChipLit, false\); liveChipLit = null; \}/);

  // A click on the open live popup's own alert closes it and leaves it closed (a
  // toggle): the click-away handler remembers that click, and the area's click
  // handler, which runs next with the same DOM event, then skips reopening it.
  assert.match(extractFunction('clickLiveAlert'), /if \(liveClosingClick\?\.event === e\.originalEvent && liveClosingClick\.capId === props\.cap_id\) return;/);
  const ctx = {
    pressStartedInMap: false, alertAreaOwners: new Map(), activeAlertAreaOwner: null,
    map: { closePopup() {} }, openAlertPopupElement: () => ({ contains: () => false }),
    livePopup: { isOpen: () => true }, livePopupCapId: 'cap-1', liveClosingClick: null
  };
  const clickAway = vm.runInNewContext(`${extractFunction('endsMapDrag')} (${extractFunction('handleAlertPopupClickAway')})`, ctx);
  const click = { detail: 1, target: { closest: () => null }, stopPropagation() {} };
  clickAway(click);
  assert.equal(ctx.liveClosingClick.event, click);
  assert.equal(ctx.liveClosingClick.capId, 'cap-1');
});

/** The live-alert saved copy's helpers in a vm (consts from the page, as written). */
function liveCacheKit(extra = {}) {
  const consts = ['LIVE_CACHE_MAX_AGE_MS', 'LIVE_CACHE_MAX_BYTES', 'LIVE_CACHE_VERSION', 'LIVE_FRESH_MS']
    .map(name => html.match(new RegExp(`const ${name}\\s*=.*;`))[0]).join('\n');
  return vm.runInNewContext(`(() => {
    ${consts}
    let liveCache = [], liveAlertsOn = true, liveAnswered = false, liveViewPending = false, liveCacheTried = false, liveRun = 0;
    ${['liveField', 'liveProps', 'liveAlertEnded', 'liveAlertEndsAt', 'placeGeometry', 'geometryBox', 'liveBoxesMeet', 'liveCacheMerge',
       'liveCacheTrim', 'liveViewFresh'].map(extractFunction).join('\n')}
    async ${extractFunction('restoreLiveCache')}
    return { liveCacheMerge, liveCacheTrim, liveViewFresh, liveBoxesMeet, geometryBox, restoreLiveCache,
             get cache() { return liveCache; }, set cache(v) { liveCache = v; },
             set on(v) { liveAlertsOn = v; }, set answered(v) { liveAnswered = v; }, get pending() { return liveViewPending; },
             again: () => { liveCacheTried = true; }, switched: () => { liveRun++; } };
  })()`, { Date, Math, JSON, Number, Array, Infinity, Promise, setTimeout, ...extra });
}

test('live alerts saved on the device: replaced per box, 15 minutes at most, ended ones gone', () => {
  const k = liveCacheKit();
  const later = new Date(Date.now() + 3_600_000).toISOString(), past = new Date(Date.now() - 1000).toISOString();
  const feature = (id, [w, s, e, n], extra = {}) => ({ type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
    properties: { prod_type: 'Flood Warning', sig: 'W', cap_id: id, ends: later, expiration: later, ...extra } });
  const box = (west, south, east, north) => ({ west, south, east, north });
  const now = Date.now();
  // An answer for a box is saved…
  let saved = k.liveCacheMerge([], [feature('a', [-100, 40, -99, 41]), feature('b', [-90, 40, -89, 41])], [box(-110, 30, -80, 50)], now);
  assert.deepEqual(Array.from(saved, p => p.f.properties.cap_id).sort(), ['a', 'b']);
  assert.ok(saved.every(p => p.at === now && p.size > 0 && p.w <= p.e));
  // …the next answer for that box replaces what was there (b was cancelled)…
  saved = k.liveCacheMerge(saved, [feature('a', [-100, 40, -99, 41])], [box(-110, 30, -80, 50)], now + 1000);
  assert.deepEqual(Array.from(saved, p => p.f.properties.cap_id), ['a']);
  // …and new areas loaded elsewhere are added, the rest kept.
  saved = k.liveCacheMerge(saved, [feature('c', [-75, 40, -74, 41])], [box(-79, 30, -70, 50)], now + 2000);
  assert.deepEqual(Array.from(saved, p => p.f.properties.cap_id).sort(), ['a', 'c']);
  // A whole-world answer replaces everything.
  assert.deepEqual(Array.from(k.liveCacheMerge(saved, [feature('d', [10, 10, 11, 11])], [box(-180, -85, 180, 85)], now), p => p.f.properties.cap_id), ['d']);
  // Across the date line: a zone at 179°E…179°W meets a box just west of -180.
  const aleutian = k.liveCacheMerge([], [feature('e', [179, 51, 181, 52])], [box(170, 45, 180, 60)], now);
  assert.equal(aleutian.length, 1);
  assert.equal(k.liveBoxesMeet(aleutian[0], box(-180, 45, -175, 60)), true);
  assert.equal(k.liveBoxesMeet(aleutian[0], box(-100, 45, -90, 60)), false);
  // Kept 15 minutes at most; an alert that has ended goes at once.
  const old = { ...saved[0], at: now - 15 * 60_000 };
  const ended = { ...saved[1], f: feature('x', [-75, 40, -74, 41], { ends: past }) };
  assert.equal(k.liveCacheTrim([old, ended], now).length, 0);
  assert.equal(k.liveCacheTrim([{ ...old, at: now - 14 * 60_000 }], now).length, 1);
  // Saved "in the future" (the clock was set back since): its age is unknown, so it goes.
  assert.equal(k.liveCacheTrim([{ ...old, at: now + 3_600_000 }], now).length, 0);
  assert.equal(k.liveCacheTrim([{ ...old, at: now + 1000 }], now).length, 1, 'a second or so: clock jitter, kept');
  // Over its size, the oldest go first.
  const big = (id, at) => ({ ...saved[0], f: feature(id, [-100, 40, -99, 41]), at, size: 5_000_000 });
  assert.deepEqual(Array.from(k.liveCacheTrim([big('old', now - 2000), big('new', now - 1000)], now), p => p.f.properties.cap_id), ['new']);
});

test('live alerts: null properties, a zone split at the date line, and the 2-minute prune', () => {
  const k = liveCacheKit();
  const now = Date.now();
  // GeoJSON allows null properties: kept and trimmed like any other piece.
  const bare = { type: 'Feature', properties: null, geometry: { type: 'Polygon', coordinates: [[[-100, 40], [-99, 40], [-99, 41], [-100, 40]]] } };
  assert.equal(k.liveCacheMerge([], [bare], [{ west: -110, south: 30, east: -90, north: 50 }], now).length, 1);
  // A zone split at the date line into two parts keeps one small box (not the world).
  const split = { type: 'MultiPolygon', coordinates: [
    [[[179.5, 51], [180, 51], [180, 52], [179.5, 52], [179.5, 51]]],
    [[[-180, 51], [-179.5, 51], [-179.5, 52], [-180, 52], [-180, 51]]]] };
  const b = k.geometryBox(split);
  assert.ok(b.e - b.w <= 1.01, `box ${b.w}…${b.e}`);
  // Every 2-minute tick takes off what's over 15 minutes old or over, downloads
  // failing or not (and trims the saved copy).
  const drawnOut = [];
  const later = new Date(now + 3_600_000).toISOString(), past = new Date(now - 1000).toISOString();
  const piece = (at, ends) => ({ at, props: { prod_type: 'Flood Warning', ends }, layer: { at } });
  const livePieces = new Set([piece(now - 16 * 60_000, later), piece(now - 60_000, past), piece(now - 60_000, later)]);
  const prune = vm.runInNewContext(`(() => {
    const LIVE_CACHE_MAX_AGE_MS = 15 * 60_000;
    let liveCache = [];
    ${extractFunction('liveAlertEnded')}
    ${extractFunction('liveAlertEndsAt')}
    ${extractFunction('pruneLivePieces')}
    return pruneLivePieces;
  })()`, { livePieces, liveAlertsLayer: { removeLayer: l => drawnOut.push(l.at) }, liveCacheTrim: c => c,
           saveLiveCache: () => {}, renderLiveView: () => {}, scheduleLiveExpiry: () => {}, Date });
  prune(now);
  assert.equal(drawnOut.length, 2, 'the old one and the ended one');
  assert.equal(livePieces.size, 1);
});

test('live alerts: taken off the moment they turn 15 minutes old or end, not at the next check', () => {
  const now = Date.now();
  const timers = [];
  const warning = { prod_type: 'Flood Warning' };   // no end: "until further notice"
  const ctx = { liveAlertsOn: true, liveExpiryTimer: 0, Infinity, Math, Date, Number,
    livePieces: new Set([{ at: now - 60_000, props: warning }, { at: now - 10 * 60_000, props: warning }]),   // drawn: the oldest 10 min old
    liveCache: [{ at: now - 12 * 60_000, f: { properties: warning } }],                                      // saved: older still, 12 min
    pruneLivePieces: () => {}, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {} };
  const schedule = vm.runInNewContext(`(() => {
    const LIVE_CACHE_MAX_AGE_MS = 15 * 60_000;
    ${extractFunction('liveField')}
    ${extractFunction('liveProps')}
    ${extractFunction('liveAlertEndsAt')}
    ${extractFunction('scheduleLiveExpiry')}
    return scheduleLiveExpiry;
  })()`, ctx);
  schedule();
  // The saved piece is the oldest: it turns 15 in 3 minutes — the wake-up is then.
  assert.equal(timers.length, 1);
  assert.ok(Math.abs(timers[0].ms - 3 * 60_000) < 1000, `in ${timers[0].ms} ms`);
  assert.equal(timers[0].fn, ctx.pruneLivePieces);
  // An alert that ends sooner (in a minute) wakes it then — drawn or saved alike.
  ctx.livePieces.add({ at: now, props: { prod_type: 'Heat Advisory', ends: new Date(now + 60_000).toISOString() } });
  schedule();
  assert.ok(Math.abs(timers.at(-1).ms - 60_000) < 1000, `in ${timers.at(-1).ms} ms`);
  ctx.livePieces = new Set([...ctx.livePieces].filter(p => !p.props.ends));
  ctx.liveCache.push({ at: now, f: { properties: { prod_type: 'Special Weather Statement', expiration: new Date(now + 90_000).toISOString() } } });
  schedule();
  assert.ok(Math.abs(timers.at(-1).ms - 90_000) < 1000, `in ${timers.at(-1).ms} ms`);
  ctx.liveCache.pop();
  timers.length = 1;
  // Already due: at once. Nothing left, or live alerts off: no wake-up.
  ctx.liveCache = [{ at: now - 20 * 60_000, f: { properties: warning } }];
  schedule();
  assert.ok(timers[1].ms <= 100);
  // A drawn piece dated far ahead (the clock set back 30 days): the wait is capped at
  // a timer's longest, not overflowed into firing at once, over and over.
  ctx.liveCache = [];
  ctx.livePieces = new Set([{ at: now + 30 * 86_400_000, props: warning }]);
  schedule();
  assert.equal(timers[2].ms, 2 ** 31 - 1);
  timers.length = 2;
  ctx.livePieces = new Set(); ctx.liveCache = [];
  schedule();
  ctx.liveAlertsOn = false; ctx.liveCache = [{ at: now }];
  schedule();
  assert.equal(timers.length, 2);
  // When an alert ends, by the same rule as "ended": its hazard end; none for a
  // warning, watch or advisory without one; else its message's expiration.
  const endsAt = vm.runInNewContext(`(${extractFunction('liveAlertEndsAt')})`, { Date, Infinity, Number });
  assert.equal(endsAt({ prod_type: 'Flood Warning', ends: '2026-10-04T12:00:00Z' }), Date.parse('2026-10-04T12:00:00Z'));
  assert.equal(endsAt({ prod_type: 'River Flood Warning', expiration: '2026-10-04T12:00:00Z' }), Infinity);
  assert.equal(endsAt({ prod_type: 'Special Weather Statement', expiration: '2026-10-04T12:00:00Z' }), Date.parse('2026-10-04T12:00:00Z'));
  assert.equal(endsAt({ prod_type: 'Special Weather Statement', expiration: 'soon' }), Infinity);
  // Set after each answer, after the saved copy is drawn, and after each prune; cleared
  // when live alerts go off; and on coming back to the page, what came due is taken off.
  assert.match(extractFunction('loadLiveAlerts'), /saveLiveCache\(\);\s*scheduleLiveExpiry\(\);/);
  assert.match(extractFunction('pruneLivePieces'), /scheduleLiveExpiry\(\);\s*\}$/);
  assert.match(extractFunction('setLiveAlerts'), /clearTimeout\(liveExpiryTimer\);/);
  assert.match(html, /if \(document\.visibilityState === 'visible' && liveAlertsOn\) pruneLivePieces\(\);/);
});

test('live alerts: a view downloaded moments ago (as finely) needs no new download', () => {
  const k = liveCacheKit();
  const area = (w, s, e, n) => ({ contains: v => v.w >= w && v.e <= e && v.s >= s && v.n <= n });
  const view = { w: -100, s: 40, e: -95, n: 45 };
  const now = Date.now();
  const fresh = [{ boxes: [area(-110, 35, -90, 50)], tol: 0.01, at: now - 30_000 }];
  assert.equal(k.liveViewFresh(fresh, view, 0.01, now), true);
  assert.equal(k.liveViewFresh(fresh, view, 0.02, now), true, 'zoomed out: coarser is fine');
  assert.equal(k.liveViewFresh(fresh, view, 0.005, now), false, 'zoomed in: needs finer outlines');
  assert.equal(k.liveViewFresh(fresh, { w: -120, s: 40, e: -95, n: 45 }, 0.01, now), false, 'partly outside');
  assert.equal(k.liveViewFresh(fresh, view, 0.01, now + 31_000), false, 'over a minute old');
  assert.equal(k.liveViewFresh([], view, 0.01, now), false);
  // At every zoom, the detail recorded for a view passes for that same zoom (it was
  // once rounded, and failed at zooms 9, 11, 13…).
  const tolerance = vm.runInNewContext(`(${extractFunction('liveAlertTolerance')})`);
  for (let zoom = 3; zoom <= 18; zoom++) {
    assert.equal(k.liveViewFresh([{ boxes: [area(-110, 35, -90, 50)], tol: tolerance(zoom), at: now }], view, tolerance(zoom), now), true, `zoom ${zoom}`);
  }
  // A newer answer touching a recorded region supersedes it (its outlines there were
  // replaced, perhaps coarser): zoomed out then back in, the view is downloaded again.
  const load = extractFunction('loadLiveAlerts');
  assert.match(load, /liveFreshViews\.filter\(v => now - v\.at < LIVE_FRESH_MS && !v\.boxes\.some\(reachesFar\) &&\s*!v\.boxes\.some\(b => queried\.some\(q => q\.intersects\(b\)\)\)\)/);
  // A whole-world answer is fresh only on the copy of the world its shapes were placed
  // on, not every copy (its replaced region is): a long pan at that zoom downloads again.
  const lonBox = (w, e) => ({ getWest: () => w, getEast: () => e, getSouth: () => -60, getNorth: () => 80,
    contains: v => v.w >= w && v.e <= e, intersects: o => o.getWest() <= e && o.getEast() >= w });
  const fresh2 = vm.runInNewContext(`(() => {
    const LIVE_FRESH_MS = 60_000;
    let liveFreshViews = [];
    ${extractFunction('liveViewFresh')}
    return (boxes, b, queried, nearLon, now, detail = 1) => {
      ${load.match(/const reachesFar = [\s\S]*?tol: detail, at: now \}\];/)[0]}
      return liveFreshViews;
    };
  })()`, { L: { latLngBounds: ([, w], [, e]) => lonBox(w, e) } });
  const world = [{ west: -180, east: 180 }];
  const wide = (w, e) => ({ w, e, s: 0, n: 0, getWest: () => w, getEast: () => e });   // (a view)
  // (A 400° view asked for around -100: its shapes were placed on -280…80.)
  let views = fresh2(world, lonBox(-300, 100), [lonBox(-1e6, 1e6)], -100, now);
  assert.equal(views.length, 1);
  assert.equal([views[0].boxes[0].getWest(), views[0].boxes[0].getEast()].join(), '-280,80', 'the copy drawn, not the whole-world box');
  assert.equal(k.liveViewFresh(views, wide(-200, 0), 1, now), true);
  assert.equal(k.liveViewFresh(views, wide(-180, 90), 1, now), false, 'reaching onto the next copy, never drawn');
  assert.equal(k.liveViewFresh(views, wide(150, 350), 1, now), false, 'panned onto the next copy');
  // Zoomed right out, the view itself is over a full turn wide and fits in no copy:
  // fresh while its middle stays within 45° of where the shapes were placed (-100).
  assert.equal(views[0].around, -100);
  assert.equal(k.liveViewFresh(views, wide(-400, 200), 1, now), true, 'a 600° view around -100');
  assert.equal(k.liveViewFresh(views, wide(-360, 240), 1, now), true, 'nudged 40°');
  assert.equal(k.liveViewFresh(views, wide(-300, 300), 1, now), false, 'panned 100°: downloaded around its new middle');
  assert.equal(k.liveViewFresh(views, wide(-400, 200), 0.5, now), false, 'zoomed in: needs finer outlines');
  // A region over half a turn from where an answer was placed may hold a piece just
  // dropped (replaceLivePieces' farAway rule: over a full turn): it goes too, and
  // coming back, it's downloaded again.
  views = fresh2([{ west: -110, east: -90 }, { west: 170, east: 180 }], null, [lonBox(610, 630)], 620, now + 1000);
  assert.equal(views.map(v => v.boxes[0].getWest()).join(), '610', 'the old region (-280…80) is gone');
});

test('live alerts: the saved copy is drawn at once on opening, unless an answer beat it', async () => {
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const feature = id => ({ geometry: { type: 'Polygon', coordinates: [[[-100, 40], [-99, 40], [-99, 41], [-100, 41], [-100, 40]]] },
    properties: { prod_type: 'Flood Warning', cap_id: id, ends: later } });
  const run = async (saved, setup = () => {}) => {
    const drawn = [], erased = [], scheduled = [];
    const k = liveCacheKit({
      liveCacheStore: async () => ({ get: () => { const read = {}; setTimeout(() => { read.result = saved; read.onsuccess(); }); return read; } }),
      map: { getBounds: () => ({ getWest: () => -110, getEast: () => -90 }) },
      addLivePiece: (f, at) => drawn.push(f.properties.cap_id + '@' + (Date.now() - at < 60_000 ? 'recent' : 'old')),
      restackLivePieces: () => {}, renderLiveView: () => {}, saveLiveCache: () => erased.push(true),
      scheduleLiveExpiry: () => scheduled.push(true)
    });
    setup(k);
    await k.restoreLiveCache();
    return { k, drawn, erased, scheduled };
  };
  const now = Date.now();
  const v = Number(html.match(/const LIVE_CACHE_VERSION = (\d+);/)[1]);
  const pieces = [{ f: feature('fresh'), s: 40, w: -100, n: 41, e: -99, at: now - 60_000, size: 10 },
                  { f: feature('stale'), s: 40, w: -100, n: 41, e: -99, at: now - 16 * 60_000, size: 10 }];
  // Under 15 minutes old: drawn at once (with its saved time), and "…" until the fresh answer.
  const opened = await run({ version: v, pieces });
  assert.deepEqual(opened.drawn, ['fresh@old']);
  assert.equal(opened.k.pending, true);
  assert.equal(opened.scheduled.length, 1, 'its 15-minute wake-up is set');
  assert.equal(opened.k.cache.length, 1, 'the stale piece is dropped from the copy too');
  // The fresh answer came first: the copy is left alone (it would only bring back what it replaced).
  assert.deepEqual((await run({ version: v, pieces }, k => { k.answered = true; })).drawn, []);
  // Live alerts switched off meanwhile: nothing drawn.
  assert.deepEqual((await run({ version: v, pieces }, k => { k.on = false; })).drawn, []);
  // A copy of another layout: not drawn, and erased.
  const other = await run({ version: v + 1, pieces });
  assert.deepEqual(other.drawn, []);
  assert.equal(other.erased.length, 1);
  // Nothing saved (or no storage): nothing drawn.
  assert.deepEqual((await run(null)).drawn, []);
  // Only on the page's first start: switched off (erased) and on again, nothing comes back…
  assert.deepEqual((await run({ version: v, pieces }, k => k.again())).drawn, []);
  // …not even from a read already under way when it was switched.
  const racing = liveCacheKit({
    liveCacheStore: async () => ({ get: () => { const read = {}; setTimeout(() => { read.result = { version: v, pieces }; read.onsuccess(); }); return read; } }),
    map: { getBounds: () => ({ getWest: () => -110, getEast: () => -90 }) },
    addLivePiece: () => { throw new Error('drew an erased copy'); }, restackLivePieces: () => {}, renderLiveView: () => {}, saveLiveCache: () => {},
    scheduleLiveExpiry: () => {}
  });
  const reading = racing.restoreLiveCache();
  racing.switched();   // off and on again while it reads
  await reading;
  assert.equal(racing.cache.length, 0);
});

test('live alerts: requests spaced 2 s apart, the saved copy kept in step and erased when off', async () => {
  const load = extractFunction('loadLiveAlerts');
  // At most one request every 2 s; a sooner one waits its turn, never dropped.
  assert.match(html, /const LIVE_MIN_GAP_MS = 2_000;/);
  const timers = [], cleared = [];
  const gap = {
    liveAlertsOn: true, liveWaitsForSearch: false, liveLastRequestAt: Date.now() - 500, liveAlertsSeq: 0,
    liveGapTimer: 0, liveLoadOwed: true, mapMoving: false, Date, LIVE_MIN_GAP_MS: 2000, liveViewGen: 0,
    setTimeout: (fn, ms) => timers.push({ fn, ms }) && timers.length, clearTimeout: id => cleared.push(id),
    clearTimeout2: null, liveRetryTimer: 0,
    map: { getBounds: () => { throw new Error('sent'); } }   // the request itself starts here
  };
  const loadFn = vm.runInNewContext(`(async ${load})`, gap);
  // 0.5 s after the last request: it waits its turn (about 1.5 s), sending nothing.
  await loadFn();
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms > 1400 && timers[0].ms <= 1500);
  assert.equal(gap.liveAlertsSeq, 0);
  // A second call meanwhile replaces the waiting one (the latest wins, none dropped).
  await loadFn();
  assert.equal(timers.length, 2);
  assert.ok(cleared.includes(gap.liveGapTimer) || cleared.length >= 2);
  // Its turn comes mid-drag: not sent, owed to the drag's end.
  gap.mapMoving = true; gap.liveLoadOwed = false;
  timers[1].fn();
  assert.equal(gap.liveLoadOwed, true);
  assert.equal(gap.liveAlertsSeq, 0);
  // 2 s on: it goes (and owes nothing).
  gap.mapMoving = false;
  gap.liveLastRequestAt = Date.now() - 2500;
  await assert.rejects(loadFn(), /sent/);
  assert.equal(gap.liveAlertsSeq, 1);
  assert.equal(gap.liveLoadOwed, false);
  // Once the map has moved on, the answer for the view before isn't the newest, even
  // while the moved view's request isn't sent yet (in its 350 ms pause, waiting its
  // turn, or owed to a drag's end): the count keeps its "…" (it'd describe the view
  // before), and no doubtful empty answer is re-checked for that old view.
  assert.match(load, /const seq = \+\+liveAlertsSeq;\s*const gen = liveViewGen;/);
  assert.match(load, /const newest = seq === liveAlertsSeq && gen === liveViewGen;/);   // (each move counts: see the moveend test)
  // Each drawn answer is fresh for a minute and saved in place of what was there.
  assert.match(load, /replaceLivePieces\(features, queried, nearLon\);[\s\S]*?\{ boxes: wholeWorld \? \[L\.latLngBounds\(\[b\.getSouth\(\), nearLon - 180\], \[b\.getNorth\(\), nearLon \+ 180\]\)\] : queried,\s*around: wholeWorld \? nearLon : null, tol: detail, at: now \}[\s\S]*?liveCache = liveCacheMerge\(liveCache, unique, boxes, now\);\s*saveLiveCache\(\);/);
  // A move inside a fresh region needs no download; the 2-minute check always downloads.
  assert.match(html, /if \(!liveLoadOwed && liveViewFresh\(liveFreshViews, map\.getBounds\(\), liveAlertTolerance\(map\.getZoom\(\)\), Date\.now\(\)\)\) \{\s*liveViewPending = false;\s*renderLiveView\(\);\s*\} else loadLiveAlerts\(\);/);
  assert.match(extractFunction('refreshLiveAlerts'), /if \(!liveAlertsOn\) return;\s*pruneLivePieces\(\);[\s\S]*loadLiveAlerts\(\);/);
  // On: the saved copy at once; off: erased with the areas.
  const toggle = extractFunction('setLiveAlerts');
  assert.match(toggle, /liveRefreshTimer = setInterval\(refreshLiveAlerts, ALERTS_REFRESH_MS\);\s*restoreLiveCache\(\);/);
  assert.match(toggle, /liveCache = \[\];\s*saveLiveCache\(true\);/);
  assert.match(toggle, /clearTimeout\(liveGapTimer\);[\s\S]*?liveAnswered = false;\s*liveFreshViews = \[\];/);
  // Its own store (the origin may host other apps), saved a moment after changes and
  // at once when the page is put away.
  assert.match(html, /const LIVE_CACHE_DB = 'wxmap-weather-stations-live-alerts';/);
  assert.match(html, /if \(document\.visibilityState === 'hidden' && liveCacheSaveTimer\) saveLiveCache\(true\);/);
  // Drawn pieces too old (from the saved copy, never updated since) go at the next answer.
  assert.match(extractFunction('replaceLivePieces'), /now - piece\.at >= LIVE_CACHE_MAX_AGE_MS/);
});

test('live alerts: each answer replaces what was drawn in its box (NOAA renumbers records)', () => {
  // A tiny stand-in for Leaflet: bounds are [west, south, east, north] boxes.
  const box = (w, s, e, n) => ({ w, s, e, n, intersects: o => !(o.e < w || o.w > e || o.n < s || o.s > n),
    getCenter: () => ({ lat: (s + n) / 2, lng: (w + e) / 2 }), isValid: () => true });
  const drawn = new Set();
  const fake = {
    L: { geoJSON: g => ({ g, on() {}, bringToFront() {}, setStyle() {},
      getBounds: () => (g.box ? box(...g.box) : { isValid: () => false }) }) },
    liveAlertsLayer: { addLayer: l => drawn.add(l), removeLayer: l => drawn.delete(l), hasLayer: l => drawn.has(l) },
    livePieces: new Set(), liveHiddenEvents: new Set(), liveAlertsRenderer: {}, tapModeActive: false,
    LIVE_SIG_RANK: { S: 0, Y: 1, A: 2, W: 3 }, liveAlertColor: () => '#fff', Date
  };
  const replace = vm.runInNewContext(`(() => {
    const LIVE_CACHE_MAX_AGE_MS = 15 * 60_000;
    ${extractFunction('liveField')}
    ${extractFunction('liveProps')}
    ${extractFunction('liveAlertEnded')}
    ${extractFunction('liveAlertEndsAt')}
    ${extractFunction('restackLivePieces')}
    ${extractFunction('replaceLivePieces')}
    ${extractFunction('addLivePiece')}
    return replaceLivePieces;
  })()`, fake);
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const piece = (event, b, extra = {}) => ({ geometry: { box: b },
    properties: { prod_type: event, sig: 'W', expiration: later, ends: ' ', cap_id: event, ...extra } });

  // First answer for a box: two warnings.
  replace([piece('Tornado Warning', [0, 0, 1, 1]), piece('Flood Warning', [2, 2, 3, 3])], [box(0, 0, 5, 5)], 0);
  assert.equal(fake.livePieces.size, 2);
  // A blank field (" ") is treated as empty, not as a date.
  assert.equal([...fake.livePieces][0].props.ends, undefined);
  // Next answer for the same box no longer lists the tornado warning (cancelled):
  // it is gone, whatever ids the service reused.
  replace([piece('Flood Warning', [2, 2, 3, 3])], [box(0, 0, 5, 5)], 0);
  assert.deepEqual([...fake.livePieces].map(p => p.props.prod_type), ['Flood Warning']);
  // An answer for a box elsewhere leaves this one's pieces alone…
  replace([piece('Gale Warning', [20, 20, 21, 21])], [box(19, 19, 25, 25)], 0);
  assert.equal(fake.livePieces.size, 2);
  // …but an alert that has ended is dropped anywhere: by its hazard end, or for a
  // statement without one, by its message's expiration.
  const past = new Date(Date.now() - 1000).toISOString();
  replace([piece('Heat Advisory', [40, 40, 41, 41], { ends: past }),
           piece('Special Weather Statement', [42, 42, 43, 43], { expiration: past })], [box(39, 39, 45, 45)], 0);
  replace([], [box(60, 60, 61, 61)], 0);
  assert.ok(![...fake.livePieces].some(p => ['Heat Advisory', 'Special Weather Statement'].includes(p.props.prod_type)));
  // A warning with no hazard end lasts "until further notice": a late follow-up
  // message (expiration passed) doesn't take it off the map.
  replace([piece('River Flood Warning', [50, 50, 51, 51], { expiration: past })], [box(49, 49, 55, 55)], 0);
  replace([], [box(60, 60, 61, 61)], 0);
  assert.ok([...fake.livePieces].some(p => p.props.prod_type === 'River Flood Warning'));
  // A piece with an empty outline (no bounds) is skipped, not kept to break later loads.
  const before = fake.livePieces.size;
  replace([{ geometry: { type: 'Polygon', coordinates: [] }, properties: { prod_type: 'Gale Warning', ends: later } }], [box(90, 90, 91, 91)], 0);
  assert.equal(fake.livePieces.size, before);
  // A long hazard whose MESSAGE has lapsed but whose hazard hasn't ended (a river
  // flood, a multi-day gale) stays: "ended" is the hazard's end, not the message's.
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  replace([piece('Flood Watch', [70, 70, 71, 71], { expiration: hourAgo, ends: later })], [box(69, 69, 75, 75)], 0);
  replace([], [box(80, 80, 81, 81)], 0);
  assert.ok([...fake.livePieces].some(p => p.props.prod_type === 'Flood Watch'));
  assert.equal(drawn.size, fake.livePieces.size, 'what is drawn matches the pieces kept');
  // After a long pan onto another copy of the world, the old copy's pieces (over
  // a full turn away) are dropped instead of kept until their alerts end.
  replace([], [box(430, 0, 440, 5)], 435);
  assert.ok(![...fake.livePieces].some(p => p.props.prod_type === 'Flood Watch'));
  assert.equal(drawn.size, fake.livePieces.size);
});

test('the map buttons fold away behind one small button, and the choice is remembered', () => {
  // ‹ comes first; the buttons it folds are grouped after it.
  assert.match(html, /<button type="button" id="map-tools-toggle" aria-expanded="true" aria-controls="map-tools"[\s\S]*?<\/button>\s*<div id="map-tools">\s*<button type="button" id="live-alerts-btn"[\s\S]*?id="live-legend-btn"[\s\S]*?id="search-radius-btn"[\s\S]*?<\/div>\s*<\/div>`;/);
  assert.match(html, /#map-tools\[hidden\] \{ display: none; \}/);
  assert.match(html, /#map\.live-alerts-on #map-tools-toggle\[aria-expanded="false"\] \.lamp \{ display: block; \}/);
  // Run the real toggle: folding hides the group and the colour key, and is stored.
  const stored = {}, calls = [];
  const ctx = {
    mapTools: { hidden: false }, mapToolsToggle: { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } },
    MAP_TOOLS_FOLDED_KEY: 'wxmap_tools_folded', setLiveLegendOpen: open => calls.push(open), liveAlertsOn: true,
    localStorage: { setItem: (k, v) => { stored[k] = v; } }
  };
  const setOpen = vm.runInNewContext(`(${extractFunction('setMapToolsOpen')})`, ctx);
  setOpen(false);
  assert.equal(ctx.mapTools.hidden, true);
  assert.equal(ctx.mapToolsToggle.attrs['aria-expanded'], 'false');
  assert.deepEqual(calls, [false]);
  assert.equal(stored.wxmap_tools_folded, '1');
  // Folded with live alerts on: screen readers hear it, not just a red dot.
  assert.equal(ctx.mapToolsToggle.attrs['aria-label'], 'Map buttons (live alerts on)');
  setOpen(true);
  assert.equal(ctx.mapTools.hidden, false);
  assert.equal(ctx.mapToolsToggle.attrs['aria-label'], 'Map buttons');
  assert.equal(stored.wxmap_tools_folded, '0');
  // Folded with live alerts off: no "(live alerts on)".
  ctx.liveAlertsOn = false;
  setOpen(false);
  assert.equal(ctx.mapToolsToggle.attrs['aria-label'], 'Map buttons');
  assert.match(html, /if \(localStorage\.getItem\(MAP_TOOLS_FOLDED_KEY\) === '1'\) setMapToolsOpen\(false\);/);
});

test('the weather now beside FORECAST: the nearest station that has it, kept current', async () => {
  // Beside FORECAST in the header (the space next to it), hidden until a place is known;
  // a button: a tap or Enter opens the station the reading is from.
  // FORECAST comes last, at the header's right edge, the weather now just before it: what
  // loads beside it (the reading, the status) never moves the button.
  assert.match(html, /id="status-text">READY<\/span>\s*<\/div>\s*<!--[^>]*-->\s*<button type="button" id="now-wx" class="now-wx" aria-controls="popup-panel" aria-expanded="false" hidden><\/button>\s*<!--[^>]*-->\s*<button type="button" id="forecast-btn" hidden[^>]*>FORECAST<\/button>\s*<\/header>/);
  // Nothing pushes it from the left: the status grows to fill the room before the
  // readout and FORECAST, keeping them at the right edge (FORECAST has no auto margin).
  assert.match(html, /#forecast-btn \{\s*flex-shrink: 0;/);
  assert.doesNotMatch(html, /#forecast-btn[^{]*\{[^}]*margin-left: auto/);
  assert.doesNotMatch(html, /~ \.status-bar \{ margin-left: 0; \}/);
  // Nor does its arrival make the row taller (its big icon kept within FORECAST's height).
  assert.match(html, /\.now-wx \{[^}]*margin: -4px 0; padding: 3px 6px;/);
  // A tap opens the reading's station; a tap again closes it (not a reload that flickers).
  // From the keyboard (a click with no mouse: detail 0), focus goes into the panel, as from
  // a marker — and closing the panel brings it back to the readout. On a phone (the panel a
  // sheet over the map), a panel it opened also closes on a tap anywhere outside it.
  {
    const code = html.match(/\/\/ A tap opens the station the reading is from[\s\S]*?window\.addEventListener\('click', \(\) => \{ if \(awayTimer\) closeForTapAway\(\); \}, true\);/)[0];
    const log = [], handlers = {}, timers = [];
    let layout = 'fixed';   // a phone's sheet ('absolute': the desktop side panel)
    const page = vm.runInNewContext(`(() => {
      let panelOpener = null, panelFromNowWx = false, activeStationId = null;
      const nowWxShown = { id: 'KDEN', name: 'Denver' };
      const stationRecords = [], popupCloseBtn = { focus: () => log.push('focus ×') };
      function openStation(id) { log.push('open ' + id); popupPanel.style.display = 'block'; activeStationId = id; panelOpener = null; panelFromNowWx = false; }
      function closeStationPanel(rf) { log.push('close ' + rf); popupPanel.style.display = 'none'; activeStationId = null; panelOpener = null; panelFromNowWx = false; }
      ${code}
      return { state: () => ({ opener: panelOpener?.name || null, fromReadout: panelFromNowWx }), openMarker: openStation };
    })()`, {
      log,
      nowWx: { name: 'readout', addEventListener: (type, fn) => { handlers.readout = fn; }, contains: t => t.name === 'readout' },
      document: { addEventListener: (type, fn, capture) => { if (capture) handlers[type] = fn; } },
      // (The tap's click is heard on window: ahead of every document listener.)
      window: { addEventListener: (type, fn, capture) => { if (capture) handlers['window ' + type] = fn; } },
      popupPanel: { style: { display: 'none' }, contains: t => t.name === 'panel' },
      getComputedStyle: () => ({ position: layout }),
      Math,
      // (Timers run by hand: `flush` stands for the moment passing.)
      setTimeout: fn => { timers.push(fn); return timers.length; },
      clearTimeout: id => { if (id) timers[id - 1] = null; }
    });
    const flush = () => { const due = timers.splice(0); due.forEach(fn => fn && fn()); };
    // A tap: a press and its release (seen by the page first), then its click (the page's
    // capture listener first, then the target's own). An iPhone's tap on a plain part of
    // the page brings no click: `click: false`.
    const target = name => ({ name, closest: sel => (sel === 'dialog' && name.startsWith('dialog') ? {} : null) });
    const press = (name, { id = 1, x = 100, y = 100, isPrimary = true, pointerType = 'touch', button = 0 } = {}) =>
      handlers.pointerdown({ target: target(name), pointerId: id, clientX: x, clientY: y, isPrimary, pointerType, button });
    const release = ({ id = 1, x = 100, y = 100 } = {}) => handlers.pointerup({ pointerId: id, clientX: x, clientY: y });
    const tap = (name, { detail = 1, click = true } = {}) => {
      press(name); release();
      if (!click) return;
      handlers['window click']({ target: target(name) });
      if (name === 'readout') handlers.readout({ detail });
    };
    tap('readout');
    assert.deepEqual(log, ['open KDEN']);
    tap('readout');
    assert.deepEqual(log, ['open KDEN', 'close false'], 'a tap again closes it — no reopening flicker');
    // On a phone: a tap inside the sheet leaves it open; one on the map (or anywhere else) closes it.
    log.length = 0;
    tap('readout');
    tap('panel');
    tap('map');
    assert.deepEqual(log, ['open KDEN', 'close false']);
    // A tap on a plain part of the page closes it too: an iPhone sends no click there, so a
    // moment later (not at once, nor never).
    log.length = 0;
    tap('readout');
    tap('logo', { click: false });
    assert.deepEqual(log, ['open KDEN'], 'waiting for its click');
    flush();
    assert.deepEqual(log, ['open KDEN', 'close false']);
    // With a click, the sheet goes at it — after the browser picked what was tapped, so a
    // control that moves as the sheet goes (Locate Me) still gets its own tap; and only once.
    log.length = 0;
    tap('readout');
    tap('locate');
    assert.deepEqual(log, ['open KDEN', 'close false']);
    flush();
    assert.deepEqual(log, ['open KDEN', 'close false'], 'the timer, cleared, closes nothing more');
    // A tap away's timer never closes a sheet opened after it: reopened from the readout
    // (its click came) or by a marker (a click-less tap's timer still running).
    log.length = 0;
    tap('readout');
    tap('map');
    tap('readout');
    flush();
    assert.deepEqual(log, ['open KDEN', 'close false', 'open KDEN'], 'reopened: it stays');
    log.length = 0;
    tap('logo', { click: false });
    page.openMarker('KAPA');   // (a marker opened by keyboard, through Leaflet: no click)
    flush();
    assert.deepEqual(log, ['open KAPA'], "a marker's panel is not the readout's to close");
    // A tap inside a dialog over the sheet (the forecast, its backdrop) isn't one away from it.
    log.length = 0;
    tap('readout');
    tap('dialog-day');
    flush();
    assert.deepEqual(log, ['open KDEN']);
    tap('readout');
    // A pan (the press moves) or a pinch (a second finger) isn't a tap: the sheet stays.
    log.length = 0;
    tap('readout');
    press('map'); release({ x: 160, y: 130 });
    press('map'); press('map', { id: 2, isPrimary: false }); release({ id: 2 }); release();
    press('map', { pointerType: 'mouse', button: 2 }); release();   // a right-click
    press('map'); handlers.pointercancel({ pointerId: 1 }); release();   // the browser took it over (a scroll)
    flush();   // (none of those sends a click: had one counted, its timer would close the sheet now)
    assert.deepEqual(log, ['open KDEN']);
    // …a few pixels of jitter still taps; and a new gesture after a lost release starts afresh.
    press('map', { id: 7 });   // its release never comes
    press('map', { id: 8 }); release({ id: 8, x: 106, y: 104 });
    flush();
    assert.deepEqual(log, ['open KDEN', 'close false']);
    // A desktop side panel isn't closed by a click on the map (only by the readout or ×).
    layout = 'absolute';
    log.length = 0;
    tap('readout');
    tap('map');
    tap('readout');
    assert.deepEqual(log, ['open KDEN', 'close false']);
    // A panel a marker opened isn't closed by a tap away (that's the readout's).
    layout = 'fixed';
    log.length = 0;
    page.openMarker('KAPA');
    tap('map');
    assert.deepEqual(log, ['open KAPA']);
    // …but the readout, with another station's panel open, opens its own (not a close).
    tap('readout');
    assert.deepEqual(log, ['open KAPA', 'open KDEN']);
    tap('map');
    // From the keyboard: focus into the panel, remembered to come back to the readout.
    log.length = 0;
    tap('readout', { detail: 0 });
    assert.deepEqual(log, ['open KDEN', 'focus ×']);
    assert.deepEqual({ ...page.state() }, { opener: 'readout', fromReadout: true });
  }
  assert.match(extractFunction('openStation'), /panelOpener = null;[^\n]*\n\s*panelFromNowWx = false;/, 'any other opening forgets it');
  assert.match(extractFunction('closeStationPanel'), /panelOpener = null;\s*panelFromNowWx = false;/, 'and so does closing');
  {
    const focused = [];
    const el = name => ({ offsetParent: {}, focus: () => focused.push(name), classList: { remove() {} }, closest: () => el('marker') });
    const close = vm.runInNewContext(`(() => {
      let refreshTimer = null, stationOpenGeneration = 0, activeStationId = 'KDEN';
      ${extractFunction('closeStationPanel')}
      return (returnFocus, opener) => { panelOpener = opener; activeMarkerEl = marker(); closeStationPanel(returnFocus); return panelOpener; };
    })()`, { popupPanel: { style: {} }, clearInterval() {}, syncNowWxExpanded() {}, marker: () => el('marker'), panelOpener: null, activeMarkerEl: null });
    const readout = el('readout');
    assert.equal(close(true, readout), null, 'forgotten once used');
    close(true, null);
    readout.offsetParent = null;   // hidden (or set aside by CSS) meanwhile
    close(true, readout);   // gone from the header meanwhile: to the marker instead
    close(false, el('readout'));   // a mouse close moves no focus
    assert.deepEqual(focused, ['readout', 'marker', 'marker']);
  }
  // Its time says its zone: the place may be in another one than the viewer's clock.
  assert.match(extractFunction('renderNowWeather'), /toLocaleTimeString\(\[\], \{ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' \}\)/);
  let now = Date.parse('2026-10-19T18:00:00Z');
  const obs = (c, minsAgo, text = 'A Few Clouds', icon = 'https://api.weather.gov/icons/land/day/few?size=medium', lon = -104.66) =>
    ({ geometry: { coordinates: [lon, 39.85] },
       properties: { temperature: { value: c }, timestamp: new Date(now - minsAgo * 60_000).toISOString(),
                     textDescription: text, icon, stationName: 'Denver International Airport' } });
  const fetched = [];
  const answers = { KDEN: obs(null, 10), KAPA: obs(25, 30), KBKF: obs(20, 5) };
  const gates = {};   // a station whose answer is held back until its gate opens
  const nowWx = { hidden: true, innerHTML: '', title: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const timers = [];
  const ctx = {
    nowWx, Date: class extends Date { static now() { return now; } }, Number, String, Math,
    fetchObservations: async id => {
      fetched.push(id);
      if (gates[id]) await gates[id];
      if (!answers[id]) throw new Error('down');
      return answers[id];
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
    document: { hidden: false },
    navigator: { onLine: true },
    popupPanel: { style: { display: 'none' } }, activeStationId: null
  };
  const k = vm.runInNewContext(`(() => {
    const NOW_WX_MAX_AGE_MS = 2 * 3_600_000, NOW_WX_BATCH = 3, NOW_WX_REFRESH_MS = 10 * 60_000;
    let nowWxSeq = 0, nowWxTimer = 0, nowWxStations = [], nowWxShown = null, nowWxAskedAt = 0;
    ${html.match(/const toFixedClean = [\s\S]*?\n\};/)[0]}
    ${html.match(/const cToF = .*;/)[0]}
    ${['forecastEmoji', 'nowReading', 'renderNowWeather', 'clearNowWeather', 'syncNowWxExpanded'].map(extractFunction).join('\n')}
    async ${extractFunction('loadNowWeather')}
    return { nowReading, loadNowWeather, clearNowWeather, syncNowWxExpanded };
  })()`, ctx);
  // A reading counts with a temperature, up to two hours old; night from its NWS icon,
  // or without one from the sun's hour at the station (18:00 UTC is 11 AM by the sun at -105°).
  assert.equal(k.nowReading(obs(null, 10), 'KDEN', now), null, 'no temperature');
  assert.equal(k.nowReading(obs(25, 150), 'KDEN', now), null, 'over two hours old');
  const r = k.nowReading(obs(22.2, 30, 'Clear', 'https://api.weather.gov/icons/land/night/skc'), 'KDEN', now);
  assert.equal(r.f, '72'); assert.equal(r.c, '22'); assert.equal(r.day, false);
  assert.equal(k.nowReading(obs(22, 0, 'Clear', null), 'KDEN', now).day, true, 'no icon, late morning there: day');
  assert.equal(k.nowReading(obs(22, 0, 'Clear', null, 80), 'KDEN', now).day, false, 'no icon, 23:20 at 80°E: night');
  // The nearest station without a temperature is passed over for the next nearest (asked
  // three at a time, nearest first: the nearest with both the sky and a temperature wins).
  await k.loadNowWeather(['KDEN', 'KAPA', 'KBKF', 'KBJC']);
  assert.deepEqual(fetched, ['KDEN', 'KAPA', 'KBKF']);
  assert.equal(nowWx.hidden, false);
  assert.match(nowWx.innerHTML, /^<span class="now-wx-icon" aria-hidden="true">⛅<\/span>77°F<small>25°C<\/small>$/);
  assert.match(nowWx.title, /^A Few Clouds, 77°F \(25°C\) — Denver International Airport \(KAPA\), [^.]+\. Its readings\.$/);
  // Screen readers hear that same text once: as its name (a title the same as the name isn't read again).
  assert.equal(nowWx.attrs['aria-label'], nowWx.title);
  // A press opens its station's readings, or closes them when open: aria-expanded says which.
  assert.equal(nowWx.attrs['aria-expanded'], 'false');
  Object.assign(ctx, { activeStationId: 'KAPA' }); ctx.popupPanel.style.display = 'block';
  k.syncNowWxExpanded();
  assert.equal(nowWx.attrs['aria-expanded'], 'true', 'its station open');
  ctx.activeStationId = 'KDEN';
  k.syncNowWxExpanded();
  assert.equal(nowWx.attrs['aria-expanded'], 'false', 'another station open');
  ctx.popupPanel.style.display = 'none'; ctx.activeStationId = null;
  k.syncNowWxExpanded();
  assert.match(html, /<button type="button" id="now-wx" class="now-wx" aria-controls="popup-panel" aria-expanded="false" hidden>/);
  assert.match(extractFunction('openStation'), /popupPanel\.style\.display = 'block';\s*syncNowWxExpanded\(\);/);
  assert.match(extractFunction('closeStationPanel'), /syncNowWxExpanded\(\);\s*returnFocusTo\?\.focus\(\);/);
  assert.match(extractFunction('clearNowWeather'), /syncNowWxExpanded\(\);/);
  // Kept current: looked at again in 10 minutes (as a refresh) — not while the page is away.
  const tick = timers.at(-1);
  assert.equal(tick.ms, 10 * 60_000);
  ctx.document.hidden = true;
  fetched.length = 0;
  tick.fn();
  assert.deepEqual(fetched, [], 'a tab in the background asks nothing');
  ctx.document.hidden = false;
  // …while on show, it asks again, keeping the reading up meanwhile (a refresh).
  tick.fn();
  assert.equal(nowWx.hidden, false, 'not blanked while it looks');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fetched, ['KDEN', 'KAPA', 'KBKF']);
  assert.match(nowWx.innerHTML, /77°F/);
  assert.match(html, /document\.addEventListener\('visibilitychange', \(\) => \{\s*if \(document\.visibilityState === 'visible' && nowWxStations\.length && Date\.now\(\) - nowWxAskedAt >= NOW_WX_REFRESH_MS\) \{\s*loadNowWeather\(nowWxStations, null, true\);/);
  // A refresh that finds nothing (offline, the stations down) keeps the reading on show
  // while it's still recent, rather than blanking the header — and drops it after.
  const saved = { ...answers };
  for (const id in answers) delete answers[id];
  await k.loadNowWeather(['KDEN', 'KAPA', 'KBKF', 'KBJC'], null, true);
  assert.equal(nowWx.hidden, false, 'kept');
  assert.match(nowWx.innerHTML, /77°F/);
  now += 95 * 60_000;   // the kept reading turns two hours old
  const looking = k.loadNowWeather(['KDEN', 'KAPA', 'KBKF', 'KBJC'], null, true);
  assert.equal(nowWx.hidden, true, 'not shown as "now" even while it looks');
  await looking;
  assert.equal(nowWx.hidden, true, 'too old to keep');
  now -= 95 * 60_000;
  Object.assign(answers, saved);
  // A new place starts afresh, even when its nearest station is the old one's: the old
  // reading (from another station, maybe) isn't kept for it when its own can't be had.
  await k.loadNowWeather(['KDEN', 'KAPA']);
  assert.match(nowWx.innerHTML, /77°F/);
  delete answers.KAPA;
  await k.loadNowWeather(['KDEN', 'KCFO']);
  assert.equal(nowWx.hidden, true, 'not the old place\'s reading');
  answers.KAPA = saved.KAPA;
  // None of the nearest few has a reading: on down the list, a few at a time, until one has
  // (and no further than that).
  fetched.length = 0;
  await k.loadNowWeather(['KXXX', 'KYYY', 'KZZZ', 'KAPA', 'KBKF', 'KBJC', 'KCFO']);
  assert.deepEqual(fetched, ['KXXX', 'KYYY', 'KZZZ', 'KAPA', 'KBKF', 'KBJC']);
  assert.match(nowWx.title, /\(KAPA\)/);
  // None in the whole area has one: hidden, every station asked once.
  fetched.length = 0;
  await k.loadNowWeather(['KXXX', 'KYYY', 'KZZZ', 'KCFO']);
  assert.deepEqual(fetched, ['KXXX', 'KYYY', 'KZZZ', 'KCFO']);
  assert.equal(nowWx.hidden, true);
  // A nearer station with a temperature but no sky is passed over for a farther one with
  // both — even in a later batch…
  answers.KQQQ = obs(18, 5, '', null);
  answers.KTMP = obs(19, 5, '', null);
  answers.KFAR = obs(15, 20, 'Light Rain', 'https://api.weather.gov/icons/land/day/rain');
  await k.loadNowWeather(['KQQQ', 'KXXX', 'KTMP', 'KYYY', 'KFAR']);
  assert.match(nowWx.title, /^Light Rain, 59°F \(15°C\) — Denver International Airport \(KFAR\)/);
  assert.match(nowWx.innerHTML, /^<span class="now-wx-icon" aria-hidden="true">🌧️<\/span>59°F/);
  // …and within one, the nearer with both wins, whatever answers first.
  answers.KNEAR = obs(21, 5, 'Cloudy', null);
  let release;
  gates.KNEAR = new Promise(resolve => { release = resolve; });
  const nearFirst = k.loadNowWeather(['KQQQ', 'KNEAR', 'KFAR']);
  await new Promise(resolve => setImmediate(resolve));
  release();
  await nearFirst;
  assert.match(nowWx.title, /\(KNEAR\)/);
  delete gates.KNEAR;
  // A refresh that finds only a bare temperature keeps the recent reading on show that
  // tells the sky (no thermometer in its place) — a new place doesn't keep the old one.
  await k.loadNowWeather(['KNEAR']);
  const savedNear = answers.KNEAR;
  delete answers.KNEAR;
  await k.loadNowWeather(['KNEAR', 'KQQQ'], null, true);
  assert.match(nowWx.title, /^Cloudy, 70°F \(21°C\) — Denver International Airport \(KNEAR\)/, 'kept, with its sky');
  await k.loadNowWeather(['KNEAR', 'KQQQ']);
  assert.match(nowWx.title, /\(KQQQ\)/, 'a new place: its own temperature');
  answers.KNEAR = savedNear;
  // Offline (the browser says so): no station is asked, and the recent reading stays.
  await k.loadNowWeather(['KNEAR']);
  fetched.length = 0;
  ctx.navigator.onLine = false;
  await k.loadNowWeather(['KNEAR', 'KFAR', 'KQQQ', 'KTMP'], null, true);
  assert.deepEqual(fetched, [], 'nothing asked while offline');
  assert.match(nowWx.title, /\(KNEAR\)/, 'the recent reading kept');
  ctx.navigator.onLine = true;
  // …and back online, it looks again at once (not at the next refresh).
  assert.match(html, /window\.addEventListener\('online', \(\) => \{\s*if \(nowWxStations\.length\) loadNowWeather\(nowWxStations, null, true\);\s*\}\);/);
  // A station link's reading, already in hand, isn't asked for again; a bare temperature
  // there shows with the thermometer (the link has no other station to try).
  fetched.length = 0;
  await k.loadNowWeather(['KLNK'], obs(20, 5, 'Clear'));
  assert.deepEqual(fetched, []);
  assert.match(nowWx.title, /^Clear, 68°F \(20°C\) — Denver International Airport \(KLNK\)/);
  await k.loadNowWeather(['KLNK'], obs(20, 5, '', null));
  assert.deepEqual(fetched, []);
  assert.match(nowWx.innerHTML, /^<span class="now-wx-icon" aria-hidden="true">🌡️<\/span>68°F/);
  // A sky of only spaces is no sky: on to the next station that tells it.
  answers.KBLANK = obs(22, 5, '   ', null);
  await k.loadNowWeather(['KBLANK', 'KNEAR']);
  assert.match(nowWx.title, /\(KNEAR\)/);
  // A nearer one with both isn't held up by a farther one that's slow to answer (or never does).
  gates.KFAR = new Promise(() => {});
  await k.loadNowWeather(['KNEAR', 'KFAR']);
  assert.match(nowWx.title, /\(KNEAR\)/);
  delete gates.KFAR;
  // No station in the area tells the sky: the nearest temperature, with a thermometer
  // (not a guessed sky).
  await k.loadNowWeather(['KXXX', 'KQQQ', 'KTMP']);
  assert.match(nowWx.innerHTML, /^<span class="now-wx-icon" aria-hidden="true">🌡️<\/span>64°F/);
  assert.match(nowWx.title, /\(KQQQ\)/);
  // A newer place takes over from an older one's slower answer: it's dropped when it lands.
  let open;
  gates.KAPA = new Promise(resolve => { open = resolve; });
  const slow = k.loadNowWeather(['KAPA']);
  await k.loadNowWeather(['KBKF']);
  assert.match(nowWx.innerHTML, /68°F/);
  open();
  await slow;
  assert.match(nowWx.innerHTML, /68°F/, 'not the older place\'s late answer');
  // No area (cleared — as a new search starts, or one leaves none): a late answer stays out.
  gates.KAPA = new Promise(resolve => { open = resolve; });
  const late = k.loadNowWeather(['KAPA']);
  k.clearNowWeather();
  open();
  await late;
  assert.equal(nowWx.hidden, true, 'a cleared place stays hidden');
  delete gates.KAPA;
  // Wired to the search (its stations, nearest first), to a station link (its reading
  // in hand), and gone with FORECAST when a search leaves no area.
  assert.match(extractFunction('loadStationsAt'), /setForecastPoint\(lat, lon\);[^\n]*\n\s*loadNowWeather\(stationsByDistance\);/);
  assert.match(extractFunction('plotStations'), /stationsByDistance = inside\.map\(\(\{ f \}\) => f\.properties\.stationIdentifier\);/);
  assert.match(html, /setForecastPoint\(lat, lng\);[^\n]*\n\s*\/\/[^\n]*\n\s*if \(data\) loadNowWeather\(\[stationParam\], data\); else clearNowWeather\(\);/);
  assert.match(extractFunction('clearForecastPoint'), /clearNowWeather\(\);/);
  // A new search clears the old place's at once, with its station panel and markers —
  // not left to be tapped open over the new place while its stations load.
  assert.match(extractFunction('loadStationsAt'), /stationOpenGeneration\+\+;[\s\S]*clearNowWeather\(\);[\s\S]*await fetchStations\(/);
  // A narrow phone: the routine station count gives way to it (not cut to "12 STATI…");
  // a loading message takes the row back (the readout steps aside). With the status out of
  // the row, the readout's auto margin fills the room it left, so FORECAST stays at the
  // right end either way.
  assert.match(html, /@media \(max-width: 420px\) \{\s*header:has\(#now-wx:not\(\[hidden\]\)\) \.status-bar\.ok \{\s*position: absolute; width: 1px;[^}]*\}\s*\.now-wx \{ margin-left: auto; \}[^\n]*\n\s*header:has\(\.status-bar\.loading\) #now-wx \{ display: none; \}/);
  // A desktop window too narrow for one row (641–959 px): two, as on a phone — with no
  // gap left at a scaled display's 640.8 px.
  // (Whatever the pointer, or none: a TV's or e-reader's browser too.)
  assert.match(html, /@media \(min-width: 640\.02px\) and \(max-width: 959\.98px\) \{\s*header \{ flex-wrap: wrap; row-gap: 10px; \}\s*\.search-bar \{ order: 3; flex-basis: 100%; \}\s*\}/);
  // Any two-row header keeps its first row as tall as FORECAST, shown or not, so FORECAST
  // appearing (or going with a failed search) doesn't move the search bar under it.
  assert.match(html, /@media \(pointer: coarse\), \(max-width: 959\.98px\) \{\s*#forecast-btn \{ height: 28px; \}\s*\.status-bar \{ line-height: 28px; \}\s*\}/);
  // Nothing loading moves the buttons: the search bar is as wide as the window allows,
  // whatever shows beside it (FIND stays put), and the status takes the room that's left,
  // cut short with "…" rather than pushing the others about.
  assert.match(html, /\.search-bar \{[^}]*flex: 0 1 auto;\s*width: clamp\(240px, calc\(100vw - 620px\), 480px\);\s*\}/);
  assert.match(html, /\.status-bar \{\s*flex: 1 1 0; min-width: 0; text-align: right; overflow: hidden; text-overflow: ellipsis;/);
  // A station's own words for its sky get their icon, not a fair-weather sun.
  const emoji = vm.runInNewContext(`(${extractFunction('forecastEmoji')})`);
  assert.equal(emoji('A Few Clouds', true), '⛅');
  // At night a mostly clear sky is a clear one; a partly cloudy one shows its clouds.
  assert.equal(emoji('A Few Clouds', false), '🌙');
  assert.equal(emoji('Mostly Clear', false), '🌙');
  assert.equal(emoji('Partly Cloudy', false), '☁️');
  assert.equal(emoji('Mist', true), '🌫️');
  assert.equal(emoji('Hail', true), '🌧️');
  assert.equal(emoji('Unknown Precipitation', false), '🌧️');
  assert.equal(emoji('Squalls', true), '💨');
  assert.equal(emoji('Freezing Fog', true), '🌫️', 'a fog, not snow');
  assert.equal(emoji('Freezing Rain', true), '🌨️');
  assert.equal(emoji('Light Snow and Freezing Fog', true), '🌨️', 'snow with it still wins');
  assert.equal(emoji('Freezing Drizzle and Freezing Fog', true), '🌨️');
});

test('forecast: NWS 7-day and hourly forecasts for the searched area, from NOAA links only', async () => {
  // Markup: a header button (hidden until an area loads) and a modal dialog with two tabs.
  assert.match(html, /<button type="button" id="forecast-btn" hidden/);
  assert.match(html, /<dialog id="forecast-dialog" aria-labelledby="forecast-title">/);
  assert.match(html, /role="tab" id="fc-tab-days" aria-selected="true" aria-controls="fc-days"/);
  // Every loaded area (and a ?station link) points FORECAST at itself.
  assert.match(extractFunction('loadStationsAt'), /plotStations\(data, lat, lon, userZoom\(\)\);[^\n]*\s*setForecastPoint\(lat, lon\);/);
  assert.match(html, /stationRecords = \[\{ el: iconEl, lat, lng \}\];\s*setForecastPoint\(lat, lng\);/);

  // The loader follows only NOAA's own /gridpoints/ links and reads both forecasts.
  const requested = [];
  let extrasAsked = 0, held = () => null;   // (held: a request made to wait)
  const extrasHad = [];
  const answers = {
    'https://api.weather.gov/points/40.0000,-104.4000': { properties: {
      forecast: 'https://api.weather.gov/gridpoints/BOU/84,72/forecast',
      forecastHourly: 'https://api.weather.gov/gridpoints/BOU/84,72/forecast/hourly',
      relativeLocation: { properties: { city: 'Keenesburg', state: 'CO',
        distance: { unitCode: 'wmoUnit:m', value: 11463 }, bearing: { unitCode: 'wmoUnit:degree_(angle)', value: 141 } } } } },
    'https://api.weather.gov/gridpoints/BOU/84,72/forecast': { properties: { updateTime: 'u', periods: [{ name: 'Tonight' }] } },
    'https://api.weather.gov/gridpoints/BOU/84,72/forecast/hourly': { properties: { periods: [{ number: 1 }, { number: 2 }] } }
  };
  const load = vm.runInNewContext(`(() => {
    const FORECAST_VIEW_TTL_MS = 600000, FORECAST_VIEW_CACHE_LIMIT = 20;
    const forecastViewCache = new Map();
    ${extractFunction('isTrustedNwsApiUrl')}
    ${extractFunction('setBoundedCache')}
    ${extractFunction('degToCompass')}
    ${extractFunction('forecastPlaceLabel')}
    ${extractFunction('hasAir')}
    ${extractFunction('hasPressure')}
    async ${extractFunction('fetchAreaForecast')}
    return fetchAreaForecast;
  })()`, { URL, Date, fetchJsonWithTimeout: async url => {
    requested.push(url);
    await held(url);
    return { response: { ok: url in answers, status: url in answers ? 200 : 500 }, data: answers[url] };
  }, fetchAirAndPressure: async (lat, lon, have) => {
    extrasAsked++;   // the first answer fails entirely; the next brings both parts
    extrasHad.push(have);
    return extrasAsked === 1 ? { aqi: new Map(), pressure: new Map(), aqiNow: null }
      : { aqi: new Map(), pressure: new Map([['2026-10-03T20', 1015]]), aqiNow: 12 };
  } });
  const forecast = await load(40, -104.4);
  assert.equal(forecast.extras.aqiNow, null, 'air and pressure ride along (here: unavailable)');
  // Where it is: distance and direction from the NWS's nearest named place.
  assert.equal(forecast.place, '7 mi SE of Keenesburg, CO');
  assert.equal(forecast.days.length, 1);
  assert.equal(forecast.hours.length, 2);
  const again = await load(40, -104.4);
  assert.equal(requested.length, 3, 'a second open within minutes reuses the answer');
  assert.deepEqual([again.at, again.place, again.days.length, again.hours.length], [forecast.at, forecast.place, 1, 2]);
  // …but air and pressure missing last time are asked for again, not kept missing
  // (handing over what there is, so only the missing part is fetched).
  assert.equal(extrasAsked, 2);
  assert.equal(extrasHad[1].aqiNow, null);
  assert.equal(again.extras.aqiNow, 12);
  await load(40, -104.4);
  assert.equal(extrasAsked, 2, 'once they are in, they are reused too');
  const label = vm.runInNewContext(`(() => { ${extractFunction('degToCompass')} ${extractFunction('forecastPlaceLabel')} return forecastPlaceLabel; })()`);
  const at = (value, bearing, unitCode = 'wmoUnit:m') => ({ properties: { city: 'Golden', state: 'CO',
    distance: { unitCode, value }, bearing: { value: bearing } } });
  assert.equal(label(at(0, 0)), 'Near Golden, CO', 'inside the place (the NWS gives 0 m)');
  assert.equal(label(at(1200, 90)), 'Near Golden, CO', 'under a mile');
  assert.equal(label(at(3376, 36)), '2 mi NE of Golden, CO');
  assert.equal(label(at(2041, 232)), '1 mi SW of Golden, CO');
  assert.equal(label(at(16.1, 350, 'wmoUnit:km')), '10 mi N of Golden, CO');
  assert.equal(label(at(5000)), 'Near Golden, CO', 'no bearing: no direction to give');
  // Out-of-range angles still name a direction (wrapped into 0–360).
  assert.equal(label(at(3376, -30)), '2 mi NNW of Golden, CO');
  assert.equal(label(at(3376, 400)), '2 mi NE of Golden, CO');
  assert.equal(label({ properties: { city: 'Golden' } }), '');
  assert.equal(label(undefined), '');
  // One of the two forecasts failing: the other is shown, with why it is missing. Asked
  // again, only the missing one is fetched and the other stays. Both failing: an error.
  answers['https://api.weather.gov/points/41.0000,-104.0000'] = { properties: {
    forecast: 'https://api.weather.gov/gridpoints/Y/1,1/forecast', forecastHourly: 'https://api.weather.gov/gridpoints/Y/1,1/forecast/hourly' } };
  await assert.rejects(load(41, -104), /HTTP 500/);
  answers['https://api.weather.gov/gridpoints/Y/1,1/forecast/hourly'] = { properties: { periods: [{}, {}], updateTime: 'then' } };
  const half = await load(41, -104);
  assert.deepEqual([half.days.length, half.hours.length, half.updated], [0, 2, 'then']);
  assert.match(half.daysError.message, /HTTP 500/);
  assert.equal(half.hoursError, undefined);
  requested.length = 0;
  const stillHalf = await load(41, -104);
  assert.deepEqual(requested, ['https://api.weather.gov/gridpoints/Y/1,1/forecast'], 'only the missing half');
  assert.deepEqual([stillHalf.hours.length, /HTTP 500/.test(stillHalf.daysError?.message)], [2, true], 'the good half is not lost');
  answers['https://api.weather.gov/gridpoints/Y/1,1/forecast'] = { properties: { periods: [{}], updateTime: 'now' } };
  const whole = await load(41, -104);
  assert.deepEqual([whole.days.length, whole.hours.length, whole.daysError, whole.updated, whole.at], [1, 2, undefined, 'now', half.at]);
  requested.length = 0;
  await load(41, -104);
  assert.equal(requested.length, 0, 'whole now: reused');
  // A half that comes late doesn't take the place of a whole one that came meanwhile.
  const [weekUrl, hourlyUrl] = ['forecast', 'forecast/hourly'].map(path => 'https://api.weather.gov/gridpoints/Z/1,1/' + path);
  answers['https://api.weather.gov/points/42.0000,-104.0000'] = { properties: { forecast: weekUrl, forecastHourly: hourlyUrl } };
  answers[weekUrl] = { properties: { periods: [{}] } };
  let hang = true, giveUp;
  held = url => (hang && url === hourlyUrl ? new Promise((_, reject) => { giveUp = reject; }) : null);
  const slowOne = load(42, -104);
  await new Promise(resolve => setTimeout(resolve));
  hang = false;
  answers[hourlyUrl] = { properties: { periods: [{}, {}] } };
  await load(42, -104);
  giveUp(new Error('timed out'));
  assert.equal((await slowOne).hoursError.message, 'timed out');
  requested.length = 0;
  assert.equal((await load(42, -104)).hours.length, 2);
  assert.equal(requested.length, 0, 'the whole one is still there');
  // A /points answer linking anywhere but NOAA's own API is refused.
  answers['https://api.weather.gov/points/40.0000,-100.0000'] = { properties: {
    forecast: 'https://evil.example/forecast', forecastHourly: 'https://api.weather.gov/gridpoints/X/1,1/forecast/hourly' } };
  await assert.rejects(load(40, -100), /no forecast for this spot/);
  assert.ok(!requested.includes('https://evil.example/forecast'));

  // Rendering: text is escaped, hours already over are skipped, each day gets a heading
  // in the PLACE's own clock (the timestamp's), and °C sits beside °F.
  // (escapeHtml's own quote regex trips extractFunction; this does the same job.)
  const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const r = vm.runInNewContext(`(() => {
    ${extractFunction('forecastEmoji')}
    ${extractFunction('forecastTemp')}
    ${extractFunction('forecastDegrees')}
    ${extractFunction('forecastDayPairs')}
    ${extractFunction('forecastLocalTime')}
    ${extractFunction('forecastHourLabel')}
    ${extractFunction('usHoliday')}
    ${extractFunction('forecastHoliday')}
    ${forecastExtrasSource}
    ${hourStripSource}
    ${extractFunction('renderForecastDays')}
    ${extractFunction('renderForecastHours')}
    return { renderForecastDays, renderForecastHours, forecastEmoji, forecastTemp };
  })()`, { Date, escapeHtml });
  // One row per day: the day's high and the night's low (°C beneath), the night's
  // sky, the higher rain chance; a list starting at night has that night alone.
  const night = (name, temp, extra = {}) => ({ name, isDaytime: false, temperature: temp, temperatureUnit: 'F',
    shortForecast: 'Mostly Clear', detailedForecast: name + ' details.', ...extra });
  const day = (name, temp, extra = {}) => ({ name, isDaytime: true, temperature: temp, temperatureUnit: 'F',
    shortForecast: 'Sunny', detailedForecast: name + ' details.', windSpeed: '10 mph', windDirection: 'S', ...extra });
  const days = r.renderForecastDays([
    night('Tonight <b>', 68, { shortForecast: 'Chance Showers And Thunderstorms',
      probabilityOfPrecipitation: { value: 40 }, windSpeed: '5 mph', windDirection: 'SE' }),
    day('Friday', 73, { probabilityOfPrecipitation: { value: 20 } }),
    night('Friday Night', 63, { probabilityOfPrecipitation: { value: 60 } }),
    day('Saturday', 90)
  ]);
  const rows = days.split('<details').slice(1);
  assert.equal(rows.length, 3, 'Tonight, Friday (with its night), Saturday');
  assert.match(rows[0], /Tonight &#60;b&#62;/);
  assert.match(rows[0], /class="fc-lo"><span aria-hidden="true">↓<\/span><span class="sr-only">Low <\/span>68°<\/span><small>20°C<\/small>/);
  assert.doesNotMatch(rows[0], /fc-hi/);
  assert.match(rows[0], /💧 40% chance of precip · Wind SE 5 mph/);
  assert.match(rows[0], /⛈️/);
  assert.match(rows[1], /class="fc-hi">[^]*?High <\/span>73°<\/span><span class="fc-lo">[^]*?Low <\/span>63°<\/span><small>23° \/ 17°C<\/small>/);
  assert.match(rows[1], /<span class="fc-night-sky">Night: Mostly Clear<\/span>/);
  assert.match(rows[1], /💧 60% chance of precip · Wind S 10 mph/, 'the higher of the day and night chances');
  assert.match(rows[1], /<p><b>Friday:<\/b> Friday details\.<\/p><p><b>Friday Night:<\/b> Friday Night details\.<\/p>/);
  assert.match(rows[2], /High <\/span>90°<\/span><small>32°C<\/small>/);
  assert.doesNotMatch(rows[2], /fc-lo|Night:/);
  // A missing temperature: only the other one shows; with neither, a dash.
  const gaps = r.renderForecastDays([day('Sunday', null), night('Sunday Night', 61),
                                     day('Monday', null), night('Monday Night', undefined)]).split('<details').slice(1);
  assert.match(gaps[0], /<span class="fc-temps"><span class="fc-lo">[^]*?Low <\/span>61°<\/span><small>16°C<\/small><\/span>/);
  assert.doesNotMatch(gaps[0], /fc-hi/);
  assert.match(gaps[1], /<span class="fc-temps">—<\/span>/);
  // Each row has its date on the line under its name (beside the °C line, in the room
  // that was empty). A holiday the NWS names in place of the weekday keeps the weekday,
  // with the holiday in a tag of its own colour — as does one that is "Today".
  assert.match(r.renderForecastDays([day('Monday', 66, { startTime: '2026-11-09T06:00:00-06:00' })]),
    /<span class="fc-name"><span class="fc-name-day">Monday<\/span><span class="fc-date">Nov 9<\/span><\/span>/);
  assert.match(r.renderForecastDays([day('Veterans Day', 73, { startTime: '2026-11-11T06:00:00-06:00' })]),
    /<span class="fc-name"><span class="fc-name-day">Wednesday<\/span><span class="fc-date">Nov 11<\/span> <span class="fc-holiday">Veterans Day<\/span><\/span>/);
  assert.match(r.renderForecastDays([day('This Afternoon', 73, { startTime: '2026-11-11T13:00:00-06:00' })]),
    /<span class="fc-name-day">This Afternoon<\/span><span class="fc-date">Nov 11<\/span> <span class="fc-holiday">Veterans Day<\/span>/);
  assert.match(html, /\.fc-holiday \{[^}]*background: rgba\(255,215,0,0\.14\); color: var\(--yellow\);/);
  assert.match(html, /\.fc-name-day \{ display: block; line-height: 1\.3rem; \}/, 'so the date sits level with the °C line');
  // Given the place and Open-Meteo's data, the sun line (sunset first) and the air
  // line close the summary, and their details follow the forecaster's words.
  const sat = r.renderForecastDays(
    [day('Saturday', 90, { startTime: '2026-10-03T06:00:00-06:00', endTime: '2026-10-03T18:00:00-06:00' })],
    { aqi: new Map(Array.from({ length: 12 }, (_, i) => ['2026-10-03T' + (12 + i), { value: 120, pollutant: 'ozone' }])), pressure: new Map() },
    { lat: 39.74, lon: -104.99 });
  assert.match(sat.replace(/\u00A0/g, ' '), /<span class="fc-sun"><span class="fc-sunset">[^<]*<span aria-hidden="true">🌇 <\/span>Sunset 6:(?:3[89]|40) PM<\/span>[^]*?<\/span><span class="fc-air"><span class="fc-aqi fc-aqi-3"><span class="fc-aqi-word">AQI <\/span>120 Unhealthy for sensitive groups<\/span><\/span><\/summary><p><b>Saturday:<\/b> Saturday details\.<\/p><p><b>Daylight:<\/b>/);
  // Without them (no place, no data) a row is as before.
  assert.doesNotMatch(days, /fc-sun|fc-air|Daylight/);
  const now = Date.parse('2026-10-01T22:30:00-05:00');
  const hour = (start, end) => ({ startTime: start, endTime: end, temperature: 70, temperatureUnit: 'F',
    shortForecast: 'Clear', isDaytime: false, probabilityOfPrecipitation: { value: 0 } });
  const hours = r.renderForecastHours([
    hour('2026-10-01T21:00:00-05:00', '2026-10-01T22:00:00-05:00'),   // over: skipped
    hour('2026-10-01T22:00:00-05:00', '2026-10-01T23:00:00-05:00'),
    hour('2026-10-01T23:00:00-05:00', '2026-10-02T00:00:00-05:00'),
    hour('2026-10-02T00:00:00-05:00', '2026-10-02T01:00:00-05:00')
  ], now);
  assert.equal((hours.match(/class="fc-hour"/g) || []).length, 3);
  assert.deepEqual([...hours.matchAll(/fc-hour-day">([^<]+)</g)].map(m => m[1]), ['Thursday, Oct 1', 'Friday, Oct 2']);
  assert.match(hours, /fc-hour-time">10 PM</);
  assert.match(hours, /fc-hour-time">12 AM</);
  assert.doesNotMatch(hours, /fc-hour-air/);
  // An hour's icon follows the sun at the place, not the NWS's fixed 6 AM to 6 PM day.
  const juneEvening = { ...hour('2027-06-21T19:00:00-06:00', '2027-06-21T20:00:00-06:00'), isDaytime: false };
  const decemberEvening = { ...hour('2026-12-21T17:00:00-07:00', '2026-12-21T18:00:00-07:00'), isDaytime: true };
  const denver = { lat: 39.74, lon: -104.99 };
  const icon = (h, point) => r.renderForecastHours([h], Date.parse(h.startTime), null, point).match(/fc-icon" aria-hidden="true">([^<]+)</)[1];
  assert.equal(icon(juneEvening, denver), '☀️');
  assert.equal(icon(decemberEvening, denver), '🌙');
  assert.equal(icon(juneEvening), '🌙', 'no place: as the NWS says');
  // (By the middle of the hour: the sun rises at 7:20 here, so 7 AM is a sunny hour.)
  assert.equal(icon(hour('2026-12-27T07:00:00-07:00', '2026-12-27T08:00:00-07:00'), denver), '☀️');
  // …in the hour strip over the list too.
  assert.match(extractFunction('renderHourStrip'), /fc-strip-icon">' \+ forecastEmoji\(p\.shortForecast, sunIsUp\(p, nights\)\)/);
  // Each hour gets its air quality and pressure, matched by UTC hour (23:00 at UTC-5 = 04 UTC).
  const aired = r.renderForecastHours([hour('2026-10-01T23:00:00-05:00', '2026-10-02T00:00:00-05:00')], now,
    { aqi: new Map([['2026-10-02T04', { value: 44, pollutant: 'ozone' }]]), pressure: new Map([['2026-10-02T04', 1013.25]]) });
  assert.match(aired, /<span class="fc-hour-air"><span class="fc-hour-aqi"><span class="fc-aqi fc-aqi-1"><span class="fc-aqi-word">AQI <\/span>44 Good<\/span><\/span><span class="fc-hour-press">29\.92 inHg<\/span><\/span>/);
  // Every cell is there even when empty, so the table's columns line up (from 820 px).
  assert.match(aired, /<span class="fc-hour-sky">Clear<\/span><span class="fc-hour-wind"><\/span>/);
  // Phones hide those empty cells (no stray gap) and let a long AQI wrap; the table keeps them.
  assert.match(html, /\.fc-hour-wind, \.fc-hour-press, \.fc-hour-hum \{ white-space: nowrap; \}/);
  assert.doesNotMatch(html, /\.fc-hour-aqi(?! \.fc-aqi-word)[^{]*\{[^}]*nowrap/);   // (the hidden word aside)
  assert.match(html, /\.fc-hour-short > :empty, \.fc-hour-air > :empty \{ display: none; \}/);
  assert.match(html, /\.fc-hour-short > :empty, \.fc-hour-air > :empty \{ display: block; \}/);
  // 320 px phones: slimmer columns, and the last may shrink, so the list never scrolls sideways.
  assert.match(html, /@media \(max-width: 359px\) \{\s*\.fc-hour \{ grid-template-columns: 40px 22px 76px 44px minmax\(0, 1fr\);[^}]*\}\s*\.fc-hour-pop \{ white-space: nowrap; \}/);
  // The wide table's rain chance is in full-strength text on its bar (AA contrast).
  assert.match(html, /\.fc-hour:not\(\.fc-hour-head\) \.fc-hour-pop \{\s*padding: 2px 6px; border-radius: 3px; color: var\(--text\);/);
  // A phone on its side keeps the sheet's content clear of the notch.
  assert.match(html, /@media \(pointer: coarse\), \(max-width: 640px\) \{[\s\S]*?\.fc-sheet \{ padding-left: var\(--safe-left\); padding-right: var\(--safe-right\); \}/);
  assert.match(aired, /<li class="fc-hour fc-hour-head" aria-hidden="true">[^]*?<span>Air quality<\/span><span>Pressure<\/span><\/li>/);
  // Each hour's humidity (from the NWS hour itself): "84% humidity" on phones, a
  // Humidity column (number only) on wide screens; an empty cell when unknown.
  const humidHour = Object.assign(hour('2026-10-01T23:00:00-05:00', '2026-10-02T00:00:00-05:00'), { relativeHumidity: { value: 83.6 } });
  const humidList = r.renderForecastHours([humidHour], now);
  assert.match(humidList, /<span class="fc-hour-wind"><\/span><span class="fc-hour-hum">84%<span class="fc-hour-hum-word"> humidity<\/span><\/span>/);
  assert.match(humidList, /<span>Wind<\/span><span>Humidity<\/span>/);
  // A hot, humid hour: how hot it feels, under its temperature.
  const sticky = Object.assign(hour('2026-10-01T23:00:00-05:00', '2026-10-02T00:00:00-05:00'), { temperature: 86, relativeHumidity: { value: 77 } });
  assert.match(r.renderForecastHours([sticky], now), /<span class="fc-temp">86°F<small>30°C<\/small><span class="fc-hour-feels">feels 98°F<\/span><\/span>/);   // (°F: it follows the °C)
  assert.doesNotMatch(humidList, /fc-hour-feels/);
  assert.match(aired, /<span class="fc-hour-hum"><\/span>/);
  // (Hidden from the eye on wide screens, not from screen readers: the column names are aria-hidden.)
  assert.match(html, /\.fc-hour-hum-word \{ position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset\(50%\); white-space: nowrap; \}/);
  assert.doesNotMatch(html, /\.fc-hour-hum-word \{ display: none/);
  // The days take theirs from the same hours (so both tell the same numbers).
  const byHour = vm.runInNewContext(`${extractFunction('utcHourKey')}\n${extractFunction('hourlyHumidity')}\nhourlyHumidity`, { Date, Number, Math, Map });
  const map = byHour([humidHour, { startTime: '2026-10-02T00:00:00-05:00', relativeHumidity: { value: null } }, { startTime: 'soon', relativeHumidity: { value: 50 } }]);
  assert.deepEqual([...map], [['2026-10-02T04', 84]]);
  assert.match(extractFunction('openForecast'), /const extras = \{ \.\.\.forecast\.extras, humidity: hourlyHumidity\(forecast\.hours\), heat: hourlyHeat\(forecast\.hours\) \};/);
  assert.equal(r.forecastEmoji('Mostly Sunny', true), '⛅');
  assert.equal(r.forecastEmoji('Clear', false), '🌙');
  assert.equal(r.forecastTemp({ temperature: null }), '—');

  // Error text reads as one sentence next to the Try again button.
  const reason = vm.runInNewContext(`(${extractFunction('forecastErrorReason')})`);
  assert.equal(reason(new Error('Request timed out — please try again')), 'request timed out');
  assert.equal(reason(new Error('Network error — check your connection and try again')), 'network error — check your connection');
  assert.equal(reason(new Error('the NWS answered HTTP 500')), 'the NWS answered HTTP 500');
  assert.equal(reason(null), 'no answer');
  // A failed search (the map moved, the stations cleared) hides FORECAST.
  assert.match(extractFunction('loadStationsAt'), /classList\.remove\('has-search-radius'\);[^\n]*\n\s*clearForecastPoint\(\);/);
  // The area went away behind an open forecast: Try again says so (no silent
  // no-op, and a late answer for the old area is ignored); closing then puts
  // focus on the search box (FIND on touch screens) instead of the hidden button.
  const panels = { days: { innerHTML: 'old' }, hours: { innerHTML: 'old' } };
  const fctx = { forecastPoint: null, forecastSeq: 3, forecastDialog: { open: true },
                 fcDays: panels.days, fcHours: panels.hours, forecastNow: { hidden: false },
                 forecastPlace: { textContent: 'Near Keenesburg, CO' }, forecastFoot: { textContent: 'updated' } };
  await vm.runInNewContext(`(async ${extractFunction('openForecast')})`, fctx)();
  assert.match(panels.days.innerHTML, /no area on the map anymore — search for a place first/);
  assert.equal(fctx.forecastPlace.textContent, '', 'no "Near …" for a place that is gone');
  assert.equal(fctx.forecastNow.hidden, true, '…nor its air quality');
  assert.equal(fctx.forecastFoot.textContent, 'National Weather Service');
  assert.equal(panels.hours.innerHTML, panels.days.innerHTML);
  assert.equal(fctx.forecastSeq, 4);
  // Renewing a forecast left open: it stays until the new one is in — and stays on when
  // that fails. (Opening afresh says why it failed.) Periods already over are left out.
  const renewed = { innerHTML: 'old' }, drawn = [];
  let answer = () => Promise.reject(new Error('down'));
  const ended = { name: 'Today', endTime: new Date(Date.now() - 60_000).toISOString() };
  const tonight = { name: 'Tonight', endTime: new Date(Date.now() + 3_600_000).toISOString() };
  const hourMs = 3_600_000, picked = [], focused = [];
  let strip = { scrollLeft: 300, dataset: { from: String(10 * hourMs) } };
  let focusIn = null;   // what has the keyboard focus: something in a panel ('#fc-hours *'), or the panel itself
  let dayRows = [{ open: false }, { open: true }, { open: false }], newRows = [{ start: 1.5, end: 2 }, { start: 2, end: 3 }, { start: 3, end: 4 }];
  renewed.querySelectorAll = () => dayRows;
  renewed.querySelector = () => (renewed.innerHTML.includes('fc-retry') ? {} : null);
  const octx = { forecastPoint: { lat: 40, lon: -105 }, forecastSeq: 0, forecastShownAt: 5, weekHour: 0, STRIP_COL: 56,
    weekModel: { selected: 2, rows: [{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 3 }] }, selectWeekDay: i => picked.push(i), aqiHtml: v => 'AQI ' + v,
    forecastDialog: { open: true, showModal() {} }, fcDays: renewed, fcHours: { innerHTML: 'old', querySelector: sel => (sel === '.fc-strip' ? strip : octx.fcHours.innerHTML.includes('fc-retry') ? {} : null) },
    forecastNow: {}, forecastPlace: {}, forecastFoot: {}, Date, escapeHtml,
    fetchAreaForecast: () => answer(), forecastErrorReason: e => e.message, hourlyHumidity: () => null, hourlyHeat: () => null,
    document: { get activeElement() { return { closest: sel => (sel.split(', ').includes(focusIn) ? {} : null) }; } },
    fcTabDays: { getAttribute: () => 'false', focus() {} }, fcTabHours: { focus: () => focused.push('hours tab') },
    forecastWeekModel: days => { drawn.push(days); return { selected: 0, rows: newRows }; }, renderForecastDays: () => 'new days', renderForecastWeek: () => '',
    renderForecastHours: () => 'new hours', updateHourStripNav() {}, airSourcesHtml: () => '' };
  const open = vm.runInNewContext(`(async ${extractFunction('openForecast')})`, octx);
  await open(true);
  assert.equal(renewed.innerHTML, 'old', 'kept');
  answer = async () => ({ at: 7, days: [ended, tonight], hours: [], daysError: new Error('down') });
  await open(true);
  assert.equal(renewed.innerHTML, 'old', 'half a new one does not replace a whole old one');
  // (…nor does a search that failed behind it, leaving no area to ask for.)
  octx.forecastPoint = null;
  await open(true);
  assert.equal(renewed.innerHTML, 'old');
  octx.forecastPoint = { lat: 40, lon: -105 };
  // The new one keeps the reader's place: the day picked and the days opened (each told by
  // its end, as "Today" becomes "Tonight" and the first day drops off the list) and the
  // hour the strip was scrolled to (two hours over since: two columns gone from its start).
  octx.renderForecastDays = () => { dayRows = [{}, {}, {}]; return 'new days'; };
  answer = async () => ({ at: 8, days: [tonight], hours: [], extras: { aqiNow: 42 } });
  const newStrip = from => () => { strip = { scrollLeft: 0, dataset: { from: String(from * hourMs) } }; return 'new hours'; };
  octx.renderForecastHours = newStrip(12);
  focusIn = '#fc-hours *';
  await open(true);
  assert.deepEqual(focused, ['hours tab'], 'focus stays in the dialog as what had it is replaced');
  assert.match(extractFunction('openForecast'), /closest\('#fc-days \*, #fc-hours \*'\)/);
  focusIn = null;
  assert.deepEqual(picked, [1]);
  assert.deepEqual(dayRows.map(row => row.open), [true, false, false]);
  assert.equal(strip.scrollLeft, 300 - 2 * 56);
  // The last day, picked and opened while it had no night yet: told by its start. An hour
  // scrolled to that is over by now: the strip starts at the current one.
  octx.weekModel = { selected: 1, rows: [{ start: 1.5, end: 2 }, { start: 2, end: 2.5 }] };
  dayRows = [{ open: false }, { open: true }];
  octx.renderForecastHours = newStrip(30);
  await open(true);
  assert.deepEqual([picked.pop(), dayRows.map(row => row.open), strip.scrollLeft], [1, [false, true, false], 0]);
  assert.equal(octx.forecastNow.innerHTML, 'Air quality now: AQI 42');
  // An answer that comes after another place's was asked for is not shown…
  let arrive;
  answer = () => new Promise(resolve => { arrive = resolve; });
  const late = open(true), arriveLate = arrive;
  octx.forecastPoint = { lat: 41, lon: -104 };
  answer = async () => ({ at: 8, days: [tonight], hours: [], place: '', extras: {} });
  octx.forecastPlace.textContent = 'Near Denver, CO';
  await open(true);
  assert.equal(octx.forecastPlace.textContent, 'Near 41.000, -104.000', '…nor an earlier place\'s name kept');
  arriveLate({ at: 6, days: [], hours: [], place: 'Too late', extras: {} });
  await late;
  assert.deepEqual([octx.forecastPlace.textContent, octx.forecastShownAt], ['Near 41.000, -104.000', 8]);
  octx.forecastPoint = { lat: 40, lon: -105 };
  // While it loads afresh there is none on show to renew.
  answer = () => new Promise(resolve => { arrive = resolve; });
  const fresh = open();
  assert.equal(octx.forecastShownAt, 0);
  arrive({ at: 8, days: [tonight], hours: [] });
  await fresh;
  picked.length = 1;
  // Opened afresh it starts at the top; the half that came is shown beside the failure.
  answer = async () => ({ at: 7, days: [ended, tonight], hours: [], daysError: new Error('down') });
  await open();
  assert.match(renewed.innerHTML, /Couldn't load the forecast: down\./);
  assert.equal(octx.fcHours.innerHTML, 'new hours', 'the half that came is shown');
  assert.deepEqual([picked.length, strip.scrollLeft, focused.length], [1, 0, 1]);
  answer = async () => ({ at: 7, days: [tonight], hours: [], hoursError: new Error('busy') });
  await open();
  assert.deepEqual([renewed.innerHTML, /Couldn't load the forecast: busy\.[^]*Try again/.test(octx.fcHours.innerHTML)], ['new days', true]);
  // Renewed with the same half missing still: the half that came is new, so it is shown.
  octx.renderForecastDays = () => 'newer days';
  await open(true);
  assert.deepEqual([renewed.innerHTML, octx.fcHours.innerHTML.includes('fc-retry')], ['newer days', true]);
  // …but an error doesn't take the place of the half on show.
  answer = async () => ({ at: 7, days: [], hours: [], daysError: new Error('down') });
  await open(true);
  assert.equal(renewed.innerHTML, 'newer days');
  octx.renderForecastDays = () => 'new days';
  octx.forecastNow.hidden = false;
  answer = async () => ({ at: 9, days: [ended, tonight], hours: [] });
  focusIn = '#fc-hours';
  await open(true);
  assert.equal(focused.length, 1, 'the panel itself is not replaced: its focus (and scroll keys) stay');
  assert.equal(renewed.innerHTML, 'new days');
  assert.equal(octx.forecastNow.hidden, true, 'no new air quality: the old one goes');
  assert.deepEqual(Array.from(drawn.at(-1), p => p.name), ['Tonight']);
  assert.equal(octx.forecastShownAt, 9);
  // Renewed only when back on screen, with a forecast on show that is too old to reuse.
  const renews = (visibilityState, isOpen, age) => {
    const asked = [];
    vm.runInNewContext(`(${extractFunction('renewForecast')})()`, { Date, FORECAST_VIEW_TTL_MS: 600_000,
      document: { visibilityState }, forecastDialog: { open: isOpen }, forecastShownAt: age == null ? 0 : Date.now() - age,
      openForecast: refresh => asked.push(refresh) });
    return asked.join();
  };
  assert.deepEqual([renews('visible', true, 700_000), renews('hidden', true, 700_000), renews('visible', false, 700_000),
                    renews('visible', true, 60_000), renews('visible', true, null)], ['true', '', '', '', '']);
  // (Coming back to the page, or back online: a phone just woken often isn't yet.)
  assert.match(html, /document\.addEventListener\('visibilitychange', renewForecast\);\s*window\.addEventListener\('online', renewForecast\);/);
  // The button opens it afresh: the click event must not arrive as "refresh".
  assert.match(html, /forecastBtn\.addEventListener\('click', \(\) => openForecast\(\)\);/);
  // A press outside the sheet closes it; text selected in the sheet and let go outside doesn't.
  assert.match(html, /forecastDialog\.addEventListener\('pointerdown', e => \{ pressOnBackdrop = e\.target === forecastDialog; \}\);/);
  assert.match(html, /if \(e\.target === forecastDialog\) \{ if \(pressOnBackdrop\) forecastDialog\.close\(\); \}/);
  // (Touch screens: FIND, not the search box — no keyboard popping up.)
  assert.match(html, /forecastDialog\.addEventListener\('close', \(\) => \{[\s\S]*?if \(!forecastBtn\.hidden \|\| !stranded\) return;\s*\(window\.matchMedia\('\(pointer: coarse\)'\)\.matches \? searchBtn : zipInput\)\.focus\(\);/);
  // Phones: the home-bar room is inside the sheet, so a tap there doesn't close it.
  assert.match(html, /\.fc-foot \{ padding-bottom: calc\(8px \+ var\(--safe-bottom\)\); \}/);
  assert.doesNotMatch(html.match(/#forecast-dialog \{\s*width: 100vw;[^}]*\}/)[0], /padding-bottom/);
});

/** The forecast row helpers (sun, air, pressure) in a vm, with what they lean on. */
function forecastExtrasKit() {
  const kit = vm.runInNewContext(`(() => {
    ${extractFunction('forecastLocalTime')}
    ${extractFunction('forecastHourLabel')}
    ${forecastExtrasSource}
    return { sunTimes, clockLabel, isoOffsetMinutes, durationLabel, aqiCategory, forecastRowExtras, sunBands };
  })()`, { Date });
  const plain = v => String(v).replace(/\u00A0/g, ' ');
  return { ...kit, rawRowExtras: kit.forecastRowExtras,
           forecastRowExtras: (...args) => { const r = kit.forecastRowExtras(...args);
             return { ...r, sun: plain(r.sun), facts: plain(r.facts) }; } };
}

test('night bands across the start and end of polar night and the midnight sun', () => {
  const k = forecastExtrasKit();
  const pole = { lat: 71.29, lon: -156.79 };   // Utqiaġvik, Alaska
  const bands = (start, hours = 48) => {
    const t0 = Date.parse(start), t1 = t0 + hours * 3600e3;
    return Array.from(k.sunBands(t0, t1, pole, start), b => ({ ...b })).filter(b => b.to >= t0 && b.from <= t1);
  };
  const at = iso => Date.parse(iso);
  // Polar night from Nov 20: the 19th's dusk and night run to midnight; no dawn
  // (whose end would read as a 12:00 AM sunrise), nothing backwards or doubled.
  const nov = bands('2026-11-19T06:00:00-09:00');
  assert.ok(nov.every(b => b.to >= b.from), 'no band runs backwards');
  assert.deepEqual(nov.filter(b => b.from >= at('2026-11-19T12:00:00-09:00')).map(b => b.kind), ['dusk', 'night', 'night', 'night']);
  assert.equal(nov.find(b => b.kind === 'dusk' && b.from > at('2026-11-19T12:00:00-09:00')).from > at('2026-11-19T13:00:00-09:00'), true);
  assert.equal(nov.filter(b => b.kind === 'night' && b.from < at('2026-11-20T12:00:00-09:00') && b.to > at('2026-11-20T00:00:00-09:00')).length, 1,
    'the first polar-night morning is shaded once');
  // The sun back on Jan 23: its morning is night, then dawn to the 1:1x PM sunrise.
  const jan = bands('2027-01-22T06:00:00-09:00');
  const morning = jan.filter(b => b.from >= at('2027-01-23T00:00:00-09:00') && b.to <= at('2027-01-23T14:00:00-09:00'));
  assert.deepEqual(morning.map(b => b.kind), ['night', 'dawn']);
  assert.equal(morning[0].from, at('2027-01-23T00:00:00-09:00'));
  assert.match(k.clockLabel(morning[1].to, -540), /^1:1\d PM$/);
  // The midnight sun from May 11: the 10th's sunset (1:5x AM, after midnight) is
  // still marked — an empty dusk band, nothing to shade — as the 7-day list says.
  const may = bands('2026-05-10T06:00:00-08:00');
  const last = may.at(-1);
  assert.equal(last.kind, 'dusk');
  assert.equal(last.from, last.to);
  assert.match(k.clockLabel(last.from, -480), /^1:5\d AM$/);
});

test('heat index: the NWS formula, shown only where humidity makes it feel hotter', () => {
  const k = vm.runInNewContext(`(() => {
    ${['forecastDegrees', 'heatIndexF', 'forecastHeatIndex', 'heatCategory', 'stripLineHtml', 'smoothPath'].map(extractFunction).join('\n')}
    const STRIP_COL = 56;
    const weekNum = v => Math.round(v * 10) / 10;
    return { heatIndexF, forecastHeatIndex, heatCategory, stripLineHtml };
  })()`, { Math, Number });
  // As the NWS's own forecast grids give it (checked against Miami and Houston, Oct 2026).
  for (const [f, rh, nws] of [[83, 82, 92], [85, 80, 97], [86, 77, 98], [80, 74, 83], [84, 65, 89], [100, 50, 118]]) {
    assert.equal(Math.round(k.heatIndexF(f, rh)), nws, `${f}°F at ${rh}%`);
  }
  // Humid and mild (80–87°F over 85%): its correction adds a little.
  assert.equal(Math.round(k.heatIndexF(85, 90)), 102);
  // Very dry air: the formula's correction takes a little off (the air cools the skin).
  assert.ok(k.heatIndexF(96, 10) < k.heatIndexF(96, 13) - 0.5);
  // Shown only from 80°F up and when humidity adds 2°F or more; not without humidity.
  const hour = (temperature, rh) => ({ temperature, temperatureUnit: 'F', relativeHumidity: { value: rh } });
  assert.equal(k.forecastHeatIndex(hour(86, 77)), 98);
  assert.equal(k.forecastHeatIndex(hour(76, 90)), null, 'under 80°F (77.5)');
  assert.equal(k.forecastHeatIndex(hour(79, 90)), null, 'a humid 79°F night: none, as the NWS (not 81)');
  assert.equal(k.forecastHeatIndex(hour(80, 90)), 86, 'from 80°F');
  assert.equal(k.forecastHeatIndex(hour(82, 30)), null, 'dry: feels as it is');
  assert.equal(k.forecastHeatIndex({ temperature: 90, temperatureUnit: 'F' }), null);
  assert.equal(k.forecastHeatIndex(hour(30, 90)), null);
  assert.equal(k.forecastHeatIndex({ ...hour(30, 70), temperatureUnit: 'C' }), 95, 'a °C forecast too (86°F)');
  // The NWS's levels.
  assert.deepEqual([85, 95, 110, 130].map(v => k.heatCategory(v).label), ['caution', 'extreme caution', 'danger', 'extreme danger']);
  // A row drawn as a line: its values every few hours and at the extremes, '' with too little.
  const svg = k.stripLineHtml([50, 52, 70, 60, 55, 54, 53], 300, 60, 20, v => v + '%', 3, 'hum');
  assert.match(svg, /^<svg class="fc-strip-svg fc-strip-hum-line" width="392" height="60" viewBox="0 0 392 60" style="top:300px"/);
  assert.deepEqual([...svg.matchAll(/>(\d+%)<\/text>/g)].map(m => m[1]), ['50%', '70%', '60%', '53%'], 'hours 0, 3 and 6, and the highest (2)');
  assert.equal(k.stripLineHtml([null, 40, null], 0, 60, 20, v => v + '%', 3, 'hum'), '');
});

test('sun times match the US Naval Observatory to within a minute', () => {
  const k = forecastExtrasKit();
  // Reference times from aa.usno.navy.mil (rise/set and civil twilight), local clock.
  const near = (ms, offset, hhmm, what) => {
    const [, h, m, ampm] = /^(\d+):(\d\d) (AM|PM)$/.exec(k.clockLabel(ms, offset));
    const got = (+h % 12 + (ampm === 'PM' ? 12 : 0)) * 60 + +m;
    const [H, M] = hhmm.split(':').map(Number);
    assert.ok(Math.abs(got - (H * 60 + M)) <= 1, `${what}: ${k.clockLabel(ms, offset)} vs ${hhmm}`);
  };
  let s = k.sunTimes('2026-10-03', 39.74, -104.99, -360);   // Denver, MDT
  near(s.light.rise, -360, '06:31', 'first light'); near(s.sun.rise, -360, '06:58', 'sunrise');
  near(s.sun.set, -360, '18:39', 'sunset');          near(s.light.set, -360, '19:06', 'last light');
  s = k.sunTimes('2026-03-08', 40.71, -74.01, -240);       // New York, the day daylight saving starts
  near(s.sun.rise, -240, '07:19', 'sunrise'); near(s.sun.set, -240, '18:55', 'sunset');
  near(s.light.set, -240, '19:23', 'last light');
  // Utqiaġvik, Alaska: midnight sun in June; in December the sun stays down,
  // with three hours of twilight around noon.
  s = k.sunTimes('2026-06-21', 71.29, -156.79, -480);
  assert.equal(s.sun, 'up'); assert.equal(s.light, 'up');
  s = k.sunTimes('2026-12-21', 71.29, -156.79, -540);
  assert.equal(s.sun, 'down');
  near(s.light.rise, -540, '11:56', 'twilight start'); near(s.light.set, -540, '14:55', 'twilight end');
  // Next to the date line the times still belong to the date asked for: American Samoa
  // (UTC−11), and Attu — east of 180°, but on Alaska's side of the date line (UTC−9 in summer).
  for (const [lat, lon, offset] of [[-14.28, -170.7, -660], [52.9, 173.2, -540]]) {
    s = k.sunTimes('2026-10-03', lat, lon, offset);
    assert.equal(new Date(s.sun.rise + offset * 60_000).toISOString().slice(0, 10), '2026-10-03');
    assert.equal(new Date(s.sun.set + offset * 60_000).toISOString().slice(0, 10), '2026-10-03');
  }
  assert.equal(k.sunTimes('soon', 39, -105, -360), null);
  assert.equal(k.isoOffsetMinutes('2026-10-03T06:00:00-05:00'), -300);
  assert.equal(k.isoOffsetMinutes('2026-10-03T06:00:00+05:30'), 330);
  assert.equal(k.isoOffsetMinutes('2026-10-03T06:00:00Z'), 0);
  assert.equal(k.isoOffsetMinutes('2026-10-03T06:00'), null);
  assert.equal(k.durationLabel(11 * 3600e3 + 49 * 60e3 + 40e3), '11 h 50 min');
});

test('forecast rows: sunset first at a glance, then air quality and pressure', () => {
  const k = forecastExtrasKit();
  const denver = { lat: 39.74, lon: -104.99 };
  const parts = [
    { startTime: '2026-10-03T06:00:00-06:00', endTime: '2026-10-03T18:00:00-06:00' },
    { startTime: '2026-10-03T18:00:00-06:00', endTime: '2026-10-04T06:00:00-06:00' }
  ];
  // Open-Meteo's hours are UTC keys: the row (06:00 MDT to 06:00 MDT next day) is
  // 2026-10-03T12 … 2026-10-04T11. `hours(n, from, value)` fills n of them.
  const hours = (n, from, value) => new Map(Array.from({ length: n }, (_, i) =>
    [new Date(Date.parse(from + ':00:00Z') + i * 3600e3).toISOString().slice(0, 13), value(i)]));
  const aqi = hours(24, '2026-10-03T12', () => ({ value: 30, pollutant: 'fine particles (PM2.5)' }));
  aqi.set('2026-10-03T21', { value: 58, pollutant: 'ozone' });     // 3 PM MDT
  aqi.set('2026-10-03T11', { value: 200, pollutant: 'ozone' });    // 5 AM: before the row
  aqi.set('2026-10-04T12', { value: 300, pollutant: 'ozone' });    // the next row's
  const pressure = hours(24, '2026-10-03T12', i => 1020 - i * 0.27);   // 1020 → ~1013.8
  pressure.set('2026-10-04T09', 1013.4);                             // 3 AM MDT: the low
  pressure.set('2026-10-04T12', 990);                                // the next row's
  const extras = { aqi, pressure };
  const row = k.forecastRowExtras(parts, extras, denver);
  // Sunset leads, highlighted; sunrise follows.
  assert.match(row.sun, /^<span class="fc-sunset"><span aria-hidden="true">🌇 <\/span>Sunset 6:(?:3[89]|40) PM<\/span> · <span aria-hidden="true">🌅 <\/span>Sunrise 6:5\d AM$/);
  assert.match(row.air, /^<span class="fc-aqi fc-aqi-2"><span class="fc-aqi-word">AQI <\/span>58 Moderate<\/span> · Pressure falling sharply, 30\.12 → 29\.94 inHg$/);
  // Opened: the whole day in order, twilight included; the air at its worst and why
  // (at the place's 3 PM, not UTC's); the pressure swing in both units and its low.
  assert.match(row.facts, /<p><b>Daylight:<\/b> first light 6:3\d AM · sunrise 6:5\d AM · sunset 6:(?:3[89]|40) PM · last light 7:0\d PM \(11 h \d+ min of sun\)<\/p>/);
  assert.match(row.facts, /<p><b>Air quality:<\/b> up to 58, moderate — mostly ozone, worst around 3 PM\. Unusually sensitive people/);
  assert.match(row.facts, /<p><b>Pressure:<\/b> 30\.12 → 29\.94 inHg \(1020 → 1014 hPa\), falling sharply by 6 hPa; lowest 29\.93 inHg around 3 AM\.<\/p>/);
  // Humidity, from the hourly forecast's hours (the 7-day one has none): the day's
  // range at a glance, and when it's most and least humid, on the place's clock.
  const humidity = hours(24, '2026-10-03T12', i => (i === 9 ? 45 : i === 20 ? 92 : 70));   // 3 PM low, 2 AM high (MDT)
  const humid = k.forecastRowExtras(parts, { aqi: new Map(), pressure: new Map(), humidity }, denver);
  assert.equal(humid.air, 'Humidity 45–92%');
  assert.deepEqual({ ...humid.humidity }, { low: 45, high: 92 });
  assert.match(humid.facts, /<p><b>Humidity:<\/b> 45% to 92% — most humid around 2 AM, driest around 3 PM\.<\/p>/);
  // The heat index, from the same hours: how hot the day feels at worst, first at a
  // glance (it matters most), and in full with the NWS's level and what it means.
  const heat = new Map([['2026-10-03T20', { feels: 96, f: 88 }], ['2026-10-03T21', { feels: 98, f: 89 }], ['2026-10-04T12', { feels: 120, f: 99 }]]);
  const hot = k.forecastRowExtras(parts, { humidity, heat }, denver);
  assert.equal(hot.air, 'Feels like up to 98°F · Humidity 45–92%');
  assert.equal(hot.heat, 98);
  assert.match(hot.facts, /<p><b>Humidity:[^]*<\/p><p><b>Heat index:<\/b> feels like up to 98°F around 3 PM \(when it is 89°F\) — extreme caution: heat cramps or heat exhaustion are possible with long exposure or activity\.<\/p>/);
  // None where it doesn't feel hotter (or without the hours).
  assert.equal(humid.heat, null);
  assert.doesNotMatch(humid.facts, /Heat index/);
  // After air quality and pressure at a glance; one number when it holds all day.
  assert.match(k.forecastRowExtras(parts, { ...extras, humidity }, denver).air, /inHg · Humidity 45–92%$/);
  const flat = k.forecastRowExtras(parts, { humidity: hours(24, '2026-10-03T12', () => 80) }, denver);
  assert.equal(flat.air, 'Humidity 80%');
  assert.match(flat.facts, /<p><b>Humidity:<\/b> about 80% throughout\.<\/p>/);
  // Hours that run out early in the row say so (half the row or more is needed).
  assert.match(k.forecastRowExtras(parts, { humidity: hours(14, '2026-10-03T12', () => 60) }, denver).facts, /the hourly forecast runs to 8 PM\./);

  // An air-quality forecast ending inside the row: with half the row or more it is
  // shown and says where it stops; with less, it isn't passed off as the whole day.
  const half = k.forecastRowExtras(parts, { aqi: hours(13, '2026-10-03T12', () => ({ value: 40, pollutant: 'ozone' })), pressure: new Map() }, denver);
  assert.match(half.facts, /worst around 6 AM; the air-quality forecast runs to 7 PM\./);   // (to the end of its last hour, 6–7 PM)
  // The night the clocks fall back (2 AM MDT → 1 AM MST): hours after the change
  // are told on the new clock — 11:00 UTC is 4 AM MST, not 5 AM.
  const fallBackNight = [{ isDaytime: false, startTime: '2026-10-31T18:00:00-06:00', endTime: '2026-11-01T06:00:00-07:00' }];
  const dstAir = hours(13, '2026-11-01T00', i => ({ value: i === 11 ? 90 : 30, pollutant: 'ozone' }));   // the worst at 11Z
  const dstPressure = hours(13, '2026-11-01T00', i => (i === 7 ? 1000 : 1010));                         // the low at 07Z
  const dst = k.forecastRowExtras(fallBackNight, { aqi: dstAir, pressure: dstPressure }, denver);
  assert.match(dst.facts, /worst around 4 AM\./);
  assert.match(dst.facts, /lowest 29\.53 inHg around 1 AM\./);   // 07Z: still 1 AM MDT
  // Hours missing at the row's start (data that begins later) are no "runs to".
  const late = k.forecastRowExtras(parts, { aqi: hours(20, '2026-10-03T16', () => ({ value: 40, pollutant: 'ozone' })), pressure: new Map() }, denver);
  assert.match(late.facts, /Air quality:<\/b> up to 40/);
  assert.doesNotMatch(late.facts, /runs to/);
  const few = k.forecastRowExtras(parts, { aqi: hours(3, '2026-10-03T12', () => ({ value: 40, pollutant: 'ozone' })), pressure: new Map() }, denver);
  assert.equal(few.air, '');
  assert.doesNotMatch(few.facts, /Air quality/);
  // A small change is "steady", shown as one value; no air data, no air line.
  const calm = k.forecastRowExtras(parts, { aqi: new Map(), pressure: hours(24, '2026-10-03T12', i => 1016 + i / 23) }, denver);
  assert.equal(calm.air, 'Pressure steady, 30.02 inHg');
  assert.match(calm.facts, /\(1016 → 1017 hPa\), steady; lowest/);
  // The change adds up with the rounded ends shown beside it (2.2 hPa, shown 1013 → 1016).
  const up = k.forecastRowExtras(parts, { aqi: new Map(), pressure: hours(24, '2026-10-03T12', i => 1013.4 + i * 2.2 / 23) }, denver);
  assert.match(up.facts, /\(1013 → 1016 hPa\), rising by 3 hPa;/);
  // The fall-back day: the hours after 2 AM are on MST, so 3 PM MST is 22:00 UTC.
  const fallBack = [{ startTime: '2026-11-01T06:00:00-07:00', endTime: '2026-11-01T18:00:00-07:00' }];
  const nov = hours(12, '2026-11-01T13', () => ({ value: 20, pollutant: 'ozone' }));
  nov.set('2026-11-01T22', { value: 70, pollutant: 'ozone' });
  assert.match(k.forecastRowExtras(fallBack, { aqi: nov, pressure: new Map() }, denver).facts, /up to 70, moderate — mostly ozone, worst around 3 PM/);
  // A night on its own: the sunset it starts with and the NEXT morning's sunrise
  // (Minneapolis: Oct 3's sunrise was 7:13 AM, Oct 4's is 7:15 AM) — the same for
  // "Tonight" (from 6 PM) and "Overnight" (from midnight). Opened: in time order.
  const msp = { lat: 44.98, lon: -93.27 };
  const nightRow = (startTime, endTime) => k.forecastRowExtras([{ isDaytime: false, startTime, endTime }], null, msp);
  for (const night of [nightRow('2026-10-03T18:00:00-05:00', '2026-10-04T06:00:00-05:00'),
                       nightRow('2026-10-04T00:00:00-05:00', '2026-10-04T06:00:00-05:00')]) {
    assert.match(night.sun, /Sunset 6:51 PM<\/span> · <span aria-hidden="true">🌅 <\/span>Sunrise 7:15 AM$/);
    assert.match(night.facts, /<p><b>Daylight:<\/b> sunset 6:51 PM · last light 7:2\d PM · first light 6:4\d AM · sunrise 7:15 AM \(12 h 2\d min from sunset to sunrise\)<\/p>/);
  }
  // A day row keeps that day's own sunrise and sunset (Oct 4: 7:15 AM, 6:49 PM).
  assert.match(k.forecastRowExtras([{ isDaytime: true, startTime: '2026-10-04T06:00:00-05:00', endTime: '2026-10-04T18:00:00-05:00' }], null, msp).sun,
    /Sunset 6:49 PM<\/span> · <span aria-hidden="true">🌅 <\/span>Sunrise 7:15 AM$/);
  // The nights the midnight sun or polar night starts or ends (Utqiaġvik): each
  // half as it is, never a whole "no sunset" for a night that has one.
  const polarNight = (startTime, endTime) =>
    k.forecastRowExtras([{ isDaytime: false, startTime, endTime }], null, { lat: 71.29, lon: -156.79 });
  const may10 = polarNight('2026-05-10T18:00:00-08:00', '2026-05-11T06:00:00-08:00');   // midnight sun from May 11
  assert.match(may10.sun, /Sunset 1:\d\d AM \(after midnight\)<\/span> · then the sun stays up$/);
  assert.match(may10.facts, /<p><b>Daylight:<\/b> sunset 1:\d\d AM \(after midnight\) · then the sun stays up all day\.<\/p>/);
  const nov19 = polarNight('2026-11-19T18:00:00-09:00', '2026-11-20T06:00:00-09:00');   // polar night from Nov 20
  assert.match(nov19.sun, /Sunset 1:2\d PM<\/span> · No sunrise$/);
  assert.match(nov19.facts, /sunset 1:2\d PM · last light 4:1\d PM · no sunrise: the sun stays down all day, with twilight from 10:\d\d AM to 4:\d\d PM\./);
  const jan22 = polarNight('2027-01-22T18:00:00-09:00', '2027-01-23T06:00:00-09:00');   // the sun is back Jan 23
  assert.match(jan22.sun, /No sunset<\/span> · <span aria-hidden="true">🌅 <\/span>Sunrise 1:1\d PM$/);
  assert.match(jan22.facts, /no sunset · first light 10:3\d AM · sunrise 1:1\d PM\./);
  // …and the day columns say which side has none (not "no sunrise" when the sun stays up).
  assert.deepEqual([may10.noSunset, may10.noSunrise, nov19.noSunset, nov19.noSunrise, jan22.noSunset, jan22.noSunrise],
    [false, false, false, true, true, false]);
  // Fairbanks in June: the sunset comes after midnight, and says so.
  const fairbanks = k.forecastRowExtras([{ startTime: '2026-06-21T06:00:00-08:00', endTime: '2026-06-21T18:00:00-08:00' }], null, { lat: 64.84, lon: -147.72 });
  assert.match(fairbanks.sun, /Sunset 12:\d\d AM \(after midnight\)<\/span> · <span aria-hidden="true">🌅 <\/span>Sunrise 2:\d\d AM$/);
  // Polar summer and winter (Utqiaġvik).
  const pole = { lat: 71.29, lon: -156.79 };
  const june = k.forecastRowExtras([{ startTime: '2026-06-21T06:00:00-08:00', endTime: '2026-06-21T18:00:00-08:00' }], null, pole);
  assert.match(june.sun, /No sunset<\/span> — the sun stays up all day/);
  const dec = k.forecastRowExtras([{ startTime: '2026-12-21T06:00:00-09:00', endTime: '2026-12-21T18:00:00-09:00' }], null, pole);
  assert.match(dec.sun, /No sunrise — the sun stays down all day/);
  assert.match(dec.facts, /twilight from 11:5\d AM to 2:5\d PM/);
  assert.deepEqual([june.sunsetAt, june.noSunset, june.noSunrise, dec.sunriseAt, dec.noSunset, dec.noSunrise],
    ['', true, false, '', false, true]);
  // A time never breaks across lines: a no-break space before its AM/PM.
  const raw = k.rawRowExtras(parts, extras, denver);
  assert.match(raw.sun, /Sunset 6:(?:3[89]|40)\u00A0PM/);
  assert.match(raw.facts, /first light 6:3\d\u00A0AM/);
  assert.doesNotMatch(raw.facts, /\d (AM|PM)/);
  // Nothing to go on (no place, or a timestamp without its offset): nothing shown.
  assert.deepEqual({ ...k.forecastRowExtras(parts, null, null) }, { sun: '', air: '', facts: '', sunsetAt: '', sunriseAt: '', noSunset: false, noSunrise: false, aqi: null, humidity: null, heat: null });
  assert.equal(k.forecastRowExtras([{ startTime: '2026-10-03T06:00', endTime: '2026-10-03T18:00' }], null, denver).sun, '');
  // EPA categories at their edges.
  assert.deepEqual([50, 51, 101, 151, 201, 301].map(v => k.aqiCategory(v).level), [1, 2, 3, 4, 5, 6]);
});

/** The wide-screen week view's functions in a vm, with everything they lean on. */
function forecastWeekKit() {
  const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const consts = ['WEEK_W', 'WEEK_TEMP', 'WEEK_RAIN', 'WEEK_AIR', 'WEEK_PRESSURE', 'weekPct', 'weekNum', 'weekEdge', 'weekName']
    .map(name => html.match(new RegExp(`const ${name}\\s*=.*;`))[0]).join('\n');
  return vm.runInNewContext(`(() => {
    let weekModel = null;
    ${consts}
    ${['forecastDayPairs', 'forecastLocalTime', 'forecastHourLabel', 'forecastDegrees', 'forecastEmoji',
       'forecastTemp'].map(extractFunction).join('\n')}
    ${forecastExtrasSource}
    ${['usHoliday', 'forecastHoliday', 'forecastWeekModel', 'weekScale', 'weekNights', 'smoothPath', 'forecastWeekDayHtml', 'weekGrid', 'weekTicks',
       'weekTempStrip', 'weekRainStrip', 'weekAirStrip', 'weekPressureStrip', 'renderWeekDetail', 'renderForecastWeek',
       'weekHourHtml', 'weekRowAt', 'weekHourAt', 'weekRowOf', 'weekHourIn', 'weekFirstHour'].map(extractFunction).join('\n')}
    return { forecastWeekModel, weekScale, smoothPath, renderForecastWeek, renderWeekDetail, weekRowAt, weekHourAt, weekRowOf,
             weekHourIn, weekFirstHour, weekHourHtml, use: model => { weekModel = model; } };
  })()`, { Date, escapeHtml });
}

/** A Denver week: Tonight, then Sunday (day and night), then Monday's day; 42 hours. */
function sampleWeek() {
  const period = (name, isDaytime, start, end, temperature, extra = {}) => ({ name, isDaytime, temperature,
    temperatureUnit: 'F', startTime: start, endTime: end, shortForecast: 'Sunny', detailedForecast: name + ' <words>.', ...extra });
  const days = [
    period('Tonight', false, '2026-10-03T18:00:00-06:00', '2026-10-04T06:00:00-06:00', 71, { shortForecast: 'Mostly Cloudy' }),
    period('Sunday', true, '2026-10-04T06:00:00-06:00', '2026-10-04T18:00:00-06:00', 82, { probabilityOfPrecipitation: { value: 30 } }),
    period('Sunday Night', false, '2026-10-04T18:00:00-06:00', '2026-10-05T06:00:00-06:00', 70),
    period('Monday', true, '2026-10-05T06:00:00-06:00', '2026-10-05T18:00:00-06:00', 85)
  ];
  const t0 = Date.parse('2026-10-03T18:00:00-06:00');
  const iso = ms => new Date(ms - 6 * 3600e3).toISOString().slice(0, 19) + '-06:00';
  const hours = Array.from({ length: 42 }, (_, i) => {
    const start = t0 + i * 3600e3, local = (18 + i) % 24;
    return { startTime: iso(start), endTime: iso(start + 3600e3), isDaytime: local >= 7 && local < 19,
             temperature: Math.round(76 - 7 * Math.cos((local - 5) / 24 * 2 * Math.PI)), temperatureUnit: 'F',
             shortForecast: 'Clear', probabilityOfPrecipitation: { value: i > 20 && i < 26 ? 40 : 2 },
             windDirection: 'N', windSpeed: '10 mph',
             relativeHumidity: { unitCode: 'wmoUnit:percent', value: Math.round(70 + 20 * Math.cos((local - 6) / 24 * 2 * Math.PI)) } };
  });
  const utc = ms => new Date(ms).toISOString().slice(0, 13);
  const extras = {
    aqiNow: 30,
    aqi: new Map(hours.slice(0, 30).map((h, i) => [utc(Date.parse(h.startTime)), { value: i === 20 ? 120 : 40, pollutant: 'ozone' }])),
    pressure: new Map(hours.map((h, i) => [utc(Date.parse(h.startTime)), 1018 - i * 0.2]))
  };
  return { days, hours, extras, point: { lat: 39.74, lon: -104.99 } };
}

test('wide screens: the week laid out on one time line, nights from the sun', () => {
  const k = forecastWeekKit();
  const { days, hours, extras, point } = sampleWeek();
  const model = k.forecastWeekModel(days, hours, extras, point);
  // Three columns (Tonight; Sunday with its night; Monday), each as wide as its hours
  // but never under 20: 12 h → 20, 24 h → 24, 12 h → 20 of 64.
  assert.equal(model.rows.length, 3);
  assert.deepEqual(Array.from(model.rows, r => r.width), [0.3125, 0.375, 0.3125]);
  // Time runs evenly within a column and continues across its edges.
  const [tonight, sunday, monday] = model.rows;
  assert.equal(model.xAt(sunday.start), 0.3125);
  assert.equal(model.xAt(monday.start), 0.6875);
  assert.ok(Math.abs(model.xAt(sunday.start + 12 * 3600e3) - 0.5) < 1e-9);
  assert.equal(model.xAt(tonight.start - 1), 0);
  assert.equal(model.xAt(monday.end + 1), 1);
  // Every hour placed, in order; each strip on its own scale.
  assert.equal(model.points.length, 42);
  assert.ok(model.points.every((h, i) => i === 0 || h.x > model.points[i - 1].x));
  const temps = model.points.map(h => h.deg.f);
  // (The heat index shares the °F scale: the hottest it feels is its top.)
  const feels = model.points.map(h => h.feels).filter(v => v != null);
  assert.ok(feels.length > 0 && Math.max(...feels) > Math.max(...temps));
  // The °F scale on round steps covers it all, its ends at the plot's top and bottom.
  const { tScale } = model;
  assert.ok(tScale.from <= Math.min(...temps) && tScale.to >= Math.max(...feels), `${tScale.from}…${tScale.to}`);
  assert.equal(model.tempY(tScale.to), 54);
  assert.equal(model.tempY(tScale.from), 166);
  const steps = tScale.ticks.slice(1).map((t, i) => t - tScale.ticks[i]);
  assert.ok(steps.every(st => st === steps[0]) && [1, 2, 5, 10, 20].includes(steps[0]), String(tScale.ticks));
  assert.ok(tScale.ticks.length - 1 <= 6, 'at most 6 steps');
  // Scales: the finest round step that fits; a flat line gets two steps around it.
  assert.deepEqual(Array.from(k.weekScale(58, 105, [1, 2, 5, 10, 20], 6).ticks), [50, 60, 70, 80, 90, 100, 110]);
  assert.deepEqual(Array.from(k.weekScale(29.85, 30.42, [0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1], 3).ticks), [29.75, 30, 30.25, 30.5]);
  assert.deepEqual(Array.from(k.weekScale(72, 72, [1, 2, 5, 10, 20], 6).ticks), [71, 72, 73]);
  // The nights: dusk after sunset (6:39 PM), dark from last light, dawn before
  // sunrise; the first night's dusk starts after the forecast does (at 6 PM).
  const kinds = Array.from(model.nights, b => b.kind);
  assert.deepEqual(kinds.slice(0, 3), ['dusk', 'night', 'dawn']);
  assert.ok(model.nights[0].from > 0 && model.nights[0].from < 0.1);
  assert.ok(model.nights.every(b => b.to > b.from && b.from >= 0 && b.to <= 1));
  // No periods: no week.
  assert.equal(k.forecastWeekModel([], hours, extras, point), null);
});

test('wide screens: the curve never invents a high or low', () => {
  const k = forecastWeekKit();
  // A plateau and a peak: a plain cubic spline would bulge past 10 and dip under 0.
  const d = k.smoothPath([[0, 0], [1, 10], [2, 10], [3, 0], [4, 0], [5, 6]]);
  const ys = [...d.matchAll(/[ ,]?(-?[\d.]+),(-?[\d.]+)/g)].map(m => +m[2]);
  assert.ok(ys.length > 10);
  assert.ok(Math.max(...ys) <= 10 && Math.min(...ys) >= 0, d);
  assert.equal(k.smoothPath([]), '');
  assert.equal(k.smoothPath([[5, 7]]), 'M5,7');
});

test('wide screens: day columns, chart strips and the picked day', () => {
  const k = forecastWeekKit();
  const { days, hours, extras, point } = sampleWeek();
  const model = k.forecastWeekModel(days, hours, extras, point);
  const week = k.renderForecastWeek(model, Date.parse('2026-10-03T20:00:00-06:00'));
  // The days are a tab list that drives the detail panel; the first is picked.
  assert.equal((week.match(/role="tab"/g) || []).length, 3);
  assert.match(week, /<div class="fc-wk-days" role="tablist" aria-label="Days" style="grid-template-columns:minmax\(0,0\.3125fr\) minmax\(0,0\.3750fr\) minmax\(0,0\.3125fr\)">/);
  assert.match(week, /id="fc-wk-tab-0" data-row="0" aria-selected="true" aria-controls="fc-wk-detail" tabindex="0"/);
  assert.match(week, /id="fc-wk-tab-1" data-row="1" aria-selected="false" aria-controls="fc-wk-detail" tabindex="-1"/);
  // A column: its name (and a short one), date, high/low, sky, sunset first, rain, air.
  // ("Tonight" has a shorter form still, "Night", for a column too narrow for it at
  // each of the name's sizes: 73, 79 and 87 px.)
  assert.match(week, /<span class="fc-wk-long">Tonight<\/span><span class="fc-wk-short" aria-hidden="true"><span class="fc-wk-mid">Tonight<\/span><span class="fc-wk-tiny">Night<\/span><\/span>/);
  assert.match(html, /\.fc-wk-tiny \{ display: none; \}\s*@container \(max-width: 73px\) \{\s*\.fc-wk-tiny \{ display: inline; \}\s*\.fc-wk-mid \{ display: none; \}/);
  assert.match(html, /@media \(min-width: 960px\) \{\s*@container \(max-width: 79px\) \{\s*\.fc-wk-tiny \{ display: inline; \}/);
  assert.match(html, /@media \(min-width: 1280px\) \{\s*@container \(max-width: 87px\) \{\s*\.fc-wk-tiny \{ display: inline; \}/);
  assert.match(week, /<span class="fc-wk-long">Sunday<\/span><span class="fc-wk-short" aria-hidden="true">Sun<\/span>/);
  // A night with a longer name has a short one too (its date is under it).
  const overnight = k.renderForecastWeek(k.forecastWeekModel(
    [{ ...days[0], name: 'Overnight' }, ...days.slice(1)], hours, extras, point), Date.parse('2026-10-03T20:00:00-06:00'));
  assert.match(overnight, /<span class="fc-wk-long">Overnight<\/span><span class="fc-wk-short" aria-hidden="true">Night<\/span>/);
  // Short names go by each column's width (window size and day count both matter).
  assert.match(html, /\.fc-wk-day \{ container-type: inline-size; \}\s*@container \(max-width: 139px\) \{\s*\.fc-wk-short \{ display: inline; \}/);
  assert.match(week, /<span class="fc-wk-date">Oct 4<\/span>/);
  assert.match(week, /fc-hi">[^]*?High <\/span>82°<\/span><span class="fc-lo">[^]*?Low <\/span>70°/);
  // Its sunset (bright) and sunrise (quiet) side by side, as in the phone list — for a
  // night on its own ("Tonight"), the next morning's sunrise.
  // (Its AM/PM in a span of its own: a narrow column drops it from sight.)
  assert.match(week, /<span class="fc-wk-meta"><span class="fc-wk-sunset"><span aria-hidden="true">🌇 <\/span><span class="sr-only">Sunset <\/span>6:3\d<span class="fc-wk-ampm"> PM<\/span><\/span><span class="fc-wk-sunrise"><span aria-hidden="true">🌅 <\/span><span class="sr-only">Sunrise <\/span>(?:6:5\d|7:0\d)<span class="fc-wk-ampm"> AM<\/span><\/span><span class="fc-wk-pop">[^]*?30%/);
  assert.equal((week.match(/class="fc-wk-sunrise"/g) || []).length, model.rows.length, 'every column has its sunrise');
  assert.match(html, /\.fc-wk-sunrise \{ font-size: 0\.7rem; color: var\(--text-muted\); \}/);
  assert.match(week, /<span class="fc-wk-aqi"><span class="fc-aqi fc-aqi-3"><span class="fc-aqi-word">AQI <\/span>120 Unhealthy for sensitive groups<\/span>/);
  // With the hours' humidity: each column's range, and each hour's in the tooltip.
  const utcKey = iso => new Date(Date.parse(iso)).toISOString().slice(0, 13);
  const humidity = new Map(hours.map(h => [utcKey(h.startTime), h.relativeHumidity.value]));
  const humidModel = k.forecastWeekModel(days, hours, { ...extras, humidity }, point);
  const humidWeek = k.renderForecastWeek(humidModel, Date.parse('2026-10-03T20:00:00-06:00'));
  assert.match(humidWeek, /<span class="fc-wk-hum">Humidity <span>\d+–\d+%<\/span><\/span><span class="fc-wk-aqi">/);
  assert.equal((humidWeek.match(/class="fc-wk-hum"/g) || []).length, 3);
  assert.match(humidModel.rows[1].more.facts, /<p><b>Humidity:<\/b> \d+% to \d+% — most humid around \d+\s(AM|PM)/);
  assert.match(k.weekHourHtml(humidModel.points[12]), /<span>Wind N 10 mph<\/span><span>Humidity 90%<\/span>/);
  // The heat index: in the tooltip under the temperature, how hot each day feels at
  // worst in its column, and a dashed line on the temperature strip (named in its label).
  const hotHour = humidModel.points.find(h => h.feels != null);
  assert.match(k.weekHourHtml(hotHour), /<span class="fc-wk-tip-temp">[^]*?<\/span><span>Feels like \d+°F<\/span>/);
  const heat = new Map(humidModel.points.filter(h => h.feels != null)
    .map(h => [utcKey(h.period.startTime), { feels: h.feels, f: h.deg.f }]));
  const heatWeek = k.renderForecastWeek(k.forecastWeekModel(days, hours, { ...extras, humidity, heat }, point), Date.parse('2026-10-03T20:00:00-06:00'));
  assert.match(heatWeek, /<span class="fc-wk-feels">Feels <span class="fc-wk-upto">up to <\/span>\d+°<\/span><span class="fc-wk-hum">/);
  // In a 720–960 px window every column keeps what reads at a glance (icon, high and
  // low, rain, sunset and sunrise, "Feels 102°"); the sky's words, humidity and AQI go
  // out of sight — still read out — so no column is a cramped stack. Wider, all show.
  assert.match(html, /@media \(max-width: 959px\) \{\s*\.fc-wk-day \{ padding-left: 8px; padding-right: 5px; \}\s*\.fc-wk-name \{ font-size: 0\.74rem; \}\s*\.fc-wk-sky, \.fc-wk-hum, \.fc-wk-aqi, \.fc-wk-upto \{\s*position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset\(50%\);/);
  assert.doesNotMatch(html.match(/@media \(max-width: 959px\) \{\s*\.fc-wk-day \{[^]*?\n  \}/)[0], /fc-wk-sun/,
    'the sunset and sunrise show at every width');
  // A column too narrow for "🌇 6:59 PM" shows "🌇 6:59" (the AM/PM still read out).
  assert.match(html, /@container \(max-width: 75px\) \{\s*\.fc-wk-ampm \{ position: absolute; width: 1px;/);
  // A four-digit time (the far north's "10:59 PM") is wider: its AM/PM gives way sooner.
  assert.match(html, /@container \(max-width: 83px\) \{\s*\.fc-wk-ampm-wide \{ position: absolute; width: 1px;/);
  assert.doesNotMatch(html, /@container \(max-width: 81px\)/, 'no rule for 1280 px up: columns there stay over 100 px');
  assert.match(html, /\.fc-wk-sunday, \.fc-wk-meta > \.fc-wk-nosun \{ white-space: normal; \}/);
  // (…in smaller, plain type, so "midnight)" fits even a 720 px window's part-day column.)
  assert.match(html, /\.fc-wk-sunday \{ font-size: 0\.64rem; font-weight: 400; \}/);
  // The midnight sun or polar night: the column says there's none, rather than going without.
  const dayHtml = vm.runInNewContext(`(() => {
    const escapeHtml = String, aqiHtml = String;
    ${['forecastLocalTime', 'isoOffsetMinutes', 'forecastEmoji', 'forecastDegrees', 'usHoliday', 'forecastHoliday'].map(extractFunction).join('\n')}
    const cToF = c => String(Math.round(c * 9 / 5 + 32));
    ${extractFunction('forecastWeekDayHtml')}
    return forecastWeekDayHtml;
  })()`);
  const polarRow = more => ({ day: { name: 'Sunday', startTime: '2026-06-21T06:00:00-08:00', shortForecast: 'Sunny',
    temperature: 50, temperatureUnit: 'F' }, night: null, parts: [], more: { ...more } });
  assert.match(dayHtml(polarRow({ noSunset: true }), 0, true),
    /<span class="fc-wk-sunset fc-wk-nosun"><span aria-hidden="true">🌇 <\/span>No sunset<\/span>/);
  // The polar night's last evening (Utqiaġvik, Jan 22): no sunset, then a sunrise —
  // no midnight-sun icon on a dark evening.
  const lastPolarNight = dayHtml({ day: null, night: { name: 'Tonight', startTime: '2027-01-22T18:00:00-09:00',
    shortForecast: 'Clear', temperature: -20, temperatureUnit: 'F' }, parts: [],
    more: { noSunset: true, sunriseAt: '1:14 PM' } }, 0, true);   // (its flags, as the "forecast rows" test checks)
  assert.match(lastPolarNight, /<span aria-hidden="true">🌇 <\/span>No sunset<\/span><span class="fc-wk-sunrise"><span aria-hidden="true">🌅 <\/span><span class="sr-only">Sunrise <\/span>1:1\d<span class="fc-wk-ampm"> PM<\/span>/);
  assert.doesNotMatch(lastPolarNight, /☀️/);
  assert.match(dayHtml(polarRow({ noSunrise: true }), 0, true),
    /<span class="fc-wk-sunrise fc-wk-nosun"><span aria-hidden="true">🌑 <\/span>No sunrise<\/span>/);
  assert.doesNotMatch(dayHtml(polarRow({}), 0, true), /fc-wk-sun/, 'nothing known: nothing said');
  // A holiday's column keeps its weekday and date, with the holiday's tag at its foot.
  const holidayColumn = dayHtml({ day: { name: 'Veterans Day', startTime: '2026-11-11T06:00:00-06:00', shortForecast: 'Sunny',
    temperature: 73, temperatureUnit: 'F' }, night: null, parts: [], more: {} }, 0, true);
  assert.match(holidayColumn, /<span class="fc-wk-long">Wednesday<\/span>/);
  assert.match(holidayColumn, /<span class="fc-wk-date">Nov 11<\/span>/);
  assert.match(holidayColumn, /<span class="fc-holiday fc-wk-holiday">Veterans Day<\/span><\/button>$/);
  assert.doesNotMatch(dayHtml(polarRow({}), 0, true), /fc-holiday/, 'an ordinary day has none');
  // A long word in a narrow column shrinks; in the narrowest it takes the column's side
  // padding too, to stay whole. Longer still, it breaks rather than being cut off.
  assert.match(html, /\.fc-wk-holiday \{ margin-top: auto; max-width: 100%; overflow-wrap: anywhere; \}\s*@container \(max-width: 95px\) \{\s*\.fc-wk-holiday \{ padding: 0 3px; font-size: 0\.56rem; \}\s*\}\s*@container \(max-width: 73px\) \{\s*\.fc-wk-holiday \{ margin-left: -6px; margin-right: -4px; padding: 0 1px; max-width: calc\(100% \+ 10px\); \}/);
  assert.match(extractFunction('renderWeekDetail'), /<h3 class="fc-wk-title">[^\n]*\n\s*\(holiday \? ' <span class="fc-holiday">'/, "and the picked day's title says it");
  // The far north's times: "(after midnight)" wraps under its time rather than past the
  // edge, and a four-digit time ("10:14 AM") makes both of the column's AM/PMs give way sooner.
  const fairbanksDay = dayHtml(polarRow({ sunsetAt: '12:47 AM (after midnight)', sunriseAt: '2:58 AM' }), 0, true);
  assert.match(fairbanksDay, /12:47<span class="fc-wk-ampm fc-wk-ampm-wide"> AM<\/span><span class="fc-wk-sunday"> \(after midnight\)<\/span><\/span>/);
  assert.match(fairbanksDay, /2:58<span class="fc-wk-ampm fc-wk-ampm-wide"> AM<\/span>/, 'its sunrise reads alike');
  const lateSunrise = dayHtml(polarRow({ sunsetAt: '6:15 PM', sunriseAt: '10:09 AM' }), 0, true);
  assert.match(lateSunrise, /6:15<span class="fc-wk-ampm fc-wk-ampm-wide"> PM<\/span>[^]*10:09<span class="fc-wk-ampm fc-wk-ampm-wide"> AM<\/span>/);
  assert.match(dayHtml(polarRow({ sunsetAt: '6:59 PM', sunriseAt: '7:38 AM' }), 0, true),
    /6:59<span class="fc-wk-ampm"> PM<\/span>[^]*7:38<span class="fc-wk-ampm"> AM<\/span>/, 'three digits: the usual room');
  // The chart's label names what its arrow-key read-out says (how hot it feels, humidity).
  assert.match(heatWeek, /aria-label="Hour by hour: temperature, how hot it feels, chance of precipitation, humidity, air quality and pressure\./);
  assert.match(heatWeek, /<path class="fc-wk-feels-line" d="M[^"]+"\/><path class="fc-wk-line"/);
  // Each strip's name (with the dashed line's key) is on the chart at its top right:
  // away from the scale numbers and the next days, over the far end, and never
  // crossed by the "now" line near the left.
  assert.match(heatWeek, /<div class="fc-wk-strip fc-wk-temp" style="height:196px"><span class="fc-wk-label">Temperature \(°F\)<span class="fc-wk-key"><i><\/i>feels like<\/span><\/span>/);
  assert.match(heatWeek, /<span class="fc-wk-label">Chance of precipitation \(%\)<\/span>/);
  assert.match(heatWeek, /<span class="fc-wk-label">Pressure \(inHg\)<\/span>/);
  assert.match(html, /\.fc-wk-label \{\s*position: absolute; top: 4px; right: 8px; z-index: 1;[^}]*max-width: calc\(100% - 16px\); overflow: hidden;/);
  // The chart on top, the day columns under it, then the picked day.
  assert.ok(heatWeek.indexOf('class="fc-wk-chart"') < heatWeek.indexOf('class="fc-wk-days"'), 'chart before the days');
  assert.ok(heatWeek.indexOf('class="fc-wk-days"') < heatWeek.indexOf('class="fc-wk-detail"'), 'days before the details');
  // The scale numbers: a slim column beside the chart, each level with a gridline
  // across the plot; its blocks match the strips' heights, and the days sit under the
  // chart only. The names are readable (not the column's small print).
  assert.match(heatWeek, /<div class="fc-wk-graph"><div class="fc-wk-axes" aria-hidden="true"><div class="fc-wk-axis" style="height:196px">(<span class="fc-wk-tick" style="top:[\d.]+px">\d+°<\/span>)+<\/div>[^]*?<\/div><div class="fc-wk-chart" tabindex="0"/);
  assert.match(html, /\.fc-wk-label \{[^}]*font-size: 0\.74rem;/);
  assert.match(html, /\.fc-wk-tick \{[^}]*font-size: 0\.7rem;/);
  const axisHeights = [...heatWeek.matchAll(/<div class="fc-wk-axis" style="height:(\d+)px">/g)].map(m => +m[1]);
  const stripHeights = [...heatWeek.matchAll(/<div class="fc-wk-strip fc-wk-\w+" style="height:(\d+)px">/g)].map(m => +m[1]);
  assert.deepEqual(axisHeights, stripHeights);
  assert.ok((heatWeek.match(/<line class="fc-wk-grid"/g) || []).length >= 10, 'gridlines');
  assert.match(html, /\.fc-wk-axes \{ flex: 0 0 42px;/);
  assert.match(html, /\.fc-wk-axed \.fc-wk-days \{ margin-left: 41px; border-left: 1px solid var\(--border\); \}/);
  // Every name stays above the data's own labels: a high's label (~30 px over its dot),
  // a rain peak's (~16 px over its bar), a pressure label (~10 px either side of its dot).
  const room = vm.runInNewContext(`(() => { ${['WEEK_TEMP', 'WEEK_RAIN', 'WEEK_AIR', 'WEEK_PRESSURE']
    .map(name => html.match(new RegExp(`const ${name} *= \\{[^}]*\\};`))[0]).join('\n')}
    return [WEEK_TEMP.top - 30, WEEK_RAIN.top - 16, WEEK_AIR.top, WEEK_PRESSURE.top - 10]; })()`);
  for (const top of room) assert.ok(top >= 23, `data labels start at ${top} px, under the name (4–23 px)`);
  assert.doesNotMatch(week, /fc-wk-hum/, 'no humidity, no line');
  // The chart: a keyboard-reachable group; strips drawn for the eye only.
  assert.match(week, /<div class="fc-wk-chart" tabindex="0" role="group" aria-label="Hour by hour: [^"]+">/);
  assert.match(week, /<div aria-hidden="true"><div class="fc-wk-strip fc-wk-temp"/);
  assert.match(week, /<p class="sr-only" id="fc-wk-readout" aria-live="polite"><\/p>/);
  // Each night shaded; the picked day's band; "Now".
  assert.match(week, /<span class="fc-wk-night" style="left:[\d.]+%;width:[\d.]+%">/);
  assert.match(week, /<span class="fc-wk-sel" style="left:0\.000%;width:31\.250%">/);
  assert.match(week, /<span class="fc-wk-now" style="left:[\d.]+%"><span>Now<\/span><\/span>/);
  // Labels: Sunday's high, the two nights' lows, Monday's (half-covered) morning high.
  assert.equal((week.match(/fc-wk-pt-hi/g) || []).length, 2);
  assert.equal((week.match(/fc-wk-pt-lo/g) || []).length, 2);
  // Rain: a bar per hour on a labelled scale (0–50% here: the week stays under it),
  // each day's highest chance written over its bar; the air key lists only the
  // categories present, in the axis column; pressure extremes.
  assert.match(week, /<div class="fc-wk-axis" style="height:104px"><span class="fc-wk-tick" style="top:96px">0%<\/span><span class="fc-wk-tick" style="top:69px">25%<\/span><span class="fc-wk-tick" style="top:42px">50%<\/span><\/div>/);
  // "None expected" only when every hour and day says 0 — not when a chance is unknown,
  // or a day past the last hour has one.
  const dry = v => ({ probabilityOfPrecipitation: { value: v } });
  const noneSaid = (hourly, daily) => /No precipitation expected/.test(k.renderForecastWeek(k.forecastWeekModel(
    days.map(d => ({ ...d, ...dry(daily) })), hours.map(h => ({ ...h, ...dry(hourly) })), extras, point)));
  assert.deepEqual([noneSaid(0, 0), noneSaid(null, 0), noneSaid(0, 30), noneSaid(5, 0)], [true, false, false, false]);
  assert.match(week, /<g class="fc-wk-rain-bars"><rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="[\d.]+"\/>/);
  assert.match(week, /<span class="fc-wk-pk[^"]*" style="left:[\d.]+%;top:[\d.]+px">40%<\/span>/);
  // Two days' peaks an hour apart (Tonight's last, Sunday's first): only the higher
  // is written, so the labels never overlap.
  const close = sampleWeek();
  close.hours.forEach((h, i) => { h.probabilityOfPrecipitation = { value: i === 11 ? 30 : i === 12 ? 20 : 2 }; });
  const closeWeek = k.renderForecastWeek(k.forecastWeekModel(close.days, close.hours, close.extras, close.point));
  assert.deepEqual([...closeWeek.matchAll(/class="fc-wk-pk[^"]*"[^>]*>(\d+)%</g)].map(m => m[1]), ['30']);
  assert.match(week, />Air quality <span class="fc-aqi fc-aqi-1">Good<\/span><span class="fc-aqi fc-aqi-3">Unhealthy for sensitive groups<\/span><\/span>/);
  assert.match(week, /<div class="fc-wk-axis" style="height:100px">(<span class="fc-wk-tick" style="top:[\d.]+px">\d+\.\d\d<\/span>)+<\/div>/);
  assert.equal((week.match(/fc-wk-pt-ph|fc-wk-pt-pl/g) || []).length, 2);
  // Past the hourly forecast's reach, the columns say so.
  assert.match(week, /The hourly forecast doesn&#39;t reach this far yet|The hourly forecast doesn't reach this far yet/);
  // The picked day in full, escaped, with its facts.
  assert.match(week, /<div class="fc-wk-detail" id="fc-wk-detail" role="tabpanel" aria-labelledby="fc-wk-tab-0">/);
  // Every day's details are there, stacked in one grid cell with only the picked one
  // shown: the panel is as tall as the day with the most to say, so picking another
  // day never changes its height (the whole dialog jumped with it).
  assert.equal((week.match(/<div class="fc-wk-pane( fc-wk-pane-on)?">/g) || []).length, model.rows.length);
  assert.equal((week.match(/fc-wk-pane-on/g) || []).length, 1);
  assert.match(week, /<div class="fc-wk-pane fc-wk-pane-on"><div class="fc-wk-words"><h3 class="fc-wk-title">Saturday, Oct 3<\/h3>/);
  assert.match(html, /\.fc-wk-pane \{\s*grid-area: 1 \/ 1; visibility: hidden;[^}]*\}\s*\.fc-wk-pane-on \{ visibility: visible; \}/);
  assert.match(extractFunction('selectWeekDay'), /detail\.querySelectorAll\('\.fc-wk-pane'\)\.forEach\(\(pane, i\) => pane\.classList\.toggle\('fc-wk-pane-on', i === index\)\);/);
  assert.doesNotMatch(extractFunction('selectWeekDay'), /innerHTML/);
  assert.match(k.renderWeekDetail(model, 1), /<h3 class="fc-wk-title">Sunday, Oct 4<\/h3><p><b>Sunday:<\/b> Sunday &#60;words&#62;\.<\/p><p><b>Sunday Night:<\/b>/);
  assert.match(k.renderWeekDetail(model, 1), /<div class="fc-wk-facts"><p><b>Daylight:<\/b>/);
  assert.equal(k.renderWeekDetail(model, 9), '');
  assert.equal(k.renderForecastWeek(null), '');

  // The pointer or keys find the nearest hour and its day.
  k.use(model);
  // Sunday's column runs 6 AM to 6 AM: 6½ hours in is 12:30 PM, the middle of the noon hour.
  const h = k.weekHourAt(0.3125 + 0.375 * 6.5 / 24);
  assert.equal(model.points[h].period.startTime, '2026-10-04T12:00:00-06:00');
  assert.equal(k.weekRowOf(model.points[h]), 1);
  assert.equal(k.weekHourAt(0), 0);
  assert.equal(k.weekHourAt(1), 41);
  assert.equal(k.weekHourIn(0.3125 + 0.375 * 6.5 / 24), h, 'an hour in the day column there is shown');

  // Past the end of the hourly forecast (here: none for Monday), a spot in Monday's
  // column picks Monday and shows no hour (the nearest one is back on Sunday); the
  // keys start from the last hour, not the week's first.
  const short = k.forecastWeekModel(days, hours.slice(0, 30), extras, point);
  k.use(short);
  assert.equal(k.weekRowAt(0.9), 2);
  assert.equal(k.weekRowOf(short.points[k.weekHourAt(0.9)]), 1);
  assert.equal(k.weekHourIn(0.9), -1);
  short.selected = 2;
  assert.equal(k.weekFirstHour(), short.points.length - 1);
  short.selected = 1;
  assert.equal(short.points[k.weekFirstHour()].period.startTime, '2026-10-04T06:00:00-06:00');
  // A single hour is no hourly forecast (the strips say so): no cursor either.
  k.use(k.forecastWeekModel(days, hours.slice(13, 14), extras, point));
  assert.equal(k.weekHourAt(0.5), -1);
  assert.equal(k.weekHourIn(0.5), -1);
});

test('wide screens: the week shows from 720 × 600 up; phones keep the list', () => {
  // (From 720 px: a narrow desktop window gets the week too; the dialog grows from 960.)
  assert.match(html, /\.fc-week \{ display: none; \}\s*@media \(min-width: 720px\) and \(min-height: 600px\) \{\s*#fc-days > \.fc-day \{ display: none; \}[^\n]*\n\s*\.fc-week \{ display: block; \}\s*\}\s*@media \(min-width: 960px\) and \(min-height: 600px\) \{\s*#forecast-dialog \{/);
  // (After the phone rules, so a large touch screen gets it too.)
  assert.ok(html.indexOf('.fc-week { display: none; }') > html.indexOf('@media (pointer: coarse), (max-width: 640px)'));
  // Both are drawn; CSS shows the one that fits.
  assert.match(extractFunction('openForecast'), /weekModel = forecastWeekModel\(days, forecast\.hours, extras, point\);[\s\S]*?: renderForecastDays\(days, extras, point\) \+ renderForecastWeek\(weekModel\);/);
  // Days are a tab list (arrow keys); the chart steps through hours and Enter picks the day.
  assert.match(html, /\{ ArrowRight: Math\.min\(at \+ 1, last\), ArrowLeft: Math\.max\(at - 1, 0\), Home: 0, End: last \}\[e\.key\]/);
  assert.match(html, /\{ ArrowRight: 1, ArrowLeft: -1, PageDown: 24, PageUp: -24 \}\[e\.key\]/);
  // The hourly table (and its header row) from 820 px wide: tight columns there,
  // roomier on wide screens.
  assert.match(html, /\.fc-hour\.fc-hour-head \{ display: none; \}/);
  const table = html.match(/@media \(min-width: 820px\) \{[\s\S]*?\r?\n  \}\r?\n/)[0];
  assert.match(table, /\.fc-hour-short, \.fc-hour-air \{ display: contents; \}/);
  assert.match(table, /\.fc-hour\.fc-hour-head \{\s*display: grid;/);
  const gap = +table.match(/gap: (\d+)px; padding: 8px \d+px;/)[1];
  const need = (list, pad) => {
    const widths = [...list.matchAll(/(\d+)px|minmax\(0, 1fr\)/g)].map(m => +(m[1] ?? 0));   // (the sky: what's left)
    assert.equal(widths.length, 9, 'time, icon, temperature, rain, sky, wind, humidity, air quality, pressure');
    return widths.reduce((sum, w) => sum + w, 0) + 8 * gap + 2 * pad;
  };
  // At 820 px the dialog is 772 px: less its 1 px borders and a 17 px scrollbar (where
  // shown), the sky's column keeps 140 px or more.
  const mid = table.match(/grid-template-columns: (46px 24px [^;]+);\s*gap: \d+px; padding: 8px (\d+)px;/);
  assert.ok(772 - 2 - 17 - need(mid[1], +mid[2]) >= 140, `sky gets ${772 - 2 - 17 - need(mid[1], +mid[2])}px`);
  // …and the wide columns fit the 896 px dialog of a 960 px window (minimums + gaps + padding).
  const cols = html.match(/grid-template-columns: (56px 26px [^;]+);\s*padding: 8px (\d+)px;/);
  const least = need(cols[1], +cols[2]);
  assert.ok(least <= 896 - 2 - 17, `hourly table needs ${least}px`);
  // The column says "Air quality": its cells show "42 Good" (screen readers hear "AQI").
  assert.match(table, /\.fc-hour-aqi \.fc-aqi-word \{ position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset\(50%\);/);
  // Between a phone and the wide layout, the dialog uses most of the window (a small
  // box in a big window left the hours a few lines); from 720 px the head takes one line.
  assert.match(html, /#forecast-dialog \{[^}]*width: min\(880px, calc\(100vw - 48px\)\);[^}]*max-height: min\(calc\(100dvh - 48px\), 1200px\);/);
  const between = html.match(/@media \(min-width: 720px\) \{[\s\S]*?\r?\n  \}\r?\n/)[0];
  assert.match(between, /\.fc-place, \.fc-now \{ display: inline-block;/);
  assert.match(html, /max-height: min\(94dvh, 1400px\);/);
  // The dialog never scrolls itself — only its body does: it clips (a hidden box can
  // still be scrolled by the page), the body anchors the visually hidden words in it
  // (placed against the dialog, the rows far down stretched it to scroll, sliding
  // the head and close button away), and the sheet fits inside the dialog's borders.
  assert.match(html, /#forecast-dialog \{[^}]*overflow: hidden; overflow: clip;/);
  assert.match(html, /\.fc-body \{ position: relative; overflow-y: auto; flex: 1; min-height: 0;/);
  assert.match(html, /#forecast-dialog\[open\] \{ display: flex; flex-direction: column; \}\s*\.fc-sheet \{ display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; \}/);
  assert.doesNotMatch(html, /\.fc-sheet \{[^}]*max-height: inherit/);
  // Centred on the screen, up and down too (not pinned to the top).
  assert.match(html, /#forecast-dialog \{\s*margin: auto;/);
  assert.match(html, /max-height: min\(94dvh, 1400px\);[^\n]*\n\s*margin: auto; border-radius: 10px;/);
  assert.doesNotMatch(html, /margin: 24px auto auto|3dvh auto auto/);
  // A tap (no pointermove first) picks the day where it landed, and shows its hour there.
  assert.match(html, /const fraction = \(e\.clientX - box\.left\) \/ box\.width;\s*selectWeekDay\(weekRowAt\(fraction\)\);\s*showWeekHour\(weekHourIn\(fraction\)\);/);
  assert.match(html, /showWeekHour\(weekHourIn\(\(e\.clientX - box\.left\) \/ box\.width\)\);/);
  // Try again keeps keyboard focus in the dialog (on the open tab) as its button goes.
  assert.match(html, /e\.target\.closest\('\.fc-retry'\)\) \{[\s\S]{0,160}\? fcTabDays : fcTabHours\)\.focus\(\);\s*openForecast\(\);/);
  // Focus from a click doesn't pin the cursor once the pointer leaves; keyboard focus does.
  assert.match(html, /!chart\.contains\(e\.relatedTarget\) && !chart\.matches\(':focus-visible'\)\) showWeekHour\(-1\);/);
  assert.match(html, /!e\.target\.matches\(':focus-visible'\) \|\|/);
  // Chart numbers: large, bold, on a dark backing; leaning inwards at the edges.
  assert.match(html, /\.fc-wk-pt b \{[^}]*background: rgba\(17,24,39,0\.92\);[^}]*font-weight: 700; font-size: 0\.86rem;/);
  assert.match(html, /const weekEdge = x => \(x < 0\.05 \? ' fc-wk-pt-start' : x > 0\.92 \? ' fc-wk-pt-end' : ''\);/);
  // High Contrast keeps the picked day and the chart's focus visible.
  assert.match(html, /@media \(forced-colors: active\) \{[^@]*?\.fc-wk-day\[aria-selected="true"\] \{ outline: 3px solid Highlight;[^}]*\}\s*\.fc-wk-chart:focus-visible::after \{ outline: 2px solid Highlight;/);
  // The focus ring is drawn on a layer over the strips' solid name bands, which
  // would hide a ring (or outline) on the chart itself along their rows.
  assert.match(html, /\.fc-wk-chart::after \{ content: ''; position: absolute; inset: 0; z-index: 3; pointer-events: none; \}\s*\.fc-wk-chart:focus-visible::after \{ box-shadow: inset 0 0 0 2px var\(--text\); \}/);
  // …and the forecast's open tab too (its accent underline is replaced there).
  assert.match(html, /@media \(forced-colors: active\) \{[^@]*?\.fc-tabs \[role="tab"\] \{ border-bottom-color: Canvas; \}\s*\.fc-tabs \[role="tab"\]\[aria-selected="true"\] \{ border-bottom-color: Highlight; \}/);
});

test('hourly: the next hours at a glance — temperature curve, rain, wind, air, pressure, nights', () => {
  const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const k = vm.runInNewContext(`(() => {
    ${['forecastLocalTime', 'forecastHourLabel', 'forecastDegrees', 'forecastEmoji', 'forecastTemp'].map(extractFunction).join('\n')}
    ${forecastExtrasSource}
    ${hourStripSource}
    return { renderHourStrip, sunBands };
  })()`, { Date, escapeHtml });
  const { hours, extras, point } = sampleWeek();   // from 6 PM Saturday, Denver
  hours[1].windDirection = 'NNE'; hours[1].windSpeed = '5 to 10 mph';
  hours[2].windDirection = 'Variable';
  const now = Date.parse('2026-10-03T18:20:00-06:00');
  const nights = k.sunBands(Date.parse(hours[0].startTime), Date.parse(hours[29].endTime), point, hours[0].startTime);
  const strip = k.renderHourStrip(hours.slice(0, 30), now, extras, nights);
  // One column per hour; the first hour is "Now"; midnight shows the day's name.
  assert.equal((strip.match(/class="fc-strip-col[ "]/g) || []).length, 30);
  assert.match(strip, /<div class="fc-strip-col fc-strip-now" data-hour="0"><span class="fc-strip-time">Now<\/span>/);
  assert.match(strip, /<div class="fc-strip-col fc-strip-day" data-hour="6"><span class="fc-strip-time">Sun<\/span>/);
  assert.match(strip, /data-hour="1"><span class="fc-strip-time">7 PM<\/span>/);
  // Each hour's temperature, rain (bar + %), wind (arrow toward where it blows), air, pressure.
  assert.match(strip, /data-hour="1">(?:(?!data-hour=)[^])*?<span class="fc-strip-wind"><i style="transform:rotate\(202\.5deg\)">↑<\/i><small>5–10<\/small><\/span>/);
  assert.match(strip, /data-hour="2">(?:(?!data-hour=)[^])*?<span class="fc-strip-wind"><i>~<\/i><small>10<\/small><\/span>/);
  assert.match(strip, /data-hour="21">(?:(?!data-hour=)[^])*?<span class="fc-strip-rain"><i style="height:12px"><\/i><small>40%<\/small><\/span>/);
  assert.match(strip, /data-hour="20">(?:(?!data-hour=)[^])*?<span class="fc-strip-aqi"><span class="fc-aqi fc-aqi-3">120<\/span><\/span>/);
  // Pressure and humidity: each a small line chart of its own, its values every few
  // hours (pressure every 6, humidity every 3) and at the extremes, big enough to read.
  assert.match(strip, /<svg class="fc-strip-svg fc-strip-press-line"[^>]*style="top:[\d.]+px"[^>]*><path d="M28,[^]*?>30\.06<\/text>/);
  assert.match(strip, /<svg class="fc-strip-svg fc-strip-hum-line"[^>]*><path d="M28,[^]*?>90%<\/text>/);
  // The rows' heights come from the strip (and a row with nothing to show folds away).
  assert.match(strip, /<div class="fc-strip" data-from="\d+" aria-hidden="true" tabindex="-1" style="--strip-rows:18px 32px 124px 18px 54px 44px 50px 28px 50px">/);
  // The curve through each hour, a dot per hour; the nights shaded, sunset and sunrise marked.
  const tempGraph = strip.match(/<svg class="fc-strip-svg" width[^]*?<\/svg>/)[0];
  assert.equal((tempGraph.match(/<circle /g) || []).length, 30);
  assert.match(strip, /<path class="fc-strip-line" d="M28,/);
  assert.match(strip, /<span class="fc-strip-band fc-wk-night" style="left:[\d.]+px;width:[\d.]+px">/);
  assert.match(strip, /title="Sunset">🌇 6:(?:3[89]|40) PM<\/span>/);
  assert.match(strip, /title="Sunrise">🌅 (?:6:5\d|7:0\d) AM<\/span>/);
  // Row names stay on the left; air and pressure rows named only when there is data.
  assert.match(strip, /<div class="fc-strip-labels"><span><\/span><span class="fc-strip-unit">°F<\/span><span class="fc-strip-scale">(?:<i style="top:[\d.]+px">\d+°<\/i>)+<\/span><span class="fc-strip-key"><i><\/i>feels<\/span><span>Precip<\/span><span>Wind mph<\/span><span>Humidity<\/span><span>Air AQI<\/span><span>Pressure inHg<\/span><\/div>/);
  // The heat index: a dashed line on the temperature graph where it feels hotter,
  // each stretch's peak named, and its key under the scale.
  assert.match(strip, /<path class="fc-strip-feels" d="M[^"]+"\/><path class="fc-strip-line"/);
  assert.match(strip, /<text class="fc-strip-val fc-strip-feels-val" x="[\d.]+" y="[\d.]+">feels \d+°<\/text>/);
  assert.match(strip, /<span class="fc-strip-key"><i><\/i>feels<\/span><span>Precip<\/span>/);
  // The graph has a scale: gridlines on round steps, each named in the pinned column
  // at the same height; and each hour's temperature sits right above its dot.
  const ticks = [...strip.matchAll(/<i style="top:([\d.]+)px">(\d+)°<\/i>/g)].map(m => [+m[1], +m[2]]);
  const grid = [...strip.matchAll(/<line class="fc-strip-grid" x1="0" x2="\d+" y1="([\d.]+)"/g)].map(m => +m[1]);
  assert.ok(ticks.length >= 2);
  assert.deepEqual(ticks.map(([top]) => top), grid);
  assert.ok(ticks.every(([, deg], i) => i === 0 || deg > ticks[i - 1][1]));
  const step = ticks[1][1] - ticks[0][1];   // 2°, 5° or 10° by the range (69–83°F here: 5°)
  assert.equal(step, 5);
  assert.ok(ticks.every(([, deg]) => deg % step === 0), 'round steps');
  const vals = [...strip.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="3\.5"\/>/g)];
  const texts = [...strip.matchAll(/<text class="fc-strip-val" x="([\d.]+)" y="([\d.]+)">(\d+)°<\/text>/g)];
  assert.equal(texts.length, 30);
  assert.ok(texts.every((m, i) => m[1] === vals[i][1] && Math.abs(+m[2] - (+vals[i][2] - 9)) < 0.11));
  // The top gridline sits near the top of the graph (no empty band under the sky
  // icons), and every value's label stays inside the graph.
  // (With a "feels" label stacked over its hour's own, the top band holds it: up to 36 px.)
  assert.ok(ticks[ticks.length - 1][0] <= (/fc-strip-feels-val/.test(strip) ? 36 : 22), 'the top gridline near the top');
  // A common summer day — a 70°F night, 90°F at 45% (feels 92) — the "feels" label
  // clear of its hour's own label under it (13 px text), not on top of it.
  const day = Array.from({ length: 30 }, (_, i) => ({
    startTime: new Date(Date.parse('2026-07-01T10:00:00Z') + i * 3600e3).toISOString().replace('.000Z', '+00:00'),
    endTime: new Date(Date.parse('2026-07-01T11:00:00Z') + i * 3600e3).toISOString().replace('.000Z', '+00:00'),
    temperature: Math.round(70 + 20 * Math.max(0, Math.sin(Math.PI * Math.min(i, 24) / 24))), temperatureUnit: 'F',
    relativeHumidity: { value: 45 }, shortForecast: 'Sunny', isDaytime: true }));
  const summer = k.renderHourStrip(day, Date.parse('2026-07-01T10:00:00Z'), null, null);
  const dayTemps = [...summer.matchAll(/<text class="fc-strip-val" x="([\d.]+)" y="([\d.]+)">\d+°<\/text>/g)].map(m => [+m[1], +m[2]]);
  const dayFeels = [...summer.matchAll(/<text class="fc-strip-val fc-strip-feels-val" x="([\d.]+)" y="([\d.]+)">feels 92°<\/text>/g)].map(m => [+m[1], +m[2]]);
  assert.equal(dayFeels.length, 1);
  assert.ok(dayTemps.filter(([x]) => Math.abs(x - dayFeels[0][0]) < 40).every(([, ty]) => ty - dayFeels[0][1] >= 13));
  // A peak at the first hour stays inside the hours (not under the pinned names).
  const early = k.renderHourStrip(day.slice(12), Date.parse('2026-07-01T22:00:00Z'), null, null);
  const firstFeels = early.match(/<text class="fc-strip-val fc-strip-feels-val" x="([\d.]+)"/);
  assert.ok(firstFeels && +firstFeels[1] >= 'feels 92°'.length * 3.6, `x ${firstFeels?.[1]}`);
  assert.ok(texts.every(m => +m[2] >= 13), 'a label rising out of the graph');
  // A value's height on the graph matches the scale (the warmest hour against the ticks).
  const [lowTop, lowDeg] = ticks[0], [highTop, highDeg] = ticks[ticks.length - 1];
  const warm = texts.reduce((a, b) => (+b[3] > +a[3] ? b : a));
  const expected = lowTop + (+warm[3] - lowDeg) / (highDeg - lowDeg) * (highTop - lowTop);
  assert.ok(Math.abs(+warm[2] + 9 - expected) < 0.2);
  const bare = k.renderHourStrip(hours.slice(0, 5), now, null, null);
  // (Humidity comes with the NWS hours themselves: named even without the extras.)
  assert.match(bare, /<span>Wind mph<\/span><span>Humidity<\/span><span><\/span><span><\/span><\/div>/);
  // …and its air and pressure rows fold away (0 px), humidity kept.
  assert.match(bare, /style="--strip-rows:18px 32px 124px 18px 54px 44px 50px 0px 0px"/);
  assert.doesNotMatch(strip, /fc-strip-temp/, 'the temperatures live on the graph, not in a row above it');
  // The warmest hour right on a gridline (72–80°F: 2° steps up to 80°) gets just
  // the room its label needs on top — not a whole extra step.
  const onLine = hours.slice(0, 6).map((h, i) => ({ ...h, temperature: [72, 74, 80, 78, 76, 73][i] }));
  const lined = k.renderHourStrip(onLine, now, null, null);
  assert.deepEqual([...lined.matchAll(/<i style="top:[\d.]+px">(\d+)°<\/i>/g)].map(m => +m[1]), [72, 74, 76, 78, 80]);
  assert.ok([...lined.matchAll(/<text class="fc-strip-val" x="[\d.]+" y="([\d.]+)">/g)].every(m => +m[1] >= 13));
  assert.doesNotMatch(bare, /fc-strip-band|class="fc-strip-sun"/);
  // Drawn for the eye: the list below reads the same hours out; ‹ › are mouse-only.
  assert.match(strip, /<button type="button" class="fc-strip-nav fc-strip-next" aria-hidden="true" tabindex="-1" title="Later hours">›<\/button>/);
  assert.equal(k.renderHourStrip(hours.slice(0, 1), now, extras, nights), '');
  // The CSS column and curve row match the drawing's numbers.
  assert.match(html, /\.fc-strip-col \{[^}]*flex: 0 0 56px; width: 56px;/);
  // The rows come from one table: the graph's top is 8 + 18 + 32 = 58 and its height 124.
  assert.match(html, /const STRIP_ROWS = \{ time: 18, sky: 32, temp: 124, sun: 18,/);
  assert.match(html, /const STRIP_CURVE = \{ top: 58, height: 124,/);
  assert.match(html, /const STRIP_PAD_TOP = 8;/);
  assert.match(html, /\.fc-strip-col \{[^}]*padding: 8px 0 10px;/);   // (the 8)
  // The sun chips sit in their own row under the curve, each on its own hour's clock.
  assert.match(strip, /<span class="fc-strip-sun" style="left:[\d.]+px;top:182px" title="Sunset">/);
  assert.match(html, /const offsetAt = t => isoOffsetMinutes\(\(hours\.find\(p => t < Date\.parse\(p\.endTime\)\) \|\| hours\[0\]\)\.startTime\);/);
  // Nothing in the aria-hidden strip takes focus; ‹ › are mouse-only.
  assert.match(strip, /<div class="fc-strip" data-from="\d+" aria-hidden="true" tabindex="-1" style="--strip-rows:[^"]+">/);
  assert.match(html, /const STRIP_CURVE = \{ top: 58, height: 124, pad: 8, base: 12, label: 22 \};/);
  // Clicking an hour shows it in the full list; ‹ › step six hours.
  assert.match(html, /fcHours\.querySelectorAll\('\.fc-hour:not\(\.fc-hour-head\)'\)\[\+col\.dataset\.hour\]/);
  assert.match(html, /\* 6 \* STRIP_COL/);
});

test('air quality and pressure: Open-Meteo, rounded position, never fatal', async () => {
  const requested = [];
  let answer = () => ({ ok: true, data: {} });
  const fetchAirAndPressure = vm.runInNewContext(`(() => {
    ${html.match(/const OPEN_METEO_AIR\s+= '[^']+';/)[0]}
    ${html.match(/const OPEN_METEO_FORECAST = '[^']+';/)[0]}
    ${html.match(/const AQI_POLLUTANTS = \{[\s\S]*?\};/)[0]}
    ${extractFunction('hasAir')}
    ${extractFunction('hasPressure')}
    async ${extractFunction('fetchAirAndPressure')}
    return fetchAirAndPressure;
  })()`, { fetchJsonWithTimeout: async url => {
    requested.push(url);
    const r = answer(url);
    if (r instanceof Error) throw r;
    return { response: { ok: r.ok }, data: r.data };
  } });
  answer = url => url.includes('air-quality')
    ? { ok: true, data: { current: { us_aqi: 35.6 }, hourly: {
        time: ['2026-10-03T00:00', '2026-10-03T01:00', '2026-10-03T02:00'],
        us_aqi: [42, null, 61], us_aqi_pm2_5: [42, null, 20], us_aqi_ozone: [30, null, 61] } } }
    : { ok: true, data: { hourly: { time: ['2026-10-03T00:00', '2026-10-03T01:00'], pressure_msl: [1016.2, null] } } };
  const got = await fetchAirAndPressure(39.7392, -104.9903);
  // About 11 km of rounding: never the exact spot.
  // …and in UTC hours, which line up with the NWS's across daylight-saving changes
  // and time-zone lines (the rounded point may fall in the next zone).
  assert.match(requested[0], /^https:\/\/air-quality-api\.open-meteo\.com\/v1\/air-quality\?latitude=39\.7&longitude=-105\.0&timezone=GMT&/);
  assert.match(requested[1], /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=39\.7&longitude=-105\.0&timezone=GMT&past_days=1&forecast_days=8&hourly=pressure_msl$/);
  assert.equal(got.aqiNow, 36);
  assert.deepEqual([...got.aqi.keys()], ['2026-10-03T00', '2026-10-03T02'], 'hours without a value are left out');
  assert.equal(got.aqi.get('2026-10-03T00').pollutant, 'fine particles (PM2.5)');
  assert.equal(got.aqi.get('2026-10-03T02').pollutant, 'ozone');
  assert.equal(JSON.stringify([...got.pressure]), '[["2026-10-03T00",1016.2]]');
  // Credited as the licences ask — Open-Meteo, and CAMS for the air data — for
  // what is shown, and what couldn't be had is said to be missing.
  const credit = vm.runInNewContext(`(() => {
    ${extractFunction('hasAir')} ${extractFunction('hasPressure')} ${extractFunction('airSourcesHtml')}
    return airSourcesHtml;
  })()`);
  const text = html => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
  const both = { aqi: new Map([['k', {}]]), aqiNow: 30, pressure: new Map([['k', 1015]]) };
  assert.equal(text(credit(both)), ' · Air quality & pressure: Open-Meteo (air data: Copernicus CAMS)');
  assert.equal(text(credit({ ...both, aqi: new Map(), aqiNow: null })),
    ' · Pressure: Open-Meteo · Air quality is unavailable right now', 'no CAMS credit without its data');
  assert.equal(text(credit({ ...both, pressure: new Map() })),
    ' · Air quality: Open-Meteo (air data: Copernicus CAMS) · The pressure forecast is unavailable right now');
  assert.equal(credit(null), ' · Air quality and pressure are unavailable right now');
  assert.match(credit(both), /<a href="https:\/\/open-meteo\.com\/" target="_blank" rel="noopener">Open-Meteo<\/a>/);
  assert.match(extractFunction('openForecast'), /forecast\.updated[^\n]*\n\s*airSourcesHtml\(extras\);/);
  // Given an earlier answer that has the pressure, only the air quality is asked
  // for again, and the pressure is kept as it was.
  requested.length = 0;
  const again = await fetchAirAndPressure(39.7, -105, { aqi: new Map(), aqiNow: null, pressure: got.pressure });
  assert.equal(requested.length, 1);
  assert.match(requested[0], /air-quality/);
  assert.equal(again.pressure, got.pressure);
  assert.equal(again.aqiNow, 36);
  // A part that fails is simply empty; nothing throws.
  answer = url => (url.includes('air-quality') ? new TypeError('Failed to fetch') : { ok: false });
  const none = await fetchAirAndPressure(39.7, -105);
  assert.equal(none.aqi.size + none.pressure.size, 0);
  assert.equal(none.aqiNow, null);
});

test('live alerts: a whole-world view replaces every piece, and date-line zones are drawn once', () => {
  const load = extractFunction('loadLiveAlerts');
  // The single -180…180 box of a zoomed-out view would never clear shapes placed
  // around the centre outside it; a whole-world answer clears everything instead.
  assert.match(load, /boxes\.length === 1 && boxes\[0\]\.east - boxes\[0\]\.west >= 360\s*\? \[L\.latLngBounds\(\[-90, -1e6\], \[90, 1e6\]\)\]/);
  // Shapes are placed around the view that was asked for, captured before the wait.
  assert.match(load, /const nearLon = \(b\.getWest\(\) \+ b\.getEast\(\)\) \/ 2;[\s\S]*await Promise\.all/);
  assert.doesNotMatch(load, /map\.getCenter\(\)/);
  // A zone split at the date line comes back in both boxes' answers: kept once.
  assert.match(load, /const key = `\$\{f\?\.properties\?\.cap_id\}\|\$\{JSON\.stringify\(f\?\.geometry\)\}`;/);
});

test('live alerts across the date line: the view is split, and shapes land on the copy on screen', () => {
  const h = vm.runInNewContext(`(() => {
    ${extractFunction('liveQueryBoxes')}
    ${extractFunction('placeGeometry')}
    return { liveQueryBoxes, placeGeometry };
  })()`);
  const plain = boxes => JSON.parse(JSON.stringify(boxes));   // sandbox arrays → plain ones
  // An ordinary view: one box, no shift.
  assert.deepEqual(plain(h.liveQueryBoxes(-110, 25, -90, 40)), [{ west: -110, south: 25, east: -90, north: 40, shift: 0 }]);
  // Alaska including the western Aleutians / Bering Sea (view from -195 to -140):
  // one box from +165 to 180 moved back by 360°, and one from -180 to -140.
  assert.deepEqual(plain(h.liveQueryBoxes(-195, 50, -140, 72)), [
    { west: 165, south: 50, east: 180, north: 72, shift: -360 },
    { west: -180, south: 50, east: -140, north: 72, shift: 0 }
  ]);
  // A view panned onto the next copy of the world (+200 … +230): moved onto it.
  assert.deepEqual(plain(h.liveQueryBoxes(200, 30, 230, 45)), [{ west: -160, south: 30, east: -130, north: 45, shift: 360 }]);
  // Zoomed far out: the whole world once; latitudes clamped.
  assert.deepEqual(plain(h.liveQueryBoxes(-400, -95, 300, 95)), [{ west: -180, south: -85, east: 180, north: 85, shift: 0 }]);

  const coords = g => JSON.parse(JSON.stringify(g.coordinates));
  // A western-Aleutian shape (+172…+179) viewed from Alaska (centre -150) moves next to it.
  const moved = h.placeGeometry({ type: 'MultiPolygon', coordinates: [[[[172, 52], [179, 52], [179, 55], [172, 52]]]] }, -150);
  assert.deepEqual(coords(moved), [[[[-188, 52], [-181, 52], [-181, 55], [-188, 52]]]]);
  // A shape that crosses the date line (+178 → -178) stays one small shape instead
  // of a band around the world.
  const crossing = h.placeGeometry({ type: 'Polygon', coordinates: [[[178, 60], [-178, 60], [-178, 62], [178, 62], [178, 60]]] }, -150);
  assert.deepEqual(coords(crossing), [[[-182, 60], [-178, 60], [-178, 62], [-182, 62], [-182, 60]]]);
  // An ordinary shape near the centre is left where it is.
  const plainShape = h.placeGeometry({ type: 'Polygon', coordinates: [[[-105, 40], [-104, 40], [-104, 41], [-105, 40]]] }, -103);
  assert.deepEqual(coords(plainShape), [[[-105, 40], [-104, 40], [-104, 41], [-105, 40]]]);
  // A hole moves with its outer ring even when its own middle is on the other side
  // of "half a turn away" (from 179: outer middle -1 is 180° off and moves a turn,
  // hole middle +0.5 is 178.5° off and alone would stay put, outside its polygon).
  const holed = h.placeGeometry({ type: 'Polygon', coordinates: [
    [[-3, 0], [1, 0], [1, 4], [-3, 4]], [[0, 1], [1, 1], [1, 2], [0, 2]]] }, 179);
  const [outer, hole] = coords(holed);
  assert.deepEqual(outer.map(c => c[0]), [357, 361, 361, 357]);
  assert.deepEqual(hole.map(c => c[0]), [360, 361, 361, 360], 'the hole stays inside its polygon');
  // An empty outline is left empty (no NaN longitudes for Leaflet to throw on).
  assert.deepEqual(coords(h.placeGeometry({ type: 'Polygon', coordinates: [[]] }, -150)), [[]]);
});

test('the forecast opens on the view picked last time, after a reload too', () => {
  // Picking a view remembers it on this device; the page opens the forecast on it again.
  const store = {};
  const tab = () => ({ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, tabIndex: 0 });
  const ctx = {
    fcTabDays: tab(), fcTabHours: tab(), fcDays: { hidden: false }, fcHours: { hidden: true, querySelector: () => null },
    updateHourStripNav() {},
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } }
  };
  // (Each load a fresh page: its own scope, the storage and the elements kept.)
  const load = () => vm.runInNewContext(`(() => {
    ${html.match(/const FORECAST_TAB_KEY = .*;/)[0]}
    ${extractFunction('selectForecastTab')}
    ${html.match(/try \{\s*if \(localStorage\.getItem\(FORECAST_TAB_KEY\) === 'hours'\) selectForecastTab\('hours'\);\s*\} catch[^\n]*/)[0]}
    return selectForecastTab;
  })()`, ctx);
  // A first visit: the 7-day view, as by default (nothing stored yet).
  load();
  assert.equal(ctx.fcDays.hidden, false);
  assert.deepEqual(store, {});
  // The hourly view picked, then the page loaded again: it opens on the hours.
  load()('hours');
  assert.equal(store.wxmap_forecast_tab, 'hours');
  Object.assign(ctx.fcDays, { hidden: false }); ctx.fcHours.hidden = true;   // a fresh page
  load();
  assert.equal(ctx.fcDays.hidden, true);
  assert.equal(ctx.fcHours.hidden, false);
  assert.equal(ctx.fcTabHours.attrs['aria-selected'], 'true');
  // …and back to the 7-day view: that's remembered as well.
  load()('days');
  assert.equal(store.wxmap_forecast_tab, 'days');
  ctx.fcDays.hidden = true; ctx.fcHours.hidden = false;
  load();
  assert.equal(ctx.fcDays.hidden, true, 'a stored 7-day view needs nothing done: the page starts on it');
  // Storage blocked (a private window, say): no error, the 7-day view stays the default.
  ctx.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.doesNotThrow(() => load()('hours'));
  // Wired to the tabs (a click, and the arrow keys go through the same function).
  assert.match(html, /fcTabHours\.addEventListener\('click', \(\) => selectForecastTab\('hours'\)\);\s*try \{\s*if \(localStorage\.getItem\(FORECAST_TAB_KEY\) === 'hours'\)/);
});

test('holidays: the federal calendar, and the NWS naming one in place of a weekday', () => {
  const h = vm.runInNewContext(`(() => {
    ${['forecastLocalTime', 'usHoliday', 'forecastHoliday'].map(extractFunction).join('\n')}
    return { usHoliday, forecastHoliday };
  })()`);
  // Fixed dates, and the ones that move (2026): third Mondays, May's last Monday, and so on.
  const year = { '2026-01-01': "New Year's Day", '2026-01-19': 'Martin Luther King Jr. Day',
    '2026-02-16': "Washington's Birthday", '2026-05-25': 'Memorial Day', '2026-06-19': 'Juneteenth',
    '2026-07-04': 'Independence Day', '2026-09-07': 'Labor Day', '2026-10-12': 'Columbus Day',
    '2026-11-11': 'Veterans Day', '2026-11-26': 'Thanksgiving Day', '2026-12-25': 'Christmas Day' };
  for (const [date, name] of Object.entries(year)) assert.equal(h.usHoliday(date), name, date);
  // The Mondays and Thursdays beside them aren't; May 31 is Memorial Day when it's the last Monday.
  for (const date of ['2026-01-12', '2026-05-18', '2026-05-26', '2027-05-24', '2026-09-14', '2026-11-19', '2026-11-27', '2026-03-16']) {
    assert.equal(h.usHoliday(date), '', date);
  }
  assert.equal(h.usHoliday('2027-05-31'), 'Memorial Day');
  // The NWS's own name for the day counts, whatever the calendar says; everyday names don't.
  const at = '2026-11-09T06:00:00-06:00';
  assert.equal(h.forecastHoliday({ name: 'Christmas Eve', startTime: at }, true), 'Christmas Eve');
  for (const name of ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
    'Today', 'This Afternoon', 'Rest of Today', 'Late Afternoon', 'Tonight', 'Overnight',
    'Early This Morning', 'Afternoon', 'Evening', 'Morning', 'Late Tonight']) {
    assert.equal(h.forecastHoliday({ name, startTime: at }, true), '', name);
  }
  // A holiday that's today, or a night on its own, is told by its date.
  assert.equal(h.forecastHoliday({ name: 'Today', startTime: '2026-11-11T06:00:00-06:00' }, true), 'Veterans Day');
  assert.equal(h.forecastHoliday({ name: 'Tonight', startTime: '2026-11-11T18:00:00-06:00' }, false), 'Veterans Day');
  assert.equal(h.forecastHoliday({ name: 'Monday' }, true), '', 'no time to go on');
});
