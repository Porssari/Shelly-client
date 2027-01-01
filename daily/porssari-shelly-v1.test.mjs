import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const baseline = Deno.args.includes("--baseline");
const nativeNotifications = Deno.args.includes("--notifications");
const memory = nativeNotifications || Deno.args.includes("--memory");
const peak = memory || Deno.args.includes("--peak");
const ntp = peak || Deno.args.includes("--ntp");
const optimized = ntp || Deno.args.includes("--optimized");
const priority = optimized || Deno.args.includes("--priority");
const split = priority || Deno.args.includes("--split");
const version = nativeNotifications ? "3.0-rc2" : memory ? "3.0-rc1"
  : peak ? "4.1.7" : ntp ? "4.1.6" : optimized ? "4.1.5"
  : priority ? "4.1.4" : split ? "4.1.3" : baseline ? "4.1.1" : "4.1.2";
const suffix = Deno.args.includes("--min") ? ".min.js" : ".js";
function loadScript(v) {
  return readFileSync(new URL(`./porssari-shelly-v1-${v}${suffix}`, import.meta.url), "utf8")
    .replace("{{DEVICE_UUID}}", "00000000-0000-4000-8000-000000000001")
    .replace('ADOPTION_CODE = ""', 'ADOPTION_CODE = "ABCD-EFGH"')
    .replace('{{HEARTBEAT_URL}}', 'https://fixture.example/api/v1/devices/heartbeat');
}
const script = loadScript(version);
const device = "shellyplus2pm-aabbccddeeff";
const topic = device + "/porssari/v1";
const metaTopic = topic + "/meta";
const scheduleTopic = topic + "/schedule";
const base = 1800000000;

function encodedRecord(body) {
  let a = 1;
  let b = 0;
  for (const char of body) {
    a = (a + char.charCodeAt(0)) % 65521;
    b = (b + a) % 65521;
  }
  return JSON.stringify([b * 65536 + a, body]);
}

function rewriteRecord(storage, key, mutate) {
  const [, body] = JSON.parse(storage.get(key));
  const value = JSON.parse(body);
  mutate(value);
  storage.set(key, encodedRecord(JSON.stringify(value)));
}

function packageFor(version = 1) {
  return {
    binding: 27,
    generation: 3,
    heartbeat_secret: "T".repeat(43),
    config_version: version,
    broker_host: "mqtt.test.example",
    broker_port: 8883,
    mqtt_username: "porssari:1",
    mqtt_password: "A".repeat(45),
    use_tls: true,
    topic_prefix: device,
    client_id: device,
  };
}

function environment(storage = new Map(), initial = {}, sourceVersion = version) {
  const e = {
    storage,
    clock: base,
    ms: 10000,
    mqtt: true,
    config: null,
    credential: packageFor(),
    switchIds: [0, 1],
    inputs: [],
    physical: [false, false],
    writes: [],
    acks: [],
    mqttTopics: [],
    requests: [],
    configAttempts: [],
    chunkReads: 0,
    chunkWrites: 0,
    journalWrites: 0,
    storageWrites: 0,
    maxEncoded: 0,
    maxDecoded: 0,
    reboots: 0,
    subscriptions: new Map(),
    ...initial,
  };
  e.topic = (e.config?.topic_prefix ?? e.credential?.topic_prefix ?? device) + "/porssari/v1";
  // Keep the UTC clock independent so jumps and lost NTP never reset RPC timeouts.
  const timers = new Map();
  const handlers = [];
  e.cutPower = () => { e.powerLost = true; timers.clear(); };
  let serial = 0;
  function later(ms, repeat, cb, data) {
    timers.set(++serial, { at: e.ms + ms, repeat, ms, cb, data });
    return serial;
  }
  e.advance = (ms) => {
    const end = e.ms + ms;
    for (let steps = 0; ; steps++) {
      assert.ok(steps < 10000, "callback loop");
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [id, timer] = next;
      e.ms = timer.at;
      if (timer.repeat) timer.at += timer.ms;
      else timers.delete(id);
      timer.cb(timer.data);
    }
    e.ms = end;
  };
  e.drain = () => {
    const limit = e.ms + 5000;
    while (true) {
      const due = Math.min(...[...timers.values()].filter(t => !t.repeat).map(t => t.at));
      if (due > limit) return;
      e.advance(due - e.ms);
    }
  };
  e.tick = () => { e.advance(1000); e.drain(); };
  e.setMqtt = online => {
    e.mqtt = online;
    if (online) e.onConnect?.();
    else e.onDisconnect?.();
  };
  e.beforeTick = ms => e.advance([...timers.values()].find(t => t.repeat).at - e.ms - ms);
  function notify(type, id, delta) {
    for (const [cb, data] of handlers) cb({ component: type + ":" + id, id, delta }, data);
  }
  e.input = (id, state, drain = true) => {
    e.inputs[id] = state;
    notify("input", id, { state });
    if (drain) e.drain();
  };
  e.manual = (id, output) => {
    e.physical[id] = output;
    notify("switch", id, { output });
    e.drain();
  };
  const context = createContext({
    atob(data) {
      e.maxEncoded = Math.max(e.maxEncoded, data.length);
      return atob(data);
    },
    btoa(data) {
      e.maxDecoded = Math.max(e.maxDecoded, data.length);
      return btoa(data);
    },
    print() {},
    Timer: {
      set(ms, repeat, cb, data) {
        assert.ok([...timers.values()].filter(t => !t.rpc).length < 3, "pilot timer budget");
        return later(ms, repeat, cb, data);
      },
      clear(id) { timers.delete(id); },
    },
    Script: {
      storage: {
        getItem(key) {
          if (/^b[01]p/.test(key)) e.chunkReads++;
          return storage.get(key) ?? null;
        },
        setItem(key, value) {
          if (e.failKey === key) throw Error("interrupted write");
          assert.ok(value.length <= 1024);
          if (/^b[01]p/.test(key)) e.chunkWrites++;
          if (key === "journal") e.journalWrites++;
          e.storageWrites++;
          storage.set(key, value);
          assert.ok(storage.size <= 12);
        },
      },
    },
    Shelly: {
      getUptimeMs() { return e.ms; },
      addStatusHandler(cb, data) {
        assert.ok(handlers.length < 5);
        return handlers.push([cb, data]);
      },
      getDeviceInfo() {
        return { id: device, mac: "aabbccddeeff", ver: "1.7.0" };
      },
      getComponentConfig(type, id) {
        if (type === "mqtt") return e.config;
        if (type === "sys") return { location: { tz: "Europe/Helsinki" } };
        if (type === "switch" && e.switchIds.includes(id)) return { id };
        if (type === "input" && id in e.inputs) return { id, type: e.inputs[id] === null ? "button" : "switch" };
        return null;
      },
      getComponentStatus(type, id) {
        if (type === "sys") return { unixtime: e.clock, time: e.localTime ?? "12:00" };
        if (type === "switch" && e.switchIds.includes(id)) return { id, output: e.physical[id] };
        if (type === "input" && id in e.inputs) return { id, state: e.inputs[id] };
        return null;
      },
      call(method, params, callback, data) {
        if (e.powerLost) return;
        function cb(res, code) { callback?.(res, code, "", data); }
        function reply(res, code) {
          timers.get(later(1, false, () => cb(res, code))).rpc = true;
        }
        if (method === "HTTP.Request") {
          e.requests.push({ ...params, payload: JSON.parse(params.body) });
          assert.equal(params.ssl_ca, null);
          assert.equal(params.url, "https://fixture.example/api/v1/devices/heartbeat");
          if (e.httpOffline) return reply(null, -1);
          const body = e.credential ? { data: e.credential } : null;
          if (e.deferHTTP) e.httpCallback = cb;
          else reply({ code: body ? 200 : 401, body: JSON.stringify(body) }, 0);
        } else if (method === "MQTT.SetConfig") {
          e.configAttempts.push(e.ms);
          e.lastConfigKeys = Object.keys(params.config).sort();
          if (e.configError) return reply(null, -1);
          const config = { ...e.config, ...params.config };
          delete config.pass;
          if (e.staleConfig) e.afterRestart = config;
          else e.config = config;
          reply({ restart_required: e.restartRequired ?? !!e.staleConfig }, 0);
        } else if (method === "Shelly.Reboot") {
          e.reboots++;
          reply({}, 0);
        } else if (method === "Switch.Set") {
          e.writes.push({ id: params.id, on: params.on });
          if (e.stuckRelays?.includes(params.id)) return;
          if (e.failRelay === params.id) return reply(null, -1);
          e.physical[params.id] = params.on;
          if (e.deferRelay) e.relayCallback = (res, code) => { cb(res, code); e.drain(); };
          else reply({}, 0);
        } else {
          throw Error(method);
        }
      },
    },
    MQTT: {
      isConnected() { return e.mqtt; },
      setConnectHandler(cb, data) { e.onConnect = () => cb(data); },
      setDisconnectHandler(cb, data) { e.onDisconnect = () => cb(data); },
      subscribe(t, cb) {
        e.mqttTopics.push(t);
        const plans = sourceVersion === "4.1.1" || sourceVersion === "4.1.2"
          ? [e.topic] : [e.topic + "/meta", e.topic + "/schedule"];
        assert.ok(plans.includes(t) || t === e.topic + "/probe");
        assert.ok(!e.subscriptions.has(t));
        e.subscriptions.set(t, cb);
      },
      unsubscribe(t) {
        return e.subscriptions.delete(t);
      },
      publish(t, msg, qos, retain) {
        e.mqttTopics.push(t);
        assert.equal(t, e.topic + "/ack");
        assert.equal(qos, 1);
        assert.equal(retain, false);
        assert.ok(msg.length <= 1024);
        e.acks.push(JSON.parse(msg));
        return true;
      },
    },
  });
  e.rx = (t, o) => {
    const cb = e.subscriptions.get(t);
    if (cb) cb(t, typeof o === "string" ? o : JSON.stringify(o));
  };
  e.receive = (t, o) => { e.rx(t, o); e.drain(); };
  e.timelineBytes = () => {
    const data = runInContext("active.d", context);
    if (!data) return 0;
    if (baseline) return data.reduce((n, page) => n + (page?.length ?? 0), 0);
    assert.equal(typeof data, "string");
    assert.ok(data.length <= 384);
    return data.length;
  };
  if (peak) {
    const json = runInContext("JSON", context);
    const parse = json.parse;
    json.parse = raw => {
      e.maxParsed = Math.max(e.maxParsed || 0, raw.length);
      return parse(raw);
    };
  }
  runInContext(sourceVersion === version ? script : loadScript(sourceVersion), context);
  e.drain();
  return e;
}

function assertBaseTopics(e) {
  assert.deepEqual([...e.subscriptions.keys()].sort(), [split ? e.topic + "/meta" : e.topic, e.topic + "/probe"]);
}

function setup(initial) {
  const e = environment(new Map(), initial);
  e.tick(); // Registration and durable device identity.
  e.tick(); // MQTT configuration.
  assert.equal(e.requests[0].payload.script_version, version);
  assert.equal(e.config.enable_rpc, false);
  assert.equal(e.config.enable_control, false);
  assert.equal(e.config.rpc_ntf, nativeNotifications);
  assert.equal(e.config.status_ntf, nativeNotifications);
  assert.equal(e.config.ssl_ca, "ca.pem");
  assertBaseTopics(e);
  return e;
}

function plan(overrides = {}) {
  return {
    v: 1,
    binding: 27,
    generation: 3,
    rev: 127,
    settings: 9,
    cid: "1".repeat(32),
    base,
    until: base + 7200,
    channels: [
      { id: 0, state: 1, updated: true, update_id: 52, event_key: 1999999, apply_until: base + 1800 },
      { id: 1, state: 0, updated: false, update_id: 18, event_key: 1999998 },
    ],
    failsafe: { mode: "state", state: 0 },
    codec: 1,
    count: 2,
    data: "hAcDhAcA",
    ...overrides,
  };
}

function replacementAtFirstEvent(overrides = {}) {
  return plan({
    rev: 128, cid: "2".repeat(32), base: base + 900, count: 1, data: "hAcA",
    channels: [
      { ...plan().channels[0], updated: false, apply_until: undefined },
      { ...plan().channels[1], state: 1, event_key: 2000001 },
    ],
    ...overrides,
  });
}

function ask(e, p = plan(), nonce = "a".repeat(32)) {
  e.receive(e.topic + "/probe", {
    v: 1, binding: p.binding, generation: p.generation, rev: p.rev, cid: p.cid,
    nonce, until: (e.clock ?? base) + 20,
  });
  return e.acks.at(-1);
}

function oneRelay(overrides = {}) {
  return plan({
    channels: [{ id: 0, state: 0, updated: false, update_id: 52, event_key: 1999999 }],
    count: 1, data: "hAcB", until: base + 1800, ...overrides,
  });
}

function densePlan(rev) {
  // Alternate +400 and -400 seconds around consecutive quarter hours.
  const data = btoa("\x94\x0a\x01\x64\x00" + "\xa4\x0d\x01\x64\x00".repeat(511));
  assert.equal(atob(data).length, 2560);
  return oneRelay({ rev, data, count: 1024, until: base + 1025 * 900 });
}

function turnOn(ids, ttl = 30) {
  return plan({
    channels: ids.map(id => ({ ...plan().channels[0], id, apply_until: base + ttl })),
    count: 0, data: "",
  });
}

function meta(overrides = {}) {
  return {
    v: 2, binding: 27, generation: 3, rev: 405, schedule_rev: 127, base, calculated: -300,
    channels: [[0, 0, null, null], [1, 0, null, null]], ...overrides,
  };
}

function schedule(overrides = {}) {
  return plan({ v: 2, settings: undefined, channels: [[0, 0, -300], [1, 0, null]], ...overrides });
}

function sendOn(e) {
  if (split) e.receive(metaTopic, meta({ channels: [[0, 1, 0, 1200]] }));
  else e.receive(topic, plan());
}

function sendOneRelay(e) {
  if (split) {
    e.receive(metaTopic, meta({ channels: [[0, 0, null, null]] }));
    e.receive(scheduleTopic, { ...oneRelay(), v: 2, settings: undefined, channels: [[0, 0, null]] });
  } else e.receive(topic, oneRelay());
}

if (!split) {
Deno.test("MQTT carries only schedules, probes and acknowledgements, never RPC frames", () => {
  const e = setup();
  const before = [...e.storage];
  const rpc = { id: 1, src: "client", method: "Switch.Set", params: { id: 1, on: true } };
  e.receive(device + "/command/switch:1", "on");
  for (const t of [device + "/rpc", topic, topic + "/probe"]) e.receive(t, rpc);
  const { v, binding, generation, rev, cid } = plan();
  e.receive(topic, plan(rpc));
  e.receive(topic + "/probe", {
    v, binding, generation, rev, cid, nonce: "a".repeat(32), until: base + 20, ...rpc,
  });
  assert.deepEqual(e.writes, []);
  assert.deepEqual(e.acks, []);
  assert.deepEqual([...e.storage], before);
  e.receive(topic, plan());
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
  assert.equal(ask(e).activation, "activated");
  assert.deepEqual(e.mqttTopics, [topic, topic + "/probe", topic + "/ack"]);
});

Deno.test("the retained plan is a schedule and probes are read-only", () => {
  const e = setup();
  assert.equal(ask(e).activation, "missing");
  const p = plan();
  e.receive(topic, p);
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
  e.physical[0] = false; // Physical user override after the one-time command.
  e.receive(topic, p);
  e.clock = base + 900;
  e.tick();
  assert.deepEqual(e.writes, [{ id: 0, on: true }, { id: 1, on: true }]);
  const before = Array.from(e.storage.entries());
  const a = ask(e);
  assert.equal(a.activation, "activated");
  assert.equal(a.mask, 3);
  assert.deepEqual(a.channels, [[0, 52, 1999999, "applied", 0], [1, 18, 2000001, "applied", 1]]);
  assert.deepEqual(Array.from(e.storage.entries()), before);
  assert.equal(e.physical[0], false);
});

Deno.test("retained replay after claimed relay interruption stays unknown", () => {
  const e = setup();
  e.deferRelay = true;
  e.receive(topic, plan());
  const resumed = environment(e.storage, {
    config: e.config, mqtt: false, httpOffline: true, physical: [false, false],
  });
  resumed.tick();
  resumed.receive(topic, plan());
  assert.deepEqual(resumed.writes, []);
  const a = ask(resumed);
  assert.equal(a.activation, "activated");
  assert.deepEqual(a.channels[0], [0, 52, 1999999, "unknown", 0]);
  resumed.clock = base + 900;
  resumed.tick();
  assert.deepEqual(resumed.writes, [{ id: 1, on: true }]);
});

Deno.test("invalid/oversized/wrong-binding schedule does not write persistent state", () => {
  const e = setup();
  const before = Array.from(e.storage.entries());
  e.receive(topic, plan({ binding: 99 }));
  e.receive(topic, plan({ data: "gAAH", count: 1 }));
  e.receive(topic, plan({ data: "hAcD", count: 2 }));
  e.receive(topic, " ".repeat(4097));
  e.receive(topic, plan({ channels: [{ ...plan().channels[0], id: 24 }] }));
  assert.deepEqual(Array.from(e.storage.entries()), before);
  assert.deepEqual(e.writes, []);
});

Deno.test("partial replacement bank never activates and bad committed bank fails closed", () => {
  const e = setup();
  e.receive(topic, plan());
  const next = plan({ rev: 128, cid: "2".repeat(32), until: base + 5400 });
  e.failKey = "b0p0";
  e.receive(topic, next);
  const resumed = environment(e.storage, { config: e.config });
  assert.equal(ask(resumed).active_rev, 127);
  assert.equal(ask(resumed, next).activation, "missing");
  resumed.receive(topic, next);
  assert.equal(ask(resumed, next).activation, "activated");
  e.storage.set("b0p0", "bad");
  const corrupted = environment(e.storage, { config: e.config });
  corrupted.tick();
  assert.deepEqual(corrupted.writes, []);
  assert.equal(corrupted.subscriptions.size, 0);
});

Deno.test("new shorter revision expires durably and the fixed fallback runs once per channel", () => {
  const e = setup();
  e.receive(topic, plan());
  const next = plan({ rev: 128, cid: "2".repeat(32), until: base + 2700 });
  e.receive(topic, next);
  e.clock = base + 2700;
  e.tick();
  e.tick();
  assert.deepEqual(e.writes.slice(1), [{ id: 0, on: false }, { id: 1, on: false }]);
  const restored = environment(e.storage, { config: e.config, clock: base + 2600 });
  restored.tick();
  restored.receive(topic, plan());
  assert.equal(ask(restored, next).activation, "missing");
  assert.deepEqual(restored.writes, []);
});

Deno.test("MQTT reset uses HTTPS bearer and preserves the plan journal", () => {
  const e = setup();
  e.receive(topic, plan());
  e.physical[0] = false;
  const journal = e.storage.get("journal");
  e.setMqtt(false);
  const config = packageFor(2);
  e.credential = {
    binding: config.binding,
    generation: config.generation,
    managed_config: { ...config, mqtt_password: "B".repeat(45) },
  };
  for (let i = 0; i < 8; i++) e.tick();
  assert.equal(e.requests.at(-1).headers.Authorization, "Bearer " + "T".repeat(43));
  assert.equal(e.requests.at(-1).payload.adoption_code, undefined);
  assert.equal(e.requests.at(-1).payload.installed_config_version, undefined);
  assert.equal(e.storage.get("journal"), journal);
  e.setMqtt(true);
  for (let i = 0; i < 8; i++) e.tick();
  assert.equal(e.requests.at(-1).payload.installed_config_version, 2);
  e.receive(topic, plan());
  assert.equal(e.physical[0], false);
  assert.equal(e.writes.length, 1);
});

Deno.test("replacement-base handoff survives a power cut before the relay claim", () => {
  const e = setup();
  e.receive(topic, plan());
  const next = replacementAtFirstEvent();
  e.clock = base + 900;
  let remaining = 1;
  const save = e.storage.set.bind(e.storage);
  e.storage.set = (key, value) => {
    if (key === "journal" && remaining-- <= 0) {
      e.cutPower();
      throw Error("lost power");
    }
    return save(key, value);
  };
  e.receive(topic, next);
  e.storage.set = save;
  assert.ok(e.powerLost);
  assert.equal(e.writes.length, 1);
  const restored = environment(e.storage, {
    config: e.config, clock: e.clock, physical: [false, false],
  });
  assert.equal(ask(restored, next).activation, "pending");
  restored.tick();
  assert.deepEqual(restored.writes, [{ id: 1, on: true }]);
  assert.equal(ask(restored, next).activation, "activated");
});

Deno.test("staged replacement survives reboot and keeps overrides until a real transition", () => {
  const e = setup();
  e.receive(topic, plan());
  e.physical[0] = false;
  e.clock = base + 899;
  const next = replacementAtFirstEvent();
  e.receive(topic, next);
  const before = Array.from(e.storage.entries());
  e.receive(topic, next);
  assert.deepEqual(Array.from(e.storage.entries()), before);
  assert.equal(ask(e, next).active_rev, 127);
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);

  const restored = environment(e.storage, {
    config: e.config, clock: e.clock, physical: [false, false], deferRelay: true,
  });
  const nonce = "c".repeat(32);
  assert.equal(ask(restored, next, nonce).activation, "missing");
  restored.tick();
  assert.deepEqual(restored.writes, []);
  restored.clock++;
  restored.tick();
  assert.deepEqual(restored.writes, [{ id: 1, on: true }]);
  assert.equal(ask(restored, next, nonce).activation, "pending");
  restored.relayCallback({}, 0);
  assert.equal(restored.acks.at(-1).activation, "activated");
  assert.equal(restored.acks.at(-1).nonce, nonce);
  assert.equal(restored.physical[0], false);
  restored.receive(topic, next);
  restored.tick();
  assert.deepEqual(restored.writes, [{ id: 1, on: true }]);
});

Deno.test("a folded baseline cannot act after predecessor expiry, even if staged on time", () => {
  const e = setup();
  e.receive(topic, plan({ until: base + 901, count: 1, data: "hAcD" }));
  e.clock = base + 899;
  const next = replacementAtFirstEvent();
  e.receive(topic, next);
  const restored = environment(e.storage, {
    config: e.config, clock: base + 901, physical: [false, false],
  });
  restored.tick();
  assert.equal(ask(restored, next).activation, "activated");
  assert.deepEqual(restored.writes, []);
  restored.physical[1] = true;
  restored.clock = base + 1800;
  restored.tick();
  restored.tick();
  assert.deepEqual(restored.writes, [{ id: 0, on: false }, { id: 1, on: false }]);
});

Deno.test("an expired staged revision cannot claim relays or replace its predecessor", () => {
  const e = setup();
  e.receive(topic, plan());
  e.clock = base + 899;
  const next = replacementAtFirstEvent({ until: base + 901, count: 0, data: "" });
  e.receive(topic, next);
  const restored = environment(e.storage, {
    config: e.config, clock: base + 901, physical: [true, false],
  });
  restored.tick();
  assert.equal(ask(restored, next).active_rev, 127);
  assert.deepEqual(restored.writes, [{ id: 1, on: true }]);
});

Deno.test("unknown wall clock keeps the previous policy and delays candidate activation", () => {
  const e = setup();
  e.receive(topic, plan());
  e.clock = null;
  const next = replacementAtFirstEvent({ failsafe: { mode: "state", state: 3 } });
  e.receive(topic, next);
  assert.equal(ask(e, next).active_rev, 127);
  e.tick();
  e.tick();
  assert.deepEqual(e.writes, [{ id: 0, on: true }, { id: 0, on: false }, { id: 1, on: false }]);
  e.clock = base + 900;
  e.tick();
  assert.equal(ask(e, next).activation, "activated");
  assert.deepEqual(e.writes.at(-1), { id: 1, on: true });
});

Deno.test("storage quarantine uses only the approved scoped fallback and accepts retirement", () => {
  for (const fault of ["journal", "b1p0"]) {
    const e = setup();
    const p = plan({
      channels: [plan().channels[0]], count: 0, data: "",
      failsafe: { mode: "state", state: 0 },
    });
    e.receive(topic, p);
    e.storage.set(fault, "bad");
    const restored = environment(e.storage, {
      config: e.config, clock: p.until, physical: [true, true],
    });
    const before = Array.from(e.storage.entries());
    restored.tick();
    assert.deepEqual(restored.writes, [{ id: 0, on: false }]);
    assert.equal(restored.physical[1], true);
    assert.deepEqual(Array.from(e.storage.entries()), before);
    assert.equal(restored.subscriptions.size, 0);
    restored.receive(topic, { ...p, rev: p.rev + 1 });
    restored.tick(); // A pending local fallback may defer the heartbeat.
    assert.equal(restored.requests.at(-1).headers.Authorization, "Bearer " + "T".repeat(43));
    assert.equal(restored.requests.at(-1).payload.controls_timestamp, undefined);
    restored.physical[0] = true;
    restored.tick();
    assert.equal(restored.physical[0], true);
    restored.credential = { binding: null, generation: null };
    for (let i = 0; i < 45; i++) restored.tick();
    const retired = environment(e.storage, { config: e.config, physical: [true, true] });
    retired.tick();
    assert.deepEqual(retired.writes, []);
    assert.equal(retired.subscriptions.size, 0);
  }
});

Deno.test("quarantine holds output without independent authority and preserves the replay floor", () => {
  for (const fault of ["no prov", "bad prov", "legacy prov without policy", "mixed scope"]) {
    const e = setup();
    e.receive(topic, plan());
    e.storage.set("journal", "bad");
    if (fault === "no prov") e.storage.delete("prov");
    if (fault === "bad prov") e.storage.set("prov", "bad");
    if (fault === "legacy prov without policy") {
      rewriteRecord(e.storage, "prov", (p) => { delete p.safety; });
    }
    if (fault === "mixed scope") {
      rewriteRecord(e.storage, "prov", (p) => { p.safety[0] = "wrong UUID"; });
    }
    const restored = environment(e.storage, {
      config: e.config, clock: base + 7200, physical: [true, true],
    });
    for (let i = 0; i < 8; i++) restored.tick();
    assert.equal(restored.subscriptions.size, 0);
    assert.deepEqual(restored.writes, []);
    for (const request of restored.requests) assert.equal(request.payload.adoption_code, undefined);
    assert.equal(e.storage.get("journal"), "bad");
  }
});

Deno.test("a valid v4.0.0 store gains the existing approved policy without replaying commands", () => {
  const e = setup();
  e.receive(topic, plan());
  rewriteRecord(e.storage, "prov", (p) => { delete p.safety; });
  const restored = environment(e.storage, {
    config: e.config, physical: [false, false],
  });
  restored.tick();
  restored.receive(topic, plan());
  assert.deepEqual(restored.writes, []);
  assert.equal(ask(restored).active_rev, 127);
  assert.ok(JSON.parse(JSON.parse(e.storage.get("prov"))[1]).safety);
});

Deno.test("eight channels and two full banks fit twelve storage keys with maximum settings", () => {
  const maxId = Number.MAX_SAFE_INTEGER;
  const maxTime = 4102444800;
  const switchIds = Array.from({ length: 8 }, (_, i) => 248 + i);
  const boot = environment(new Map(), {
    switchIds, restartRequired: true, physical: Array(256).fill(false), clock: maxTime - 120,
    credential: {
      ...packageFor(maxId), binding: maxId, generation: maxId,
      heartbeat_secret: "T".repeat(128), broker_host: "b".repeat(128), broker_port: 65535,
      mqtt_username: "u".repeat(64), mqtt_password: "p".repeat(45),
      client_id: "c".repeat(128), topic_prefix: "s".repeat(128),
    },
  });
  boot.tick();
  boot.tick();
  assert.equal(boot.reboots, 1);
  const e = environment(boot.storage, {
    switchIds, config: boot.config, clock: boot.clock, physical: boot.physical, credential: boot.credential,
  });
  const p = plan({
    binding: maxId, generation: maxId, rev: maxId - 1, settings: maxId,
    base: e.clock, until: maxTime, count: 0, data: "",
    channels: switchIds.map((id) => ({
      id, state: 1, updated: true, event_key: Math.floor((e.clock + 450) / 900),
      update_id: maxId, apply_until: maxTime,
    })),
    failsafe: {
      mode: "hours", state: 255, tz: "t".repeat(80), hours: Array(8).fill(16777215),
    },
  });
  e.receive(e.topic, JSON.stringify(p).padEnd(4096, " "));
  for (let i = 0; i < 8; i++) e.tick();
  assert.equal(e.writes.length, 8);
  const next = { ...p, rev: maxId, base: e.clock + 1 };
  e.receive(e.topic, JSON.stringify(next).padEnd(4096, " "));
  assert.equal(e.storage.size, 12);
  assert.ok(e.storage.get("journal").length <= 1024);
  assert.ok(e.storage.get("prov").length <= 1024);
  const restored = environment(e.storage, {
    switchIds, config: e.config, clock: next.base, physical: [...e.physical],
    credential: e.credential,
  });
  restored.tick();
  assert.equal(ask(restored, next).active_rev, maxId);
  assert.deepEqual(restored.writes, []);
});

Deno.test("an authenticated binding withdrawal blocks the old plan after reboot", () => {
  const e = setup();
  e.receive(topic, plan());
  e.credential = { binding: null, generation: null };
  for (let i = 0; i < 8; i++) e.tick();
  assert.equal(e.subscriptions.size, 0);
  const restored = environment(e.storage, { config: e.config, clock: base + 900 });
  restored.tick();
  assert.equal(restored.subscriptions.size, 0);
  assert.deepEqual(restored.writes, []);
});
}

Deno.test("managed MQTT repairs each control and notification flag even when HTTPS is offline", () => {
  const flags = ["enable_control", "enable_rpc", "rpc_ntf", "status_ntf"];
  for (const key of flags) {
    const e = setup();
    const expected = { ...e.config };
    e.httpOffline = true;
    e.config[key] = !expected[key];
    sendOn(e);
    assert.deepEqual(e.writes, []);
    e.advance(10000);
    assert.deepEqual(e.config, expected);
    assert.deepEqual(e.lastConfigKeys, flags);
    assert.equal(e.configAttempts.length, 2);
    sendOn(e);
    assert.deepEqual(e.writes, [{ id: 0, on: true }]);
  }
});

if (nativeNotifications) {
  Deno.test("managed MQTT upgrade from 3.0-rc1 enables notifications once without accepting native commands", () => {
    const old = environment(new Map(), {}, "3.0-rc1");
    old.tick();
    old.tick();
    const boot = environment(old.storage, { config: old.config, httpOffline: true });
    boot.advance(10000);
    assert.deepEqual(boot.config, { ...old.config, rpc_ntf: true, status_ntf: true });
    assert.equal(boot.configAttempts.length, 1);
    assert.deepEqual(boot.lastConfigKeys, ["enable_control", "enable_rpc", "rpc_ntf", "status_ntf"]);
    assertBaseTopics(boot);
    const rpc = { method: "Switch.Set", params: { id: 0, on: true } };
    boot.receive(device + "/rpc", rpc);
    boot.receive(device + "/command/switch:0", "on");
    boot.receive(metaTopic, meta({ ...rpc, channels: [[0, 1, 0, 1200]] }));
    assert.deepEqual(boot.writes, []);
    sendOn(boot);
    assert.deepEqual(boot.writes, [{ id: 0, on: true }]);
  });
}

Deno.test("delayed MQTT repair readback restores subscriptions without HTTPS or a second write", () => {
  const e = setup();
  e.httpOffline = true;
  e.staleConfig = true;
  e.restartRequired = false;
  e.config.enable_rpc = true;
  e.tick();
  assert.equal(e.subscriptions.size, 0);
  e.config = e.afterRestart;
  e.advance(30000);
  assert.equal(e.configAttempts.length, 2);
  assertBaseTopics(e);
  sendOn(e);
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
});

Deno.test("failed MQTT repairs back off without starving heartbeats or physical inputs", () => {
  const e = setup();
  const requests = e.requests.length;
  e.config.enable_rpc = true;
  e.configError = true;
  e.httpOffline = true;
  e.advance(60000);
  const repairs = e.configAttempts.length - 1;
  assert.ok(repairs >= 2 && repairs <= 6);
  assert.ok(e.requests.length > requests);
  sendOn(e);
  assert.deepEqual(e.writes, []);
  e.input(1, true);
  assert.equal(e.physical[1], true);
  e.configError = false;
  e.advance(180000);
  assert.equal(e.config.enable_rpc, false);
  sendOn(e);
  assert.equal(e.physical[0], true);
});

Deno.test("boot restores data-only MQTT before accepting schedules", () => {
  const e = setup();
  const boot = environment(e.storage, { config: { ...e.config, enable_rpc: true }, httpOffline: true });
  boot.tick();
  assert.deepEqual(boot.config, e.config);
  assert.equal(boot.configAttempts.length, 1);
  assertBaseTopics(boot);
});

Deno.test("a verified reboot allows one more restart for a later MQTT repair", () => {
  const first = environment(new Map(), { restartRequired: true });
  first.tick();
  first.tick();
  assert.equal(first.reboots, 1);
  for (const config of [first.config, null]) {
    const fresh = environment(new Map(first.storage), { config, httpOffline: true });
    if (!config) {
      assert.equal(fresh.subscriptions.size, 0);
      fresh.config = first.config;
      fresh.advance(3000);
    }
    assertBaseTopics(fresh);
    const unsafe = {
      config: { ...fresh.config, enable_rpc: true }, staleConfig: true, restartRequired: true, httpOffline: true,
    };
    const repair = environment(fresh.storage, unsafe);
    repair.tick();
    assert.equal(repair.reboots, 1);
    const retry = environment(repair.storage, unsafe);
    retry.advance(60000);
    assert.equal(retry.reboots, 0);
    assert.equal(retry.subscriptions.size, 0);
  }
});

Deno.test("configuration drift blocks acceptance from a different MQTT broker", () => {
  const e = setup();
  e.config.server = "not-porssari.example:8883";
  sendOn(e);
  assert.deepEqual(e.writes, []);
  assert.equal(ask(e), undefined);
});

if (!split) {
Deno.test("hourly fallback uses device local time only in the configured timezone", () => {
  const e = setup();
  const p = plan({ until: base + 3600,
    failsafe: { mode: "hours", state: 0, tz: "Europe/Helsinki", hours: [2 ** 12, 2 ** 13] },
  });
  e.receive(topic, p);
  e.clock = base + 3600;
  e.localTime = "12:00";
  e.tick();
  e.tick();
  assert.deepEqual(e.writes.slice(-2), [{ id: 0, on: true }, { id: 1, on: false }]);
  e.physical[0] = false;
  e.tick();
  assert.equal(e.physical[0], false);
  e.localTime = "13:00";
  e.tick();
  e.tick();
  assert.deepEqual(e.writes.slice(-2), [{ id: 0, on: false }, { id: 1, on: true }]);
});

Deno.test("early probe receives final evidence after the matching plan and relay finish", () => {
  const e = setup();
  const p = plan();
  const nonce = "b".repeat(32);
  const before = Array.from(e.storage.entries());
  assert.equal(ask(e, p, nonce).activation, "missing");
  assert.deepEqual(Array.from(e.storage.entries()), before);
  assert.deepEqual(e.writes, []);

  e.deferRelay = true;
  e.receive(topic, p);
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
  assert.equal(e.acks.length, 1);
  e.tick();
  assert.equal(e.acks.length, 1);
  e.relayCallback({}, 0);
  assert.equal(e.acks.length, 2);
  assert.equal(e.acks.at(-1).nonce, nonce);
  assert.equal(e.acks.at(-1).activation, "activated");
  assert.deepEqual(e.acks.at(-1).channels[0], [0, 52, 1999999, "applied", 1]);
  e.tick();
  assert.equal(e.acks.length, 2);
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
});

Deno.test("only the newest same-revision nonce is kept during pending actuation", () => {
  const e = setup();
  e.deferRelay = true;
  e.receive(topic, plan());
  assert.equal(ask(e, plan(), "b".repeat(32)).activation, "pending");
  assert.equal(ask(e, plan(), "c".repeat(32)).activation, "pending");
  e.relayCallback({}, 0);
  assert.equal(e.acks.length, 3);
  assert.equal(e.acks.at(-1).nonce, "c".repeat(32));
  assert.equal(e.acks.at(-1).activation, "activated");
});

Deno.test("expired deferred probes are dropped even if the matching plan later arrives", () => {
  const e = setup();
  assert.equal(ask(e).activation, "missing");
  e.clock = base + 20;
  e.receive(topic, plan());
  e.tick();
  assert.equal(e.acks.length, 1);
  assert.equal(ask(e, plan(), "b".repeat(32)).activation, "activated");
});

Deno.test("out-of-order switch IDs are rejected before any flash write", () => {
  const e = setup();
  const before = [...e.storage];
  e.receive(topic, plan({ channels: plan().channels.reverse(), count: 0, data: "" }));
  assert.deepEqual([...e.storage], before);
  assert.deepEqual(e.writes, []);
});

Deno.test("a higher revision cannot roll back a queued command", () => {
  function burst(v, onId, offId, delay) {
    const first = oneRelay({ v });
    const on = { ...turnOn([0]), v, rev: 128 };
    on.channels[0].update_id = onId;
    const off = { ...on, rev: 129, channels: [{ ...on.channels[0], update_id: offId, state: 0 }] };
    if (v === 2) {
      const latest = Math.max(onId, offId);
      first.channels = [[0, 0, null, 52 - latest]];
      on.channels = [[0, 1, null, onId - latest, 30]];
      off.channels = [[0, 0, null, offId - latest, 30]];
    }
    const e = setup();
    e.receive(topic, first);
    e.rx(topic, on);
    e.advance(delay);
    e.rx(topic, off);
    e.drain();
    const winner = onId > offId ? on : off;
    assert.equal(ask(e, winner).active_rev, winner.rev, `v${v} ${onId}/${offId} after ${delay} ms`);
    assert.deepEqual(e.writes, [{ id: 0, on: winner === on }]);
  }
  for (const v of baseline ? [1] : [1, 2]) {
    for (const delay of [0, 10]) burst(v, 53, 51, delay);
    if (baseline) continue;
    for (const delay of [0, 10, 55, 100]) burst(v, 54, 53, delay);
    burst(v, 53, 54, 0);
  }
});

Deno.test("a relay transition during plan processing cannot roll back the command ID", () => {
  for (const ms of [5, 55]) {
    const e = setup();
    const make = (rev, update_id) => oneRelay({
      rev, channels: [{ ...oneRelay().channels[0], update_id }],
    });
    e.receive(topic, make(127, 1));
    const current = make(128, 5);
    e.receive(topic, current);
    e.beforeTick(ms);
    e.clock = base + 900;
    e.receive(topic, make(129, 3));
    assert.equal(ask(e, current).active_rev, 128);
    const reboot = environment(e.storage, { config: e.config, clock: e.clock, physical: [...e.physical] });
    reboot.tick();
    assert.equal(ask(reboot, current).activation, "activated");
    assert.deepEqual(reboot.writes, []);
  }
});

Deno.test("each fallback episode runs once even if the same plan previously lost its clock", () => {
  const e = setup();
  e.receive(topic, oneRelay());
  e.clock = null;
  e.tick();
  assert.equal(e.physical[0], false);
  e.clock = base + 900;
  e.tick();
  assert.equal(e.physical[0], true);
  e.clock = base + 1800;
  e.tick();
  assert.equal(e.physical[0], false);
  e.manual(0, true);
  e.tick();
  assert.equal(e.physical[0], true);
});

Deno.test("a later future candidate waits while both banks are occupied", () => {
  const e = setup();
  e.receive(topic, oneRelay());
  const staged = oneRelay({ rev: 128, base: base + 4 });
  e.receive(topic, staged);
  e.failKey = "b0p0";
  e.receive(topic, oneRelay({ rev: 129, base: base + 5 }));
  const reboot = environment(e.storage, { config: e.config, clock: base + 4 });
  reboot.tick();
  assert.equal(ask(reboot, staged).activation, "activated");
});

Deno.test("interrupted immediate replacement recovers only an intact staged payload", () => {
  for (const failedPart of [0, 1]) {
    const e = setup();
    e.receive(topic, oneRelay());
    const staged = oneRelay({ rev: 128, base: base + 4 });
    e.receive(topic, JSON.stringify(staged).padEnd(1800, " "));
    e.failKey = "b0p" + failedPart;
    e.receive(topic, JSON.stringify(oneRelay({ rev: 129 })).padEnd(1800, " "));
    assert.equal(e.storage.get("m0"), "");
    const reboot = environment(e.storage, { config: e.config, clock: base + 4 });
    reboot.tick();
    assert.equal(ask(reboot, staged).active_rev, failedPart === 0 ? 128 : 127);
    if (failedPart === 0) assert.ok(e.storage.get("m0"));
    assert.deepEqual(reboot.writes, []);
  }
});

Deno.test("a newer candidate due with its predecessor prevents a transient ON pulse", () => {
  const e = setup();
  e.receive(topic, oneRelay());
  const on = { ...turnOn([0]), rev: 128, base: base + 5 };
  const off = { ...on, rev: 129, channels: [{ ...on.channels[0], state: 0, update_id: 53 }] };
  e.receive(topic, on);
  e.receive(topic, off);
  e.clock = base + 5;
  e.tick();
  assert.equal(ask(e, off).activation, "activated");
  assert.ok(!e.writes.some(w => w.on));
  assert.equal(e.physical[0], false);
});

Deno.test("a future staged plan cannot block a newer short plan after clock recovery", () => {
  const e = setup();
  e.receive(topic, oneRelay());
  e.clock = null;
  e.receive(topic, oneRelay({ rev: 128, base: base + 1800, until: base + 3600 }));
  const next = { ...turnOn([0]), rev: 129, until: base + 30 };
  e.receive(topic, next);
  e.clock = base;
  e.tick();
  assert.equal(ask(e, next).activation, "activated");
  assert.equal(e.physical[0], true);
});

Deno.test("a five-byte time delta in a valid plan is decoded without 32-bit overflow", () => {
  const e = setup();
  const p = oneRelay({ data: btoa("\x80\x80\x80\x80\x01\x01"), until: base + 2 ** 28 + 1 });
  e.receive(topic, p);
  assert.equal(ask(e, p).activation, "activated");
  e.clock = p.until - 1;
  e.tick();
  assert.equal(e.physical[0], true);
});

Deno.test("Base64 padding is canonical and never allowed between pages", () => {
  const e = setup();
  const before = [...e.storage];
  e.receive(topic, oneRelay({ data: "AQF=" }));
  e.receive(topic, oneRelay({ data: "A".repeat(511) + "=AQE=" }));
  assert.deepEqual([...e.storage], before);
  e.receive(topic, JSON.stringify(oneRelay({ data: "AQE=" })).replace("AQE=", "AQE\\u003d"));
  e.clock = base + 1;
  e.tick();
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
});

Deno.test("a nested data field before the schedule survives a flash round trip", () => {
  const e = setup();
  const p = oneRelay();
  e.receive(topic, { meta: { data: p.data }, ...p });
  const next = environment(e.storage, { config: e.config, clock: base + 900 });
  next.tick();
  assert.deepEqual(next.writes, [{ id: 0, on: true }]);
  assert.equal(ask(next, p).activation, "activated");
});

Deno.test("a real 1024-event timeline yields between batches and restores from either full bank", () => {
  const e = setup();
  for (const rev of [127, 128]) {
    const p = densePlan(rev);
    const before = [...e.storage];
    e.rx(topic, JSON.stringify(p).padEnd(4096, " "));
    assert.deepEqual([...e.storage], before);
    e.drain();
    assert.equal(ask(e, p).activation, "activated");
    const reboot = environment(e.storage, { config: e.config, clock: base + 1024 * 900 - 400 });
    reboot.tick();
    const a = ask(reboot, p);
    assert.equal(a.activation, "activated");
    assert.equal(a.channels[0][2], 2001024);
    assert.equal(reboot.timelineBytes(), 0);
    assert.ok(reboot.maxEncoded <= 512 && reboot.maxDecoded <= 384);
  }
  assert.equal(e.storage.size, 12);
  assert.ok(e.maxEncoded <= 512 && e.maxDecoded <= 384);
});

Deno.test("a queued replacement releases consumed pages and retains future events across clock loss", () => {
  const e = setup();
  e.rx(topic, densePlan(127));
  e.advance(90);
  e.receive(topic, densePlan(128));
  assert.equal(ask(e, densePlan(128)).activation, "activated");
  assert.equal(e.timelineBytes(), baseline ? 2560 : 384);
  const reads = e.chunkReads;
  e.clock = base + 512 * 900 - 400;
  e.tick();
  if (!baseline) assert.ok(e.chunkReads > reads);
  const remaining = e.timelineBytes();
  assert.ok(remaining > 0 && remaining < 2560);
  e.clock = null;
  e.tick();
  assert.equal(e.timelineBytes(), remaining);
  e.clock = base + 513 * 900 + 400;
  e.tick();
  assert.equal(e.physical[0], true);
  e.clock = base + 1025 * 900;
  e.tick();
  assert.equal(e.timelineBytes(), 0);
  assert.equal(e.physical[0], false);
});

if (!baseline) {
  Deno.test("4.1.1 flash upgrades without repeating the last relay claim", () => {
    const old = environment(new Map(), {}, "4.1.1");
    old.tick();
    old.tick();
    const p = densePlan(127);
    old.receive(topic, p);
    old.clock = base + 1300;
    old.tick();
    assert.deepEqual(old.writes, [{ id: 0, on: true }]);
    const boot = environment(old.storage, { config: old.config, clock: old.clock });
    boot.tick();
    assert.equal(ask(boot, p).activation, "activated");
    assert.deepEqual(boot.writes, []);
    const reads = boot.chunkReads;
    boot.clock = base + 513 * 900 + 400;
    boot.tick();
    assert.ok(boot.chunkReads > reads);
    assert.deepEqual(boot.writes, [{ id: 0, on: true }]);
  });

  Deno.test("relative seconds survive rebasing and reboot without replaying a command", () => {
    const e = setup();
    const p = plan({ v: 2, channels: [[0, 1, -300, 0, 1800], [1, 0, null, null]] });
    e.receive(topic, p);
    assert.deepEqual(ask(e, p).channels, [
      [0, base, base - 300, "applied", 1], [1, 0, 0, "not_requested", 0],
    ]);
    e.manual(0, false);
    e.clock += 10;
    const next = {
      ...p, rev: 128, base: e.clock, cid: "2".repeat(32), data: btoa("\xfa\x06\x03\x84\x07\x00"),
      channels: [[0, 1, -310, -10, 1790], [1, 0, null, null]],
    };
    e.receive(topic, next);
    assert.equal(ask(e, next).activation, "activated");
    assert.deepEqual(e.writes, [{ id: 0, on: true }]);
    const boot = environment(e.storage, { config: e.config, clock: base + 899 });
    boot.tick();
    assert.deepEqual(boot.writes, []);
    boot.clock++;
    boot.tick();
    assert.deepEqual(boot.writes, [{ id: 1, on: true }]);
    assert.deepEqual(ask(boot, next).channels[1], [1, 0, base + 900, "applied", 1]);
  });

  Deno.test("zero is a real offset and the immediate deadline is relative to the plan", () => {
    const p = plan({ v: 2, channels: [[0, 1, 0, 0, 5]], count: 0, data: "" });
    const e = setup({ clock: base + 5 });
    e.receive(topic, p);
    assert.deepEqual(e.writes, []);
    assert.deepEqual(ask(e, p).channels[0].slice(0, 3), [0, base, base]);
    e.receive(topic, { ...p, rev: 128, base: e.clock, channels: [[0, 1, -5, 0, 5]] });
    assert.deepEqual(e.writes, [{ id: 0, on: true }]);
  });

  Deno.test("invalid relative rows do not touch either bank", () => {
    const e = setup();
    const before = [...e.storage];
    for (const row of [
      [0, 1, 0], [0, 1, 0, null, 10], [0, 1, 0, 0, 0], [0, 1, 0, 0, -1],
      [0, 1, 1, 0], [0, 1, 0, 1], [0, 1, -0.5, 0], [0, 1, 0, "0"],
      [0, 1, -base, 0], [0, 1, 0, -base], [0, 1, 0, 0, 4102444801 - base],
    ]) e.receive(topic, plan({ v: 2, channels: [row], count: 0, data: "" }));
    assert.deepEqual([...e.storage], before);
    assert.deepEqual(e.writes, []);
  });

  Deno.test("a binding cannot mix v1 IDs and v2 timestamps across restarts", () => {
    const relative = plan({ v: 2, channels: [[0, 1, 0, 0, 60]], count: 0, data: "" });
    for (const [first, other] of [[plan(), relative], [relative, plan()]]) {
      const e = setup();
      e.receive(topic, first);
      const boot = environment(e.storage, { config: e.config });
      boot.receive(topic, { ...other, rev: 128, cid: "2".repeat(32) });
      assert.equal(ask(boot, first).activation, "activated");
      assert.deepEqual(boot.writes, []);
    }
  });

  Deno.test("a corrupt or missing unread chunk triggers fallback while held inputs still win", () => {
    for (const held of [false, true]) {
      const e = setup({ inputs: [held], physical: [true, false] });
      e.receive(topic, densePlan(127));
      const chunk = e.storage.get("b1p1");
      if (held) e.storage.delete("b1p1");
      else e.storage.set("b1p1", (chunk[0] === "A" ? "B" : "A") + chunk.slice(1));
      e.clock = base + 513 * 900 + 400;
      e.tick();
      assert.equal(e.subscriptions.size, 0);
      assert.equal(e.physical[0], held);
      if (held) e.input(0, false);
      assert.deepEqual(e.writes, [{ id: 0, on: false }]);
    }
  });
}

Deno.test("all eight commands complete inside the reader window, including switch 255", () => {
  const switchIds = [0, 1, 2, 3, 4, 5, 6, 255];
  const e = setup({ switchIds, physical: Array(256).fill(false) });
  const p = turnOn(switchIds);
  const start = e.ms;
  assert.equal(ask(e, p).activation, "missing");
  e.receive(topic, p);
  assert.ok(e.ms - start < 5000);
  assert.deepEqual(e.writes, switchIds.map(id => ({ id, on: true })));
  const a = e.acks.at(-1);
  assert.equal(a.activation, "activated");
  assert.equal(a.channels.length, switchIds.length);
  assert.ok(a.channels.every(row => row[3] === "applied" && row[4] === 1));
});

Deno.test("a command expiring behind a busy relay is never reported as not requested", () => {
  const e = setup({ deferRelay: true });
  const p = turnOn([0, 1], 1);
  e.receive(topic, p);
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
  e.clock++;
  e.relayCallback({}, 0);
  e.tick();
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
  const a = ask(e, p);
  assert.equal(a.activation, "activated");
  assert.equal(a.channels[0][3], "applied");
  assert.equal(a.channels[1][3], "unknown");
  assert.equal(a.channels[1][4], 0);
});

Deno.test("the local watchdog releases the queue and ignores late relay replies", () => {
  const e = setup({ deferRelay: true });
  const p = turnOn([0, 1]);
  e.receive(topic, p);
  const first = e.relayCallback;
  e.advance(4000);
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
  e.advance(2100);
  assert.deepEqual(e.writes, [{ id: 0, on: true }, { id: 1, on: true }]);
  first({}, 0);
  assert.equal(ask(e, p).activation, "pending");
  e.relayCallback({}, 0);
  assert.deepEqual(ask(e, p).channels.map(row => row[3]), ["unknown", "applied"]);
  e.deferRelay = false;
  e.clock = p.until;
  e.tick();
  assert.deepEqual(e.physical, [false, false]);
});

Deno.test("a lost local response cannot prevent expiry fallback or the next heartbeat", () => {
  const e = setup({ deferRelay: true });
  const p = oneRelay();
  e.receive(topic, p);
  e.clock = base + 900;
  e.tick();
  assert.equal(e.physical[0], true);
  e.deferRelay = false;
  e.clock = p.until;
  e.advance(8000);
  assert.deepEqual(e.writes, [{ id: 0, on: true }, { id: 0, on: false }]);
  assert.ok(e.requests.length >= 2);
  e.relayCallback({}, 0);
  assert.equal(e.physical[0], false);
});

Deno.test("clock recovery cancels a fallback still queued behind a relay RPC", () => {
  const e = setup({ deferRelay: true });
  e.receive(topic, turnOn([0]));
  e.clock = null;
  e.tick();
  e.clock = base + 2;
  e.deferRelay = false;
  e.relayCallback({}, 0);
  e.tick();
  assert.deepEqual(e.writes, [{ id: 0, on: true }]);
});
}

Deno.test("an unanswered HTTP call neither blocks relays nor retires a later healthy session", () => {
  const e = setup();
  sendOneRelay(e);
  e.deferHTTP = true;
  e.advance(6000);
  const stale = e.httpCallback;
  e.deferHTTP = false;
  e.clock = base + 900;
  e.tick();
  assert.equal(e.physical[0], true);
  e.advance(45000);
  assert.ok(e.requests.length >= 3);
  stale({ code: 401 }, 0);
  assert.equal(ask(e, oneRelay()).activation, "activated");
});

Deno.test("repeated MQTT configuration failures back off despite successful HTTPS", () => {
  const e = environment(new Map(), { configError: true });
  e.tick();
  e.credential = { binding: 27, generation: 3, managed_config: packageFor() };
  e.advance(60000);
  const attempts = e.configAttempts;
  assert.ok(attempts.length >= 3 && attempts.length <= 6);
  assert.ok(attempts[2] - attempts[1] > attempts[1] - attempts[0]);
  e.configError = false;
  e.advance(180000);
  assert.equal(e.subscriptions.size, 2);
});

Deno.test("stale config before a required reboot does not quarantine the storage", () => {
  const credential = { ...packageFor(), binding: null, generation: null };
  const e = environment(new Map(), { credential, staleConfig: true });
  e.tick();
  e.tick();
  assert.equal(e.reboots, 1);
  assert.ok(e.requests.every(r => !r.payload.installed_config_version));
  const reboot = environment(e.storage, { config: e.afterRestart, credential });
  reboot.advance(15000);
  assert.ok(reboot.requests.some(r => r.payload.installed_config_version === 1));
});

Deno.test("delayed config readback survives a later reboot without another managed_config", () => {
  const e = environment(new Map(), { staleConfig: true, restartRequired: false });
  e.tick();
  e.tick();
  assert.equal(e.reboots, 0);
  assert.ok(e.requests.every(r => !r.payload.installed_config_version));
  e.config = e.afterRestart;
  e.credential = { channel: 3, binding: 27, generation: 3, connection_state: "active", config_version: 1 };
  e.advance(60000);
  assert.ok(e.requests.some(r => r.payload.installed_config_version === 1));
  const reboot = environment(e.storage, { config: e.config, credential: e.credential });
  reboot.tick();
  assert.equal(reboot.subscriptions.size, 2);
  assert.equal(reboot.requests[0].payload.installed_config_version, 1);
});

Deno.test("a connected but unbound device polls again before the normal maintenance interval", () => {
  const credential = { ...packageFor(), binding: null, generation: null };
  const e = environment(new Map(), { credential });
  e.tick();
  e.tick();
  e.credential = { binding: null, generation: null, connection_state: "active", config_version: 1 };
  e.advance(6000);
  assert.equal(e.subscriptions.size, 0);
  e.credential = { ...e.credential, binding: 27, generation: 3 };
  e.advance(75000);
  assert.equal(e.subscriptions.size, 2);
});

Deno.test("a held input at boot wins offline and restores the previous output without a plan", () => {
  const e = environment(new Map(), { httpOffline: true, mqtt: false, inputs: [true, false] });
  e.tick();
  assert.deepEqual(e.physical, [true, false]);
  e.manual(0, false);
  e.tick();
  assert.deepEqual(e.physical, [true, false]);
  e.input(0, false);
  e.tick();
  assert.deepEqual(e.physical, [false, false]);
  e.manual(0, true);
  e.input(0, true);
  e.input(0, false);
  e.tick();
  assert.deepEqual(e.physical, [true, false]);
});

Deno.test("a stateless button never acts as a held input", () => {
  const e = setup({ inputs: [null, null] });
  sendOneRelay(e);
  e.input(0, null);
  e.tick();
  assert.deepEqual(e.writes, []);
  e.clock = base + 900;
  e.tick();
  e.clock = base + 1800;
  e.tick();
  assert.deepEqual(e.writes, [{ id: 0, on: true }, { id: 0, on: false }]);
});

Deno.test("a failed forced output cannot starve the next channel or the heartbeat", () => {
  const e = setup({ failRelay: 0, inputs: [false, false] });
  e.inputs = [true, true];
  e.advance(8000);
  assert.ok(e.writes.filter(w => w.id === 0).length >= 2);
  assert.deepEqual(e.physical, [false, true]);
  assert.ok(e.requests.length >= 2);
});

if (!split) {
Deno.test("release follows fallback while clockless and the same plan after clock recovery", () => {
  const e = setup({ inputs: [false, false] });
  const p = turnOn([0]);
  e.receive(topic, p);
  e.input(0, true);
  e.clock = null;
  e.tick();
  assert.equal(e.physical[0], true);
  e.input(0, false);
  e.tick();
  assert.equal(e.physical[0], false);
  e.input(0, true);
  e.clock = base + 10;
  e.tick();
  e.input(0, false);
  e.tick();
  assert.equal(e.physical[0], true);
  e.clock = p.until;
  e.tick();
  assert.equal(e.physical[0], false);
});

Deno.test("release before the restored plan starts uses fallback", () => {
  const e = setup();
  e.receive(topic, turnOn([0]));
  const reboot = environment(e.storage, {
    config: e.config, clock: null, inputs: [true, false], physical: [true, false],
  });
  reboot.tick();
  assert.equal(reboot.physical[0], true);
  reboot.clock = base - 60;
  reboot.input(0, false);
  reboot.tick();
  assert.equal(reboot.physical[0], false);
});

Deno.test("an input masks only its own OFF command, including across replay and fallback", () => {
  const e = setup({ inputs: [false, false] });
  const p = turnOn([0, 1]);
  p.channels[1].state = 0;
  e.input(1, true);
  e.receive(topic, p);
  e.receive(topic, p);
  e.tick();
  assert.deepEqual(e.physical, [true, true]);
  const a = ask(e, p);
  assert.equal(a.mask, 1);
  assert.equal(a.channels[0][3], "applied");
  assert.ok(["unknown", "failed"].includes(a.channels[1][3]));
  assert.equal(a.channels[1][4], 1);
  e.clock = p.until;
  e.tick();
  assert.deepEqual(e.physical, [false, true]);
  assert.ok(!e.writes.some(w => w.id === 1 && !w.on));
  e.input(1, false);
  e.tick();
  assert.deepEqual(e.physical, [false, false]);
});

Deno.test("release follows the current timeline rather than the pre-input relay state", () => {
  const e = setup({ inputs: [false, false] });
  const p = oneRelay({ count: 2, data: "hAcBhAcA", until: base + 2700 });
  e.receive(topic, p);
  e.input(0, true);
  e.clock = base + 900;
  e.tick();
  e.input(0, false);
  e.tick();
  assert.equal(e.physical[0], true);
  e.input(0, true);
  e.clock = base + 1800;
  e.tick();
  assert.equal(e.physical[0], true);
  assert.ok(!e.writes.some(w => !w.on));
  e.input(0, false);
  e.tick();
  assert.equal(e.physical[0], false);
});

Deno.test("a signal arriving while an OFF call is in flight takes priority when the call completes", () => {
  const e = setup({ physical: [true, false], inputs: [false, false], deferRelay: true });
  const p = turnOn([0]);
  p.channels[0].state = 0;
  e.receive(topic, p);
  assert.deepEqual(e.writes, [{ id: 0, on: false }]);
  e.input(0, true);
  e.deferRelay = false;
  e.relayCallback({}, 0);
  e.tick();
  assert.deepEqual(e.physical, [true, false]);
  e.input(0, false);
  e.tick();
  assert.deepEqual(e.physical, [false, false]);
});

Deno.test("a held input takes priority over recovery fallback after storage damage", () => {
  const e = setup();
  e.receive(topic, oneRelay());
  e.storage.set("journal", "bad");
  const reboot = environment(e.storage, {
    config: e.config, inputs: [true, false], physical: [true, false],
  });
  reboot.tick();
  assert.deepEqual(reboot.physical, [true, false]);
  assert.ok(!reboot.writes.some(w => !w.on));
  reboot.input(0, false);
  reboot.tick();
  assert.deepEqual(reboot.physical, [false, false]);
});
} else {
  Deno.test("only valid device metadata requests a schedule; RPC frames are ignored", () => {
    const e = setup();
    const before = [...e.storage];
    e.receive(topic, plan());
    e.receive(scheduleTopic, schedule());
    for (const bad of [
      { method: "Switch.Set" }, { binding: 28 }, { generation: 4 }, { schedule_rev: 0 },
      { calculated: 1 }, { channels: [[0, 1, null, 60]] }, { channels: [[0, 1, 0.1, null]] },
      { channels: [[0, 1, 0, 60], [0, 0, null, null]] }, { channels: [[9, 0, null, null]] },
    ]) e.receive(metaTopic, meta(bad));
    assert.deepEqual([...e.storage], before);
    assert.ok(!e.mqttTopics.includes(scheduleTopic));
    e.receive(metaTopic, meta());
    assert.ok(e.subscriptions.has(scheduleTopic));
    for (const bad of [
      { method: "Switch.Set" }, { binding: 28 }, { generation: 4 }, { rev: 126 }, { rev: 128 },
      { channels: [[0, 0, null]] }, { data: "broken" },
    ]) e.receive(scheduleTopic, schedule(bad));
    assert.equal(e.chunkWrites, 0);
    assert.deepEqual(e.writes, []);
    e.receive(scheduleTopic, schedule());
    assert.equal(ask(e, schedule()).activation, "activated");
    assert.ok(!e.subscriptions.has(scheduleTopic));
  });

  Deno.test("retained metadata, recalculation and reconnect reuse an intact schedule", () => {
    const e = setup();
    e.receive(metaTopic, meta());
    e.receive(scheduleTopic, schedule());
    assert.equal(e.chunkWrites, 1);
    const next = meta({ rev: 406, calculated: 0 });
    e.receive(metaTopic, next);
    e.setMqtt(false);
    e.tick();
    assert.equal(e.subscriptions.size, 0);
    e.setMqtt(true);
    e.tick();
    e.receive(metaTopic, next);
    assert.equal(e.mqttTopics.filter(t => t === scheduleTopic).length, 1);
    assert.equal(e.chunkWrites, 1);
    const boot = environment(e.storage, { config: e.config });
    boot.tick();
    boot.receive(metaTopic, next);
    assert.equal(ask(boot, schedule()).activation, "activated");
    assert.ok(!boot.mqttTopics.includes(scheduleTopic));
    assert.equal(boot.chunkWrites, 0);
  });

  Deno.test("a newer snapshot supersedes an unfinished download and stale metadata", () => {
    const e = setup();
    e.receive(metaTopic, meta());
    e.rx(scheduleTopic, schedule());
    e.advance(10);
    e.receive(metaTopic, meta({ rev: 406, schedule_rev: 128 }));
    e.receive(metaTopic, meta());
    e.receive(scheduleTopic, schedule());
    assert.ok(e.subscriptions.has(scheduleTopic));
    const next = schedule({ rev: 128, cid: "2".repeat(32) });
    e.receive(scheduleTopic, next);
    assert.equal(ask(e, next).activation, "activated");
    assert.ok(!e.subscriptions.has(scheduleTopic));
  });

  Deno.test("a lost retained schedule is requested again after reconnect", () => {
    const e = setup();
    e.receive(metaTopic, meta());
    e.setMqtt(false);
    e.tick();
    assert.equal(e.subscriptions.size, 0);
    e.setMqtt(true);
    e.tick();
    e.receive(metaTopic, meta());
    assert.ok(e.subscriptions.has(scheduleTopic));
    e.receive(scheduleTopic, schedule());
    assert.equal(ask(e, schedule()).activation, "activated");
    assert.ok(!e.subscriptions.has(scheduleTopic));
  });

  Deno.test("a damaged bank accepts only its exact replacement without repeating a one-shot", () => {
    const e = setup();
    const command = meta({ channels: [[0, 1, 0, null], [1, 0, null, null]] });
    e.receive(metaTopic, command);
    e.receive(scheduleTopic, schedule());
    assert.deepEqual(e.writes, [{ id: 0, on: true }]);
    e.storage.set("b1p0", "bad");
    const boot = environment(e.storage, { config: e.config });
    boot.tick();
    boot.receive(metaTopic, command);
    assert.ok(boot.subscriptions.has(scheduleTopic));
    boot.receive(scheduleTopic, schedule({ cid: "f".repeat(32) }));
    assert.ok(boot.subscriptions.has(scheduleTopic));
    boot.receive(scheduleTopic, schedule());
    assert.equal(ask(boot, schedule()).activation, "activated");
    assert.ok(!boot.subscriptions.has(scheduleTopic));
    assert.ok(!boot.writes.some(w => w.on));
  });

  Deno.test("clockless repair of an active revision survives another reboot before time sync", () => {
    const e = setup();
    const command = meta({ channels: [[0, 1, 0, null], [1, 0, null, null]] });
    e.receive(metaTopic, command);
    e.receive(scheduleTopic, schedule());
    assert.deepEqual(e.writes, [{ id: 0, on: true }]);
    e.storage.set("b1p0", "bad");
    const repair = environment(e.storage, { config: e.config, clock: null });
    repair.tick();
    assert.ok(repair.subscriptions.has(scheduleTopic));
    repair.receive(scheduleTopic, schedule());
    assert.ok(!repair.writes.some(w => w.on));
    const boot = environment(e.storage, { config: e.config, clock: base + 31 });
    boot.tick();
    assertBaseTopics(boot);
    boot.receive(metaTopic, command);
    assert.equal(ask(boot, schedule()).activation, "activated");
    assert.ok(!boot.mqttTopics.includes(scheduleTopic));
    assert.ok(!boot.writes.some(w => w.on));
  });

  Deno.test("a future replacement hands off transitions at its start exactly once", () => {
    const e = setup();
    e.receive(metaTopic, meta());
    e.receive(scheduleTopic, schedule());
    e.clock = base + 895;
    const next = schedule({
      rev: 128, cid: "2".repeat(32), base: base + 900,
      channels: [[0, 1, 0], [1, 1, 0]], count: 1, data: "hAcA",
    });
    e.receive(metaTopic, meta({ rev: 406, schedule_rev: 128, base: e.clock }));
    e.receive(scheduleTopic, next);
    assert.deepEqual(e.writes, []);
    assert.ok(!e.subscriptions.has(scheduleTopic));
    e.clock += 5;
    e.tick();
    assert.equal(ask(e, next).activation, "activated");
    assert.deepEqual(e.writes, [{ id: 0, on: true }, { id: 1, on: true }]);
  });

  Deno.test("probe separates scheduled mask from a relay held off by a force", () => {
    const e = setup();
    e.receive(metaTopic, meta({ channels: [[0, 0, 0, 1200], [1, 0, null, null]] }));
    e.receive(scheduleTopic, schedule());
    e.clock = base + 900;
    e.tick();
    const ack = ask(e, schedule());
    assert.equal(ack.meta_rev, 405);
    assert.equal(ack.mask, 3);
    assert.deepEqual(ack.channels[0], [0, base, e.clock, "unknown", 0]);
    assert.deepEqual(ack.channels[1], [1, 0, e.clock, "applied", 1]);
  });

  Deno.test("force survives offline reboot, follows physical input, then releases to the current plan", () => {
    const e = setup();
    e.receive(metaTopic, meta({ channels: [[0, 1, 0, 300], [1, 0, 0, 1200]] }));
    assert.deepEqual(e.physical, [true, false]);
    e.receive(scheduleTopic, schedule());
    const boot = environment(e.storage, {
      config: e.config, clock: base + 10, inputs: [false, false], mqtt: false, httpOffline: true,
    });
    boot.tick();
    assert.deepEqual(boot.physical, [true, false]);
    boot.clock = base + 300;
    boot.tick();
    assert.deepEqual(boot.physical, [false, false]);
    boot.clock = base + 900;
    boot.tick();
    assert.deepEqual(boot.physical, [true, false]);
    boot.input(1, true);
    assert.deepEqual(boot.physical, [true, true]);
    boot.input(1, false);
    assert.deepEqual(boot.physical, [true, false]);
    boot.clock = base + 1200;
    boot.tick();
    assert.deepEqual(boot.physical, [true, true]);
  });

  Deno.test("cancelling a force in flight never replays it as a one-shot", () => {
    const e = setup({ deferRelay: true });
    e.receive(metaTopic, meta());
    e.receive(scheduleTopic, schedule());
    e.receive(metaTopic, meta({ rev: 406, channels: [[0, 1, 0, 600], [1, 0, null, null]] }));
    e.receive(metaTopic, meta({ rev: 407, channels: [[0, 1, 0, null], [1, 0, null, null]] }));
    assert.deepEqual(e.writes, [{ id: 0, on: true }]);
    e.deferRelay = false;
    e.relayCallback({}, 0);
    assert.deepEqual(e.writes, [{ id: 0, on: true }, { id: 0, on: false }]);
    assert.equal(e.chunkWrites, 1);
    assert.equal(e.mqttTopics.filter(t => t === scheduleTopic).length, 1);
  });

  Deno.test("a device that missed the force treats its cancellation as state only", () => {
    const e = setup();
    e.receive(metaTopic, meta());
    e.receive(scheduleTopic, schedule());
    e.receive(metaTopic, meta({ rev: 407, channels: [[0, 1, null, null], [1, 0, null, null]] }));
    assert.equal(ask(e, schedule()).meta_rev, 407);
    assert.deepEqual(e.writes, []);
  });

  Deno.test("cancellation restores fallback durably without reloading or rewriting the schedule", () => {
    const e = setup();
    e.receive(metaTopic, meta());
    e.receive(scheduleTopic, schedule({ until: base + 60, count: 0, data: "" }));
    const force = meta({ rev: 406, channels: [[0, 1, 0, 600], [1, 0, null, null]] });
    e.receive(metaTopic, force);
    e.clock = base + 60;
    e.tick();
    assert.equal(e.physical[0], true);
    e.receive(metaTopic, meta({ rev: 407, base: e.clock }));
    assert.equal(e.physical[0], false);
    assert.equal(e.chunkWrites, 1);
    assert.equal(e.mqttTopics.filter(t => t === scheduleTopic).length, 1);
    const boot = environment(e.storage, { config: e.config, clock: e.clock });
    boot.tick();
    boot.receive(metaTopic, force);
    assert.ok(!boot.writes.some(w => w.on));
  });

  Deno.test("one-shot updates wait for their own schedule and expire only on that channel's next transition", () => {
    const e = setup({ clock: base + 1200 });
    const command = meta({ base: e.clock, channels: [[0, 1, -1200, null], [1, 0, -1200, null]] });
    e.receive(metaTopic, command);
    assert.deepEqual(e.writes, []);
    // At +900 only channel 1 turns on. Channel 0 first changes at +1800.
    const p = schedule({ data: btoa("\x84\x07\x02\x84\x07\x03") });
    e.receive(scheduleTopic, p);
    assert.deepEqual(e.physical, [true, true]);
    assert.deepEqual(ask(e, p).channels[0], [0, base, base - 300, "applied", 1]);
    e.manual(0, false);
    e.receive(metaTopic, { ...command, rev: 406 });
    assert.deepEqual(e.physical, [false, true]);
    const boot = environment(e.storage, { config: e.config, clock: e.clock, physical: [...e.physical] });
    boot.tick();
    boot.receive(metaTopic, { ...command, rev: 407 });
    assert.deepEqual(boot.writes, []);
    boot.clock = base + 1800;
    boot.tick();
    assert.deepEqual(boot.writes, [{ id: 0, on: true }]);
  });

  Deno.test("an offline upgrade restores a 4.1.2 bank without repeating the last claim", () => {
    const old = environment(new Map(), {}, "4.1.2");
    old.tick();
    old.tick();
    old.receive(topic, plan());
    assert.equal(old.physical[0], true);
    const boot = environment(old.storage, { config: old.config, mqtt: false, httpOffline: true });
    boot.tick();
    assert.deepEqual(boot.writes, []);
    boot.clock = base + 900;
    boot.tick();
    assert.deepEqual(boot.writes, [{ id: 1, on: true }]);
  });

  Deno.test("first split schedule must be newer than both 4.1.2 banks", () => {
    const old = environment(new Map(), {}, "4.1.2");
    old.tick();
    old.tick();
    old.receive(topic, plan());
    old.clock = base + 895;
    old.receive(topic, replacementAtFirstEvent({ rev: 129 }));
    const boot = environment(old.storage, { config: old.config, clock: old.clock });
    boot.tick();
    assert.equal(ask(boot).active_rev, 127);
    const before = [...boot.storage];
    for (const rev of [128, 129]) {
      boot.receive(metaTopic, meta({ base: old.clock, schedule_rev: rev }));
      assert.deepEqual([...boot.storage], before);
      assert.ok(!boot.mqttTopics.includes(scheduleTopic));
    }
    boot.receive(metaTopic, meta({ base: old.clock, schedule_rev: 130 }));
    assert.ok(boot.subscriptions.has(scheduleTopic));
    const next = schedule({ rev: 130, base: old.clock });
    boot.receive(scheduleTopic, next);
    assert.equal(ask(boot, next).activation, "activated");
  });

  Deno.test("eight forces and a future replacement fit the two full banks and journal", () => {
    const switchIds = Array.from({ length: 8 }, (_, i) => 248 + i);
    const max = Number.MAX_SAFE_INTEGER;
    const ids = { binding: max, generation: max };
    const e = setup({ switchIds, physical: Array(256).fill(false), credential: { ...packageFor(), ...ids } });
    const channels = switchIds.map(id => [id, 1, 0, 1200]);
    for (const rev of [max - 1, max]) {
      e.receive(metaTopic, meta({ ...ids, rev, schedule_rev: rev, channels }));
      const p = schedule({
        ...ids, rev, base: rev === max ? base + 5 : base,
        channels: switchIds.map(id => [id, 0, -900]), count: 0, data: "",
      });
      e.receive(scheduleTopic, JSON.stringify(p).padEnd(4096, " "));
    }
    assert.equal(e.storage.size, 12);
    const boot = environment(e.storage, {
      config: e.config, credential: e.credential, switchIds, physical: e.physical, clock: base + 5,
    });
    boot.tick();
    assert.equal(ask(boot, schedule({ ...ids, rev: max })).activation, "activated");
    assert.ok(switchIds.every(id => boot.physical[id]));
  });
}

if (ntp) {
  Deno.test("an interrupted bank reuse invalidates the old manifest but keeps the active schedule", () => {
    const e = setup();
    for (let i = 0; i < 3; i++) {
      e.receive(metaTopic, meta({ rev: 405 + i, schedule_rev: 127 + i }));
      if (i === 2) e.failKey = "b1p0";
      const before = e.storageWrites;
      e.receive(scheduleTopic, schedule({ rev: 127 + i }));
      if (!i) assert.equal(e.storageWrites - before, 4);
    }
    assert.equal(e.storage.get("m1"), "");
    assert.equal(ask(e, schedule({ rev: 128 })).activation, "activated");
    const boot = environment(e.storage, { config: e.config, clock: base + 900, mqtt: false });
    boot.tick();
    assert.deepEqual(boot.physical, [true, true]);
  });

  Deno.test("NTP across an hourly fallback boundary preserves the mask even after storage damage", () => {
    for (const damaged of [false, true]) {
      let e = setup();
      e.receive(metaTopic, meta());
      e.receive(scheduleTopic, schedule({ until: base + 3600,
        failsafe: { mode: "hours", state: 0, tz: "Europe/Helsinki", hours: [2 ** 12, 2 ** 13] },
      }));
      if (damaged) {
        e.storage.set("journal", "bad");
        e = environment(e.storage, { config: e.config, mqtt: false, httpOffline: true });
      }
      e.clock = base + 3600;
      e.localTime = "12:00";
      e.tick();
      assert.deepEqual(e.physical, [true, false]);
      const before = e.storageWrites;
      const calls = e.writes.length;
      e.clock -= 6;
      e.localTime = "11:59";
      e.tick();
      e.input(0, true);
      e.input(0, false);
      assert.deepEqual(e.physical, [true, false]);
      e.clock += 6;
      e.localTime = "12:00";
      e.tick();
      assert.equal(e.writes.length, calls);
      assert.equal(e.storageWrites, before);
      e.clock += 3600;
      e.localTime = "13:00";
      e.tick();
      assert.deepEqual(e.physical, [false, true]);
    }
  });

  for (const seconds of [1, 6, 15]) {
    Deno.test(`NTP rollback of ${seconds}s preserves ON without replay or flash writes until 02:45`, () => {
      const start = Date.parse("2027-01-15T02:15:00+02:00") / 1000;
      const e = setup({ clock: start });
      e.receive(metaTopic, meta({ base: start }));
      const p = schedule({ base: start, until: start + 7200 });
      e.receive(scheduleTopic, p);
      e.clock = start + 900;
      e.tick();
      assert.deepEqual(e.physical, [true, true]);
      // Reproduce 02:43:39 -> 02:43:33. The other cases cross the 02:30 ON transition.
      const last = seconds === 6 ? Date.parse("2027-01-15T02:43:39+02:00") / 1000 : e.clock;
      e.clock = last;
      e.tick();
      const before = e.storageWrites;
      for (e.clock = last - seconds; e.clock <= last; e.clock++) {
        e.tick();
        assert.deepEqual(e.physical, [true, true]);
        if (e.clock === last - seconds) assert.equal(ask(e, p).activation, "activated");
      }
      e.clock = start + 1799;
      e.tick();
      assert.equal(e.writes.length, 2);
      assert.equal(e.storageWrites, before);
      e.clock++;
      e.tick();
      assert.deepEqual(e.physical, [false, false]);
      assert.equal(e.writes.length, 4);
    });
  }

  Deno.test("16 seconds behind the last valid time or a missing clock still activates fallback", () => {
    for (const invalid of [base + 900 - 16, null]) {
      const e = setup();
      e.receive(metaTopic, meta());
      e.receive(scheduleTopic, schedule());
      e.clock = base + 900;
      e.tick();
      e.clock -= 15;
      e.tick();
      assert.deepEqual(e.physical, [true, true]);
      e.clock = invalid;
      e.tick();
      assert.deepEqual(e.physical, [false, false]);
      assert.equal(ask(e).activation, "clock_unknown");
    }
  });

  Deno.test("physical override and release respect the 4.1.5 offline schedule during NTP correction", () => {
    const old = environment(new Map(), {}, "4.1.5");
    old.tick();
    old.tick();
    old.receive(metaTopic, meta());
    old.receive(scheduleTopic, schedule());
    const e = environment(old.storage, {
      config: old.config, clock: base + 900, mqtt: false, httpOffline: true,
    });
    e.tick();
    assert.deepEqual(e.physical, [true, true]);
    e.clock -= 6;
    e.input(0, true);
    e.manual(0, false);
    assert.equal(e.physical[0], true);
    e.input(0, false);
    assert.deepEqual(e.physical, [true, true]);
    assert.equal(e.chunkWrites, 0);
  });
}

if (optimized) {
  Deno.test("four chained Adler-32 blocks and journal remain byte-compatible with 4.1.4", () => {
    const old = environment(new Map(), {}, "4.1.4");
    old.tick();
    old.tick();
    const current = setup();
    const dense = { ...densePlan(127), v: 2, settings: undefined, channels: [[0, 0, null]] };
    for (const e of [old, current]) {
      e.receive(metaTopic, meta({ channels: [[0, 1, 0, null]] }));
      e.receive(scheduleTopic, JSON.stringify(dense).padEnd(4096, " "));
      assert.equal(e.chunkWrites, 4);
      assert.deepEqual(e.writes, [{ id: 0, on: true }]);
    }
    assert.deepEqual(current.storage, old.storage);
    const boot = environment(old.storage, { config: old.config });
    boot.tick();
    assert.equal(ask(boot, dense).activation, "activated");
    assert.deepEqual(boot.writes, []);
    assert.equal(boot.chunkWrites, 0);
  });

  Deno.test("escaped non-ASCII inside a record is rejected even with checksum -1", () => {
    const e = setup();
    const journal = JSON.parse(JSON.parse(e.storage.get("journal"))[1]);
    const body = JSON.stringify({ ...journal, extra: "ä" });
    e.storage.set("journal", JSON.stringify([-1, body]).replace("ä", "\\u00e4"));
    const boot = environment(e.storage, { config: e.config });
    boot.tick();
    assert.equal(boot.subscriptions.size, 0);
  });

  Deno.test("a correctly checksummed but malformed staged manifest triggers a fresh download", () => {
    const e = setup();
    e.receive(metaTopic, meta());
    e.receive(scheduleTopic, schedule({ base: base + 5 }));
    assert.ok(!e.subscriptions.has(scheduleTopic));
    e.storage.set("m1", encodedRecord("{"));
    e.clock += 5;
    e.tick();
    assert.ok(e.subscriptions.has(scheduleTopic));
    assert.deepEqual(e.writes, []);
  });

  Deno.test("legacy flash rounds events at +449 and +450 seconds to distinct quarters", () => {
    const old = environment(new Map(), {}, "4.1.2");
    old.tick();
    old.tick();
    const p = oneRelay({ count: 2, data: btoa("\xc1\x03\x01\x01\x00") });
    old.receive(topic, p);
    const boot = environment(old.storage, { config: old.config, clock: base + 449 });
    boot.tick();
    assert.equal(ask(boot, p).channels[0][2], base / 900);
    boot.clock++;
    boot.tick();
    assert.equal(ask(boot, p).channels[0][2], base / 900 + 1);
    assert.deepEqual(boot.writes, [{ id: 0, on: true }, { id: 0, on: false }]);
  });
}

if (priority) {
  const scheduled = (initial, p = schedule()) => {
    const e = setup(initial);
    e.receive(metaTopic, meta());
    e.receive(scheduleTopic, p);
    assert.equal(ask(e, p).activation, "activated");
    return e;
  };

  const delayOtherRelay = e => {
    e.deferRelay = true;
    e.receive(metaTopic, meta({ rev: 406, channels: [[0, 0, null, null], [1, 1, 0, null]] }));
    e.deferRelay = false;
    assert.deepEqual(e.writes.at(-1), { id: 1, on: true });
    return e.relayCallback;
  };

  Deno.test("physical ON and release complete during a lost reply on another channel", () => {
    const e = scheduled();
    const late = delayOtherRelay(e);
    e.input(0, true, false);
    e.clock++;
    e.advance(1500);
    assert.equal(e.physical[0], true);
    e.input(0, false, false);
    e.advance(100);
    assert.equal(e.physical[0], false);
    e.advance(7000);
    late({}, 0);
    assert.deepEqual(e.physical, [false, true]);
  });

  Deno.test("three unresponsive relays cannot starve the fourth physical input", () => {
    const switchIds = [0, 1, 2, 3];
    const e = setup({ switchIds, physical: Array(4).fill(false), stuckRelays: [0, 1, 2] });
    for (const id of switchIds) e.input(id, true, false);
    e.advance(2500);
    assert.deepEqual(e.physical, [false, false, false, true]);
    e.stuckRelays = [];
    e.advance(4000);
    assert.ok(e.physical.every(Boolean));
    for (const id of switchIds) e.input(id, false, false);
    e.advance(100);
    assert.deepEqual(e.physical, [false, false, false, false]);
  });

  for (const boundary of ["schedule transition", "fallback"]) {
    Deno.test("release at " + boundary + " executes once while another channel is busy", () => {
      const p = boundary === "fallback" ? schedule({ until: base + 1800, count: 1, data: "hAcD" }) : schedule();
      const e = scheduled({}, p);
      e.clock = base + 1799;
      e.tick();
      assert.deepEqual(e.physical, [true, true]);
      e.input(0, true);
      e.deferRelay = true;
      e.receive(metaTopic, meta({ rev: 406, base: e.clock, channels: [[0, 0, null, null], [1, 0, 0, null]] }));
      e.deferRelay = false;
      const late = e.relayCallback;
      assert.deepEqual(e.physical, [true, false]);
      e.clock = base + 1800;
      e.input(0, false, false);
      e.advance(100);
      assert.equal(e.physical[0], false);
      late({}, 0);
      e.tick();
      assert.deepEqual(e.writes.filter(w => w.id === 0).map(w => w.on), [true, false]);
    });
  }

  Deno.test("a renewed input overrides its own completed OFF even if the reply is late", () => {
    const e = scheduled();
    e.input(0, true);
    e.deferRelay = true;
    e.input(0, false);
    const late = e.relayCallback;
    assert.equal(e.physical[0], false);
    e.deferRelay = false;
    e.input(0, true, false);
    e.advance(100);
    assert.equal(e.physical[0], true);
    late({}, 0);
    assert.equal(e.physical[0], true);
    e.input(0, false);
    assert.equal(e.physical[0], false);
  });

  Deno.test("clock recovery cannot replay a one-shot received under physical override", () => {
    const e = scheduled();
    e.input(0, true);
    e.clock = null;
    e.tick();
    e.receive(metaTopic, meta({ rev: 406, channels: [[0, 1, 0, null], [1, 0, null, null]] }));
    assert.equal(e.physical[0], true);
    e.input(0, false);
    e.clock = base + 1;
    e.tick();
    assert.equal(e.physical[0], false);
  });

  for (const scenario of ["idle", "other relay pending", "release before first queue wake"]) {
    Deno.test("a masked one-shot cannot run after release or reboot, " + scenario, () => {
      const e = scheduled();
      e.input(0, true);
      const busy = scenario === "other relay pending";
      const late = busy ? delayOtherRelay(e) : null;
      const command = meta({ rev: 407, channels: [[0, 1, 0, null], [1, busy ? 1 : 0, busy ? 0 : null, null]] });
      e.rx(metaTopic, command);
      e.advance(scenario === "release before first queue wake" ? 5 : 500);
      e.input(0, false);
      late?.({}, 0);
      e.tick();
      assert.equal(ask(e, schedule()).mask, 0);
      assert.equal(e.physical[0], false);
      assert.deepEqual(e.writes.filter(w => w.id === 0).map(w => w.on), [true, false]);
      const boot = environment(e.storage, { config: e.config, physical: [...e.physical] });
      boot.tick();
      boot.receive(metaTopic, { ...command, rev: 408 });
      assert.deepEqual(boot.writes, []);
    });
  }

  Deno.test("eight simultaneous physical inputs all activate and release to the schedule", () => {
    const switchIds = [0, 1, 2, 3, 4, 5, 6, 255];
    const e = setup({ switchIds, physical: Array(256).fill(false) });
    e.receive(metaTopic, meta({ channels: switchIds.map(id => [id, 0, null, null]) }));
    e.receive(scheduleTopic, schedule({ channels: switchIds.map(id => [id, 0, null]), count: 0, data: "" }));
    for (const on of [true, false]) {
      for (const id of switchIds) e.input(id, on, false);
      e.advance(100);
      assert.ok(switchIds.every(id => e.physical[id] === on));
    }
    assert.equal(e.writes.length, 16);
  });

  Deno.test("held inputs beat a late OFF, manual changes and a force until each input releases", () => {
    const e = scheduled({ physical: [true, false] });
    e.deferRelay = true;
    e.receive(metaTopic, meta({ rev: 406, channels: [[0, 0, 0, 1200], [1, 0, null, null]] }));
    const late = e.relayCallback;
    e.deferRelay = false;
    e.input(0, true, false);
    e.input(1, true);
    assert.equal(e.physical[1], true);
    late({}, 0);
    assert.deepEqual(e.physical, [true, true]);
    e.manual(0, false);
    assert.equal(e.physical[0], true);
    e.clock = base + 900;
    e.tick();
    e.input(0, false);
    assert.deepEqual(e.physical, [false, true]);
    e.input(1, false);
    e.clock = base + 1200;
    e.tick();
    assert.deepEqual(e.physical, [true, true]);
  });

  Deno.test("eight simultaneous force expirations without relay changes persist once", () => {
    const switchIds = Array.from({ length: 8 }, (_, id) => id);
    const e = setup({ switchIds, physical: Array(8).fill(false) });
    e.receive(metaTopic, meta({ channels: switchIds.map(id => [id, 0, 0, 60]) }));
    e.receive(scheduleTopic, schedule({ channels: switchIds.map(id => [id, 0, null]), count: 0, data: "" }));
    const before = e.journalWrites;
    e.clock = base + 60;
    e.tick();
    e.tick();
    assert.equal(e.journalWrites - before, 1);
    assert.deepEqual(e.writes, []);
  });

  Deno.test("a disconnect and reconnect between ticks restore only needed subscriptions", () => {
    const e = setup();
    e.receive(metaTopic, meta());
    for (const missing of [true, false]) {
      e.setMqtt(false);
      e.subscriptions.clear();
      e.setMqtt(true);
      e.drain();
      assert.equal(e.subscriptions.has(scheduleTopic), missing);
      if (missing) e.receive(scheduleTopic, schedule());
      assertBaseTopics(e);
      assert.equal(ask(e, schedule()).activation, "activated");
    }
    assert.equal(e.chunkWrites, 1);
  });

  Deno.test("4.1.3 upgrade reuses the saved plan and resumes its force after physical release", () => {
    const old = environment(new Map(), {}, "4.1.3");
    old.tick();
    old.tick();
    old.receive(metaTopic, meta({ channels: [[0, 0, 0, 1200], [1, 0, null, null]] }));
    old.receive(scheduleTopic, schedule());
    const boot = environment(old.storage, {
      config: old.config, inputs: [true, false], clock: base + 900, mqtt: false, httpOffline: true,
    });
    boot.tick();
    assert.deepEqual(boot.physical, [true, true]);
    boot.input(0, false);
    assert.deepEqual(boot.physical, [false, true]);
    boot.clock = base + 1200;
    boot.tick();
    assert.deepEqual(boot.physical, [true, true]);
    assert.equal(boot.chunkWrites, 0);
  });
}

if (!baseline) {
  const rows = [[0, 0, null, null]];
  const dense = { ...densePlan(127), v: 2, settings: split ? undefined : 9, channels: split ? [[0, 0, null]] : rows };
  const retained = split ? [[metaTopic, meta({ channels: rows })], [scheduleTopic, dense]] : [[topic, dense]];

  if (memory) {
    Deno.test("early probe receives one final acknowledgement after the scheduled relay confirms", () => {
      const e = setup({ clock: base + 900, deferRelay: true });
      assert.equal(ask(e, oneRelay()).activation, "missing");
      sendOneRelay(e);
      assert.equal(e.acks.length, 1);
      e.relayCallback({}, 0);
      e.tick();
      assert.equal(e.acks.length, 2);
      assert.equal(e.acks[1].nonce, e.acks[0].nonce);
      assert.equal(e.acks[1].activation, "activated");
      assert.deepEqual(e.acks[1].channels[0], [0, 0, e.clock, "applied", 1]);
    });

    Deno.test("heartbeat 401 retires the binding and prevents offline schedule replay", () => {
      const e = setup();
      sendOneRelay(e);
      e.credential = null;
      e.advance(6000);
      assert.equal(e.subscriptions.size, 0);
      const boot = environment(e.storage, { config: e.config, clock: base + 900, mqtt: false, httpOffline: true });
      boot.tick();
      assert.deepEqual(boot.writes, []);
      assert.equal(boot.requests.length, 0);
    });

    Deno.test("4.1.7 offline upgrade trims consumed bytes and plays through the 384-byte boundary", () => {
      const prefix = "\x84\x07\x01\x84\x07\x00".repeat(63) + "\x84\x07\x01";
      for (const [last, delta] of [["\x84\x07\x00", 900], ["\x80\x80\x01\x00", 16384]]) {
        const old = environment(new Map(), {}, "4.1.7");
        old.tick();
        old.tick();
        old.receive(metaTopic, meta({ channels: rows }));
        const end = base + 127 * 900 + delta;
        old.receive(scheduleTopic, schedule({
          channels: [[0, 0, null]], count: 128, data: btoa(prefix + last), until: end + 1,
        }));
        const boot = environment(old.storage, {
          config: old.config, mqtt: false, httpOffline: true, clock: base + 31 * 900,
        });
        boot.tick();
        assert.equal(boot.physical[0], true);
        // The next event is already decoded, so the first 32 records can be dropped.
        if (delta === 900) assert.ok(boot.timelineBytes() <= 384 - 96);
        boot.input(0, true);
        boot.clock += 900;
        boot.tick();
        assert.equal(boot.physical[0], true);
        boot.input(0, false);
        assert.equal(boot.physical[0], false);
        for (let i = 33; i <= 127; i++) {
          boot.clock += 900;
          boot.tick();
          assert.equal(boot.physical[0], i % 2 === 1);
        }
        boot.clock = end;
        boot.tick();
        assert.equal(boot.physical[0], false);
        assert.equal(boot.timelineBytes(), 0);
        assert.equal(boot.chunkWrites, 0);
      }
    });

    Deno.test("unchanged hourly fallback survives a plan replacement and offline reboot without rewriting prov", () => {
      const e = setup();
      const failsafe = { mode: "hours", state: 0, tz: "Europe/Helsinki", hours: [2 ** 12, 2 ** 13] };
      e.receive(metaTopic, meta());
      e.receive(scheduleTopic, schedule({ failsafe }));
      e.failKey = "prov";
      e.receive(metaTopic, meta({ rev: 406, schedule_rev: 128 }));
      const p = schedule({ rev: 128, failsafe });
      e.receive(scheduleTopic, p);
      assert.equal(ask(e, p).activation, "activated");
      const boot = environment(e.storage, { config: e.config, clock: p.until, mqtt: false, httpOffline: true });
      boot.tick();
      assert.deepEqual(boot.physical, [true, false]);
      boot.localTime = "13:00";
      boot.clock += 3600;
      boot.tick();
      assert.deepEqual(boot.physical, [false, true]);
    });
  }

  if (peak) {
    Deno.test("large compact schedules parse only their header and other JSON forms remain readable", () => {
      const wire = JSON.stringify(dense);
      const short = JSON.stringify({ ...dense, count: 1, data: "hAcB" }).padEnd(4096, " ");
      for (const raw of [
        wire, short, wire.replace('"data":', '"data" : '),
        wire.replace("==", "\\u003d="),
        wire.replace('"data":', '"extra":{"data":"AA=="},"data":'),
      ]) {
        const e = setup();
        e.receive(metaTopic, meta({ channels: rows }));
        e.maxParsed = 0;
        e.receive(scheduleTopic, raw);
        assert.equal(e.maxParsed, raw === wire ? raw.length - dense.data.length : raw.length);
        assert.equal(ask(e, dense).activation, "activated");
        const boot = environment(e.storage, { config: e.config, clock: base + 1300, mqtt: false, httpOffline: true });
        boot.tick();
        assert.deepEqual(boot.writes, [{ id: 0, on: true }]);
      }
    });

    Deno.test("later Base64 pages reject bad characters and noncanonical padding before writing", () => {
      const e = setup();
      e.receive(metaTopic, meta({ channels: rows }));
      const data = dense.data;
      const badPadding = data.slice(0, -3) + "B==";
      assert.equal(atob(badPadding), atob(data));
      for (const invalid of [data.slice(0, 700) + "!" + data.slice(701), badPadding, data.slice(1), data + "AAAA"]) {
        e.receive(scheduleTopic, { ...dense, data: invalid });
        assert.equal(e.chunkWrites, 0);
        assert.ok(e.subscriptions.has(scheduleTopic));
      }
      e.receive(scheduleTopic, dense);
      assert.equal(ask(e, dense).activation, "activated");
    });

    Deno.test("short or corrupt flash readback leaves the previous schedule active", () => {
      for (const damage of [s => s.slice(0, -1), s => "!" + s.slice(1)]) {
        const e = setup();
        for (const [t, message] of retained) e.receive(t, message);
        e.receive(metaTopic, meta({ channels: rows, rev: 406, schedule_rev: 128 }));
        const get = e.storage.get.bind(e.storage);
        e.storage.get = key => key === "b0p1" ? damage(get(key)) : get(key);
        e.receive(scheduleTopic, { ...dense, rev: 128 });
        assert.ok(e.storage.has("b0p1"));
        assert.ok(!e.storage.has("m0"));
        assert.equal(ask(e, dense).activation, "activated");
      }
    });

    Deno.test("4.1.6 offline upgrade replays the final page without rewriting the bank", () => {
      const old = environment(new Map(), {}, "4.1.6");
      old.tick();
      old.tick();
      for (const [t, message] of retained) old.receive(t, message);
      const boot = environment(old.storage, {
        config: old.config, clock: base + 1023 * 900 + 400, mqtt: false, httpOffline: true,
      });
      boot.tick();
      boot.clock = base + 1024 * 900 - 400;
      boot.tick();
      assert.deepEqual(boot.writes, [{ id: 0, on: true }, { id: 0, on: false }]);
      assert.equal(boot.chunkWrites, 0);
    });
  }

  if (priority) Deno.test("physical input interrupts validation of a 1024-event schedule", () => {
    const e = setup();
    e.receive(metaTopic, meta({ channels: rows }));
    e.rx(scheduleTopic, dense);
    e.advance(60);
    e.input(0, true, false);
    e.advance(20);
    assert.equal(e.physical[0], true);
    assert.equal(e.chunkWrites, 0);
    e.drain();
    assert.equal(e.timelineBytes(), 384);
    e.input(0, false);
    assert.equal(e.physical[0], false);
  });

  Deno.test("reconnect reuses the 384-byte page and receives only subscribed retained payloads", () => {
    const e = setup();
    function deliver() {
      let bytes = 0;
      for (const [t, message] of retained) {
        if (!e.subscriptions.has(t)) continue;
        const wire = JSON.stringify(message);
        bytes += wire.length;
        e.receive(t, wire);
      }
      return bytes;
    }
    assert.equal(deliver(), split ? 129 + 3634 : 3652);
    assert.equal(e.timelineBytes(), 384);
    const writes = e.chunkWrites;
    e.setMqtt(false);
    e.tick();
    e.setMqtt(true);
    e.tick();
    assert.equal(deliver(), split ? 129 : 3652);
    assert.equal(e.mqttTopics.filter(t => t === (split ? scheduleTopic : topic)).length, split ? 1 : 2);
    assert.equal(e.chunkWrites, writes);
    assert.equal(e.timelineBytes(), 384);
  });

  Deno.test("offline playback crosses split varints and masks with one cached page", () => {
    const e = setup();
    for (const [t, message] of retained) e.receive(t, message);
    assert.equal(e.timelineBytes(), 384);
    const boot = environment(e.storage, { config: e.config, mqtt: false, httpOffline: true });
    const reads = boot.chunkReads;
    for (let i = 1; i <= 1024; i++) {
      boot.clock = base + i * 900 + (i % 2 ? 400 : -400);
      boot.tick();
      assert.equal(boot.physical[0], i % 2 === 1);
      assert.ok(boot.timelineBytes() <= 384);
    }
    assert.equal(boot.writes.length, 1024);
    // At most seven decoded pages, each spanning at most two flash keys.
    assert.ok(boot.chunkReads > reads && boot.chunkReads <= reads + 14);
    assert.equal(boot.timelineBytes(), 0);
  });
}
