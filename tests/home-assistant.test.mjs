import assert from "node:assert/strict";
import test from "node:test";
import { serverURL, number, validateAuthorization, validateSelection, currentReading, purifierReading, serviceAction, historyPoints, HomeAssistantConnection, PortalAdapter } from "../src/home-assistant.mjs";
import { readFile } from "node:fs/promises";

const entity = (entity_id, state, attributes = {}) => ({ entity_id, state, attributes, last_updated: "2026-12-04T10:00:00Z" });
const states = {
  "sensor.pm25": entity("sensor.pm25", "18", { unit_of_measurement: "µg/m³" }),
  "switch.purifier": entity("switch.purifier", "on"),
  "select.mode": entity("select.mode", "Manual", { options: ["Auto", "Manual", "Sleep"] }),
  "number.speed": entity("number.speed", "5", { min: 0, max: 14, step: 1 }),
  "fan.purifier": entity("fan.purifier", "on", { preset_mode: "auto", preset_modes: ["auto", "sleep"], percentage: 40, supported_features: 9 }),
};
const selection = { pm: "sensor.pm25", power: "switch.purifier", mode: "select.mode", speed: "number.speed" };

test("authorization rejects missing, mismatched and expired state before exchanging a code", () => {
  const flow = { state: "fixture-random-state", verifier: "fixture-verifier", created: 1000 };
  assert.equal(validateAuthorization(flow, "code", flow.state, 2000), flow);
  for (const [input, code, state, now] of [[null, "code", flow.state, 2000], [flow, "code", "other-state", 2000], [flow, "code", flow.state, 700000], [flow, "code", flow.state, 500], [flow, "", flow.state, 2000]]) {
    assert.throws(() => validateAuthorization(input, code, state, now));
  }
});
test("entry point loads the connection flow and every local asset exists", async () => {
  const html = await readFile(new URL("../src/index.html", import.meta.url), "utf8");
  assert.match(html, /<script type="module" src="\.\/connect\.mjs"><\/script>/);
  assert.doesNotMatch(html, /<script[^>]+src="\/?app\.js"/);
  assert.match(html, /id="dashboard" hidden/);
  for (const match of html.matchAll(/(?:src|href)="(\.\/[^"#]+)"/g)) {
    await readFile(new URL("../src/" + match[1].slice(2), import.meta.url));
  }
});

test("server addresses require an origin and enforce HTTPS on a hosted page", () => {
  assert.equal(serverURL("https://my-home.example/"), "https://my-home.example");
  assert.equal(serverURL("http://127.0.0.1:8123", "http:"), "http://127.0.0.1:8123");
  for (const input of ["http://my-home.local:8123", "javascript:alert(1)", "https://user:pass@example.com", "https://example.com/api", "https://example.com?token=secret", "not a url"]) assert.throws(() => serverURL(input));
});
test("selection checks actual entities, units and supported domains", () => {
  assert.equal(validateSelection(selection, states).pm, "sensor.pm25");
  assert.throws(() => validateSelection({ ...selection, pm: "sensor.missing" }, states));
  assert.throws(() => validateSelection({ ...selection, power: "select.mode" }, states));
  assert.throws(() => validateSelection({ ...selection, pm: "sensor.temperature" }, { ...states, "sensor.temperature": entity("sensor.temperature", "20", { unit_of_measurement: "°C" }) }));
  assert.throws(() => validateSelection({ ...selection, remaining_percent: "sensor.pm25" }, states));
});
test("missing values do not become zero and concentration units are normalized", () => {
  for (const value of [null, undefined, "", true, "unavailable", "unknown", Infinity, NaN]) assert.equal(number(value), null);
  assert.equal(currentReading(states, selection).value, 18);
  assert.equal(currentReading({ ...states, "sensor.pm25": entity("sensor.pm25", "0.018", { unit_of_measurement: "mg/m³" }) }, selection).value, 18);
  assert.equal(currentReading({ ...states, "sensor.pm25": entity("sensor.pm25", "unavailable") }, selection).available, false);
});
test("selected switch, mode and speed map to explicit services with no arbitrary target", () => {
  assert.deepEqual(serviceAction("/api/purifier/power", { power: "off" }, states, selection), { type: "call_service", domain: "switch", service: "turn_off", target: { entity_id: "switch.purifier" }, service_data: {} });
  assert.equal(serviceAction("/api/purifier/mode", { mode: "Sleep" }, states, selection).service, "select_option");
  assert.deepEqual(serviceAction("/api/purifier/speed", { level: 7 }, states, selection).service_data, { value: 7 });
  assert.throws(() => serviceAction("/api/purifier/power", { power: "off", entity_id: "switch.someone_else" }, states, selection));
  assert.throws(() => serviceAction("/api/services/lock/unlock", {}, states, selection));
  for (const level of [-1, 15, 7.5, "7", NaN]) assert.throws(() => serviceAction("/api/purifier/speed", { level }, states, selection));
  assert.throws(() => serviceAction("/api/purifier/mode", { mode: "Turbo" }, states, selection));
});
test("fan entities use fan presets and percentage; unavailable controls cannot write", () => {
  const fan = { ...selection, power: "fan.purifier", mode: "fan.purifier", speed: "fan.purifier" };
  const reading = purifierReading(states, fan);
  assert.equal(reading.speed.max, 100);
  assert.equal(reading.speed.always_visible, true);
  assert.equal(reading.speed.zero_is_off, true);
  assert.deepEqual(serviceAction("/api/purifier/mode", { mode: "sleep" }, states, fan).service_data, { preset_mode: "sleep" });
  assert.deepEqual(serviceAction("/api/purifier/speed", { level: 60 }, states, fan).service_data, { percentage: 60 });
  assert.throws(() => serviceAction("/api/purifier/power", { power: "on" }, {}, fan));
});
test("history handles Home Assistant compact states, zero readings and offline gaps", () => {
  const points = historyPoints({ "sensor.pm25": [{ s: "0", lc: 100 }, { s: "unavailable", lu: 110 }, { s: "0.018", lu: 120 }, { s: "20", lu: "invalid" }] }, "sensor.pm25", 1000);
  assert.deepEqual(points.map(p => p.value), [0, null, 18]);
  assert.equal(points[0].time, "1970-01-01T00:01:40.000Z");
});
test("independent visitors never share connection state or service targets", async () => {
  const calls = [[], []];
  const adapters = [0, 1].map(i => {
    const ownStates = { ...states, [`switch.home_${i}`]: entity(`switch.home_${i}`, "on") };
    const connection = { request: async command => { calls[i].push(command); return command.type === "get_states" ? Object.values(ownStates) : {}; } };
    const adapter = new PortalAdapter(connection);
    adapter.selection = { ...selection, power: `switch.home_${i}` }; adapter.ready = true;
    return adapter;
  });
  await adapters[0].request("/api/purifier/power", { method: "POST", body: '{"power":"off"}' });
  assert.equal(calls[0].at(-1).target.entity_id, "switch.home_0");
  assert.equal(calls[1].length, 0);
  assert.equal((await adapters[1].request("/api/purifier")).power, "on");
});

class MockSocket {
  static all = [];
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; MockSocket.all.push(this); queueMicrotask(() => this.emit({ type: "auth_required" })); }
  emit(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  send(text) { const message = JSON.parse(text); this.sent.push(message); if (message.type === "auth") queueMicrotask(() => this.emit({ type: "auth_ok" })); }
  close() { this.readyState = 3; this.onclose?.(); }
}
test("WebSocket authenticates once and matches concurrent replies by request ID", async () => {
  const connection = new HomeAssistantConnection("https://home.example", async () => "fixture-token", MockSocket);
  await Promise.all([connection.connect(), connection.connect()]);
  const socket = connection.socket;
  assert.equal(socket.url, "wss://home.example/api/websocket");
  assert.equal(socket.sent.length, 1);
  const first = connection.request({ type: "get_states" }), second = connection.request({ type: "get_config" });
  await new Promise(resolve => setImmediate(resolve));
  socket.emit({ type: "result", id: 2, success: true, result: "second" });
  socket.emit({ type: "result", id: 1, success: true, result: "first" });
  assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
  connection.close();
  await assert.rejects(connection.request({ type: "get_states" }), /Disconnected/);
});
test("connection loss rejects pending writes and never retries them automatically", async () => {
  const connection = new HomeAssistantConnection("https://home.example", async () => "fixture-token", MockSocket);
  await connection.connect();
  const write = connection.request({ type: "call_service" });
  const rejected = assert.rejects(write, /Connection lost/);
  await new Promise(resolve => setImmediate(resolve));
  connection.socket.close();
  await rejected;
  assert.equal(connection.socket.sent.filter(m => m.type === "call_service").length, 1);
});
