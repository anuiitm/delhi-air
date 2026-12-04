import { HomeAssistantConnection, PortalAdapter, serverURL, validateAuthorization, validateSelection, domain } from "./home-assistant.mjs";

const $ = id => document.getElementById(id);
const flowKey = "delhi-air-authorization";
const clientId = new URL("./", location.href).href.split("?")[0].split("#")[0];
let session = null, adapter = null, refreshRequest = null;
globalThis.airPortal = { ready: false, request: async () => { throw new Error("Connect your Home Assistant to begin."); } };

function notice(message, error = false) {
  $("setupStatus").textContent = message;
  $("setupStatus").classList.toggle("is-error", error);
}
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function tokenRequest(origin, body) {
  const response = await fetch(origin + "/auth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body), credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Home Assistant could not authorize this session. Please sign in again.");
  const tokens = await response.json();
  if (typeof tokens.access_token !== "string" || !(tokens.expires_in > 0)) throw new Error("Home Assistant returned an invalid session.");
  return tokens;
}

async function accessToken() {
  if (!session) throw new Error("Sign in to Home Assistant again.");
  if (Date.now() < session.expires - 60000) return session.access;
  if (!refreshRequest) {
    const activeSession = session;
    refreshRequest = tokenRequest(activeSession.origin, { grant_type: "refresh_token", refresh_token: activeSession.refresh, client_id: clientId })
      .then(tokens => {
        if (session !== activeSession) throw new Error("Disconnected.");
        session.access = tokens.access_token;
        session.refresh = tokens.refresh_token || session.refresh;
        session.expires = Date.now() + tokens.expires_in * 1000;
        return session.access;
      }).finally(() => { refreshRequest = null; });
  }
  return refreshRequest;
}

$("connectForm").addEventListener("submit", async event => {
  event.preventDefault();
  $("connectButton").disabled = true;
  try {
    const origin = serverURL($("haURL").value, location.protocol);
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    sessionStorage.setItem(flowKey, JSON.stringify({ origin, state, verifier, created: Date.now() }));
    const url = new URL(origin + "/auth/authorize");
    url.search = new URLSearchParams({ client_id: clientId, redirect_uri: clientId, state, code_challenge: challenge, code_challenge_method: "S256" });
    notice("Opening your Home Assistant sign-in…");
    location.assign(url.href);
  } catch (error) {
    notice(error.message, true);
    $("connectButton").disabled = false;
  }
});

const fields = ["pm", "power", "mode", "speed", "remaining_percent", "days_left", "hours_used"];
function matches(key, entity) {
  const d = domain(entity.entity_id), attrs = entity.attributes || {};
  if (key === "pm") return d === "sensor" && (attrs.device_class === "pm25" || /pm.?2[_.]?5/i.test(entity.entity_id + " " + attrs.friendly_name));
  if (key === "power") return ["switch", "fan"].includes(d);
  if (key === "mode") return d === "select" || (d === "fan" && attrs.preset_modes?.length);
  if (key === "speed") return d === "number" || (d === "fan" && Number(attrs.supported_features) & 1);
  const units = { remaining_percent: ["%"], days_left: ["d", "day", "days"], hours_used: ["h", "hr", "hour", "hours"] };
  return d === "sensor" && units[key].includes(attrs.unit_of_measurement?.toLowerCase());
}

async function chooseEntities() {
  notice("Finding your purifier's sensors and controls…");
  const states = await adapter.states();
  for (const key of fields) {
    const select = $(key + "Entity");
    const first = document.createElement("option");
    first.value = ""; first.textContent = key === "pm" ? "Choose PM2.5 sensor" : "Not connected";
    const candidates = Object.values(states).filter(entity => matches(key, entity)).sort((a, b) => (a.attributes.friendly_name || a.entity_id).localeCompare(b.attributes.friendly_name || b.entity_id));
    select.replaceChildren(first, ...candidates.map(entity => {
      const option = document.createElement("option");
      option.value = entity.entity_id;
      option.textContent = `${entity.attributes.friendly_name || entity.entity_id} (${entity.entity_id})`;
      return option;
    }));
    select.value = adapter.selection?.[key] || "";
  }
  $("connectForm").hidden = true;
  $("entityForm").hidden = false;
  $("disconnectButton").hidden = false;
  $("setupTitle").textContent = "Choose your purifier";
  $("setupDescription").textContent = "Select entities belonging to the same purifier. Only PM2.5 is required; add the controls and filter readings your device exposes.";
  notice("Signed in. Choose your sensor to open the dashboard.");
  $("pmEntity").focus();
}

$("entityForm").addEventListener("submit", async event => {
  event.preventDefault();
  $("saveEntities").disabled = true;
  try {
    const states = await adapter.states();
    adapter.selection = validateSelection(Object.fromEntries(fields.map(key => [key, $(key + "Entity").value])), states);
    adapter.ready = true;
    globalThis.airPortal = adapter;
    $("welcome").hidden = true;
    $("dashboard").hidden = false;
    $("settingsButton").hidden = false;
    $("deviceName").textContent = states[adapter.selection.power || adapter.selection.pm].attributes.friendly_name || "Your purifier";
    $("dashboardTitle").focus();
    globalThis.refreshAirPortal();
  } catch (error) { notice(error.message, true); }
  finally { $("saveEntities").disabled = false; }
});

$("settingsButton").addEventListener("click", async () => {
  $("welcome").hidden = false;
  $("dashboard").hidden = true;
  $("settingsButton").hidden = true;
  adapter.ready = false;
  try { await chooseEntities(); } catch (error) { notice(error.message, true); }
});

$("disconnectButton").addEventListener("click", async () => {
  $("disconnectButton").disabled = true;
  const old = session;
  if (adapter) { adapter.ready = false; adapter.connection.close(); }
  session = null; adapter = null;
  globalThis.airPortal = { ready: false, request: async () => { throw new Error("Disconnected."); } };
  sessionStorage.removeItem(flowKey);
  $("welcome").hidden = false;
  $("dashboard").hidden = true;
  $("entityForm").hidden = true;
  $("connectForm").hidden = false;
  $("settingsButton").hidden = true;
  $("disconnectButton").hidden = true;
  $("connectButton").disabled = false;
  $("disconnectButton").disabled = false;
  $("setupTitle").textContent = "Connect your Home Assistant";
  $("setupDescription").textContent = "Sign in on your own instance. Then choose your purifier's sensors and controls.";
  $("connectionText").textContent = "Not connected";
  $("connectionPill").className = "pill loading";
  notice("Disconnected. This tab no longer holds your Home Assistant session.");
  if (old?.refresh) {
    try {
      const response = await fetch(old.origin + "/auth/token", { method: "POST", body: new URLSearchParams({ action: "revoke", token: old.refresh }), credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error();
    } catch { notice("Disconnected here. Could not revoke the session remotely; remove Delhi Air under your Home Assistant profile's security settings.", true); }
  }
});

// Load the shared dashboard only after the browser adapter is installed.
await new Promise((resolve, reject) => {
  const script = document.createElement("script");
  script.src = "./app.js"; script.onload = resolve; script.onerror = reject;
  document.body.append(script);
});

const callback = new URL(location.href);
if (callback.searchParams.has("code") || callback.searchParams.has("error")) {
  const code = callback.searchParams.get("code"), state = callback.searchParams.get("state");
  history.replaceState(null, "", clientId);
  try {
    const flow = JSON.parse(sessionStorage.getItem(flowKey) || "null");
    sessionStorage.removeItem(flowKey);
    validateAuthorization(flow, code, state);
    const origin = serverURL(flow.origin, location.protocol);
    $("haURL").value = origin;
    notice("Completing Home Assistant sign-in…");
    const tokens = await tokenRequest(origin, { grant_type: "authorization_code", code, client_id: clientId, code_verifier: flow.verifier });
    if (typeof tokens.refresh_token !== "string") throw new Error("Home Assistant did not return a refresh token. Sign in again.");
    session = { origin, access: tokens.access_token, refresh: tokens.refresh_token, expires: Date.now() + tokens.expires_in * 1000 };
    adapter = new PortalAdapter(new HomeAssistantConnection(origin, accessToken));
    $("disconnectButton").hidden = false;
    await chooseEntities();
  } catch (error) { notice(error.message || "Could not connect. Check your Home Assistant address and try again.", true); }
}
