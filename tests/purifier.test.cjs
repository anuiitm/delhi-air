"use strict";
// Exercise the page's control flow without a browser or a real purifier.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

class Element {
  constructor(tag = "div") {
    this.tagName = tag;
    this.dataset = {};
    this.children = [];
    this.attributes = {};
    this.textContent = "";
    this.classes = new Set();
    this.listeners = {};
    this.classList = {
      add: key => this.classes.add(key),
      toggle: (key, on) => on ? this.classes.add(key) : this.classes.delete(key),
      remove: key => this.classes.delete(key),
    };
  }
  addEventListener(event, listener) { this.listeners[event] = listener; }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; }
  replaceChildren(...children) { this.children = children; }
  querySelectorAll(tag) { return this.children.filter(child => child.tagName === tag); }
}

function page() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const context = vm.createContext({
    document: { getElementById: node, querySelectorAll: () => [], createElement: tag => new Element(tag) },
    localStorage: { getItem: () => null },
    ResizeObserver: class { observe() {} },
    setTimeout: callback => setImmediate(callback),
    Intl, Date,
  });
  const source = fs.readFileSync(path.join(__dirname, "../src/app.js"), "utf8");
  // Skip automatic polling; each test supplies the responses it needs.
  vm.runInContext(source.slice(0, source.lastIndexOf("\nbuildGauge();")) + `
    globalThis.control = { renderPurifier, loadPurifier, changeMode, changeSpeed, togglePower, changePower,
      setFetch: fn => { jsonFetch = fn; } };
  `, context);
  return { node, control: context.control };
}

function status(mode = "Manual", filter = { remaining_percent: 99, days_left: 285, hours_used: 137 }, speed = 14) {
  return { mode: { value: mode, options: ["Auto", "Sleep", "Manual"], available: true }, power: "on", filter,
    speed: { value: speed, min: 0, max: 14, step: 1, available: speed !== null } };
}

test("toggling on sends one request and waits for the reported power state", async () => {
  const { node, control } = page();
  control.renderPurifier({ ...status(), power: "off" });
  assert.equal(node("powerToggle").disabled, false);
  let writes = 0, reads = 0, releaseWrite;
  control.setFetch(async (url, options) => {
    if (options?.method) {
      writes++;
      assert.equal(url, "/api/purifier/power");
      assert.equal(options.body, '{"power":"on"}');
      await new Promise(resolve => { releaseWrite = resolve; });
      return { requested_power: "on" };
    }
    return { ...status(), power: ++reads === 1 ? "off" : "on" };
  });
  const changing = node("powerToggle").listeners.click();
  assert.equal(node("powerToggle").disabled, true);
  assert.equal(node("powerToggle").attributes["aria-checked"], "false");
  assert.equal(node("powerToggle").attributes["aria-busy"], "true");
  assert.equal(node("powerStatus").textContent, "Turning purifier on…");
  assert.equal(node("manualSpeed").disabled, true);
  assert.ok(node("modeControls").children.every(button => button.disabled));
  await control.togglePower();
  await control.changeMode("Auto");
  await control.changeSpeed(7);
  assert.equal(writes, 1);
  releaseWrite();
  await changing;
  assert.equal(reads, 2);
  assert.equal(node("purifierPower").textContent, "Running");
  assert.equal(node("powerToggle").attributes["aria-checked"], "true");
  assert.equal(node("powerToggle").attributes["aria-busy"], "false");
  assert.equal(node("powerStatus").textContent, "Purifier is on.");
});

test("the toggle stays enabled in either known state and disables when unavailable", async () => {
  const { node, control } = page();
  control.setFetch(() => { throw new Error("Should not send an action"); });
  for (const power of ["on", "off"]) {
    control.renderPurifier({ ...status(), power });
    assert.equal(node("powerToggle").disabled, false);
    assert.equal(node("powerToggle").attributes["aria-checked"], String(power === "on"));
    assert.equal(node("powerToggleLabel").textContent, power === "on" ? "On" : "Off");
  }
  control.renderPurifier({ ...status(), power: null });
  assert.equal(node("powerToggle").disabled, true);
  assert.equal(node("powerToggleLabel").textContent, "—");
  await control.togglePower();
  control.renderPurifier({ ...status(), power: "off" });
  assert.equal(node("powerToggle").disabled, false);
  assert.equal(node("powerToggle").attributes["aria-checked"], "false");
  assert.equal(node("powerStatus").hidden, true);
});

test("an unconfirmed On request does not claim success", async () => {
  const { node, control } = page();
  control.renderPurifier({ ...status(), power: "off" });
  control.setFetch(async (url, options) => options?.method ? { requested_power: "on" } : { ...status(), power: "off" });
  await control.togglePower();
  assert.match(node("powerStatus").textContent, /Waiting for the purifier/);
  assert.equal(node("purifierPower").textContent, "Switched off");
  assert.equal(node("powerToggle").disabled, false);
  assert.equal(node("powerToggle").attributes["aria-checked"], "false");
});

test("a failed On request shows the error and allows retry only with known power", async () => {
  const { node, control } = page();
  control.renderPurifier({ ...status(), power: "off" });
  control.setFetch(async (url, options) => {
    if (options?.method) throw new Error("Home Assistant denied the change.");
    return { ...status(), power: "off" };
  });
  await control.togglePower();
  assert.match(node("powerStatus").textContent, /denied/);
  assert.ok(node("powerStatus").classes.has("is-error"));
  assert.equal(node("powerToggle").disabled, false);
  control.setFetch(async () => { throw new Error("Cannot reach Home Assistant."); });
  await control.loadPurifier();
  assert.equal(node("powerToggle").disabled, true);
  assert.match(node("powerStatus").textContent, /Cannot reach/);
});

test("a mode change stays pending until the purifier reports it, and repeat clicks don't send more writes", async () => {
  const { node, control } = page();
  control.renderPurifier(status());
  let writes = 0, reads = 0;
  let releaseWrite;
  control.setFetch(async (url, options) => {
    if (options?.method === "POST") {
      writes++;
      assert.equal(url, "/api/purifier/mode");
      assert.equal(options.body, '{"mode":"Auto"}');
      await new Promise(resolve => { releaseWrite = resolve; });
      return { requested_mode: "Auto" };
    }
    return status(++reads === 1 ? "Manual" : "Auto");
  });
  const changing = control.changeMode("Auto");
  assert.equal(node("modeStatus").textContent, "Setting Auto…");
  assert.ok(node("modeControls").children.every(button => button.disabled));
  assert.equal(node("modeControls").children[2].attributes["aria-pressed"], "true");
  await control.changeMode("Sleep");
  assert.equal(writes, 1);
  releaseWrite();
  await changing;
  assert.equal(node("modeStatus").textContent, "Mode set to Auto.");
  assert.equal(reads, 2);
  assert.equal(node("modeControls").children[0].attributes["aria-pressed"], "true");
  assert.ok(node("modeControls").children.every(button => !button.disabled));
});

test("an accepted action without a reported change never claims success", async () => {
  const { node, control } = page();
  control.renderPurifier(status());
  control.setFetch(async (url, options) => options?.method ? { requested_mode: "Sleep" } : status());
  await control.changeMode("Sleep");
  assert.match(node("modeStatus").textContent, /Waiting for the purifier/);
  assert.equal(node("modeControls").children[2].attributes["aria-pressed"], "true");
});

test("failed writes show an error and keep the reported mode selected", async () => {
  const { node, control } = page();
  control.renderPurifier(status());
  control.setFetch(async (url, options) => {
    if (options?.method) throw new Error("Home Assistant denied the mode change.");
    return status();
  });
  await control.changeMode("Auto");
  assert.match(node("modeStatus").textContent, /denied/);
  assert.ok(node("modeStatus").classes.has("is-error"));
  assert.equal(node("modeControls").children[2].attributes["aria-pressed"], "true");
});

test("empty filter life is shown as zero, while unavailable values are cleared", async () => {
  const { node, control } = page();
  control.renderPurifier(status("Auto", { remaining_percent: 0, days_left: 0, hours_used: 137 }));
  assert.equal(node("filterPercent").textContent, "0%");
  assert.equal(node("filterDays").textContent, "0");
  assert.equal(node("filterProgress").hidden, false);
  assert.equal(node("filterCondition").textContent, "Replace filter");
  control.setFetch(async () => { throw new Error("Cannot reach Home Assistant."); });
  await control.loadPurifier();
  assert.equal(node("filterPercent").textContent, "—");
  assert.equal(node("filterDays").textContent, "—");
  assert.equal(node("filterProgress").hidden, true);
  assert.ok(node("modeControls").children.every(button => button.disabled));
});

test("polling preserves the same buttons and selecting the current mode sends no action", async () => {
  const { node, control } = page();
  control.renderPurifier(status());
  const button = node("modeControls").children[2];
  control.setFetch(() => { throw new Error("Should not send an action"); });
  control.renderPurifier(status());
  await control.changeMode("Manual");
  assert.equal(node("modeControls").children[2], button);
});

test("the speed slider appears only in Manual and uses the device range, including level zero", () => {
  const { node, control } = page();
  control.renderPurifier(status("Auto"));
  assert.equal(node("manualSpeedControl").hidden, true);
  control.renderPurifier(status("Manual", undefined, 0));
  assert.equal(node("manualSpeedControl").hidden, false);
  assert.equal(node("manualSpeed").disabled, false);
  assert.equal(node("manualSpeed").min, 0);
  assert.equal(node("manualSpeed").max, 14);
  assert.equal(node("manualSpeedValue").textContent, "Level 0 / 14");
  control.renderPurifier(status("Manual", undefined, null));
  assert.equal(node("manualSpeed").disabled, true);
  assert.equal(node("manualSpeedValue").textContent, "—");
});

test("dragging previews speed without writing, polling preserves the drag, and release sends one action", async () => {
  const { node, control } = page();
  control.renderPurifier(status());
  let writes = 0, reads = 0;
  control.setFetch(async (url, options) => {
    if (options?.method) {
      writes++;
      assert.equal(url, "/api/purifier/speed");
      assert.equal(options.body, '{"level":7}');
      return { requested_level: 7 };
    }
    return status("Manual", undefined, ++reads === 1 ? 14 : 7);
  });
  node("manualSpeed").value = "7";
  node("manualSpeed").listeners.input();
  assert.equal(writes, 0);
  assert.equal(node("manualSpeedValue").textContent, "Level 7 / 14");
  control.renderPurifier(status());
  assert.equal(node("manualSpeed").value, "7");
  const changing = node("manualSpeed").listeners.change();
  assert.equal(node("manualSpeed").disabled, true);
  assert.ok(node("modeControls").children.every(button => button.disabled));
  await control.changeSpeed(4);
  await changing;
  assert.equal(writes, 1);
  assert.equal(node("manualSpeed").value, 7);
  assert.equal(node("speedStatus").textContent, "Fan speed set to level 7.");
  assert.equal(node("manualSpeed").disabled, false);
});

test("a failed speed change restores the reported level and shows the error", async () => {
  const { node, control } = page();
  control.renderPurifier(status());
  node("manualSpeed").value = "5";
  node("manualSpeed").listeners.input();
  control.setFetch(async (url, options) => {
    if (options?.method) throw new Error("Home Assistant denied the change.");
    return status();
  });
  await node("manualSpeed").listeners.change();
  assert.equal(node("manualSpeed").value, 14);
  assert.match(node("speedStatus").textContent, /denied/);
  assert.ok(node("speedStatus").classes.has("is-error"));
});

test("an unconfirmed speed change never claims success, and Auto mode sends no speed action", async () => {
  const { node, control } = page();
  control.renderPurifier(status());
  let writes = 0;
  control.setFetch(async (url, options) => {
    if (options?.method) { writes++; return { requested_level: 5 }; }
    return status();
  });
  await control.changeSpeed(5);
  assert.match(node("speedStatus").textContent, /Waiting for the purifier/);
  assert.equal(node("manualSpeed").value, 14);
  control.renderPurifier(status("Auto"));
  await control.changeSpeed(7);
  assert.equal(writes, 1);
});


test("toggling a running purifier off confirms the state and remains clickable", async () => {
  const { node, control } = page();
  control.renderPurifier(status());
  assert.equal(node("powerToggle").disabled, false);
  assert.equal(node("powerToggle").attributes["aria-checked"], "true");
  control.setFetch(async (url, options) => {
    if (options?.method) {
      assert.equal(url, "/api/purifier/power");
      assert.equal(options.body, '{"power":"off"}');
      return { requested_power: "off" };
    }
    return { ...status(), power: "off" };
  });
  await node("powerToggle").listeners.click();
  assert.equal(node("powerStatus").textContent, "Purifier is off.");
  assert.equal(node("powerToggle").disabled, false);
  assert.equal(node("powerToggle").attributes["aria-checked"], "false");
  assert.equal(node("powerToggleLabel").textContent, "Off");
});
