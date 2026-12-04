// Browser-only Home Assistant transport. No app server or shared credentials.
export function serverURL(input, pageProtocol = "https:") {
  let url;
  try { url = new URL(input.trim()); } catch { throw new Error("Enter a complete Home Assistant URL, including https://."); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || !["", "/"].includes(url.pathname)) {
    throw new Error("Use your Home Assistant origin only, without a path, password or query string.");
  }
  if (pageProtocol === "https:" && url.protocol !== "https:") {
    throw new Error("This hosted page needs an HTTPS Home Assistant address. For an HTTP-only instance, run Delhi Air locally instead.");
  }
  return url.origin;
}

export function number(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
export const domain = id => (id || "").split(".")[0];
export const available = entity => !!entity && !["unknown", "unavailable"].includes(entity.state);
export const stateMap = states => Object.fromEntries(states.map(state => [state.entity_id, state]));
const nonnegative = value => { const n = number(value); return n !== null && n >= 0 ? n : null; };

export function validateAuthorization(flow, code, state, now = Date.now()) {
  if (!flow || !state || state !== flow.state || !Number.isFinite(flow.created) || now - flow.created > 600000 || now < flow.created || typeof flow.verifier !== "string") {
    throw new Error("This sign-in expired or could not be verified. Please connect again.");
  }
  if (!code) throw new Error("Home Assistant sign-in was cancelled. You can try again.");
  return flow;
}

export function pmFactor(entity) {
  const unit = (entity?.attributes?.unit_of_measurement || "").replaceAll("μ", "µ").replaceAll("³", "3").replaceAll(" ", "");
  if (["µg/m3", "ug/m3"].includes(unit)) return 1;
  if (unit === "mg/m3") return 1000;
  throw new Error("Choose a PM2.5 concentration sensor reporting µg/m³ or mg/m³.");
}

export function validateSelection(selection, states) {
  const allowed = { pm: ["sensor"], power: ["switch", "fan"], mode: ["select", "fan"], speed: ["number", "fan"], remaining_percent: ["sensor"], days_left: ["sensor"], hours_used: ["sensor"] };
  if (!selection.pm) throw new Error("Select your purifier's PM2.5 sensor.");
  for (const [key, domains] of Object.entries(allowed)) {
    const id = selection[key];
    if (id && (!states[id] || !domains.includes(domain(id)))) throw new Error(`Select a valid ${key.replaceAll("_", " ")} entity.`);
  }
  pmFactor(states[selection.pm]);
  const filterUnits = { remaining_percent: ["%"], days_left: ["d", "day", "days"], hours_used: ["h", "hr", "hour", "hours"] };
  for (const [key, units] of Object.entries(filterUnits)) {
    if (selection[key] && !units.includes(states[selection[key]].attributes?.unit_of_measurement?.toLowerCase())) {
      throw new Error(`The selected ${key.replaceAll("_", " ")} sensor has incompatible units. Leave it blank if unavailable.`);
    }
  }
  return Object.fromEntries(Object.keys(allowed).map(key => [key, selection[key] || ""]));
}

export function currentReading(states, selection) {
  const entity = states[selection.pm];
  const raw = available(entity) ? nonnegative(entity.state) : null;
  const value = raw === null ? null : raw * pmFactor(entity);
  return { value, available: value !== null, reported_at: entity?.last_reported || entity?.last_updated, unit: "µg/m³" };
}

export function purifierReading(states, selection) {
  const power = states[selection.power], mode = states[selection.mode], speed = states[selection.speed];
  const fanMode = domain(selection.mode) === "fan", fanSpeed = domain(selection.speed) === "fan";
  const options = (fanMode ? mode?.attributes?.preset_modes : mode?.attributes?.options) || [];
  const modeValue = fanMode ? mode?.attributes?.preset_mode : mode?.state;
  const value = number(fanSpeed ? speed?.attributes?.percentage : speed?.state);
  const min = fanSpeed ? 0 : number(speed?.attributes?.min), max = fanSpeed ? 100 : number(speed?.attributes?.max);
  const step = fanSpeed ? 1 : number(speed?.attributes?.step);
  return {
    power: available(power) && ["on", "off"].includes(power.state) ? power.state : null,
    mode: { value: available(mode) ? modeValue : null, options: options.filter(v => typeof v === "string"), available: available(mode) && options.length > 0 },
    speed: { value, min, max, step, always_visible: fanSpeed || !options.includes("Manual"), zero_is_off: fanSpeed,
      available: available(speed) && value !== null && min !== null && max !== null && step > 0 && min < max && value >= min && value <= max },
    filter: Object.fromEntries(["remaining_percent", "days_left", "hours_used"].map(key => {
      const value = nonnegative(states[selection[key]]?.state);
      return [key, key === "remaining_percent" && value > 100 ? null : value];
    })),
  };
}

export function serviceAction(path, body, states, selection) {
  const status = purifierReading(states, selection);
  let entityId, service, data = {};
  if (path === "/api/purifier/power") {
    if (Object.keys(body).join() !== "power" || !["on", "off"].includes(body.power) || !status.power) throw new Error("Power control is unavailable.");
    entityId = selection.power;
    service = `turn_${body.power}`;
  } else if (path === "/api/purifier/mode") {
    if (Object.keys(body).join() !== "mode" || !status.mode.available || !status.mode.options.includes(body.mode)) throw new Error("Choose an available mode.");
    entityId = selection.mode;
    const fan = domain(entityId) === "fan";
    service = fan ? "set_preset_mode" : "select_option";
    data[fan ? "preset_mode" : "option"] = body.mode;
  } else if (path === "/api/purifier/speed") {
    const { min, max, step } = status.speed;
    if (Object.keys(body).join() !== "level" || typeof body.level !== "number" || !Number.isFinite(body.level) ||
        !status.speed.available || body.level < min || body.level > max || Math.abs((body.level - min) / step - Math.round((body.level - min) / step)) > 1e-6) {
      throw new Error("Choose a valid fan speed.");
    }
    if (!status.speed.always_visible && status.mode.value !== "Manual") throw new Error("Select Manual mode before changing fan speed.");
    entityId = selection.speed;
    const fan = domain(entityId) === "fan";
    service = fan ? "set_percentage" : "set_value";
    data[fan ? "percentage" : "value"] = body.level;
  } else throw new Error("Unknown control.");
  return { type: "call_service", domain: domain(entityId), service, target: { entity_id: entityId }, service_data: data };
}

export function historyPoints(result, entityId, factor = 1) {
  return (result[entityId] || []).map(item => {
    const timestamp = item.lu ?? item.lc ?? item.last_updated ?? item.last_changed;
    const date = new Date(typeof timestamp === "number" ? timestamp * 1000 : timestamp);
    const raw = nonnegative(item.s ?? item.state);
    return { time: Number.isNaN(date.getTime()) ? null : date.toISOString(), value: raw === null ? null : raw * factor };
  }).filter(item => item.time !== null);
}

export class HomeAssistantConnection {
  constructor(origin, tokenProvider, WebSocketClass = globalThis.WebSocket) {
    this.origin = origin;
    this.tokenProvider = tokenProvider;
    this.WebSocketClass = WebSocketClass;
    this.pending = new Map();
    this.nextId = 1;
    this.socket = null;
    this.connecting = null;
    this.closed = false;
    this.authenticated = false;
  }
  async connect() {
    if (this.closed) throw new Error("Disconnected. Sign in again to reconnect.");
    if (this.authenticated && this.socket?.readyState === 1) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const token = await this.tokenProvider();
      if (this.closed) throw new Error("Disconnected.");
      await new Promise((resolve, reject) => {
        const socket = new this.WebSocketClass(this.origin.replace(/^http/, "ws") + "/api/websocket");
        this.socket = socket;
        const timer = setTimeout(() => { reject(new Error("Connection timed out. Check your Home Assistant address and network.")); socket.close(); }, 15000);
        const fail = message => { clearTimeout(timer); reject(new Error(message)); socket.close(); };
        socket.onmessage = event => {
          let message;
          try { message = JSON.parse(event.data); } catch { fail("Invalid response from Home Assistant."); return; }
          if (message.type === "auth_required") socket.send(JSON.stringify({ type: "auth", access_token: token }));
          else if (message.type === "auth_ok") { clearTimeout(timer); this.authenticated = true; resolve(); }
          else if (message.type === "auth_invalid") fail("Home Assistant rejected this session. Disconnect and sign in again.");
          else if (message.type === "result") {
            const pending = this.pending.get(message.id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pending.delete(message.id);
            if (message.success) pending.resolve(message.result);
            else pending.reject(new Error(message.error?.message || "Home Assistant could not complete this request."));
          }
        };
        socket.onerror = () => fail("Cannot reach Home Assistant. Check HTTPS, remote access and WebSocket support.");
        socket.onclose = () => {
          clearTimeout(timer);
          this.authenticated = false;
          reject(new Error("Home Assistant disconnected."));
          for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error("Connection lost. Refresh the current state before retrying a control.")); }
          this.pending.clear();
        };
      });
    })();
    try { await this.connecting; } finally { this.connecting = null; }
  }
  async request(command) {
    await this.connect();
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Home Assistant took too long to respond. Refresh before retrying.")); }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ ...command, id })); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new Error("Connection lost before the request could be sent.")); }
    });
  }
  close() { this.closed = true; this.authenticated = false; this.socket?.close(); }
}

export class PortalAdapter {
  constructor(connection) { this.connection = connection; this.selection = null; this.ready = false; this.reading = null; this.writeBusy = false; }
  async states() {
    if (!this.reading) this.reading = this.connection.request({ type: "get_states" }).then(stateMap).finally(() => { this.reading = null; });
    return this.reading;
  }
  async request(path, options = {}) {
    if (!this.ready) throw new Error("Connect Home Assistant and select your purifier first.");
    if (options.method === "POST") {
      if (this.writeBusy) throw new Error("Wait for the current change to finish.");
      this.writeBusy = true;
      try {
        const states = await this.states();
        const body = JSON.parse(options.body);
        const action = serviceAction(path, body, states, this.selection);
        await this.connection.request(action);
        return { requested: body };
      } finally { this.writeBusy = false; }
    }
    if (path.startsWith("/api/history?")) {
      const hours = Number(new URLSearchParams(path.split("?")[1]).get("hours"));
      if (![1, 6, 24, 168].includes(hours)) throw new Error("Invalid history range.");
      const states = await this.states(), end = new Date();
      const result = await this.connection.request({ type: "history/history_during_period", start_time: new Date(end - hours * 3600000).toISOString(), end_time: end.toISOString(), entity_ids: [this.selection.pm], minimal_response: true, no_attributes: true });
      return { points: historyPoints(result, this.selection.pm, pmFactor(states[this.selection.pm])), hours };
    }
    const states = await this.states();
    if (path === "/api/current") return currentReading(states, this.selection);
    if (path === "/api/purifier") return purifierReading(states, this.selection);
    throw new Error("Unknown request.");
  }
}
