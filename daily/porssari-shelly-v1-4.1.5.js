/* Porssari managed MQTT v1 receiver for Shelly Gen2–4, firmware 1.7.x+. */
let VERSION = "4.1.5";
let DEVICE_UUID = "{{DEVICE_UUID}}";
let ADOPTION_CODE = ""; // Paste the estate's currently valid code for the first run.
let HEARTBEAT_URL = "{{HEARTBEAT_URL}}";

let PLAN_BYTES = 4096;
let DATA_BYTES = 2560;
let CHUNK_BYTES = 1024;
let PAGE_BYTES = 384; // One 512-character Base64 block, aligned to complete triplets.
let MAX_EVENTS = 1024;
let MAX_CHANNELS = 8;
let MAX_TIME = 4102444800; // 2100-01-01 UTC.
let MAX_ID = 9007199254740991;
let HEX = "0123456789abcdef";
let array = Array.isArray;

let info = null;
let switches = [];
let scanning = true;
let provision = null;
let journal = null;
let active = null;
let jobs = {};
let holds = {};
let inputCalls = 0;
let localBusy = null;
let httpBusy = null;
let serial = 0;
let wakePending = false;
let incoming = null;
let configDelay = 5;
let checkConfigAt = 0;
let rebootIssued = false;
let pendingConfig = null;
let pendingPlan = null;
let pendingMeta = null;
let pendingProbe = null;
let subscribed = "";
let requested = 0;
let requestAt = 0;
let heartbeatAt = 0;
let heartbeatDelay = 5;
let heartbeatJitter = 0;
let lastWall = 0;
let broken = false;
let storageBroken = false;
let recoveryMask = -1;
let recoveryDone = 0;

function integer(n, min, max) {
  return typeof n === "number" && n >= min && n <= max && Math.floor(n) === n;
}

function validChars(s, chars, min, max) {
  if (typeof s !== "string" || s.length < min || s.length > max) return false;
  for (let i = 0; i < s.length; i++) {
    if (chars.indexOf(s.charAt(i)) < 0) return false;
  }
  return true;
}

function parse(s, max) {
  // Only a record body already checked by checksum() omits the limit.
  if (max !== undefined) {
    if (typeof s !== "string" || s.length > max) return null;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) > 127) return null;
    }
  }
  try {
    return JSON.parse(s);
  } catch (_e) {
    return null;
  }
}

function output(id) {
  let status = Shelly.getComponentStatus("switch", id);
  return status && typeof status.output === "boolean" ? (status.output ? 1 : 0) : null;
}

function wallTime() {
  let sys = Shelly.getComponentStatus("sys");
  let t = sys && sys.unixtime;
  return integer(t, 1704067200, MAX_TIME) && t >= lastWall ? t : null;
}

function uptime() {
  return Math.floor(Shelly.getUptimeMs() / 1000);
}

// Adler-32 detects corrupted ASCII storage writes. Broker ACL and TLS establish authority.
function checksum(s, prior) {
  // One bounded ASCII block keeps both sums small enough to reduce only at the end.
  if (typeof s !== "string" || s.length > CHUNK_BYTES) return -1;
  let a = prior === undefined ? 1 : prior % 65536;
  let b = prior === undefined ? 0 : Math.floor(prior / 65536);
  for (let i = 0; i < s.length; i++) {
    let code = s.charCodeAt(i);
    if (code > 127) return -1;
    a += code;
    b += a;
  }
  return (b % 65521) * 65536 + a % 65521;
}

function write(key, value) {
  try {
    // Both schedule chunks and record bodies have passed checksum's ASCII check.
    if (value.length > CHUNK_BYTES) return false;
    Script.storage.setItem(key, value);
    return Script.storage.getItem(key) === value;
  } catch (_e) {
    return false;
  }
}

function writeRecord(key, value) {
  let body = JSON.stringify(value);
  let sum = checksum(body);
  return sum >= 0 && write(key, JSON.stringify([sum, body]));
}

function readRecord(raw) {
  let pair = parse(raw, CHUNK_BYTES);
  if (!array(pair) || pair.length !== 2 || pair[0] === -1 ||
      checksum(pair[1]) !== pair[0]) return null;
  return parse(pair[1]);
}

function stopControls(reason) {
  broken = true;
  active = null;
  jobs = {};
  pendingConfig = null;
  pendingPlan = null;
  pendingMeta = null;
  incoming = null;
  pendingProbe = null;
  unsubscribe(subscribed);
  subscribed = "";
  print("[Porssari]", reason);
}

function failStorage() {
  storageBroken = true;
  stopControls("storage state invalid");
}

// The intact journal pins the binding and the checksum of the lost bank.
function lostBank() {
  if (!journal.s) return failStorage();
  storageBroken = true;
  active = null;
  jobs = {};
  recoveryDone = 0;
  wake();
}

function saveJournal() {
  if (writeRecord("journal", journal)) return true;
  failStorage();
  return false;
}

function findEntry(id, rows) {
  if (!rows) rows = journal.c;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][0] === id) return rows[i];
  }
  return null;
}

// Row: [switch, last immediate ID, cycle, event key, operation, result, wanted].
function validJournal(j, p) {
  if (!j || j.b !== p.b || j.g !== p.g || !integer(j.r, 0, MAX_ID) ||
      j.v !== undefined && j.v !== 1 && j.v !== 2 ||
      !integer(j.bank, 0, 1) || !integer(j.closed, 0, j.r) ||
      !integer(j.fs, -1, 255) || !integer(j.fd, 0, 255) ||
      !integer(j.handoff, 0, 255) ||
      typeof j.retired !== "boolean" ||
      !array(j.c) || j.c.length > MAX_CHANNELS ||
      !integer(j.crc, 0, 4294967295)) return false;
  let s = j.staged;
  if (typeof s !== "undefined" && (!s || !integer(s.r, j.r + 1, MAX_ID) ||
      !integer(s.crc, 0, 4294967295) || !integer(s.base, 1, MAX_TIME) ||
      !integer(s.until, s.base + 1, MAX_TIME))) return false;
  if (j.m !== undefined || j.s !== undefined || j.a !== undefined) {
    if (!integer(j.m, 1, MAX_ID) || !integer(j.s, Math.max(1, j.r), MAX_ID) ||
        !array(j.a) || !j.a.length || j.a.length > switches.length) return false;
    for (let i = 0; i < j.a.length; i++) {
      let a = j.a[i];
      if (!array(a) || a.length !== 4 || switches.indexOf(a[0]) < 0 ||
          i && a[0] <= j.a[i - 1][0] || !integer(a[1], 0, 1) ||
          !integer(a[2], 0, MAX_TIME) || !integer(a[3], -2, MAX_TIME) ||
          a[3] && !a[2] || a[3] > 0 && a[3] <= a[2]) return false;
    }
  }
  let ids = [];
  for (let i = 0; i < j.c.length; i++) {
    let r = j.c[i];
    if (!array(r) || r.length !== 7 || switches.indexOf(r[0]) < 0 || ids.indexOf(r[0]) >= 0 ||
        !integer(r[1], 0, MAX_ID) || !integer(r[2], 0, MAX_ID) ||
        !integer(r[3], 0, j.v === 2 ? MAX_TIME : Math.floor(MAX_TIME / 900) + 1) ||
        !integer(r[4], 0, 3) || !integer(r[5], 0, 4) || !integer(r[6], 0, 1)) return false;
    ids.push(r[0]);
  }
  return true;
}

// Yield between flash operations, including verification on boot.
function readBank(bank, rev, crc, restoring) {
  let raw = Script.storage.getItem("m" + bank);
  let m = readRecord(raw);
  // An interrupted replacement may have cleared only the staged manifest.
  let repair = !restoring && raw === "";
  if (repair) m = {r: rev, crc: crc, len: journal.staged.len};
  if (!m || m.r !== rev || m.crc !== crc || !integer(m.len, 1, PLAN_BYTES)) return false;
  if (m.o !== undefined && (!integer(m.o, 0, m.len) ||
      !integer(m.n, 0, m.len - m.o) || m.n % 4 || m.n > 3416)) return false;
  pendingPlan = {bank: bank, rev: rev, manifest: m, restoring: restoring,
    raw: "", pos: 0, crc: 1, sums: [], repair: repair};
  wake();
  return true;
}

function nominal(at) {
  return Math.round(at / 900);
}

// The running checksums bind each later flash read to the validated bank.
function flashSlice(p, start, end) {
  let encoded = "";
  while (start < end) {
    let part = Math.floor(start / CHUNK_BYTES);
    let pos = part * CHUNK_BYTES;
    let chunk = Script.storage.getItem("b" + p.bank + "p" + part);
    if (typeof chunk !== "string" || chunk.length !== Math.min(CHUNK_BYTES, p.len - pos) ||
        checksum(chunk, part ? p.sums[part - 1] : 1) !== p.sums[part]) return null;
    encoded += chunk.slice(start - pos, Math.min(end - pos, CHUNK_BYTES));
    start = pos + CHUNK_BYTES;
  }
  return encoded;
}

function nextByte(p, raw) {
  let i = p.cursor;
  let offset = i % PAGE_BYTES;
  // A single validated page is still in memory after rewinding.
  if (!offset && (i || !p.d || p.size > PAGE_BYTES)) {
    let start = p.o + (i / PAGE_BYTES) * 512;
    let end = Math.min(start + 512, p.o + p.n);
    p.d = null;
    if (!raw) raw = p.legacy;
    let encoded = raw ? raw.slice(start, end) : flashSlice(p, start, end);
    if (!encoded) return -1;
    let bytes = atob(encoded);
    if (end < p.o + p.n && bytes.length !== PAGE_BYTES ||
        i + bytes.length > DATA_BYTES || btoa(bytes) !== encoded) return -1;
    if (end === p.o + p.n) p.size = i + bytes.length;
    p.d = bytes;
  }
  p.cursor++;
  return p.d.charCodeAt(offset);
}

// Read a delta/target record without allocating an event list.
function nextEvent(p, raw) {
  if (p.cursor === p.size) {
    p.next = 0;
    return null;
  }
  let delta = 0;
  let factor = 1;
  let n = 0;
  let byte = 0;
  do {
    if (n === 5 || p.cursor >= p.size) return false;
    byte = nextByte(p, raw);
    if (byte < 0) return false;
    delta += (byte & 127) * factor;
    factor *= 128;
    n++;
  } while (byte >= 128);
  if (!delta || n > 1 && byte === 0 || p.cursor >= p.size) return false;
  p.when += delta;
  p.next = p.when;
  p.nextMask = nextByte(p, raw);
  return p.nextMask >= 0;
}

function validFailsafe(f, limit, length) {
  if (!f || !integer(f.state, 0, limit)) return false;
  if (f.mode === "state") return true;
  let tzChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/_+-";
  if (f.mode !== "hours" || !validChars(f.tz, tzChars, 1, 80) ||
      !array(f.hours) || f.hours.length !== length) return false;
  for (let i = 0; i < length; i++) {
    if (!integer(f.hours[i], 0, 16777215)) return false;
  }
  return true;
}

// Only the committed policy is copied to the independently checked provision record.
// The compact array leaves room for the maximum MQTT settings in one storage value.
function safetyFor(p) {
  let ids = [];
  for (let i = 0; i < p.channels.length; i++) ids.push(p.channels[i].id);
  let f = p.failsafe;
  return f.mode === "hours" ? [DEVICE_UUID, ids, f.state, f.tz, f.hours] :
    [DEVICE_UUID, ids, f.state];
}

function safetyMatches(s) {
  return typeof provision.safety !== "undefined" &&
    JSON.stringify(provision.safety) === JSON.stringify(s);
}

function clearSafety() {
  if (typeof provision.safety === "undefined") return true;
  delete provision.safety;
  if (writeRecord("prov", provision)) return true;
  failStorage();
  return false;
}

function saveSafety(s) {
  provision.safety = s;
  if (writeRecord("prov", provision)) return true;
  delete provision.safety;
  failStorage();
  return false;
}

function validSafety(s) {
  if (!array(s) || s.length !== 3 && s.length !== 5 || s[0] !== DEVICE_UUID ||
      !array(s[1]) || !s[1].length || s[1].length > switches.length) return false;
  for (let i = 0; i < s[1].length; i++) {
    if (switches.indexOf(s[1][i]) < 0 || s[1].indexOf(s[1][i]) !== i) return false;
  }
  return validFailsafe({mode: s.length === 3 ? "state" : "hours", state: s[2],
    tz: s[3], hours: s[4]}, (1 << s[1].length) - 1, s[1].length);
}

function sameChannels(p, rows) {
  if (p.channels.length !== rows.length) return false;
  for (let i = 0; i < rows.length; i++) {
    if (p.channels[i].id !== rows[i][0]) return false;
  }
  return true;
}

// Journal rows: [switch, target, last update UTC, force expiry UTC or action].
// 0 is consumed, -1 is a pending one-shot, -2 releases a cancelled force.
function acceptMeta(topic, raw) {
  if (broken || !journal || !subscribed || topic !== subscribed + "/meta" || !configMatches()) return;
  let p = parse(raw, 1024);
  let prev = pendingMeta || journal;
  let minimum = prev.s || (journal.staged ? journal.staged.r : journal.r) + 1;
  let now = wallTime();
  if (!p || p.method !== undefined || p.v !== 2 ||
      p.binding !== provision.b || p.generation !== provision.g ||
      !integer(p.rev, (prev.m || 0) + 1, MAX_ID) ||
      !integer(p.schedule_rev, minimum, MAX_ID) ||
      !integer(p.base, 1, MAX_TIME) || now !== null && p.base > now + 5 ||
      !integer(p.calculated, 1 - p.base, 0) || !array(p.channels) ||
      !p.channels.length || p.channels.length > switches.length ||
      prev.s === p.schedule_rev && prev.a.length !== p.channels.length) return;
  for (let i = 0; i < p.channels.length; i++) {
    let a = p.channels[i];
    if (!array(a) || a.length !== 4 || switches.indexOf(a[0]) < 0 ||
        i && a[0] <= p.channels[i - 1][0] || !integer(a[1], 0, 1) ||
        prev.s === p.schedule_rev && prev.a[i][0] !== a[0] ||
        a[2] !== null && !integer(a[2], 1 - p.base, 0) ||
        a[3] !== null && (a[2] === null || !integer(a[3], 1, MAX_TIME - p.base))) return;
    let old = prev.a && findEntry(a[0], prev.a);
    let r = findEntry(a[0]);
    let last = old ? old[2] : journal.v === 2 && r ? r[1] : 0;
    let stamp = a[2] === null ? 0 : p.base + a[2];
    if (stamp && stamp < last) return;
    let until = a[3] === null ? 0 : p.base + a[3];
    if (stamp && stamp === last && old && old[1] !== a[1] && until) return;
    if (until && (stamp > last || old && old[3] > 0)) {
      a[3] = now !== null && now >= until ? (old && old[3] > 0 ? -2 : 0) : until;
    } else if (!until && stamp > last) {
      a[3] = -1;
    } else if (old && (old[3] > 0 || old[3] === -2) && !until) {
      a[3] = -2;
    } else {
      a[3] = old && stamp && old[3] === -1 ? -1 : 0;
      if (old) a[1] = old[1];
    }
    a[2] = stamp || last;
    // The input can go low before the worker gets its turn. Persist the timestamp as consumed.
    if (a[3] === -1 && (now === null || a[2] <= now) && inputOn(a[0])) a[3] = 0;
  }
  if (active && p.schedule_rev === active.rev && !sameChannels(active, p.channels)) return;
  pendingMeta = {m: p.rev, s: p.schedule_rev, a: p.channels};
  wake();
}

function syncSchedule() {
  if (!subscribed || broken || !journal) return;
  let want = (journal.s > journal.r || storageBroken && journal.closed !== journal.r) &&
    (!journal.staged || journal.staged.r !== journal.s) ?
    journal.s : 0;
  if (requested === want && (!want || uptime() < requestAt || incoming || pendingPlan)) return;
  if (!MQTT.isConnected()) return;
  let topic = subscribed + "/schedule";
  try {
    if (requested) MQTT.unsubscribe(topic);
    requested = 0;
    if (!want || !configMatches()) return;
    requested = want;
    requestAt = uptime() + 30;
    MQTT.subscribe(topic, accept);
  } catch (_e) {
    requested = 0;
  }
}

// Only old flash banks carry update commands inside the schedule.
function relativeChannel(row, base, split) {
  if (!array(row)) return null;
  if (split) {
    if (row.length !== 3) return null;
    row.push(null);
  }
  if (row.length < 4 || row.length > 5 ||
      row[2] !== null && !integer(row[2], 1 - base, 0) ||
      row[3] !== null && !integer(row[3], 1 - base, 0) ||
      row.length === 5 && (row[3] === null || !integer(row[4], 1, MAX_TIME - base))) return null;
  let c = {id: row[0], state: row[1], updated: row.length === 5,
    event_key: row[2] === null ? 0 : base + row[2],
    update_id: row[3] === null ? 0 : base + row[3]};
  if (c.updated) c.apply_until = base + row[4];
  return c;
}

function preparePlan(w) {
  let p = w.p;
  let m = w.manifest;
  let split = p && p.settings === undefined;
  if (!p || (split ? p.v !== 2 : !m || (p.v !== 1 && p.v !== 2) || !integer(p.settings, 1, MAX_ID)) ||
      w.restoring && p.v !== (journal.v || 1) ||
      p.binding !== provision.b || p.generation !== provision.g ||
      !integer(p.rev, 1, MAX_ID) || p.rev !== w.rev ||
      !validChars(p.cid, HEX, 32, 32) || !integer(p.base, 1, MAX_TIME) ||
      !integer(p.until, p.base + 1, MAX_TIME) || p.codec !== 1 ||
      !integer(p.count, 0, MAX_EVENTS) || !array(p.channels) ||
      !p.channels.length || p.channels.length > MAX_CHANNELS ||
      typeof p.data !== "string" || p.data.length > 3416 || p.data.length % 4) return false;
  let length = p.data.length;
  let start = 0;
  let legacy = null;
  if (m && m.o !== undefined) {
    if (length) return false;
    start = m.o;
    length = m.n;
  } else if (length) {
    start = w.raw.indexOf(p.data);
    if (!m && (start < 8 || w.raw.slice(start - 8, start) !== '"data":"' ||
        w.raw.charAt(start + length) !== '"' || w.raw.indexOf("\\") >= 0 ||
        w.raw.slice(start + length).indexOf('"data"') >= 0)) {
      // Escapes or a nested duplicate can make the first match ambiguous on boot.
      let data = p.data;
      delete p.data;
      w.raw = '{"data":"' + data + '",' + JSON.stringify(p).slice(1);
      start = 9;
      w.len = w.raw.length;
      if (w.len > PLAN_BYTES) return false;
    } else if (start < 0) {
      // 4.1.1 could store escaped Base64. Only that legacy case lacks a byte range.
      legacy = p.data;
      start = 0;
    }
  }
  w.mask = 0;
  let keys = [];
  for (let i = 0; i < p.channels.length; i++) {
    if (p.v === 2) p.channels[i] = relativeChannel(p.channels[i], p.base, split);
    let c = p.channels[i];
    if (!c || switches.indexOf(c.id) < 0 || i > 0 && c.id <= p.channels[i - 1].id ||
        !integer(c.state, 0, 1) || typeof c.updated !== "boolean" ||
        !integer(c.update_id, c.updated ? 1 : 0, MAX_ID) ||
        !integer(c.event_key, 0, p.v === 2 ? p.base : nominal(p.base)) ||
        c.updated && !integer(c.apply_until, p.base + 1, MAX_TIME) ||
        !c.updated && typeof c.apply_until !== "undefined") return false;
    keys.push(c.event_key);
    w.mask |= c.state << i;
  }
  w.limit = (1 << p.channels.length) - 1;
  if (!validFailsafe(p.failsafe, w.limit, p.channels.length) ||
      split && p.rev === journal.s && !sameChannels(p, journal.a)) return false;
  w.left = p.count;
  w.p = {v: p.v, split: split, rev: p.rev, cid: p.cid, base: p.base, until: p.until,
    channels: p.channels, failsafe: p.failsafe, keys: keys, d: null,
    o: start, n: length, len: m ? m.len : w.len, sums: w.sums,
    size: length / 4 * 3, cursor: 0, when: p.base, mask: w.mask};
  if (legacy) w.p.legacy = legacy;
  return true;
}

function checkEvents(w) {
  let p = w.p;
  for (let i = 0; i < 32 && w.left; i++) {
    if (!nextEvent(p, w.raw) || p.next >= p.until || !integer(p.nextMask, 0, w.limit) ||
        p.nextMask === w.mask) return false;
    let changed = w.mask ^ p.nextMask;
    let key = p.v === 2 ? p.next : nominal(p.next);
    for (let c = 0; c < p.channels.length; c++) {
      if (!(changed & (1 << c))) continue;
      if (key <= p.keys[c]) return false;
      p.keys[c] = key;
    }
    w.mask = p.nextMask;
    w.left--;
  }
  if (w.left) return true;
  if (p.cursor !== p.size) return false;
  // Rewind for playback only after the last batch has passed validation.
  p.cursor = 0;
  p.when = p.base;
  for (let i = 0; i < p.channels.length; i++) p.keys[i] = p.channels[i].event_key;
  if (nextEvent(p, w.raw) === false) return false;
  if (p.cursor === p.size) p.d = null;
  w.part = -1;
  return true;
}

function accept(topic, raw) {
  if (!journal || broken || !requested || topic !== subscribed + "/schedule" ||
      typeof raw !== "string" || raw.length > PLAN_BYTES || !configMatches()) return;
  let p;
  try {
    p = JSON.parse(raw);
  } catch (_e) {
    return;
  }
  let now = wallTime();
  if (!p || p.method !== undefined || p.v !== 2 || p.rev !== requested ||
      p.rev !== journal.s || !integer(p.rev, storageBroken ? journal.r : journal.r + 1, MAX_ID) ||
      p.binding !== provision.b || p.generation !== provision.g ||
      journal.staged && p.rev <= journal.staged.r ||
      pendingPlan && p.rev <= pendingPlan.rev || incoming && p.rev <= incoming.rev ||
      now !== null && (p.until <= now || p.base > now + 5)) return;
  let w = {base: p.base, rev: p.rev, raw: raw, len: raw.length, pos: 0, crc: 1, sums: [], p: p};
  if (!preparePlan(w)) return;
  incoming = w;
  wake();
}

function discardStaged() {
  delete journal.staged;
  saveJournal();
}

function advancePlan(w, now) {
  let m = w.manifest;
  let size = m ? m.len : w.len;
  if (w.pos < size) {
    let n = Math.min(CHUNK_BYTES, size - w.pos);
    let chunk = m ? Script.storage.getItem("b" + w.bank + "p" + (w.pos / CHUNK_BYTES)) :
      w.raw.slice(w.pos, w.pos + n);
    if (typeof chunk !== "string" || chunk.length !== n) return false;
    w.crc = checksum(chunk, w.crc);
    if (w.crc < 0) return false;
    w.sums.push(w.crc);
    // Verify the whole bank, but assemble only metadata for JSON.parse on boot.
    if (m) {
      if (m.o === undefined || !m.n || w.pos + n <= m.o || w.pos >= m.o + m.n) {
        w.raw += chunk;
      } else {
        if (w.pos < m.o) w.raw += chunk.slice(0, m.o - w.pos);
        if (w.pos + n > m.o + m.n) w.raw += chunk.slice(m.o + m.n - w.pos);
      }
    }
    w.pos += n;
    return true;
  }
  if (!w.p) {
    if (w.crc !== m.crc) return false;
    w.p = JSON.parse(w.raw);
    if (!preparePlan(w)) return false;
    w.raw = "";
  }
  let p = w.p;
  p.bank = w.bank;
  if (w.part === undefined) return checkEvents(w);
  if (w.restoring) {
    pendingPlan = null;
    active = p;
    let safety = safetyFor(p);
    if (!safetyMatches(safety) && clearSafety()) saveSafety(safety);
    return true;
  }
  if (p.rev === journal.r && (!storageBroken || w.crc !== journal.crc)) return false;
  if (m && (p.base !== journal.staged.base || p.until !== journal.staged.until)) return false;
  if (now !== null && now >= p.until) return false;
  if (w.repair) {
    w.repair = false;
    return writeRecord("m" + w.bank, m);
  }
  if (!m && !configMatches()) return false;
  if (!m && w.part < Math.ceil(size / CHUNK_BYTES)) {
    let part = w.part++;
    if (part < 0) return write("m" + w.bank, "");
    let end = (part + 1) * CHUNK_BYTES;
    let ok = write("b" + w.bank + "p" + part, w.raw.slice(part * CHUNK_BYTES, end));
    if (end >= size) w.raw = "";
    return ok;
  }
  if (!m && !w.saved) {
    w.saved = true;
    return writeRecord("m" + w.bank, {r: p.rev, len: size, crc: w.crc, o: p.o, n: p.n});
  }
  if (localBusy) return true;
  if (p.rev === journal.r) {
    // Repair switches banks without staging a duplicate revision or resetting claims.
    pendingPlan = null;
    journal.bank = w.bank;
    if (saveJournal()) {
      storageBroken = false;
      active = p;
    }
    return true;
  }
  let superseded = incoming && now !== null && incoming.base <= now;
  if (!superseded && active && now !== null && now >= p.base && now < active.until &&
      journal.closed !== active.rev && !traverse(active, p.base)) return true;
  pendingPlan = null;
  if (superseded || now === null || now < p.base) {
    if (!m) {
      journal.staged = {r: p.rev, crc: w.crc, len: size, base: p.base, until: p.until};
      saveJournal();
    }
  } else {
    commitPlan(p, now, w.bank, w.crc);
  }
  return true;
}

function processPlan(now) {
  if (!pendingPlan) {
    if (broken || !journal) return;
    let s = journal.staged;
    if (incoming && !configMatches()) incoming = null;
    // Keep an earlier staged target intact until it is due. A newer due plan wins.
    if (s && !(incoming && now !== null && incoming.base <= now)) {
      if (now === null || now < s.base) return;
      if (now >= s.until || !readBank(1 - journal.bank, s.r, s.crc, false)) discardStaged();
    } else if (incoming) {
      if (incoming.rev > journal.r || storageBroken && incoming.rev === journal.r) {
        pendingPlan = incoming;
        pendingPlan.bank = 1 - journal.bank;
      }
      incoming = null;
    }
  }
  let w = pendingPlan;
  if (!w) return;
  let ok = false;
  try {
    ok = advancePlan(w, now);
  } catch (_e) {
    print("[Porssari] plan processing error");
  }
  if (!ok) {
    pendingPlan = null;
    if (w.restoring) lostBank();
    else if (w.manifest) discardStaged();
    else if (w.part !== undefined) print("[Porssari] schedule write failed");
  }
  if (!broken && !localBusy && (pendingPlan || incoming ||
      journal.staged && now !== null && now >= journal.staged.base)) wake();
}

function commitPlan(p, now, bank, crc) {
  let safety = safetyFor(p);
  let changed = !safetyMatches(safety);
  if (changed && !clearSafety()) return;
  let previous = active;
  let previousClosed = previous && journal.closed === previous.rev;
  let previousHandoff = journal.handoff;
  if (p.split && (!previous || !previous.split)) {
    // V1 counters and quarter numbers cannot be compared to UTC seconds.
    for (let i = 0; i < journal.c.length; i++) {
      let r = journal.c[i];
      r[2] = 0;
      if (journal.v !== 2) {
        r[1] = 0;
        r[3] = 0;
        r[4] = 0;
      }
    }
  }
  delete journal.staged;
  journal.r = p.rev;
  journal.v = p.v;
  journal.bank = bank;
  journal.crc = crc;
  journal.fs = -1;
  journal.fd = 0;
  journal.handoff = 0;
  // Seed a new physical channel at its published baseline. Never write its baseline.
  for (let i = 0; i < p.channels.length; i++) {
    let c = p.channels[i];
    if (findEntry(c.id)) continue;
    if (journal.c.length >= MAX_CHANNELS) return failStorage();
    journal.c.push([c.id, 0, c.update_id, c.event_key, 0, 0, 0]);
  }
  // Only an unconsumed transition already described by the old plan can be
  // handed over across the replacement base without an explicit update command.
  if (previous && !previousClosed && now < previous.until) {
    for (let i = 0; i < p.channels.length; i++) {
      let c = p.channels[i];
      let row = findEntry(c.id);
      let old = findChannel(previous, c.id);
      if (old < 0 || row[2] !== c.update_id || previous.keys[old] !== c.event_key ||
          previous.channels[old].update_id !== c.update_id ||
          (previous.keys[old] === previous.channels[old].event_key &&
           !(previousHandoff & (1 << old))) ||
          c.event_key <= row[3] || ((previous.mask >> old) & 1) !== c.state) continue;
      journal.handoff |= 1 << i;
    }
  }
  if (!saveJournal() || changed && !saveSafety(safety)) return;
  storageBroken = false;
  jobs = {};
  active = p;
}

function findChannel(p, id) {
  for (let i = 0; i < p.channels.length; i++) {
    if (p.channels[i].id === id) return i;
  }
  return -1;
}

function traverse(p, now) {
  for (let n = 0; n < 32 && p.next && p.next <= now; n++) {
    let changed = p.mask ^ p.nextMask;
    let key = p.v === 2 ? p.next : nominal(p.next);
    for (let i = 0; i < p.channels.length; i++) {
      if (changed & (1 << i)) p.keys[i] = key;
    }
    p.mask = p.nextMask;
    try {
      if (nextEvent(p) === false) {
        lostBank();
        return false;
      }
    } catch (_e) {
      lostBank();
      return false;
    }
  }
  if (p.cursor === p.size) {
    p.d = null;
    delete p.legacy;
  }
  return !p.next || p.next > now;
}

function scheduleJobs(now) {
  if (!active || !journal || broken) return true;
  if (now === null || now < active.base || now >= active.until || journal.closed === active.rev) {
    fallback(now !== null && now < active.base ? null : now);
    return true;
  }
  if (journal.fs >= 0) {
    // A later failure of the same plan must claim fallback again.
    journal.fs = -1;
    journal.fd = 0;
    if (!saveJournal()) return false;
  }
  if (!traverse(active, now)) {
    wake();
    return false;
  }
  let stale = false;
  for (let i = 0; i < active.channels.length; i++) {
    let c = active.channels[i];
    let row = findEntry(c.id);
    let key = active.keys[i];
    let a = active.split && journal.s === active.rev ? journal.a[i] : null;
    if (a && a[3] === -1 && a[2] < key) {
      // Only a later transition of this channel invalidates a delayed one-shot.
      a[3] = 0;
      stale = true;
    }
    // Queue only the operation. The current plan owns the target and deadline.
    if (a && a[3] === -1 && a[2] <= now) jobs[c.id] = 4;
    else if (immediatePending(c, row, key, now)) jobs[c.id] = 1;
    else if (key !== c.event_key && (row[2] < c.update_id || key > row[3]) ||
             journal.handoff & (1 << i)) jobs[c.id] = 2;
    else jobs[c.id] = 0;
  }
  return !stale || saveJournal();
}

function immediatePending(channel, row, key, now) {
  return !journal.m && channel.updated && row[1] < channel.update_id && row[2] <= channel.update_id &&
    key === channel.event_key && now < channel.apply_until;
}

function fallbackMask(now, mask, tz, hours) {
  if (now !== null && hours) {
    let cfg = Shelly.getComponentConfig("sys");
    let s = Shelly.getComponentStatus("sys");
    if (cfg && cfg.location && cfg.location.tz === tz && s && typeof s.time === "string") {
      let hour = Number(s.time.slice(0, 2));
      if (integer(hour, 0, 23) && s.time.charAt(2) === ":") {
        mask = 0;
        for (let i = 0; i < hours.length; i++) mask |= ((hours[i] >> hour) & 1) << i;
      }
    }
  }
  return mask;
}

function onStatus(event) {
  if (!event || !event.delta || typeof event.component !== "string") return;
  if (typeof event.delta.state !== "boolean" && typeof event.delta.output !== "boolean") return;
  let id = event.id;
  if (id === undefined) id = Number(event.component.slice(event.component.indexOf(":") + 1));
  if (event.component !== "input:" + id && event.component !== "switch:" + id ||
      switches.indexOf(id) < 0) return;
  inputOn(id);
  wake();
}

// Physical controls must not wait for an unrelated relay or configuration RPC.
function driveInput(id, h, value) {
  if (h.pending || inputCalls >= 3 || h.retry > uptime() || output(id) === value) return;
  let job = {id: id, value: value, deadline: Shelly.getUptimeMs() + 1000};
  h.pending = job;
  inputCalls++;
  try {
    Shelly.call("Switch.Set", {id: id, on: value === 1}, inputDone, job);
  } catch (_e) {
    inputDone(null, -1, "", job);
  }
}

function inputDone(_res, code, _message, job) {
  let h = holds[job.id];
  if (!h || h.pending !== job) return;
  h.pending = null;
  inputCalls--;
  // Give other inputs a turn if this relay neither changed state nor replied.
  if (code !== 0 || output(job.id) !== job.value) h.retry = uptime() + 1;
  wake();
}

function inputOn(id) {
  let input = Shelly.getComponentStatus("input", id);
  let h = holds[id];
  if (h && h.pending) {
    // A confirmed output need not wait for a late reply before reversing direction.
    if (output(id) === h.pending.value) inputDone(null, 0, "", h.pending);
    else if (Shelly.getUptimeMs() >= h.pending.deadline) inputDone(null, null, "", h.pending);
  }
  if (input && input.state === true) {
    if (!h) {
      h = {before: output(id)};
      holds[id] = h;
    }
    if (!h.on) h.retry = 0;
    h.on = true;
    driveInput(id, h, 1);
    return true;
  }
  if (h && h.on) {
    h.on = false;
    h.retry = 0;
  }
  return false;
}

function metaRow(id) {
  if (broken || !journal || !journal.a) return null;
  return findEntry(id, journal.a);
}

function forcing(a, now) {
  return a && now !== null && a[2] <= now && now < a[3];
}

function releaseTarget(id, now) {
  if (active) {
    let i = findChannel(active, id);
    if (i >= 0) {
      if (now !== null && now >= active.base && now < active.until &&
          journal.closed !== active.rev) return (active.mask >> i) & 1;
      let f = active.failsafe;
      return (fallbackMask(now !== null && now < active.base ? null : now,
        f.state, f.tz, f.mode === "hours" ? f.hours : null) >> i) & 1;
    }
  }
  if (storageBroken && provision && !provision.retired && validSafety(provision.safety)) {
    let s = provision.safety;
    let index = s[1].indexOf(id);
    if (index >= 0) return (fallbackMask(now, s[2], s[3], s[4]) >> index) & 1;
  }
  return holds[id].before;
}

// Physical inputs are local, including before registration and during storage recovery.
function inputJobs(now, ready) {
  let dirty = false;
  for (let i = 0; i < switches.length; i++) {
    let id = switches[i];
    if (inputOn(id)) continue;
    let a = metaRow(id);
    let forced = forcing(a, now);
    let release = a && now !== null && (a[3] === -2 || a[3] > 0 && now >= a[3]);
    if (release && !holds[id]) holds[id] = {before: null, retry: 0};
    if (forced && !holds[id]) holds[id] = {before: output(id), retry: 0};
    let h = holds[id];
    if (!h || h.pending || localBusy && h.on === undefined) continue;
    if (!forced && (!ready || jobs[id])) continue;
    let wanted = forced ? a[1] : releaseTarget(id, now);
    if (wanted === null || output(id) === wanted) {
      if (!forced) {
        holds[id] = null;
        // A reboot during Switch.Set must still complete the force release.
        if (release) {
          a[3] = 0;
          dirty = true;
        }
      }
      continue;
    }
    if (h.on === false) driveInput(id, h, wanted);
    else if (h.retry <= uptime()) setRelay({id: id, value: wanted, hold: h});
  }
  if (dirty) saveJournal();
}

function recoverFallback(now) {
  if (localBusy || !storageBroken || !provision || !provision.b || provision.retired) return;
  let s = provision.safety;
  if (!validSafety(s)) return;
  let mask = fallbackMask(now, s[2], s[3], s[4]);
  let ids = s[1];
  recoveryDone &= ~(mask ^ recoveryMask);
  recoveryMask = mask;
  for (let i = 0; i < ids.length; i++) {
    let bit = 1 << i;
    if (recoveryDone & bit) continue;
    recoveryDone |= bit;
    let wanted = (mask >> i) & 1;
    if (inputOn(ids[i]) || holds[ids[i]] || forcing(metaRow(ids[i]), now) ||
        output(ids[i]) === wanted) continue;
    setRelay({id: ids[i], value: wanted});
    return;
  }
}

function fallback(now) {
  if (now !== null && now >= active.until && journal.closed < active.rev) {
    journal.closed = active.rev;
    if (!saveJournal()) return;
  }
  if (journal.closed === active.rev) {
    active.d = null;
    delete active.legacy;
  }
  let f = active.failsafe;
  active.safeMask = fallbackMask(now, f.state, f.tz, f.mode === "hours" ? f.hours : null);
  // Persist only claims, with one bit per channel as the last fallback value.
  let before = journal.fs;
  let all = (1 << active.channels.length) - 1;
  let changes = before < 0 ? all : ((before ^ active.safeMask) | (all ^ journal.fd)) & all;
  for (let c = 0; c < active.channels.length; c++) {
    jobs[active.channels[c].id] = changes & (1 << c) ? 3 : 0;
  }
}

function runJobs(now) {
  if (broken || !active) return;
  let dirty = false;
  for (let i = 0; i < active.channels.length; i++) {
    let c = active.channels[i];
    let kind = jobs[c.id];
    if (!kind) continue;
    let a = metaRow(c.id);
    let masked = inputOn(c.id) || forcing(a, now);
    let h = holds[c.id];
    if (!masked && h) {
      if (h.pending) continue;
      if (h.on === false && (kind === 2 || kind === 3)) {
        // Claim the coincident transition once, then let the priority release drive it.
        masked = true;
        wake();
      } else {
        if (localBusy) continue;
        holds[c.id] = null;
      }
    }
    if (!masked && localBusy) continue;
    jobs[c.id] = 0;
    let r = findEntry(c.id);
    let key = active.keys[i];
    let value = ((kind === 3 ? active.safeMask : active.mask) >> i) & 1;
    if (kind === 1 && c.update_id <= r[1] ||
        kind === 2 && (c.update_id < r[2] || c.update_id === r[2] && key <= r[3])) continue;
    if (kind !== 3) {
      journal.handoff &= ~(1 << i);
      if (kind === 4) {
        a[3] = 0;
        value = a[1];
        r[1] = a[2];
      } else if (kind === 1 || c.update_id > r[2]) r[1] = c.update_id;
      r[2] = c.update_id;
      r[3] = key;
    } else {
      if (journal.fs < 0) {
        journal.fs = 0;
        journal.fd = 0;
      }
      journal.fs = (journal.fs & ~(1 << i)) | (value << i);
      journal.fd |= 1 << i;
    }
    r[4] = kind === 4 ? 1 : kind;
    r[5] = 1; // Durable claim precedes Switch.Set.
    r[6] = value;
    if (masked) {
      // Consume even while another call is pending. Its reply cannot confirm this claim.
      if (localBusy && localBusy.row === r) localBusy.row = null;
      dirty = true;
      continue;
    }
    if (!saveJournal()) return;
    dirty = false;
    setRelay({id: c.id, value: value, row: r});
  }
  if (dirty) saveJournal();
}

function setRelay(job) {
  localCall("Switch.Set", {id: job.id, on: job.value === 1}, job);
}

function localCall(method, params, job) {
  job.token = ++serial;
  job.deadline = Shelly.getUptimeMs() + 5000;
  job.method = method;
  localBusy = job;
  try {
    Shelly.call(method, params, localDone, job.token);
  } catch (_e) {
    localDone(null, -1, "", job.token);
  }
}

function localDone(res, code, _message, token) {
  if (!localBusy || token !== localBusy.token) return;
  let job = localBusy;
  localBusy = null;
  try {
    if (job.method === "Switch.Set") {
      let confirmed = code === 0 && output(job.id) === job.value;
      if (job.row && !broken && journal) {
        job.row[5] = code === null ? 1 : code !== 0 ? 3 : confirmed ? 2 : 4;
        saveJournal();
      } else if (job.hold && !confirmed && job.hold.on === undefined) {
        job.hold.retry = uptime() + 1;
      } else if (!confirmed) {
        print("[Porssari] fallback output unconfirmed");
      }
    } else if (job.method === "MQTT.SetConfig") {
      if (!broken) configDone(job, res, code);
    } else if (code !== 0 && !broken) {
      delete provision.restart;
      if (!writeRecord("prov", provision)) return failStorage();
      retryConfig();
    }
  } catch (_e) {
    print("[Porssari] local RPC result unavailable");
  }
  wake();
}

function topicBase() {
  return provision && provision.prefix ? provision.prefix + "/porssari/v1" : "";
}

function probe(topic, raw) {
  if (!journal || broken || !configMatches() || topic !== topicBase() + "/probe") return;
  let p = parse(raw, 512);
  if (!p || p.method !== undefined || p.v !== 1 || p.binding !== provision.b ||
      p.generation !== provision.g || !integer(p.rev, 1, MAX_ID) || !validChars(p.cid, HEX, 32, 32) ||
      !validChars(p.nonce, HEX, 32, 32) || !integer(p.until, 1, MAX_TIME)) return;
  let now = wallTime();
  if (now !== null && (p.until <= now || p.until > now + 120)) return;
  let reply = probeEvidence(p, now);
  if ((reply.activation === "pending" || reply.activation === "missing") &&
      (p.rev > journal.r || active && active.rev === p.rev && active.cid === p.cid &&
       journal.closed !== p.rev && now < active.until) &&
      (!pendingProbe || p.rev >= pendingProbe.rev)) {
    // Keep only the validated request fields and one pending nonce.
    pendingProbe = {
      binding: p.binding, generation: p.generation, rev: p.rev, cid: p.cid,
      nonce: p.nonce, until: p.until
    };
  }
  publishProbeEvidence(reply);
}

function probeEvidence(p, now) {
  let a = {
    v: 1, binding: p.binding, generation: p.generation, rev: p.rev, cid: p.cid,
    nonce: p.nonce, at: now, mask: null, channels: [],
    activation: now === null ? "clock_unknown" : "missing",
    active_rev: active ? active.rev : null,
    active_cid: active ? active.cid : null
  };
  if (journal.m) a.meta_rev = journal.m;
  if (now !== null && active && active.rev === p.rev && active.cid === p.cid &&
      journal.closed !== active.rev && now >= active.base && now < active.until) {
    if (localBusy || inputCalls || pendingMeta || journal.handoff || active.next && active.next <= now) {
      a.activation = "pending";
    } else {
      a.activation = "activated";
      a.mask = active.mask;
      for (let i = 0; i < active.channels.length; i++) {
        let c = active.channels[i];
        let r = findEntry(c.id);
        let k = active.keys[i];
        let m = active.split && active.rev === journal.s ? journal.a[i] : null;
        if (jobs[c.id] || immediatePending(c, r, k, now) || m && m[3] === -1) {
          a.activation = "pending";
          a.mask = null;
          a.channels = [];
          break;
        }
        let wanted = (active.mask >> i) & 1;
        if (m && r[4] === 1 && r[1] === m[2]) wanted = m[1];
        let result = c.updated || k !== c.event_key ? "unknown" : "not_requested";
        if (r && r[2] === c.update_id && r[3] === k && r[6] === wanted &&
            (r[4] === 1 || r[4] === 2)) {
          result = r[5] === 2 ? "applied" : r[5] === 3 ? "failed" :
            r[5] === 0 ? "not_requested" : "unknown";
        }
        if (forcing(metaRow(c.id), now) || m && m[2] > r[1] && m[2] >= k) result = "unknown";
        a.channels.push([c.id, m ? m[2] : c.update_id, k, result, output(c.id)]);
      }
    }
  }
  return a;
}

function publishProbeEvidence(a) {
  let body = JSON.stringify(a);
  try {
    return body.length <= 1024 && MQTT.publish(topicBase() + "/ack", body, 1, false);
  } catch (_e) {
    return false;
  }
}

function answerDeferredProbe(now) {
  let p = pendingProbe;
  if (!p) return;
  if (now === null || now >= p.until || !journal || p.rev < journal.r ||
      active && active.rev === p.rev && (active.cid !== p.cid || now >= active.until ||
      journal.closed === p.rev)) {
    pendingProbe = null;
    return;
  }
  if (!active || active.rev !== p.rev || !MQTT.isConnected() || !configMatches()) return;
  let evidence = probeEvidence(p, now);
  if (evidence.activation === "activated" && publishProbeEvidence(evidence)) {
    pendingProbe = null;
  }
}

function managedMqtt() {
  if (!provision || !provision.version || !provision.server) return null;
  let c = Shelly.getComponentConfig("mqtt");
  if (!c || c.enable !== true || c.server !== provision.server || c.topic_prefix !== provision.prefix ||
      c.client_id !== provision.client || c.user !== provision.user) return null;
  return c;
}

function dataOnly(c) {
  return c.enable_rpc === false && c.enable_control === false &&
    c.rpc_ntf === false && c.status_ntf === false;
}

function configMatches() {
  let c = managedMqtt();
  return c && dataOnly(c) && c.ssl_ca === "ca.pem" && c.use_client_cert === false;
}

function subscribe() {
  if (!provision || !provision.b || !journal || broken || !MQTT.isConnected() || !configMatches()) return;
  let base = topicBase();
  if (subscribed === base) return;
  try {
    MQTT.subscribe(base + "/meta", acceptMeta);
    MQTT.subscribe(base + "/probe", probe);
    subscribed = base;
  } catch (_e) {
    // Either subscription can fail if firmware is applying a new config.
    unsubscribe(base);
  }
}

function unsubscribe(base) {
  if (!base) return;
  let topics = ["/meta", "/probe"];
  if (requested) topics.push("/schedule");
  requested = 0;
  for (let i = 0; i < topics.length; i++) {
    try {
      MQTT.unsubscribe(base + topics[i]);
    } catch (_e) {
      // Firmware may already have cleared this subscription.
    }
  }
}

function validBinding(binding, generation) {
  return binding === null && generation === null ||
    integer(binding, 1, MAX_ID) && integer(generation, 1, MAX_ID);
}

function retire() {
  // Mark the independent authority retired before a corrupt journal can hide withdrawal.
  if (provision) {
    provision.retired = true;
    delete provision.safety;
    if (!writeRecord("prov", provision)) print("[Porssari] retirement write failed");
  }
  if (journal && !broken) {
    journal.retired = true;
    saveJournal();
  }
  storageBroken = false;
  stopControls("managed binding retired");
  return false;
}

function downloadConfig(data) {
  let hostChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-";
  let credentialChars = hostChars + "_:";
  let labelChars = "abcdefghijklmnopqrstuvwxyz0123456789-";
  if (!provision || !data || data.use_tls !== true ||
      !integer(data.config_version, provision.version || 1, MAX_ID) ||
      !validChars(data.broker_host, hostChars, 1, 128) ||
      !integer(data.broker_port, 1, 65535) ||
      !validChars(data.mqtt_username, credentialChars, 1, 64) ||
      !validChars(data.mqtt_password, "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789", 45, 45) ||
      !validChars(data.topic_prefix, labelChars, 1, 128) ||
      !validChars(data.client_id, credentialChars, 1, 128)) return false;
  if (data.config_version === provision.version && configMatches()) return true;
  pendingConfig = data;
  return true;
}

function installConfig() {
  if (localBusy || broken) return;
  let data = pendingConfig;
  let cfg;
  let target;
  if (data) {
    cfg = {
      enable: true, server: data.broker_host + ":" + data.broker_port, ssl_ca: "ca.pem",
      topic_prefix: data.topic_prefix, client_id: data.client_id,
      user: data.mqtt_username, pass: data.mqtt_password, use_client_cert: false
    };
    target = cfg;
  } else {
    let now = uptime();
    if (now < checkConfigAt) return;
    checkConfigAt = now + 1;
    target = managedMqtt();
    if (!target) return;
    if (dataOnly(target)) {
      // Firmware may expose the corrected settings after SetConfig has returned.
      if (provision.restart && !rebootIssued && configMatches()) {
        delete provision.restart;
        if (!writeRecord("prov", provision)) return failStorage();
      }
      if (!subscribed && MQTT.isConnected()) subscribe();
      return;
    }
    // Disable native commands even when HTTPS is offline, without rewriting credentials.
    cfg = {};
  }
  cfg.enable_rpc = false;
  cfg.enable_control = false;
  cfg.rpc_ntf = false;
  cfg.status_ntf = false;
  pendingConfig = null;
  pendingMeta = null;
  pendingProbe = null;
  incoming = null;
  unsubscribe(subscribed);
  subscribed = "";
  localCall("MQTT.SetConfig", {config: cfg}, {
    server: target.server, user: target.user, client: target.client_id, prefix: target.topic_prefix,
    version: data ? data.config_version : provision.version
  });
}

function retryConfig() {
  heartbeatAt = uptime() + configDelay + heartbeatJitter;
  // Give HTTPS one maintenance tick before another local repair can block it.
  checkConfigAt = heartbeatAt + 1;
  configDelay = Math.min(configDelay * 2, 900);
}

function configDone(job, res, code) {
  if (code !== 0 || !res) return retryConfig();
  let changed = provision.version !== job.version || provision.server !== job.server ||
    provision.user !== job.user || provision.client !== job.client || provision.prefix !== job.prefix;
  provision.server = job.server;
  provision.user = job.user;
  provision.client = job.client;
  provision.prefix = job.prefix;
  provision.version = job.version;
  let restart = res.restart_required === true;
  // Persist the expected settings before reboot. Only report a verified readback.
  if (changed) delete provision.restart;
  if (restart && provision.restart) return retryConfig();
  if (restart) provision.restart = 1;
  if ((restart || changed) && !writeRecord("prov", provision)) return failStorage();
  if (!restart && !configMatches()) return retryConfig();
  configDelay = 5;
  heartbeatAt = uptime() + 5;
  if (restart) {
    rebootIssued = true;
    localCall("Shelly.Reboot", {delay_ms: 1000}, {});
  } else subscribe();
}

function acceptHeartbeat(data) {
  if (!data || !validBinding(data.binding, data.generation)) return false;
  if (broken && storageBroken && provision) {
    if (data.binding !== provision.b || data.generation !== provision.g) return retire();
    return true;
  }
  if (broken) return false;
  if (!provision) {
    let tokenChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    if (!validChars(data.heartbeat_secret, tokenChars, 43, 128)) return false;
    provision = {token: data.heartbeat_secret, b: null, g: null, version: 0};
    if (!writeRecord("prov", provision)) return failStorage();
  }
  if (data.binding !== provision.b || data.generation !== provision.g) {
    // A known binding cannot be overwritten by a different identity.
    if (provision.b !== null || data.binding === null) return retire();
    provision.b = data.binding;
    provision.g = data.generation;
    journal = {
      b: provision.b, g: provision.g, r: 0, bank: 0, crc: 0, closed: 0,
      fs: -1, fd: 0, handoff: 0, retired: false, c: []
    };
    if (!saveJournal()) return false;
    if (!writeRecord("prov", provision)) {
      failStorage();
      return false;
    }
  }
  let candidate = data.managed_config || (data.mqtt_password ? data : null);
  if (candidate && !downloadConfig(candidate)) return false;
  if (!pendingConfig) subscribe();
  return true;
}

function heartbeat() {
  if (httpBusy || broken && (!storageBroken || !provision || !provision.b) ||
      pendingConfig || localBusy && localBusy.method !== "Switch.Set" || uptime() < heartbeatAt) return;
  if (HEARTBEAT_URL.slice(0, 8) !== "https://") return;
  if (!provision && (!ADOPTION_CODE || DEVICE_UUID.length !== 36)) return;
  let payload = {
    protocol: 1, device_id: info.id, device_model: info.id.slice(0, -13), mac: info.mac,
    firmware_version: info.ver, script_version: VERSION, device_uuid: DEVICE_UUID,
    switch_ids: switches, channels_detected: switches.length
  };
  let headers = {"Content-Type": "application/json"};
  if (provision) {
    headers.Authorization = "Bearer " + provision.token;
    if (!broken && configMatches() && MQTT.isConnected()) {
      payload.installed_config_version = provision.version;
    }
    let now = wallTime();
    if (active && now !== null && now >= active.base && now < active.until &&
        journal.closed !== active.rev) {
      payload.controls_timestamp = active.base;
      payload.valid_until_timestamp = active.until;
    }
  } else {
    payload.adoption_code = ADOPTION_CODE;
  }
  httpBusy = {token: ++serial, deadline: Shelly.getUptimeMs() + 15000};
  try {
    Shelly.call("HTTP.Request", {
      method: "POST", url: HEARTBEAT_URL, headers: headers,
      body: JSON.stringify(payload), timeout: 10, ssl_ca: null
    }, heartbeatDone, httpBusy.token);
  } catch (_e) {
    heartbeatDone(null, -1, "", httpBusy.token);
  }
}

function heartbeatDone(res, code, _message, token) {
  if (!httpBusy || token !== httpBusy.token) return;
  httpBusy = null;
  try {
    if (code === 0 && res && res.code === 401 && provision && provision.b !== null) {
      retire();
      return;
    }
    let body = code === 0 && res && res.code === 200 ? parse(res.body, 2048) : null;
    if (body && acceptHeartbeat(body.data)) {
      heartbeatDelay = 5;
      let ready = !broken && provision.b && subscribed && configMatches() &&
        MQTT.isConnected() && (!body.data.connection_state || body.data.connection_state === "active");
      heartbeatAt = uptime() + heartbeatJitter + (ready ? 900 : 30);
      return;
    }
  } catch (_e) {
    print("[Porssari] heartbeat response unavailable");
  }
  heartbeatAt = uptime() + heartbeatDelay + heartbeatJitter;
  heartbeatDelay = Math.min(heartbeatDelay * 2, 900);
}

function restore() {
  let raw = Script.storage.getItem("prov");
  if (raw === null) {
    // An incomplete store is not a fresh installation.
    if (Script.storage.getItem("journal") !== null ||
        Script.storage.getItem("m0") !== null || Script.storage.getItem("m1") !== null) failStorage();
    return;
  }
  let p = readRecord(raw);
  if (!p || !validBinding(p.b, p.g) || !integer(p.version, 0, MAX_ID) ||
      typeof p.token !== "string" || p.token.length < 43 || p.token.length > 128) {
    failStorage();
    return;
  }
  provision = p;
  if (p.b === null) return;
  if (p.retired === true) return stopControls("managed binding retired");
  journal = readRecord(Script.storage.getItem("journal"));
  if (!validJournal(journal, p)) {
    failStorage();
    return;
  }
  if (journal.retired) return stopControls("managed binding retired");
  if (!journal.r) return;
  if (!readBank(journal.bank, journal.r, journal.crc, true)) lostBank();
}

// One coalescing worker for plan batches, per-channel jobs and local maintenance.
function wake() {
  if (wakePending) return;
  try {
    Timer.set(10, false, work);
    wakePending = true;
  } catch (_e) {
    print("[Porssari] waiting for maintenance tick");
  }
}

function work() {
  wakePending = false;
  try {
    if (scanning) inputJobs(null, false);
    else processQueue(false);
  } catch (_e) {
    print("[Porssari] queue error");
  }
}

function processQueue(periodic) {
  let now = wallTime();
  if (now !== null) lastWall = now;
  if (pendingMeta && !broken) {
    let m = pendingMeta;
    pendingMeta = null;
    if (configMatches()) {
      if (!journal.m && journal.v !== 2) {
        for (let i = 0; i < journal.c.length; i++) journal.c[i][1] = 0;
      }
      journal.m = m.m;
      journal.s = m.s;
      journal.a = m.a;
      if (journal.staged && journal.staged.r !== m.s) delete journal.staged;
      if (incoming && incoming.rev !== m.s) incoming = null;
      if (pendingPlan && !pendingPlan.restoring && pendingPlan.rev !== m.s) pendingPlan = null;
      saveJournal();
    }
  }
  let restoring = pendingPlan && pendingPlan.restoring;
  processPlan(now);
  syncSchedule();
  let ready = !(pendingPlan && pendingPlan.manifest);
  if (restoring && ready && !periodic) {
    // Defer replay until the regular scheduler has sampled the boot clock.
    inputJobs(now, false);
    return;
  }
  if (ready && (periodic || !pendingPlan)) ready = scheduleJobs(now);
  else if (pendingPlan) ready = false;
  inputJobs(now, ready);
  if (ready) runJobs(now);
  recoverFallback(now);
  answerDeferredProbe(now);
  if (!pendingPlan) installConfig();
}

function mqttChanged(connected) {
  heartbeatAt = Math.min(heartbeatAt, uptime() + 5);
  if (connected) {
    subscribe();
    wake();
  } else {
    unsubscribe(subscribed);
    subscribed = "";
    pendingProbe = null;
  }
}

function tick() {
  try {
    let ms = Shelly.getUptimeMs();
    if (localBusy && ms >= localBusy.deadline) localDone(null, null, "", localBusy.token);
    if (httpBusy && ms >= httpBusy.deadline) heartbeatDone(null, -1, "", httpBusy.token);
    processQueue(true);
    heartbeat();
  } catch (_e) {
    print("[Porssari] maintenance error");
  }
}

function scanSwitches(first) {
  if (first === 0) {
    let device = Shelly.getDeviceInfo();
    if (!device || typeof device.id !== "string" || device.id.length < 15 ||
        typeof device.mac !== "string" || typeof device.ver !== "string") return;
    info = {id: device.id, mac: device.mac, ver: device.ver};
    let version = info.ver.split(".");
    let major = Number(version[0]);
    let minor = Number(version[1]);
    if (major < 1 || major === 1 && minor < 7 || !Script.storage) return;
    Shelly.addStatusHandler(onStatus);
  }
  for (let i = first; i < first + 16; i++) {
    if (Shelly.getComponentConfig("switch", i)) {
      switches.push(i);
      inputOn(i);
    }
  }
  if (first < 240) {
    Timer.set(10, false, scanSwitches, first + 16);
    return;
  }
  if (!switches.length || switches.length > MAX_CHANNELS) return;
  scanning = false;
  heartbeatJitter = info.mac.charCodeAt(info.mac.length - 1) % 11;
  try {
    restore();
  } catch (_e) {
    failStorage();
  }
  MQTT.setConnectHandler(mqttChanged, true);
  MQTT.setDisconnectHandler(mqttChanged, false);
  inputJobs(wallTime(), false);
  installConfig();
  subscribe();
  Timer.set(1000, true, tick);
}

scanSwitches(0);
