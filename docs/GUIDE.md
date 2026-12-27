# WX.MAP — The Full Guide

Everything WX.MAP does, in detail: every way to search, what each part of the screen shows, how the alerts, forecast and offline support work, and how the app is built. For the quick tour, see the [README](../README.md).

---

## Table of Contents

1. [Features](#features)
2. [Getting Started](#getting-started)
3. [Search Methods](#search-methods)
4. [Draggable Pin](#draggable-pin)
5. [Locate Me Button](#locate-me-button)
6. [Search Circle](#search-circle)
7. [Weather Now](#weather-now)
8. [Forecast](#forecast)
9. [Weather Station Popup](#weather-station-popup)
10. [Dangerous-Weather Alerts](#dangerous-weather-alerts)
11. [URL Query Parameters](#url-query-parameters)
12. [Progressive Web App (PWA)](#progressive-web-app-pwa)
13. [Architecture](#architecture)
14. [Data Sources & APIs](#data-sources--apis)
15. [Offline Support](#offline-support-1)
16. [Quality Checks](#quality-checks)
17. [Browser Compatibility](#browser-compatibility)

---

## Features

| Feature | Description |
|---|---|
| **Multi-mode search** | ZIP code, lat/lon coordinates, or street address |
| **Interactive map** | Leaflet.js + OpenStreetMap tiles, dark-mode filtered |
| **Station markers** | The NOAA stations near the searched point (about 50 mi, or the nearest 8), plotted as clickable badges |
| **Search circle** | A glowing circle marks the searched area and labels it ("8 stations · within 41 mi"); the **RADIUS** button hides it for the plain map |
| **Live observations** | Auto-refreshing weather data (every 60 s by default, configurable from 10 s to 1 h; paused while the app is in the background) |
| **Dual temperature** | °F displayed prominently; °C shown alongside it |
| **Feels Like** | Heat Index or Wind Chill, whichever is applicable |
| **Precipitation chance** | Real probability of precipitation for the current hour, from the NWS gridded forecast |
| **Dangerous-weather alerts** | Active NWS watches/warnings/advisories for the area in a severity-ranked banner; each alert's footprint drawn on the map; a pulsing red ring on stations inside a warning polygon |
| **Alert map areas** | Every alert's area drawn as a distinctly-coloured polygon with an event label and a click/tap popup (severity + in-effect time window) |
| **Live alerts** | One button shows every watch, warning and advisory in the map view, in the NWS map colours, and keeps adding new ones as you pan or zoom |
| **Weather now** | The header shows the sky and temperature now, from the nearest reporting station; click it for that station's readings |
| **Forecast** | The **FORECAST** button shows the National Weather Service 7-day and hourly forecast for the searched area, with sunset and sunrise, heat index, humidity, air quality and pressure; it opens on whichever of the two you viewed last, even after a reload |
| **Sky conditions** | Cloud layer amount and base altitude |
| **Draggable pin** | Drop a pin anywhere on the map to search that location |
| **Locate Me button** | One-tap GPS location → instant station search |
| **Shareable URLs** | Every successful search updates the address bar — bookmark or share |
| **Address lookup** | Free house-exact and typo-tolerant address geocoding via Nominatim and Photon, with suggestions while you type — no API key or sign-up |
| **PWA** | Installable and offline-capable, with user-controlled updates via Service Worker |
| **Version badge** | Running app version shown in the bottom-left corner, reported live by the active Service Worker; tap it to open this GitHub repository |

---

## Getting Started

WX.MAP needs **no build step and no backend**. Leaflet is vendored at a pinned
version so the map shell has no runtime CDN dependency:

| File | Role |
|---|---|
| `index.html` | The entire app — markup, styles, and vanilla-JS logic |
| `sw.js` | Service worker — offline caching and update delivery |
| `manifest.json` | Web App Manifest — install metadata (name, icons, theme) |
| `leaflet.js` / `leaflet.css` / `leaflet.js.map` / `images/` | Vendored Leaflet 1.9.4 runtime, styles, debug map, and referenced UI images (and `images/apple-touch-icon.png`, the app's iOS home-screen icon) |
| [`LEAFLET-LICENSE.txt`](../LEAFLET-LICENSE.txt) | Leaflet's BSD 2-Clause license, shipped with online and offline copies |
| `tests/quality.test.mjs` | Dependency-free regression and service-worker behavior checks |

1. Open `index.html` in any modern browser (Chrome, Firefox, Edge, Safari), **or**
2. For the full PWA experience (install, offline, update delivery) serve the folder over HTTP/HTTPS — the service worker and manifest must be fetched over the network:

```bash
# Run from the project folder (use whichever Python launcher your OS provides)
python -m http.server 8080
# or: python3 -m http.server 8080
# or on Windows: py -m http.server 8080
# then open http://localhost:8080/index.html
```

> **Note:** The Service Worker and Geolocation API require a **secure context** (HTTPS or `localhost`). Opening `index.html` directly via `file://` still gives you the map and search, but not Locate Me, install, or offline support.

---

## Search Methods

The search input in the header bar accepts three formats, detected automatically:

### 1. ZIP Code

Enter any US 5-digit ZIP code (optionally with the ZIP+4 extension, after a hyphen, a space, or nothing):

```
80202
22201-1234
```

Any other all-digit entry (e.g. a 4-digit typo) is reported as an invalid ZIP rather than searched as an address.

Geocoded via the **Nominatim / OpenStreetMap** API — no API key required. If Nominatim can't be reached, the ZIP is looked up in Photon's postcode index instead.

### 2. Latitude / Longitude

Enter two decimal numbers separated by a comma or a space — latitude first, then longitude:

```
39.7392, -104.9903
38.8867, -77.0947
```

Valid ranges are **latitude −90 to 90** and **longitude −180 to 180**. Coordinates are parsed directly — no geocoding needed, so this is the fastest path. Out-of-range input is rejected instantly with a clear message, without making a network request.

### 3. Street Address

Enter any US street address:

```
1109 N Highland St, Arlington, VA
300 E Green St, Pasadena, CA
```

Geocoded by two free OpenStreetMap geocoders, both without an API key or sign-up, each used where it is stronger:

- **[Nominatim](https://nominatim.openstreetmap.org/)** also holds the US Census house-number ranges, so it places most houses exactly. An address that starts with a house number goes here first.
- **[Photon](https://photon.komoot.io/)** tolerates typos and missing punctuation (`1109 n highlnd st arlington va` still finds the right building) and ranks plain street and place names by distance from the map. Anything else goes here first.

If the first finds nothing (or can't be reached), the other is asked. Both are biased toward the area currently on the map (its position rounded to about 11 km, never your exact position), and only US results (including US territories) are used, since NOAA data covers only the US. Of Nominatim's candidates, the one nearest the map is used, so `100 Main St` finds a nearby Main Street rather than the best-known one across the country. The spot found is marked with the search pin, which can then be dragged like a dropped one.

**Suggestions while typing:** after a short pause, a list of matching US streets and places from Photon opens under the search bar (never for a ZIP or coordinates). Pick one with the mouse, a tap, or the arrow keys and `Enter`; `Esc` closes it. Photon knows few US house numbers, so the number you typed is kept on the matching streets, and picking one looks the house up through Nominatim to find its exact spot.

> **Fair use:** the public Photon and Nominatim servers are free but have no uptime guarantee and throttle heavy use (Nominatim allows one request a second and forbids search-as-you-type, which is why suggestions come from Photon only). Suggestions are asked for only after a typing pause, so traffic stays light. Both are open source and can be self-hosted if that ever becomes a problem.

> **Upgrading from 1.0.x:** older releases asked for a Geocodio API key and stored it in the browser. That key is no longer used, and WX.MAP (since 1.1.0) deletes any stored copy (localStorage and legacy cookie) on startup.

---

## Draggable Pin

The **📍 pin button** next to the search input lets you search by any map location without typing:

1. **Drag** the 📍 button from the header onto the map.
2. A ghost pin follows your cursor while dragging.
3. **Drop** it anywhere on the map — a labelled pin marker appears at that location. Pressing `Esc` mid-drag cancels it.
4. The coordinates are automatically entered into the search field and nearby stations are fetched.

### Tap or click to place

Dragging isn't possible on touch screens or from a keyboard, so the pin also works without it:

1. **Click** the 📍 button (or focus it and press `Enter`/`Space`). On touch devices, **tap** the 📍 button that replaces it.
2. A banner across the top of the map confirms the mode is on.
3. **Tap or click** anywhere on the map — even on an alert area or a station — to place the pin there. From the keyboard, focus the map, pan with the arrow keys, and press `Enter` to place the pin at the map's centre.
4. Press the 📍 button again, or `Esc`, to cancel. Starting a typed search also turns the mode off.

On touch devices (and any window ≤ 640 px wide), where the station panel is a bottom sheet, turning the mode on closes the panel, so there is map left to tap; open the station again afterwards if needed.

### Moving the pin

Once placed, the pin is **draggable on the map**. Drag it to a new spot and station search updates automatically.

### Removing the pin

| Method | Action |
|---|---|
| **Double-click** the dropped pin on the map | Removes the pin |
| Focus the **📍 header button** and press `Delete` or `Backspace` | Removes the pin |
| Focus the **dropped pin marker** (Tab to it) and press `Delete` or `Backspace` | Removes the pin |

---

## Locate Me Button

The **⊕ crosshair button** in the bottom-right corner of the map uses your device's GPS/location services:

1. Click the button — it pulses yellow while acquiring the position.
2. The browser prompts for location permission (first time only).
3. On success:
   - The map pans and zooms to your location.
   - A draggable search pin is dropped at your coordinates, rounded to about 110 m — close enough to find nearby stations, without writing your exact GPS position into the address bar, history or shared links.
   - Nearby weather stations are fetched and plotted.

**Error handling:**

| Error | Message shown |
|---|---|
| Browser has no location support | "Geolocation is not supported by this browser." |
| Permission denied | "Location access denied. Please allow it in your browser settings." |
| Page opened over plain `http://` (not localhost) | "Locate Me needs the app to be opened over HTTPS (or localhost)." — browsers only share location with secure pages |
| Position unavailable | "Location unavailable. Check your device settings." |
| Timeout (>15 s) | "Location request timed out. Please try again." |
| No answer at all (e.g. the permission prompt was dismissed) | "No location received. Please try again." — after 60 s the button and map are released; a location that still arrives later is used |
| Any other failure | "Could not retrieve location." |

---

## Search Circle

NOAA's station list for a location covers its whole forecast area — often 150–230 miles across, and over 1,000 miles in Alaska — far more than fits on screen. So every search (ZIP, address, coordinates, a dropped pin, Locate Me, or a shared link) shows only the stations near the searched point:

- about every station **within 50 miles**, or the **nearest 8** when fewer are that close;
- the circle's edge sits just past the last station shown, nudged a little in or out so it doesn't cut through a marker on your screen (never below the nearest 8). Every station inside the edge is shown, so the distance in its label is true.
- when NOAA's own list for the area is empty (seen for its Anchorage office) or missing (American Samoa), the airport stations in the whole state's list are used instead; if there are none at all, the app says so.

A **glowing circle** marks that area, with a label such as **"8 stations · within 41 mi"**. Nothing is drawn inside the circle; the glow, a slowly turning dotted ring and a gentle dimming of the map are all **outside** it. The map zooms to fit the circle — but never zooms **out** past a zoom you chose: if you have zoomed in closer (say, Locate Me while looking at a few streets), the map keeps your zoom and just moves to the spot. (While it is still at the zoom the last search or **Show this area on the map** set, a wider circle does zoom it out.) The circle grows out from the searched point (instantly when the system asks for reduced motion). A direct `?station=` link shows just that station, without a circle.

The **RADIUS** button next to LIVE ALERTS (shown while a circle is drawn) turns the circle, its glow, the dimming and the label off to see the plain map — the stations stay — and on again. The choice is remembered on that device for later searches.

---

## Weather Now

Once an area is loaded, the header shows **the weather now** there: an icon for the sky and the temperature (°F, with °C beside it except on touch screens and narrow windows).

- It comes from the latest reading of the nearest station that reports both the sky and the temperature. When the closest has no sky, no temperature or nothing from the last two hours, WX.MAP works down the area's stations, nearest first and a few at a time, until one has. Only when no station in the area describes the sky does it show the nearest temperature, with a thermometer standing in for the sky.
- It refreshes every 10 minutes, and at once when you come back to the app after that long or come back online. A refresh that can't get a reading (offline, say) keeps the last one while it is under two hours old.
- Hover it for the station, the sky in words and when it reported (screen readers hear them too). Click, tap or press Enter on it to open that station's full readings, and again to close them. Where the panel is a bottom sheet (touch devices, and any window ≤ 640 px wide), a tap anywhere outside it, on the map say, closes it too. A new search clears it until the new place's reading is in.
- On a narrow phone it takes the place of the station count (the search circle's label shows that too), except while a search is loading. A desktop window narrower than 960 px puts the search bar on a second row, as on a phone.

---

## Forecast

Once an area is loaded, a **FORECAST** button appears at the header's right edge. It stays put there: nothing that loads or changes in the header (the weather now, the station count, a "FETCHING STATIONS…" message) moves it or the search bar's FIND button. It opens the National Weather Service forecast for the searched point (or, for a `?station=` link, the station's spot) — not a station's: the NWS forecasts on a grid of ~2.5 km squares, and this is the square that point falls in. Its header says where that is the NWS way, from the nearest named place: "8 mi NW of Golden, CO" (measured to the place's edge), or "Near Denver, CO" within a mile of it or inside it:

- **7 DAYS** — one row per day, its name with the date under it (and a gold tag on a **US federal holiday**, or any other day the NWS names in place of its weekday; the weekday is still shown), with the day's **high and the night's low** (↑ 73° ↓ 63°, with °C beneath), the day's sky and the night's ("Night: Mostly Clear"), the higher of the two chances of precipitation and the wind. Below that, at a glance, the **sunset** (highlighted) and sunrise (for a night on its own, such as "Tonight", the sunset it starts with and the next morning's sunrise), then the day's worst **air quality** (US AQI, with the EPA's colour), the **pressure** trend ("Pressure falling, 30.09 → 29.96 inHg"; "sharply" for a swing of 6 hPa or more) and the day's **humidity** range ("Humidity 45–92%") — led, on a hot and humid day, by how hot it **feels** at worst ("Feels like up to 98°F"). A forecast that starts at night ("Tonight") shows that night's low on its own first. Tap a day for the forecaster's full wording for the day and the night ("A slight chance of showers and thunderstorms between 10pm and 1am…"), then:
  - **Daylight** — first light, sunrise, sunset and last light (civil twilight: the sun 6° below the horizon, about when it gets too dark to see outdoors without lights), and the hours of sun; for a night on its own, in its order (sunset, last light, then the next morning's first light and sunrise) with the time from sunset to sunrise. Worked out on the device from the date and place, within a minute of the US Naval Observatory's times (two in the far north, where the start or end of the polar night can come out a day off); the far north's midnight sun and polar night are handled (including the nights they start and end on, e.g. "Sunset 1:50 AM (after midnight) · then the sun stays up"), and a summer sunset after midnight says so.
  - **Air quality** — the day's highest AQI, which pollutant drives it (ozone, fine particles…), when it peaks, and the EPA's advice for that level.
  - **Pressure** — from start to end of the day in inHg and hPa, how much it changes, and when it is lowest: useful if pressure swings affect you (headaches, joint pain, blood pressure).
  - **Humidity** — the day's lowest and highest relative humidity, and when it is most and least humid. The NWS's 7-day forecast has no humidity, so a day's comes from its hours in the NWS hourly forecast (the same numbers the HOURLY tab shows); that forecast reaches about 6½ days, so the last day may have none.
  - **Heat index** — on a hot, humid day: how hot it feels at worst and when, and the NWS's level for it (caution, extreme caution, danger, extreme danger) with what it means for people. It is the NWS's own formula (the Weather Prediction Center's), worked out from each hour's temperature and humidity — it matches the heat index in the NWS's forecast grids to within a degree — and shown only where it matters: at 80°F and up (the NWS gives none below), and when humidity makes it feel at least 2°F hotter than it is.
- **HOURLY** — the next 48 hours. It opens with the **hours at a glance**: one column per hour (time and sky — a sun or a moon by the sun's own times there) over a **temperature graph** with a scale (gridlines on round steps of 2°, 5° or 10°, named in the pinned column) and each hour's temperature written right on its point of the curve — with a dashed **"feels like"** line (the heat index) peeling off it where humidity makes it feel hotter, its peak named ("feels 100°"). Under it, each in a row of its own with its name and unit pinned on the left and its values large enough to read at a glance: the **chance of precipitation** (rain, snow or ice: a bar and its %; under 10% faint), **wind** (an arrow pointing where it blows, and its speed; "~" when variable), **humidity** and **pressure** (each a small line chart, its values every few hours and at the highest and lowest, so the trend shows without a number crowding every hour) and **air quality** (AQI in its EPA colour); a row with nothing to show folds away. The nights are shaded from sunset to sunrise with both times marked, and each new day starts with its name. Swipe it sideways on a phone, or use the ‹ › buttons with a mouse; the row names stay pinned on the left. Click an hour to find it in the full list below, which has every hour grouped by day with its sky in words, °F and °C (and how hot it feels, when humidity adds to it), wind, humidity, AQI and pressure (from an 820 px window up, a table with a column for each under its name). Times are the searched place's own clock, even when it is in another time zone than your device.

**Below 960 × 600 px** (but not on a phone) the forecast uses most of the window, up to 880 px wide, rather than a small box in the middle.

**From 720 × 600 px up** (a narrower desktop window, a tablet, a laptop, a desktop monitor) **7 DAYS** becomes a week at a glance; from 960 × 600 px the dialog grows to use the screen:

- **One continuous chart on top**, each day's hours right above its column: the **temperature** curve (shaded from warm to cool, with each day's high and each night's low marked, and the dashed "feels like" line where humidity makes it feel hotter), the **chance of precipitation** (a bar for each hour on a 0–50% scale, or 0–100% in a wetter week, with each day's highest chance written over it), **air quality** in the EPA's colours and **pressure** (the week's highest and lowest marked) — each on its own strip and scale. Each strip's name (with its unit, and the "feels like" and air-quality keys) sits on the chart at its top right — over the far end, where the forecast is least certain, away from the scale numbers and the next days, and clear of the line marking **now**; a slim column on the left holds each scale's numbers in round steps (°F, %, inHg), level with gridlines across the chart. Every **night is shaded** from sunset to sunrise, fading through dusk and dawn, so day and night read at once; a line marks **now**. The curve is a monotone spline, so it never shows a high or low the data doesn't have.
- **The days side by side under it**, each column with its name and date (a holiday's gold tag at its foot, and beside the picked day's title), sky, high and low, the **sunset** (highlighted) and sunrise (their AM/PM dropped where a column is too narrow for it — "🌇 6:59"; for a night on its own, the next morning's; "No sunset" or "No sunrise" under the midnight sun or in the polar night), the chance of precipitation, how hot it feels at worst (on a hot, humid day), the day's humidity range and its worst air quality. Columns are as wide as the hours they cover (a part day such as "Tonight" a little wider, so it stays readable); a column too narrow for its full name (a narrower window, or a week of eight columns) shows a short one ("Wed", "Night" for "Overnight", and for "Tonight" when even that doesn't fit). In a window under 960 px, each column keeps just what reads at a glance — sky icon, high and low, chance of precipitation, sunset and sunrise and "Feels 102°" on a hot day — and leaves the sky in words, humidity and air quality to the chart and the picked day's details (screen readers still hear them with the day).
- **Point at any hour** (or focus the chart and use the arrow keys, Page Up/Down for a day at a time) for its time, temperature (and how hot it feels), sky, chance of precipitation, wind, humidity, air quality and pressure; screen readers hear the same. **Click a day** — its column, or anywhere in its part of the chart (Enter from the keyboard) — to see its full forecast below: the forecaster's words beside its daylight, air quality, pressure, humidity and heat index. That panel keeps the height of the day with the most to say, so picking another day never moves the dialog.

Phones, and windows under 720 px wide or under 600 px tall, keep the list described above.

The header also shows the **air quality now**. Air quality (about 5 days ahead) and the pressure forecast (8 days) come from [Open-Meteo](https://open-meteo.com/) (free for non-commercial use, no key; credited in the dialog's footer together with Copernicus CAMS, the source of its air data, as their licences ask); the NWS forecast includes neither. They load alongside the NWS forecast with a short timeout; if Open-Meteo can't be reached they are left out, the footer says which is missing, and the next opening asks again for just that part. Their hours are matched to the NWS's in UTC, so they line up across daylight-saving changes. A day's air quality is shown only when the forecast covers at least half of it (and says where it stops). The **current** pressure a station measured is in its station panel. Pollen counts aren't included: no free, sign-up-free source covers the US (Open-Meteo's pollen data is Europe-only).

It comes straight from the NWS (free, no key): `/points/{lat},{lon}` names the forecast grid cell, and its two forecast links (only ever NOAA's own) are fetched. A forecast is reused for 10 minutes, and one left open is renewed when you come back to the app after that (keeping the day you had picked and the hour you had scrolled to). When the NWS forecast service hiccups (it sometimes answers an error for a minute or two), a **Try again** button reloads it; when only one of its two forecasts fails, the other is still shown, and **Try again** asks for just the missing one. On phones it opens as a sheet from the bottom of the screen; Esc, the ✕ or a tap outside closes it.

---

## Weather Station Popup

Click any station badge on the map — or focus it with `Tab` and press `Enter` — to open the info panel (opening it from the keyboard moves focus into it; with focus in the panel, `Esc` closes it and returns focus to the badge — otherwise use its ✕). It shows:

| Field | Source |
|---|---|
| **Temperature** | °F (large) + °C (smaller, muted) side by side, in whole degrees like weather.gov; when NOAA's feed leaves it out, it is read from the station's own report (METAR) |
| **Conditions** | Text description (e.g. "Partly Cloudy") |
| **Dewpoint** | °F |
| **Humidity** | Relative humidity % |
| **Feels Like** | Heat Index (from 80°F) *or* Wind Chill (50°F or colder with wind of 3 mph or more) + °C companion — hidden otherwise, even if NOAA sends a value |
| **Wind** | Speed in whole mph + compass direction, or **Calm** |
| **Gusts** | mph — or "None" when the wind isn't gusting (stations only report gusts while it gusts). The 5-minute reports sometimes leave a gust out even then, so a gust from the station's last 15 minutes stays shown, with its age ("5 min ago") |
| **Visibility** | Miles, as US reports give them — fractions (0.25, 0.75…) below 3 mi, whole or half miles above |
| **Pressure** | Altimeter setting (the "barometer" reading US reports use) in inHg, also read from the station's own report when the feed leaves it out; sea-level pressure only if both lack it |
| **Sky / Weather** | Total sky cover — the layer with the most cover and its base, to the nearest 100 ft (no height for a clear sky; *Obscured* with the vertical visibility when fog or snow hides the sky) — plus present weather in words when it adds to the description |
| **Precip Chance (this hr)** | Real probability of precipitation for the current hour, shown as % with a colour-gradient fill bar |

> **Humidity vs. Precip Chance — what's the difference?**
> **Humidity** is the relative-humidity reading taken straight from the station's latest observation. **Precip Chance** is a genuine *forecast* value, not derived from humidity. The latest-observation endpoint carries no probability-of-precipitation field, so WX.MAP resolves the station's coordinates to its NOAA forecast grid and reads the `probabilityOfPrecipitation` produced by the local Weather Forecast Office:
>
> 1. `GET /points/{lat},{lon}` → the station's `forecastHourly` grid URL.
> 2. `GET {forecastHourly}` → `probabilityOfPrecipitation.value` of the hour in progress (the first period that hasn't ended — a forecast issued a while ago still starts with a finished hour).
>
> Because a forecast changes slowly, the result is **cached per station for up to 10 minutes** (never past the end of the hour it describes) rather than re-fetched on every live-observation tick. The forecast fetch is best-effort and never delays the observation: the readings appear as soon as they arrive, and the Precip Chance row is added once the forecast answers. If it is unavailable, the row is simply omitted. A failed lookup is retried after 2 minutes; meanwhile a value already shown for the current hour stays (otherwise the row is omitted).

### Live refresh

The popup footer shows:
- **OBS:** the observation timestamp of the currently displayed data, in your own time zone (labelled, e.g. "MST"). It gains the date when it isn't from today and an age ("5 h old") once it is 2 hours old or more, since a station's "latest" report can be days old.
- **LIVE · [N] S** — the auto-refresh interval in seconds.

**To change the refresh interval:** click the number in the footer, type a new value (10–3600 s), and press Enter or click away. The new interval takes effect immediately. While the tab or installed app is hidden, refreshes pause; the panel catches up as soon as it is visible again.

The pulsing yellow dot indicates a refresh in progress; steady green means data is current. If a refresh fails the dot turns red and the footer keeps the shown reading's time with **· update failed** after it (or reads **Error fetching data** if nothing has loaded yet); when the *first* load fails the panel shows "Couldn't load observations — retrying…" rather than hanging on the loading state, until a later refresh fills in the data. A listed station with no recent observations (NOAA answers 404 on the first load) says so instead and is not polled (the LIVE interval is hidden).

### On mobile

On touch devices (and any window ≤ 640 px wide) the popup becomes a **bottom sheet**. Scroll its content freely; to dismiss it, swipe **down** while its content is scrolled to the top (a swipe that starts mid-scroll just scrolls the content and won't close it — touch devices only), or tap the **✕** button. A sheet opened from the header's weather now also closes on a tap anywhere outside it (a pan or a pinch of the map doesn't count).

---

## Dangerous-Weather Alerts

Every search pulls the **active National Weather Service alerts** that contain the searched point — tornado and flash-flood warnings, severe-thunderstorm and winter-storm warnings, flood and tornado watches, heat advisories, and so on. It also adds nearby alerts whose drawn areas reach into the search circle, from every state its stations are in — around Kansas City, both Missouri and Kansas. (An alert issued only for whole counties or zones counts when it covers the searched point itself.)

> **Why alerts attach to the *area*, not a station.** The NWS never issues alerts for individual observation stations — it issues them for **polygons** (storm-based warnings) or **county/forecast zones** (most watches). WX.MAP therefore anchors alerts to the searched point and the search circle's area, then surfaces them in three complementary ways — and the **Live alerts** button shows every alert in the map view on demand.

### Tier 1 — area alert banner

A banner floats at the top-left of the map whenever the searched point or the search circle's area has active alerts (and stays hidden when neither does). The map's zoom control sits at the **bottom-left**, and the banner caps its own height (scrolling when many alerts are active) so it stays clear of the zoom control and the Locate Me button — except when very little map is visible (a very short screen, or a tall station sheet open on a phone). Then keeping the alert summary visible wins; with a phone's station sheet open, the Locate Me button is drawn on top of the banner so it stays tappable. The banner lists every included alert, ranked **most-dangerous-first** and colour-coded:

| Class | Examples | Colour |
|---|---|---|
| **Critical** | Tornado Warning, Flash Flood Warning | 🔴 Red |
| **Warning** | any other Warning, or an Extreme/Severe-rated alert that is not a watch | 🟠 Orange |
| **Watch** | Tornado Watch, Flood Watch, Severe T-storm Watch | 🟡 Amber |
| **Info** | Advisories, special statements | 🟡 Yellow |

Each alert says **where** it applies — the first few places on its header ("Pima · Pinal · Maricopa +5 more"), all of them when opened — and opening it offers **📍 Show this area on the map** at the top, which zooms to that one alert's own area (say, the Orange County inland zone of an Extreme Heat Warning) and then picks it out for about 7 seconds — a soft glow and a slowly moving dashed outline along its edge, two brief flashes inside and its name in a chip — before it fades away (a click on the map dismisses it sooner). On a phone, where the open list spans the top of the map, it first folds to its summary chip so the area isn't hidden under it (only for now: a reload brings back the list as you left it). A list too long to leave an alert's popup room on the map folds the same way. Alerts of one type are **grouped** into a single row ("Extreme Heat Warning ×8", with their places and shared time) that opens to the individual alerts, so a long run of one type can't push the others out of sight. When the list is longer than the banner, a **"▾ More alerts below"** bar sits at its bottom edge until you scroll to the end — or **"▾ More of this alert below"** when no other alert follows and only the rest of the opened one is left to read. What you opened stays open when the list refreshes.

A few alert types don't say what they are about — above all the **Special Weather Statement**, which can be fog, a snow squall, strong wind or fire weather. Those show their **subject** in a few words under the name ("Patchy dense fog and freezing fog"), taken from the forecaster's own headline or text: on the banner's summary, the alert's header and its map popup — and, shortened, on a weather statement's label on the map.

The banner opens expanded; click the summary chip to collapse it — it then stays collapsed through refreshes, new searches and reloads until you expand it again — or click any alert to reveal its full headline, description, and the NWS safety **instructions**, along with when the hazard ends (the same end time the map popup shows). An alert that hasn't started yet also shows when it begins ("from … until …"), and a warning, watch or advisory with no set end says "until further notice" rather than quoting when the message itself lapses (a short statement without one shows when it lapses). All times are shown in your own time zone; the NWS headline text keeps the issuing office's zone.

### Tier 2 — alert areas on the map

Every alert's geographic footprint is drawn directly on the map so you can see exactly where it applies:

- **Storm-based warnings** (tornado, severe-thunderstorm, flash-flood) carry an inline `Polygon`/`MultiPolygon` shape and are drawn immediately.
- **Zone-only products** (most watches and advisories) arrive with no inline shape but list `affectedZones` — WX.MAP resolves each zone's county/forecast outline and draws them as one merged area (so a multi-county watch gets a single label, not one per county). The zone lookup is best-effort and cached, so a slow or failed fetch never blocks the map.

Each area gets a **distinct colour** — hashed from the alert's id, so it stays stable across refreshes and overlapping areas remain easy to tell apart — and an **always-on label** naming the event. At overlaps, the smaller, more geographically specific footprint is placed on top and receives the click; equal-size footprints use danger priority as the tie-breaker. **Click or tap** an area to open a popup with the event name, its **severity · urgency · certainty**, the **in-effect time window** (from `onset`, else `effective`; to the same end time as the banner), the headline, and the affected-area description. Clicking the same area again closes its popup; clicking a different area replaces it immediately with that area's popup at the new click location. The × button, Escape, and a click on the map outside every alert area also close it.

### Tier 3 — per-station danger ring

Storm-based warnings (tornado, severe-thunderstorm, flash-flood) are issued as tight **polygons** that often cover only part of a city — so they can apply to some stations in the area but not others. WX.MAP runs a point-in-polygon test on every plotted station and gives any station **inside an active warning polygon** a **pulsing red ring**. Zone-only alerts have no storm polygon, so they get no ring — but they still appear as a map area (Tier 2) and in the banner.

### Live alerts — everything in the map view

The **LIVE ALERTS** button above the zoom buttons (remembered on your device, so a reload comes back as you left it) turns on live tracking of every active watch, warning and advisory **inside the visible map** — anywhere in the country, not just around the searched place. Pan or zoom and the areas that come into view are added; areas already drawn stay. The button shows how many alerts are in view ("…" while loading — also right after a pan, until that view's answer is in — "!" when the alert service can't be reached — it retries on its own; it never shows a misleading "0"); **KEY** opens a colour key listing each alert type in view with its count, and clicking a type hides or shows its areas.

The small **‹** button at the start of that row folds LIVE ALERTS, KEY and RADIUS away to keep the map clear (tap **›** to bring them back). Everything keeps working while folded — a red dot on the button shows live alerts are still on — and the choice is remembered on that device.

- **Colours** follow the National Weather Service's own hazard map (Tornado Warning red, Flood Warning green, Winter Storm Warning pink, and so on), so they mean what forecasters intend. Warnings are drawn on top of watches and advisories. In the alert banner each alert's name carries a small swatch of its colour on the map, since the banner itself ranks alerts by severity (red, orange, amber, yellow).
- **Hover** an area (or its name chip) to highlight every county of that alert; **click or tap** it for the same popup as the searched area's alerts (event, severity, time window, headline, affected areas), loaded from the alert's NWS record. Escape, a click elsewhere or a second click on the same alert closes it. (The live areas are drawn on one fast canvas, so they can't be reached with `Tab`; the alert banner lists the searched place's alerts for keyboard and screen-reader users.)
- **One request per view.** The outlines come from NOAA's watch/warning/advisory map service, which returns every alert area inside the view in a single request, already simplified for the zoom level (the whole country is about 600 KB). A view that crosses the date line (Alaska with the western Aleutians and the Bering Sea) is asked for in two parts, and outlines that cross the date line are joined up and drawn next to the view you're looking at (a zone the service splits at the date line is drawn once, not twice). The set is re-checked every **2 minutes** (paused while the app is in the background), and areas whose hazard has ended are removed (by the hazard's end time, not the message's — a warning, watch or advisory without one lasts "until further notice", until the service drops it; a brief empty answer from the service is double-checked before anything is cleared). Areas left on another copy of the world after a long pan are let go.
- **Kept on the device, for an instant start.** Every answer is also saved on the device (the browser's IndexedDB), so a refresh or reopening the app draws the alert areas at once — while the fresh download it always makes on opening replaces them (the count shows "…" until it's in). Areas loaded while moving around are added to the saved copy, and each answer replaces what it held for that part of the map, so cancelled or changed alerts go from it too. Nothing older than **15 minutes** is ever drawn or kept — it's taken off the moment it turns 15 minutes old (and at once on coming back to the app, if that happened while away) — nor an alert whose end has passed (taken off the moment it ends, the same way); the copy is capped at about 8 MB (the oldest answers go first), and switching live alerts off erases it. It holds only NOAA's public alert outlines.
- **Fewer requests.** A move that stays inside a part of the map downloaded in the last minute (at the same or finer detail) needs no new download; the 2-minute check always downloads. And requests are spaced at least **2 seconds** apart: a sooner one waits its turn (for the view as it is then), never dropped, so even fast panning can't send a burst.
- **Labels.** Each live alert in view gets a name chip ("FLOOD", "HEAT"), like the searched area's own areas: the most serious first, one per alert — but neighbouring alerts of the same type (for weather statements: about the same thing), whose areas touch or overlap (judged by the boxes around their zones; each weather office issues its own, so a heat wave can be five Heat Advisories side by side), share one chip, so the chips name more kinds of alert — and never on top of another chip, the alert banner, an open station panel, the search circle's label or the map's buttons (so a zoomed-out view shows the main ones, up to 30). Each chip sits inside its own area — at the roomiest spot within the outline, not the middle of a box, which for a scattered or curved area can fall on a neighbour — and one that won't fit there tries other spots inside it before giving up; it leads with a small swatch of the area's colour on the map, so neighbouring areas (a purple Freeze Warning beside a blue Frost Advisory) can't be confused. A chip on a sliver of an area at the edge of the view is moved in so it shows whole.
- **The banner follows the view.** While live alerts are on, the alert banner lists the alerts drawn in the map view ("28 alerts in view · …") and updates as you pan or zoom, without a new search; each alert's places and full NWS text come from its NWS record, loaded in the background (a few at a time) while the list is open (a statement's also while it is folded, for its label on the map). Switching live alerts off brings back the searched place's own alerts.
- While live alerts are on, the searched area's own alert areas (Tier 2) are hidden so nothing is drawn twice; the station rings (Tier 3) still describe the searched place. In pin mode, tapping an alert area places the pin as usual.

### Refresh & resilience

Alerts move fast, so they are **re-fetched every 2 minutes** while a location stays loaded (paused while the app is in the background, with an immediate catch-up when it returns). Point feeds are cached per coordinate and regional feeds per state (or group of states) for 90 seconds — short enough that every 2-minute tick gets fresh data, long enough to share one request between overlapping lookups. NWS test and exercise messages are filtered out, and so are cancellation notices (which NWS keeps in its "active" feed under the original event name until the original end time), so only alerts actually in force are shown. Two refinements keep the experience stable:

- **No needless redraws.** Each refresh is compared (by alert id) against what's already on screen; if nothing has changed, the banner, map areas, and any open popup are left exactly as you left them — a banner you collapsed or a card you expanded is never reset out from under you on the next tick.
- **Failure-tolerant.** A timed-out or unreachable alert feed is treated as "temporarily unknown" rather than "no alerts", so the alerts currently on screen stay put and the next tick simply retries — a brief network hiccup never blanks an active warning. During a longer outage, an alert is still removed once its own end time has passed. (On the very first load with no prior data, nothing is shown until the feed responds.) A search that fails before loading new stations (unknown ZIP or address, denied location) leaves the current area — and its alerts — in place, even one that is still loading; the toast explains the error while the status bar keeps describing that area (still loading, then its station count — or its own error if it fails).

---

## URL Query Parameters

Every successful search updates the page URL, making results **bookmarkable and shareable**. Input that can't be resolved (invalid coordinates, unknown ZIP or address) leaves the URL — and the area on the map — unchanged. A link with non-numeric `lat`/`long` (and no `addr`) shows "This link has invalid coordinates", and a malformed `zip` shows "This link has an invalid ZIP code", instead of being searched as an address; and `station` ids are trimmed and upper-cased.

| Parameter | Example | Description |
|---|---|---|
| `lat` + `long` | `?lat=39.7392&long=-104.9903` | Coordinate search |
| `zip` | `?zip=80202` | ZIP code search |
| `addr` | `?addr=300%20E%20Green%20St%2C%20Pasadena%2C%20CA` | Address search. The app also writes the spot it found (`&lat=…&long=…`), so the link opens the same place for everyone; without them the address is looked up |
| `station` | `?station=KDEN` | Direct station lookup |

### `?station=KDEN`

When the `station` parameter is present:
1. The latest observation and the station's own record are fetched from the NOAA API together.
2. The station record's exact location is used to pan the map and place the marker (the observation's location is rounded, sometimes ~2 km off, and is only a fallback).
3. A station marker is plotted and the info popup opens immediately.
4. Live refresh starts automatically.
5. Active [dangerous-weather alerts](#dangerous-weather-alerts) for the station's location are loaded too — banner plus a danger ring on the marker if it sits inside a warning polygon.

This parameter takes priority over all others.

---

## Progressive Web App (PWA)

WX.MAP ships a Web App Manifest (`manifest.json`) and a Service Worker (`sw.js`), making it installable and offline-capable with user-controlled update delivery.

### Installing

In a supporting browser (Chrome, Edge, Firefox on Android, Safari on iOS and macOS):
- **Desktop:** Click the install icon in the address bar, or go to browser menu → "Install WX.MAP".
- **Mobile:** Use "Add to Home Screen" from the browser share menu.

Once installed, the app opens in a standalone window without the browser chrome.

> **Hosting note:** the manifest's `"id": "./"` resolves to the site's origin root (the spec resolves `id` against the origin, not the folder). Host WX.MAP on its own origin — not as one of several apps under, say, `username.github.io/…` — or another installed app on that origin with the same id would be treated as the same app. Changing the id later makes existing installs count as a different app, so it is kept stable.

### Caching strategy

The service worker uses a hybrid strategy tuned for a single-file app:

| Request | Strategy | Why |
|---|---|---|
| HTML document (navigation to `index.html` or the app folder) | **App-shell cache** | Keeps `index.html` on the same installed release as its Leaflet code/styles; bookmarked `?lat=…` links all use the one canonical cached document. Navigations to any other page go to the network. |
| Declared same-origin shell assets (`manifest.json`, vendored Leaflet, license notice) | **Cache-first** | Required map code, styles, and third-party notice are installed atomically with the document |
| Other same-origin requests | **Pass-through** | Future dynamic or private responses cannot be cached accidentally |
| Cross-origin (NOAA API, OSM tiles, Google Fonts) | **Pass-through** | Never cached — live data and third-party assets always go straight to the network |

The first uncontrolled visit uses the network. Once installed, a release stays internally consistent until its complete replacement shell is ready and the user accepts it.

### Updates

WX.MAP is versioned by a single `APP_VERSION` constant that is woven into the service worker's cache name (`wxmap-weather-stations-v<version>`). Because bumping it changes `sw.js` itself, the browser detects the new worker even when a release only touches `index.html`.

1. `sw.js` is registered with `updateViaCache: 'none'`, so the browser always byte-checks it against the network rather than trusting the HTTP cache.
2. The app re-checks for a new worker on a 30-minute timer **and every time it regains focus/visibility** (throttled to once a minute) — so reopening a long-lived installed PWA pulls any pending update promptly.
3. The complete shell is precached atomically. If any required file is unavailable, installation fails and the last known-good release remains active.
4. When a changed worker is ready, it **waits** until you accept it or close every WX.MAP window — the running session is never disrupted mid-use.
5. An **"App update available"** banner slides down from the top with **REFRESH NOW** / **Dismiss**.
6. **REFRESH NOW** tells the waiting worker to take over and reloads once. **Dismiss** leaves the current interaction and release untouched. Accepting the update in one window reloads every other open WX.MAP window that was running the old release, because they all switch to the new release together. (A window opened with a hard reload — `Ctrl+Shift+R` — already loaded straight from the network, so it only reloads when you accept the update in that window.)
7. Caches from previous WX.MAP versions are purged automatically on activation; unrelated same-origin caches are left alone.

> **Releasing a new version:** bump `APP_VERSION` in `sw.js` (and the matching `APP_VERSION_FALLBACK` in `index.html`) so the update flow fires and the version badge reflects the new build.

### Version badge

A small **`vX.Y.Z`** badge sits in the **bottom-left corner** showing which build is running. The value is reported by the **active service worker** — the page requests it over a `GET_VERSION` message — so it flips to the new number the instant an update takes over, a visible confirmation that the update actually applied. Before any worker controls the page, a fallback constant is shown so the badge is never blank. The badge sits just below the map zoom control; tapping or clicking it opens this project's GitHub repository in a new tab (so an installed app stays open).

### Offline support

The app shell (`index.html`, `manifest.json`, vendored Leaflet assets, and Leaflet's license notice) is precached on first load, so the interface, map controls, and required third-party notice remain available offline. Live map tiles and weather/geocoding data still require a connection: those cross-origin requests are not cached and fail gracefully when offline. (Live-alert outlines are the one exception: the last 15 minutes of them are kept in IndexedDB, so they can still show offline.)

---

## Architecture

WX.MAP is a **no-build app with no package-manager dependencies**. All custom UI and logic live in `index.html`; pinned Leaflet assets are stored alongside it so application startup does not depend on a CDN.

```
weather-stations/
├── index.html                      (the whole app)
│   ├── <head>
│   │   ├── manifest link (added by script, skipped on file://) → manifest.json
│   │   ├── inline SVG favicon, apple-touch-icon link → images/apple-touch-icon.png
│   │   ├── Google Fonts                (Space Mono, Syne — CDN)
│   │   └── Leaflet CSS                 (vendored)
│   ├── <body>
│   │   ├── Header                  (logo, search bar + #addr-suggest, drag-pin / touch tap-pin, FIND,
│   │   │                            status badge, #now-wx weather now, #forecast-btn)
│   │   ├── #pin-ghost              (follows cursor during drag)
│   │   ├── <main>
│   │   │   ├── #tap-place-banner   (shown while tap/click-to-place is armed)
│   │   │   ├── #alert-banner       (active NWS watches/warnings — before the map in tab order)
│   │   │   ├── #map                (Leaflet map container — also holds alert area polygons)
│   │   │   ├── #map-overlay        (loading spinner)
│   │   │   ├── #popup-panel        (station info / mobile bottom sheet)
│   │   │   └── #fab-locate         (GPS floating action button)
│   │   ├── #app-version           (bottom-left version badge, links to GitHub)
│   │   ├── #toast                 (error / info notifications)
│   │   ├── #forecast-dialog       (7 DAYS / HOURLY forecast)
│   │   ├── #update-banner          (slides down when a new version is ready)
│   │   └── <script>
│   │       ├── Leaflet JS              (vendored)
│   │       ├── SW registration + update flow + version badge + install-prompt logging
│   │       └── Application script      (vanilla JS)
│   │           ├── Map initialisation
│   │           ├── Application state
│   │           ├── UI helpers
│   │           ├── Refresh-interval editor
│   │           ├── Input-type detection
│   │           ├── Geocoding (ZIP via Nominatim / address via Nominatim + Photon, suggestions via Photon)
│   │           ├── Legacy API-key cleanup
│   │           ├── NOAA Weather API
│   │           ├── Unit conversion
│   │           ├── Popup renderer
│   │           ├── Station refresh loop
│   │           ├── Panel open / close
│   │           ├── Marker management
│   │           ├── loadStationsAt pipeline
│   │           ├── Dangerous-weather alerts  (banner + map area polygons + per-station ring)
│   │           ├── Live alerts               (every alert in view, colour key, RADIUS and fold buttons)
│   │           ├── Forecast + weather now    (NWS, sun times, Open-Meteo)
│   │           ├── URL helpers
│   │           ├── doSearch dispatcher
│   │           ├── Draggable pin + tap/click-to-place
│   │           ├── Locate Me (Geolocation API)
│   │           ├── URL auto-trigger
│   │           └── Mobile enhancements (bottom-sheet height + swipe-to-dismiss)
├── sw.js                           (service worker — caching + updates)
├── manifest.json                   (Web App Manifest — install metadata)
├── leaflet.js / leaflet.css        (pinned Leaflet 1.9.4 code and styles)
├── leaflet.js.map                  (Leaflet debugging source map)
├── images/                         (Leaflet layer/default-marker images, the iOS home-screen icon)
├── tests/quality.test.mjs          (dependency-free regression checks)
├── docs/                           (this guide, and the README's screenshots)
└── LEAFLET-LICENSE.txt             (Leaflet license)
```

---

## Data Sources & APIs

| Service | Purpose | Key required |
|---|---|---|
| [NOAA Weather.gov](https://api.weather.gov/) | Station list, live observations, 7-day and hourly forecasts (and the current hour's chance of precipitation), active alerts, alert-area zone geometry | No |
| [NOAA watch/warning/advisory map service](https://mapservices.weather.noaa.gov/eventdriven/rest/services/WWA/watch_warn_adv/MapServer) | Live alerts: every alert area inside the map view, one request per view | No |
| [Nominatim (OpenStreetMap)](https://nominatim.openstreetmap.org/) | ZIP → coordinates; house-numbered address → coordinates (+ fallback for other addresses) | No |
| [Photon (komoot)](https://photon.komoot.io/) | Address suggestions while typing; other addresses → coordinates (+ ZIP and house-number fallback) | No |
| [Open-Meteo](https://open-meteo.com/) | Forecast air quality (US AQI) and sea-level pressure, sent the searched point rounded to ~11 km | No |
| [OpenStreetMap Tile Servers](https://tile.openstreetmap.org/) | Map tiles | No |
| [Google Fonts](https://fonts.google.com/) | Space Mono and Syne typefaces (system fonts until they load) | No |
| [Browser Geolocation API](https://developer.mozilla.org/en-US/docs/Web/API/Geolocation_API) | Device GPS | User permission |

> **Resilience:** every network request (geocoding and weather) is capped by a **15-second timeout** (8 seconds for the Nominatim ZIP and address lookups, so their Photon fallback still answers promptly, and for suggestions and the Open-Meteo air and pressure data; 4 seconds for the optional exact-location lookup of a `?station=` link) — a slow or unreachable API aborts cleanly instead of leaving the app stuck "loading": a search shows an error toast, while alerts, the rain chance and the forecast keep what they have, leave it out or offer **Try again**. Rapid repeat searches are generation-guarded, so a slow earlier request can never overwrite the results of a newer one.

---

## Offline Support

| Scenario | Behaviour |
|---|---|
| First visit (online) | App shell precached by the service worker |
| Repeat visit (online) | Installed app shell loads consistently from cache; weather data is fetched live |
| New version deployed | Complete replacement shell installs in the background; the update banner appears, and the new version starts when you press **REFRESH NOW** — or by itself the next time the app opens after every WX.MAP window was closed |
| Visit while offline | Shell served from cache; map tiles stay blank and weather fetches fail gracefully (live-alert outlines under 15 minutes old are still drawn) |
| `?station=` param offline | Station data fetch fails; error toast shown |

---

## Quality Checks

The repository includes dependency-free regression tests using Node's built-in test runner:

```bash
node --test
```

These checks cover inline-script syntax, HTML identifier/ARIA integrity, manifest and version consistency, atomic service-worker installation/routing/cache isolation, vendored Leaflet assets, alert-popup overlap/dismissal/readability contracts, warning-polygon holes, URL encoding, key-less US-only address lookup and suggestions, sun times against the US Naval Observatory, the wide-screen forecast week, alert-text unwrapping, and stale-response guards.

---

## Browser Compatibility

| Feature | Chrome | Firefox | Edge | Safari |
|---|---|---|---|---|
| Map + search | ✅ | ✅ | ✅ | ✅ (Safari 14.1+ / iOS 14.5+) |
| Forecast | ✅ | ✅ | ✅ | ✅ (Safari 15.4+ / iOS 15.4+) |
| Live alerts | ✅ | ✅ | ✅ | ✅ (Safari 15.4+ / iOS 15.4+) |
| Draggable pin | ✅ | ✅† | ✅ | ✅ |
| Locate Me (GPS) | ✅* | ✅* | ✅* | ✅* |
| Service Worker (PWA) | ✅ | ✅ | ✅ | ✅ (iOS 11.3+) |
| Install UI | ✅ | Android / desktop extension | ✅ | ✅ (Add to Home Screen / Add to Dock) |

\* Requires HTTPS or localhost. Denied in `file://` context on most browsers.

† Older Firefox versions may not start a drag from a button. Clicking the 📍 button and then the map (click-to-place) works in every browser.
