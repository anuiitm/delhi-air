"use strict";
const $ = id => document.getElementById(id);
const connPill = $("connectionPill");
const connText = $("connectionText");
const refreshBtn = $("refreshBtn");
const rangeButtons = [...document.querySelectorAll("[data-hours]")];
const metricButtons = [...document.querySelectorAll("[data-metric]")];
const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const IST_OFFSET = 330 * 60000;
const MINUTE = 60000;

const prefs = loadPrefs();
let selectedHours = [1, 6, 24, 168].includes(prefs.hours) ? prefs.hours : 24;
let selectedMetric = prefs.metric === "pm" ? "pm" : "aqi";
let series = null; // { start, end, hours, spans } behind the chart
let chart = null;  // geometry of the drawn chart, used by the hover layer
let purifierState = null;
let purifierRequest = null;
let powerBusy = false;
let modeBusy = false;
let speedBusy = false;
let speedEditing = false;

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem("delhi-air-prefs")) || {}; } catch { return {}; }
}
function savePrefs() {
  try { localStorage.setItem("delhi-air-prefs", JSON.stringify({ hours: selectedHours, metric: selectedMetric })); } catch {}
}

function xiaomiIndicator(value) {
  if (value <= 35) return "Green";
  if (value <= 75) return "Yellow";
  if (value <= 150) return "Orange";
  return "Red";
}
// CPCB National AQI categories and health impacts.
const AQI_BANDS = [
  { max: 50, label: "Good", cls: "good", advice: "Minimal impact." },
  { max: 100, label: "Satisfactory", cls: "satisfactory", advice: "May cause minor breathing discomfort to sensitive people." },
  { max: 200, label: "Moderate", cls: "moderate", advice: "May cause breathing discomfort to people with lung disease such as asthma, and discomfort to people with heart disease, children and older adults." },
  { max: 300, label: "Poor", cls: "poor", advice: "May cause breathing discomfort to most people on prolonged exposure, and discomfort to people with heart disease." },
  { max: 400, label: "Very poor", cls: "verypoor", advice: "May cause respiratory illness on prolonged exposure. Effects may be more pronounced in people with lung and heart diseases." },
  { max: 500, label: "Severe", cls: "severe", advice: "Affects healthy people and seriously impacts those with existing lung or heart disease, even during light physical activity." },
];
function lerp(ylo, yhi, xlo, xhi, x) {
  return ((x - xlo) / (xhi - xlo)) * (yhi - ylo) + ylo;
}
// India National AQI (CPCB) PM2.5 sub-index: interpolate within the µg/m³ breakpoint band.
function pm25_aqi(pm25) {
  const c = pm25;
  const a = c < 0 ? 0
    : c <=  30 ? lerp(  0,  50,   0,  30, c)
    : c <=  60 ? lerp( 50, 100,  30,  60, c)
    : c <=  90 ? lerp(100, 200,  60,  90, c)
    : c <= 120 ? lerp(200, 300,  90, 120, c)
    : c <= 250 ? lerp(300, 400, 120, 250, c)
    : c <= 380 ? lerp(400, 500, 250, 380, c)
    : 500; // the index tops out at 500
  return Math.round(a);
}
function aqiBand(aqi) {
  return aqi === null ? null : AQI_BANDS.find(b => aqi <= b.max);
}
// Chart measures. Ticks are the category breakpoints, so gridlines mark where the colour changes.
const METRICS = {
  aqi: { name: "AQI", ticks: [50, 100, 200, 300, 400, 500], cap: 500, of: pm => pm25_aqi(pm) },
  pm: { name: "PM2.5", ticks: [30, 60, 90, 120, 250, 380], cap: Infinity, of: pm => pm },
};

const dateFmt = opts => new Intl.DateTimeFormat("en-IN", { timeZone: TIMEZONE, hour12: true, ...opts });
const FMT_FULL = dateFmt({ day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const FMT_CLOCK = dateFmt({ hour: "numeric", minute: "2-digit" });
const fmtNum = v => Number(v).toLocaleString("en-IN", { maximumFractionDigits: 1 });
const pct = share => share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;
function fmtTime(iso) {
  if (!iso) return "Not available";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Not available";
  return FMT_FULL.format(date);
}
function fmtDuration(ms) {
  const mins = Math.round(ms / MINUTE), h = Math.floor(mins / 60), m = mins % 60;
  if (h >= 48) return `${Math.floor(h / 24)} d ${h % 24} h`;
  return h ? (m ? `${h} h ${m} m` : `${h} h`) : `${m} m`;
}
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function createSVG(tag, attrs={}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key,value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}
function svgText(text, attrs) {
  const node = createSVG("text", attrs);
  node.textContent = text;
  return node;
}
const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

async function jsonFetch(path, options = {}) {
  if (globalThis.airPortal) return globalThis.airPortal.request(path, options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(path, { ...options, cache:"no-store", signal:controller.signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Server response ${response.status}`);
    return data;
  } finally { clearTimeout(timer); }
}
function setConnection(label, cls) {
  connText.textContent = label;
  connPill.className = `pill ${cls}`;
}

// ---- Gauge: 0–500 over a 240° arc, one segment per category ----
const GAUGE = { cx: 160, cy: 146, r: 112, sweep: 120 };
const gaugeAngle = aqi => -GAUGE.sweep + (Math.min(Math.max(aqi, 0), 500) / 500) * 2 * GAUGE.sweep;
function polar(angle, r) {
  const rad = angle * Math.PI / 180;
  return [GAUGE.cx + r * Math.sin(rad), GAUGE.cy - r * Math.cos(rad)];
}
function buildGauge() {
  const svg = $("gauge");
  AQI_BANDS.forEach((band, i) => {
    const a0 = gaugeAngle(i ? AQI_BANDS[i - 1].max : 0) + (i ? 0.9 : 0);
    const a1 = gaugeAngle(band.max) - (i < AQI_BANDS.length - 1 ? 0.9 : 0);
    const [x0, y0] = polar(a0, GAUGE.r), [x1, y1] = polar(a1, GAUGE.r);
    svg.append(createSVG("path", { d: `M ${x0} ${y0} A ${GAUGE.r} ${GAUGE.r} 0 0 1 ${x1} ${y1}`, class: "gauge-seg", "data-aqi": band.cls }));
  });
  [0, 50, 100, 200, 300, 400, 500].forEach(v => {
    const a = gaugeAngle(v), [x, y] = polar(a, GAUGE.r + 22);
    const anchor = Math.abs(a) < 20 || Math.abs(a) > 100 ? "middle" : a < 0 ? "end" : "start";
    svg.append(svgText(String(v), { x, y: y + 4, "text-anchor": anchor, class: "gauge-tick" }));
  });
  const needle = createSVG("g", { id: "gaugeNeedle", class: "gauge-needle" });
  needle.append(createSVG("circle", { cx: GAUGE.cx, cy: GAUGE.cy - GAUGE.r, r: 10, class: "gauge-marker" }));
  svg.append(needle);
}

function renderNow(value) {
  const aqi = value === null ? null : pm25_aqi(value);
  const band = aqiBand(aqi);
  const index = band ? AQI_BANDS.indexOf(band) : -1;
  document.body.dataset.aqi = band ? band.cls : "none";
  $("aqiValue").textContent = aqi === null ? "—" : String(aqi);
  $("aqiCategory").textContent = band ? band.label : "Sensor unavailable";
  $("aqiAdvice").textContent = band ? band.advice : "The purifier isn't reporting PM2.5 right now.";
  $("pmValue").textContent = value === null ? "—" : fmtNum(value);
  $("xiaomiText").textContent = `PM2.5 indicator: ${value === null ? "—" : xiaomiIndicator(value)}`;
  document.querySelectorAll(".gauge-seg").forEach((seg, i) => seg.classList.toggle("is-on", i <= index));
  if (aqi !== null) $("gaugeNeedle").style.transform = `rotate(${gaugeAngle(aqi)}deg)`;
  document.querySelectorAll("#scaleBody tr").forEach(row => row.classList.toggle("is-current", !!band && row.dataset.aqi === band.cls));
  document.title = band ? `AQI ${aqi} · ${band.label} — Delhi Air` : "Delhi Air — Air at home";
}
async function loadCurrent() {
  refreshBtn.disabled = true;
  try {
    const data = await jsonFetch("/api/current");
    const value = data.available ? data.value : null;
    renderNow(value);
    $("lastReport").textContent = fmtTime(data.reported_at);
    const minutesOld = data.reported_at ? (Date.now() - new Date(data.reported_at).getTime()) / 60000 : Infinity;
    if (data.available && Number.isFinite(minutesOld) && minutesOld < 15) {
      setConnection("Connected", "ok");
    } else if (data.available) {
      setConnection("Last known reading", "loading");
    } else {
      setConnection("Sensor unavailable", "error");
    }
  } catch(err) {
    renderNow(null);
    setConnection("Connection error", "error");
    $("lastReport").textContent = err.message;
  } finally { refreshBtn.disabled = false; }
}

// ---- Purifier ----
function powerStatus(text, error = false) {
  $("powerStatus").textContent = text;
  $("powerStatus").hidden = !text;
  $("powerStatus").classList.toggle("is-error", error);
}
function renderPowerControls() {
  const power = purifierState?.power;
  const toggle = $("powerToggle");
  const available = power === "on" || power === "off";
  toggle.disabled = powerBusy || modeBusy || speedBusy || !available;
  toggle.setAttribute("aria-checked", String(power === "on"));
  toggle.setAttribute("aria-busy", String(powerBusy));
  toggle.title = available ? `Turn purifier ${power === "on" ? "off" : "on"}` : "Power status unavailable";
  $("powerToggleLabel").textContent = available ? (power === "on" ? "On" : "Off") : "—";
}
$("powerToggle").addEventListener("click", togglePower);
function togglePower() {
  const power = purifierState?.power;
  if (power === "on" || power === "off") return changePower(power === "on" ? "off" : "on");
}
async function changePower(power) {
  if (!["on", "off"].includes(power) || powerBusy || modeBusy || speedBusy ||
      !["on", "off"].includes(purifierState?.power) || purifierState.power === power) return;
  speedEditing = false;
  powerBusy = true;
  renderModeControls();
  powerStatus(`Turning purifier ${power}…`);
  let message, failed = false;
  try {
    await jsonFetch("/api/purifier/power", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ power }),
    });
    const confirmed = await confirmPurifier(data => data.power === power);
    message = confirmed ? `Purifier is ${power}.` : `${power === "on" ? "On" : "Off"} request sent. Waiting for the purifier to report the change.`;
  } catch (error) {
    await loadPurifier();
    message = error.name === "AbortError" ? "Could not confirm the change. Check the power status before trying again." : error.message;
    failed = true;
  } finally {
    powerBusy = false;
    renderModeControls();
    powerStatus(message, failed);
  }
}
function modeStatus(text, error = false) {
  $("modeStatus").textContent = text;
  $("modeStatus").classList.toggle("is-error", error);
}
function renderModeControls() {
  const mode = purifierState?.mode;
  const options = mode?.options || [];
  const controls = $("modeControls");
  // Keep existing buttons in place so refreshing doesn't move keyboard focus.
  if (controls.dataset.options !== JSON.stringify(options)) {
    controls.replaceChildren(...options.map(option => {
      const button = el("button", "", option);
      button.type = "button";
      button.dataset.mode = option;
      button.addEventListener("click", () => changeMode(option));
      return button;
    }));
    controls.dataset.options = JSON.stringify(options);
  }
  controls.setAttribute("aria-busy", String(modeBusy));
  controls.querySelectorAll("button").forEach(button => {
    button.disabled = powerBusy || modeBusy || speedBusy || !mode?.available;
    button.setAttribute("aria-pressed", String(mode?.available && button.dataset.mode === mode.value));
  });
  renderPowerControls();
  renderSpeedControls();
}
function speedStatus(text, error = false) {
  $("speedStatus").textContent = text;
  $("speedStatus").classList.toggle("is-error", error);
}
function showSpeedValue(level) {
  $("manualSpeedValue").textContent = `Level ${fmtNum(level)} / ${fmtNum(purifierState.speed.max)}`;
  $("manualSpeed").setAttribute("aria-valuetext", `Level ${fmtNum(level)} of ${fmtNum(purifierState.speed.max)}`);
}
function renderSpeedControls() {
  const manual = purifierState?.speed?.always_visible || (purifierState?.mode.available && purifierState.mode.value === "Manual");
  const speed = purifierState?.speed;
  const slider = $("manualSpeed");
  $("manualSpeedControl").hidden = !manual;
  $("manualSpeedControl").setAttribute("aria-busy", String(speedBusy));
  slider.disabled = !manual || !speed?.available || powerBusy || modeBusy || speedBusy;
  if (!manual) speedEditing = false;
  if (speed?.available) {
    slider.min = speed.min;
    slider.max = speed.max;
    slider.step = speed.step;
    if (!speedEditing && !speedBusy) {
      slider.value = speed.value;
      showSpeedValue(speed.value);
    }
  } else {
    speedEditing = false;
    $("manualSpeedValue").textContent = "—";
    slider.removeAttribute("aria-valuetext");
  }
  if (!speedBusy && !speedEditing) {
    speedStatus(speed?.available ? (speed.zero_is_off ? "Drag or use the arrow keys. Level 0 turns this fan off." : "Drag or use the arrow keys to adjust.") : "Fan speed isn't available from the purifier.", !speed?.available);
  }
}
$("manualSpeed").addEventListener("input", () => {
  if ($("manualSpeed").disabled) return;
  speedEditing = true;
  showSpeedValue(Number($("manualSpeed").value));
  speedStatus("Release to apply.");
});
$("manualSpeed").addEventListener("change", () => changeSpeed(Number($("manualSpeed").value)));
$("manualSpeed").addEventListener("pointercancel", () => { speedEditing = false; renderSpeedControls(); });
function renderPurifier(data) {
  purifierState = data;
  const power = data.power;
  $("purifierPower").textContent = power === "on" ? "Running" : power === "off" ? "Switched off" : "Status unavailable";
  $("purifierPower").dataset.power = power || "unknown";
  if (!powerBusy) powerStatus(power === null ? "Power control is unavailable. Check the purifier's connection." : "", power === null);
  renderModeControls();
  if (!modeBusy) {
    modeStatus(data.mode.available
      ? `Current mode: ${data.mode.value}.${power === "off" ? " Purifier is switched off." : ""}`
      : "No mode control available for this selection.", !data.mode.available);
  }
  const filter = data.filter;
  const percent = filter.remaining_percent;
  $("filterPercent").textContent = percent === null ? "—" : `${fmtNum(percent)}%`;
  $("filterLabel").textContent = percent === null ? "Not reported" : "remaining";
  $("filterProgress").hidden = percent === null;
  if (percent !== null) $("filterProgress").value = percent;
  $("filterDays").textContent = filter.days_left === null ? "—" : fmtNum(filter.days_left);
  $("filterHours").textContent = filter.hours_used === null ? "—" : fmtNum(filter.hours_used);
  $("filterCondition").textContent = percent === null || percent > 10 ? "" : percent === 0 ? "Replace filter" : "Replace soon";
  const hasFilter = Object.values(filter).some(value => value !== null);
  $("filterNote").textContent = hasFilter ? "Estimated by the purifier. Actual life depends on use." : "Filter data isn't available from the purifier.";
  $("filterNote").classList.remove("is-error");
}
async function loadPurifier() {
  if (purifierRequest) return purifierRequest;
  purifierRequest = (async () => {
    try {
      const data = await jsonFetch("/api/purifier");
      renderPurifier(data);
      return data;
    } catch (error) {
      renderPurifier({ mode: { value: null, options: purifierState?.mode.options || [], available: false }, power: null, speed: null,
        filter: { remaining_percent: null, days_left: null, hours_used: null } });
      if (!modeBusy) modeStatus(error.message, true);
      if (!powerBusy) powerStatus(error.message, true);
      $("filterNote").textContent = "Can't refresh filter status. Check the connection and try Refresh.";
      $("filterNote").classList.add("is-error");
      return null;
    }
  })();
  try { return await purifierRequest; }
  finally { purifierRequest = null; }
}
async function changeMode(mode) {
  if (powerBusy || modeBusy || speedBusy || !purifierState?.mode.available || purifierState.mode.value === mode) return;
  speedEditing = false;
  modeBusy = true;
  renderModeControls();
  modeStatus(`Setting ${mode}…`);
  let message, failed = false;
  try {
    await jsonFetch("/api/purifier/mode", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode }),
    });
    const confirmed = await confirmPurifier(data => data.mode.available && data.mode.value === mode);
    message = confirmed ? `Mode set to ${mode}.` : `Sent ${mode}. Waiting for the purifier to report the change.`;
  } catch (error) {
    await loadPurifier();
    message = error.name === "AbortError" ? "Could not confirm the change. Check the current mode before trying again." : error.message;
    failed = true;
  } finally {
    modeBusy = false;
    renderModeControls();
    modeStatus(message, failed);
  }
}
async function confirmPurifier(matches) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 750));
    const data = await loadPurifier();
    if (!data) break;
    if (matches(data)) return true;
  }
  return false;
}
async function changeSpeed(level) {
  speedEditing = false;
  if (powerBusy || modeBusy || speedBusy || (!purifierState?.speed?.always_visible && (!purifierState?.mode.available || purifierState.mode.value !== "Manual")) ||
      !purifierState.speed?.available || !Number.isFinite(level) || purifierState.speed.value === level) {
    renderSpeedControls();
    return;
  }
  speedBusy = true;
  renderModeControls();
  speedStatus(`Setting level ${fmtNum(level)}…`);
  let message, failed = false;
  try {
    await jsonFetch("/api/purifier/speed", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ level }),
    });
    const confirmed = await confirmPurifier(data => data.speed?.available && data.speed.value === level);
    message = confirmed ? `Fan speed set to level ${fmtNum(level)}.` : "Speed sent. Waiting for the purifier to report the change.";
  } catch (error) {
    await loadPurifier();
    message = error.name === "AbortError" ? "Could not confirm the change. Check the current speed before trying again." : error.message;
    failed = true;
  } finally {
    speedBusy = false;
    renderModeControls();
    speedStatus(message, failed);
  }
}

// ---- History ----
// Home Assistant records a state when it changes; each state holds until the next one.
// Spans make that explicit, clipped to the window, with v === null while the sensor was offline.
function buildSeries(raw, hours) {
  const end = Date.now(), start = end - hours * 3600000;
  const pts = raw
    .map(p => ({ t: new Date(p.time).getTime(), v: p.value === null ? null : Number(p.value) }))
    .filter(p => Number.isFinite(p.t) && (p.v === null || Number.isFinite(p.v)))
    .sort((a, b) => a.t - b.t);
  const spans = pts
    .map((p, i) => ({ t0: Math.max(p.t, start), t1: Math.min(i + 1 < pts.length ? pts[i + 1].t : end, end), v: p.v }))
    .filter(s => s.t1 > s.t0);
  return { start, end, hours, spans };
}
function clipSpans(spans, lo, hi) {
  return spans.map(s => ({ t0: Math.max(s.t0, lo), t1: Math.min(s.t1, hi), v: s.v })).filter(s => s.t1 > s.t0);
}
// Time-weighted, so a reading that held for hours counts for hours.
function summarize(spans) {
  let total = 0, weighted = 0, min = Infinity, max = -Infinity;
  const byBand = new Map();
  for (const s of spans) {
    if (s.v === null) continue;
    const d = s.t1 - s.t0, cls = aqiBand(pm25_aqi(s.v)).cls;
    total += d; weighted += s.v * d;
    min = Math.min(min, s.v); max = Math.max(max, s.v);
    byBand.set(cls, (byBand.get(cls) || 0) + d);
  }
  return total ? { avg: weighted / total, min, max, total, byBand } : null;
}
async function fetchSeries(hours) {
  const data = await jsonFetch(`/api/history?hours=${hours}`);
  return buildSeries(data.points, hours);
}
async function loadHistory() {
  const hours = selectedHours;
  $("chartWrap").classList.add("is-loading");
  if (!series) $("historyNotice").textContent = "Loading history…";
  try {
    const result = await fetchSeries(hours);
    if (hours !== selectedHours) return;
    series = result;
    renderHistory();
    if (hours === 24) renderDaily(result);
  } catch(err) {
    if (hours !== selectedHours) return;
    series = null;
    renderHistory(`History unavailable: ${err.message}`);
  } finally {
    if (hours === selectedHours) $("chartWrap").classList.remove("is-loading");
  }
  if (hours !== 24) fetchSeries(24).then(renderDaily, () => {});
}
function renderDaily(s) {
  const sum = summarize(s.spans);
  const aqi = sum ? pm25_aqi(sum.avg) : null, band = aqiBand(aqi);
  $("dailyTile").dataset.aqi = band ? band.cls : "none";
  $("aqi24").textContent = aqi === null ? "—" : String(aqi);
  if (!sum) $("aqi24Text").textContent = "No readings in 24 hours";
  else if (sum.total < 18 * 3600000) $("aqi24Text").textContent = `${band.label} · ${fmtDuration(sum.total)} of data`;
  else $("aqi24Text").textContent = `${band.label} · ${fmtNum(sum.avg)} µg/m³`;
}
function renderHistory(error) {
  $("historyTitle").textContent = `${METRICS[selectedMetric].name} over time`;
  hideTooltip();
  const sum = series && summarize(series.spans);
  if (error || !sum) {
    chart = null;
    $("chart").replaceChildren();
    $("historyNotice").textContent = error || (series && series.spans.length
      ? "The sensor was offline for this whole period."
      : "No readings saved for this period.");
  } else {
    const readings = series.spans.filter(s => s.v !== null).length;
    const offline = series.spans.filter(s => s.v === null).reduce((total, s) => total + s.t1 - s.t0, 0);
    $("historyNotice").textContent = [
      `${readings} reading${readings === 1 ? "" : "s"}`,
      offline >= MINUTE ? `sensor offline ${fmtDuration(offline)}` : null,
      "Hover or use the arrow keys to see readings",
    ].filter(Boolean).join(" · ");
    drawChart();
  }
  renderStats(sum);
  renderBands(sum);
  renderTable();
}

const X_STEPS = { 1: [10, 15, 30], 6: [60, 120], 24: [180, 240, 360], 168: [1440, 2880] }; // minutes
function drawChart() {
  const host = $("chart");
  host.replaceChildren();
  const metric = METRICS[selectedMetric];
  const { start, end, spans, hours } = series;
  drawnWidth = Math.round(host.clientWidth);
  const W = Math.max(280, drawnWidth), H = W < 560 ? 230 : 280;
  const L = 42, R = 12, T = 12, B = 30, plotW = W - L - R, plotH = H - T - B;
  const peak = Math.max(...spans.filter(s => s.v !== null).map(s => metric.of(s.v)));
  const yMax = Math.min(metric.cap, Math.max(metric.ticks[1],
    metric.ticks.find(t => t >= peak * 1.05) ?? Math.ceil(peak * 1.08 / 50) * 50));
  const x = t => L + ((t - start) / (end - start)) * plotW;
  const y = v => T + (1 - Math.min(v, yMax) / yMax) * plotH;
  const crisp = v => Math.round(v) + 0.5;
  const svg = createSVG("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true" });

  // Line and area take the category colour of the band they sit in.
  const defs = createSVG("defs");
  const grad = createSVG("linearGradient", { id: "bandGrad", gradientUnits: "userSpaceOnUse", x1: 0, x2: 0, y1: y(0), y2: y(yMax) });
  AQI_BANDS.forEach((band, i) => {
    const lo = i ? metric.ticks[i - 1] : 0, hi = i < AQI_BANDS.length - 1 ? metric.ticks[i] : Infinity;
    if (lo >= yMax) return;
    const color = cssVar(`--aqi-${band.cls}`);
    grad.append(createSVG("stop", { offset: lo / yMax, "stop-color": color }));
    grad.append(createSVG("stop", { offset: Math.min(hi, yMax) / yMax, "stop-color": color }));
  });
  defs.append(grad);
  svg.append(defs);

  spans.filter(s => s.v === null).forEach(s => {
    const x0 = x(s.t0), x1 = x(s.t1);
    svg.append(createSVG("rect", { x: x0, y: T, width: Math.max(1, x1 - x0), height: plotH, class: "offline" }));
    if (x1 - x0 > 64) svg.append(svgText("OFFLINE", { x: (x0 + x1) / 2, y: T + 16, "text-anchor": "middle", class: "offline-label" }));
  });

  const ticks = [0, ...metric.ticks.filter(t => t <= yMax)];
  if (ticks.at(-1) !== yMax) ticks.push(yMax);
  let lastLabelY = Infinity;
  ticks.forEach(v => {
    const yy = crisp(y(v));
    svg.append(createSVG("line", { x1: L, x2: W - R, y1: yy, y2: yy, class: v === 0 ? "axis-line" : "grid-line" }));
    if (lastLabelY - yy >= 14) {
      svg.append(svgText(String(v), { x: L - 8, y: yy + 4, "text-anchor": "end", class: "tick" }));
      lastLabelY = yy;
    }
  });

  // Step path: each reading holds flat until the next; offline spans break the line.
  let line = "", area = "", run = "";
  const closeRun = () => { if (run) area += `${run} V ${y(0)} Z `; run = ""; };
  for (const s of spans) {
    if (s.v === null) { closeRun(); continue; }
    const x0 = x(s.t0).toFixed(1), x1 = x(s.t1).toFixed(1), yy = y(metric.of(s.v)).toFixed(1);
    if (!run) { line += `M ${x0} ${yy} `; run = `M ${x0} ${y(0)} V ${yy}`; }
    else { line += `V ${yy} `; run += ` V ${yy}`; }
    line += `H ${x1} `; run += ` H ${x1}`;
  }
  closeRun();
  svg.append(createSVG("path", { d: area, fill: "url(#bandGrad)", class: "series-area" }));
  svg.append(createSVG("path", { d: line, stroke: "url(#bandGrad)", class: "series-line" }));
  const last = spans.at(-1);
  if (last.v !== null) {
    svg.append(createSVG("circle", { cx: x(last.t1), cy: y(metric.of(last.v)), r: 4.5, class: "end-dot", "data-aqi": aqiBand(pm25_aqi(last.v)).cls }));
  }

  const steps = X_STEPS[hours];
  const step = (steps.find(m => plotW * m * MINUTE / (end - start) >= 68) ?? steps.at(-1)) * MINUTE;
  const xFmt = hours > 24 ? dateFmt({ weekday: "short", day: "numeric" })
    : dateFmt({ hour: "numeric", minute: step % 3600000 ? "2-digit" : undefined });
  for (let t = Math.ceil((start + IST_OFFSET) / step) * step - IST_OFFSET; t <= end; t += step) {
    const xx = x(t);
    if (xx < L + 18 || xx > W - R - 18) continue;
    svg.append(createSVG("line", { x1: crisp(xx), x2: crisp(xx), y1: T + plotH, y2: T + plotH + 4, class: "axis-line" }));
    svg.append(svgText(xFmt.format(t), { x: xx, y: H - 8, "text-anchor": "middle", class: "tick" }));
  }

  const cross = createSVG("line", { y1: T, y2: T + plotH, class: "crosshair", visibility: "hidden" });
  const dot = createSVG("circle", { r: 5, class: "hover-dot", visibility: "hidden" });
  svg.append(cross, dot);
  host.append(svg);
  host.setAttribute("aria-label", `${metric.name} chart for the selected range. Use the arrow keys to step through readings.`);
  chart = { x, y, L, T, plotW, start, end, metric, cross, dot, index: -1, width: W };
}

// ---- Hover / keyboard layer ----
function spanIndexAt(t) {
  const spans = series.spans;
  let lo = 0, hi = spans.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].t0 <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found >= 0 && t <= spans[found].t1 ? found : -1;
}
function showAt(i, t, announce) {
  if (!chart || i < 0) return hideTooltip();
  const s = series.spans[i];
  const tip = $("tooltip");
  const xx = chart.x(t);
  chart.index = i;
  chart.cross.setAttribute("x1", xx);
  chart.cross.setAttribute("x2", xx);
  chart.cross.setAttribute("visibility", "visible");
  tip.replaceChildren();
  if (s.v === null) {
    chart.dot.setAttribute("visibility", "hidden");
    tip.append(el("div", "tt-value", "Sensor offline"), el("div", "tt-time", `${FMT_CLOCK.format(s.t0)} – ${FMT_CLOCK.format(s.t1)}`));
  } else {
    const aqi = pm25_aqi(s.v), band = aqiBand(aqi);
    chart.dot.setAttribute("cx", xx);
    chart.dot.setAttribute("cy", chart.y(chart.metric.of(s.v)));
    chart.dot.setAttribute("data-aqi", band.cls);
    chart.dot.setAttribute("visibility", "visible");
    const showAqi = selectedMetric === "aqi";
    const value = el("div", "tt-value", showAqi ? String(aqi) : fmtNum(s.v));
    value.append(el("span", "tt-unit", showAqi ? "AQI" : "µg/m³"));
    const cat = el("div", "tt-cat");
    cat.dataset.aqi = band.cls;
    cat.append(el("span", "tt-key"), document.createTextNode(band.label));
    tip.append(value, cat, el("div", "tt-sub", showAqi ? `PM2.5 ${fmtNum(s.v)} µg/m³` : `AQI ${aqi}`), el("div", "tt-time", FMT_FULL.format(t)));
  }
  tip.hidden = false;
  const wrapWidth = $("chartWrap").clientWidth, tipWidth = tip.offsetWidth;
  let left = xx + 14;
  if (left + tipWidth > wrapWidth) left = xx - 14 - tipWidth;
  tip.style.transform = `translate(${Math.max(0, left)}px, ${chart.T + 4}px)`;
  if (announce) $("chartLive").textContent = [...tip.children].map(node => node.textContent).join(", ");
}
function hideTooltip() {
  $("tooltip").hidden = true;
  if (!chart) return;
  chart.index = -1;
  chart.cross.setAttribute("visibility", "hidden");
  chart.dot.setAttribute("visibility", "hidden");
}
function onPointer(event) {
  if (!chart) return;
  const px = event.clientX - $("chart").getBoundingClientRect().left;
  const t = chart.start + ((px - chart.L) / chart.plotW) * (chart.end - chart.start);
  if (t < chart.start || t > chart.end) return hideTooltip();
  showAt(spanIndexAt(t), t);
}
const chartEl = $("chart");
chartEl.addEventListener("pointermove", onPointer);
chartEl.addEventListener("pointerdown", onPointer);
chartEl.addEventListener("pointerleave", event => { if (event.pointerType === "mouse") hideTooltip(); });
chartEl.addEventListener("blur", hideTooltip);
chartEl.addEventListener("keydown", event => {
  if (!chart) return;
  const spans = series.spans;
  let i = chart.index < 0 ? spans.length : chart.index;
  if (event.key === "ArrowLeft") i -= event.shiftKey ? 10 : 1;
  else if (event.key === "ArrowRight") i += event.shiftKey ? 10 : 1;
  else if (event.key === "Home") i = 0;
  else if (event.key === "End") i = spans.length - 1;
  else if (event.key === "Escape") return hideTooltip();
  else return;
  event.preventDefault();
  i = Math.max(0, Math.min(spans.length - 1, i));
  showAt(i, spans[i].t0, true);
});
let drawnWidth = 0;
new ResizeObserver(() => {
  const width = Math.round(chartEl.clientWidth);
  if (chart && width !== drawnWidth) { drawnWidth = width; hideTooltip(); drawChart(); }
}).observe(chartEl);

function renderStats(sum) {
  [["statAvg", sum && sum.avg], ["statMin", sum && sum.min], ["statMax", sum && sum.max]].forEach(([id, pm]) => {
    const box = $(id), aqi = pm == null ? null : pm25_aqi(pm), band = aqiBand(aqi);
    box.dataset.aqi = band ? band.cls : "none";
    box.querySelector(".stat-value").textContent = aqi === null ? "—" : String(aqi);
    box.querySelector(".stat-sub").textContent = band ? `${band.label} · ${fmtNum(pm)} µg/m³` : "—";
  });
}
function renderBands(sum) {
  const bar = $("bandBar"), legend = $("bandLegend");
  bar.replaceChildren();
  legend.replaceChildren();
  if (!sum) return;
  AQI_BANDS.forEach(band => {
    const d = sum.byBand.get(band.cls);
    if (!d) return;
    const share = d / sum.total;
    const seg = el("span", "band-seg");
    seg.dataset.aqi = band.cls;
    seg.style.flexGrow = String(share);
    bar.append(seg);
    const item = el("li");
    item.dataset.aqi = band.cls;
    item.append(el("span", "cat-dot"), el("span", "", band.label), el("span", "legend-value", `${pct(share)} · ${fmtDuration(d)}`));
    legend.append(item);
  });
}
const BUCKET_MINUTES = { 1: 5, 6: 30, 24: 60, 168: 360 };
function renderTable() {
  const body = $("tableBody");
  body.replaceChildren();
  if (!series) return;
  const size = BUCKET_MINUTES[series.hours] * MINUTE;
  const rows = [];
  for (let b0 = Math.floor((series.start + IST_OFFSET) / size) * size - IST_OFFSET; b0 < series.end; b0 += size) {
    rows.push({ t: Math.max(b0, series.start), sum: summarize(clipSpans(series.spans, Math.max(b0, series.start), Math.min(b0 + size, series.end))) });
  }
  rows.reverse().forEach(({ t, sum }) => {
    const aqi = sum ? pm25_aqi(sum.avg) : null, band = aqiBand(aqi);
    const tr = el("tr");
    const cat = el("td");
    if (band) {
      const cell = el("span", "cat-cell");
      cell.dataset.aqi = band.cls;
      cell.append(el("span", "cat-dot"), document.createTextNode(band.label));
      cat.append(cell);
    } else cat.textContent = "No data";
    tr.append(el("td", "", FMT_FULL.format(t)), el("td", "", sum ? fmtNum(sum.avg) : "—"), el("td", "", aqi === null ? "—" : String(aqi)), cat);
    body.append(tr);
  });
}

function syncControls() {
  rangeButtons.forEach(b => b.setAttribute("aria-pressed", String(Number(b.dataset.hours) === selectedHours)));
  metricButtons.forEach(b => b.setAttribute("aria-pressed", String(b.dataset.metric === selectedMetric)));
}
rangeButtons.forEach(button => button.addEventListener("click", () => {
  selectedHours = Number(button.dataset.hours);
  savePrefs(); syncControls(); hideTooltip();
  loadHistory();
}));
metricButtons.forEach(button => button.addEventListener("click", () => {
  selectedMetric = button.dataset.metric;
  savePrefs(); syncControls();
  if (series) renderHistory();
  else $("historyTitle").textContent = `${METRICS[selectedMetric].name} over time`;
}));
refreshBtn.addEventListener("click", () => { loadCurrent(); loadHistory(); loadPurifier(); });

buildGauge();
syncControls();
globalThis.refreshAirPortal = () => { loadCurrent(); loadHistory(); loadPurifier(); };
setInterval(() => { if (globalThis.airPortal?.ready) loadCurrent(); }, 20000);
setInterval(() => { if (globalThis.airPortal?.ready && !powerBusy && !modeBusy && !speedBusy) loadPurifier(); }, 20000);
setInterval(() => { if (globalThis.airPortal?.ready) loadHistory(); }, 120000);
