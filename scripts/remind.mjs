/**
 * 计划提醒 - 云端定时器（GitHub Actions 每 5 分钟跑一次）
 * 同步通道：ntfy.sh 事件流（匿名 HTTPS，免账号）。公共 MQTT 的保留消息已不可靠，改成「事件流 + 定时快照」：
 *   planx-reg              房间注册表：{t:"reg",top,at} 房间登记 / {t:"clear",top,at} 房间解散
 *   planx-<top>            某个房间的事件流（消息约保留 12 小时；top 是房间号的哈希，不直接暴露房间号）：
 *       {t:"it",d:{…计划…},at,by,dev}   {t:"del",id,at,by,dev}   {t:"conf",reminders,at,by,dev}
 *       {t:"sub",dev,name,sub,at}        {t:"test",id,at,by,dev}  {t:"member",dev,name,plat,seenAt}  {t:"bye",dev}
 *       {t:"hello",dev,name,at}          {t:"snap",items,tombs,conf,members,at}   全量快照（定时器写）
 *       {t:"batch",evs:[…]}  {t:"chunk",seq,part,n,data}  批量 / 分片（超过 4KB 的事件）
 * 每轮：
 *   1. 读注册表 + state.rooms + 数据库备份里出现过的房间 → 这轮要处理的房间列表
 *   2. 逐房间拉最近 12 小时事件，跟数据库备份（长期存储）合并成当前全量状态
 *   3. 算到点的提醒 / 测试请求 → Web Push 推给房间里「所有」订阅的设备
 *   4. 状态有变（限频 15 分钟）或快照超过 6 小时没刷新 → 写一份全量快照 snap 回房间，新设备/重装的手机靠它恢复
 *   5. 全量状态写回数据库备份；已发送记录写 state.json，避免重复
 */
import fs from "node:fs";
import crypto from "node:crypto";
import webpush from "web-push";

const NTFY = (process.env.NTFY_BASE || "https://ntfy.sh").replace(/\/$/, "");
const REG_TOPIC = process.env.NTFY_REG || "planx-reg";
const ROOM_PFX = "planx-";
const CLOUD_EP = process.env.CLOUD_ENDPOINT || "https://plan-reminder-81493.app.workbuddy.host";
const CLOUD_KEY = process.env.CLOUD_KEY || "wbpk_Vc88S5ERMATNNHo2WaxRRq_onT2fd2w4WF03DgMDfd8LmLJCTHwycXd";
const STATE = process.env.STATE_FILE || "state.json";
const SKIP_DB = String(process.env.SKIP_DB || "").toLowerCase() === "true";
const WINDOW_MIN = 40;      // 覆盖 Actions 可能的延迟
const KEEP_DAYS = 3;        // 已发送记录保留天数
const DEAD_DAYS = 30;       // 失效订阅保留天数
const SNAP_MS = 6 * 3600e3; // 快照最长多久刷新一次（ntfy 消息 12 小时过期，留足余量）
const SNAP_MIN_GAP = 15 * 60e3; // 状态变化时写快照的最小间隔
const HELLO_GAP = 2 * 60e3; // 有新设备进来时写快照的最小间隔
const TEST_MAX_AGE = 2 * 3600e3;  // 测试推送请求只在 2 小时内有效（太久以前的旧请求不再半夜补推）
const MSG_BYTES = 3900;     // 单条消息上限（ntfy 是 4KB，留点余量）
const CHUNK_BYTES = 2600;   // 分片大小
const TOP_RE = /^[0-9a-f]{24}$/;   // 房间 top：房间号 SHA-256 的前 24 位十六进制（v32 旧房间的 6 位编号不符合，会被当过期数据清掉）
const DRY = String(process.env.DRY || "").toLowerCase() === "true";

const PUB = process.env.VAPID_PUBLIC_KEY || "";
const PRIV = process.env.VAPID_PRIVATE_KEY || "";
const SUBJ = process.env.VAPID_SUBJECT || "mailto:plan-bot@users.noreply.github.com";

const DEFAULT_REMIND = [1440, 60, 10];   // 房间没设置提醒点时：提前 1 天 / 1 小时 / 10 分钟
const now = Date.now();
const log = (...a) => console.log(new Date(now).toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJSON(p, def) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return def; }
}
function startMs(ev) {
  const t = ev.time || (ev.isDeadline ? "23:59" : "09:00");
  const [h, m] = String(t).split(":").map((x) => parseInt(x, 10));
  return Date.parse(`${ev.date}T${String(h).padStart(2, "0")}:${String(m || 0).padStart(2, "0")}:00+08:00`);
}
function human(mins, ev) {
  const delta = Math.round((startMs(ev) - now) / 60000);
  if (ev.isDeadline) {
    if (delta <= 0) return "已经到截止时间，尽快提交";
    if (delta < 60) return `${delta} 分钟后截止`;
    if (delta < 24 * 60) return `${Math.round(delta / 60)} 小时后截止`;
    return `${Math.round(delta / (24 * 60))} 天后截止`;
  }
  if (delta <= 0) return "现在就要开始";
  if (delta < 60) return `${delta} 分钟后开始`;
  if (delta < 24 * 60) return `${Math.round(delta / 60)} 小时后开始`;
  return `${Math.round(delta / (24 * 60))} 天后`;
}
function itemTime(o) {
  return Number(o && (o.syncAt || o.updatedAt || o.createdAt)) || 0;
}
function str(s, n) { return String(s == null ? "" : s).slice(0, n); }

/* ---------- ntfy.sh 读写 ---------- */
function bytesOf(s) {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}
function chunkStr(s, maxBytes) {
  const out = [];
  let cur = "", curB = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    const b = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (curB + b > maxBytes && cur) { out.push(cur); cur = ""; curB = 0; }
    cur += ch; curB += b;
  }
  if (cur) out.push(cur);
  return out;
}
async function ntfyFetch(url, opts, tries = 3) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(20000) }, opts || {}));
      if (r.ok) return r;
      if (r.status === 429) {
        const wait = Number(r.headers.get("retry-after")) || 8;
        lastErr = new Error(`ntfy 限流（429，${wait}s 后重试）`);
        await sleep(Math.min(wait, 20) * 1000);
        continue;
      }
      lastErr = new Error(`ntfy 返回 ${r.status}`);
    } catch (e) {
      lastErr = e;
      await sleep(1200 * (i + 1));
    }
  }
  throw lastErr || new Error("ntfy 请求失败");
}
async function ntfyPoll(topic) {
  const r = await ntfyFetch(`${NTFY}/${topic}/json?poll=1&since=all`);
  const txt = await r.text();
  const out = [];
  for (const line of txt.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    let j = null;
    try { j = JSON.parse(s); } catch { continue; }
    if (!j || j.event !== "message" || typeof j.message !== "string") continue;
    let msg = null;
    try { msg = JSON.parse(j.message); } catch { continue; }
    if (!msg || typeof msg !== "object") continue;
    out.push({ time: (Number(j.time) || 0) * 1000, msg });
  }
  return out;
}
async function ntfyPost(topic, text) {
  const r = await ntfyFetch(`${NTFY}/${topic}`, { method: "POST", body: text });
  return r.status;
}
function chunkWrap(seq, part, n, data, at) {
  return JSON.stringify({ t: "chunk", seq, part, n, data, at, dev: "timer" });
}
async function ntfySendEvent(topic, obj) {
  const js = JSON.stringify(obj);
  if (bytesOf(js) <= MSG_BYTES) { await ntfyPost(topic, js); return 1; }
  const seq = "s" + now.toString(36) + Math.random().toString(36).slice(2, 8);
  const at = Number(obj.at) || now, LIMIT = 3800, parts = [];
  const stack = chunkStr(js, CHUNK_BYTES);
  while (stack.length) {
    const piece = stack.shift();
    const arr = bytesOf(chunkWrap(seq, 999, 999, piece, at)) <= LIMIT ? null : Array.from(piece);
    if (!arr || arr.length < 2) { parts.push(piece); continue; }
    const mid = Math.floor(arr.length / 2);
    stack.unshift(arr.slice(0, mid).join(""), arr.slice(mid).join(""));
  }
  for (let i = 0; i < parts.length; i++) await ntfyPost(topic, chunkWrap(seq, i, parts.length, parts[i], at));
  return parts.length;
}

/* ---------- 0. 云端数据库备份（App 访问不了这个库，只有定时器用；不含 Origin 头，服务端放行） ---------- */
const dbHeaders = { "x-wb-webapp-access-key": CLOUD_KEY, "Accept": "application/json", "Content-Type": "application/json" };
async function dbGet(table, query) {
  const r = await fetch(`${CLOUD_EP}/.cloud/database/rest/${table}?${query}`, { headers: dbHeaders });
  if (!r.ok) throw new Error(`${table} 读取失败 ${r.status}`);
  return await r.json();
}
async function dbUpsert(table, rows) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const r = await fetch(`${CLOUD_EP}/.cloud/database/rest/${table}`, {
      method: "POST",
      headers: Object.assign({}, dbHeaders, { "Prefer": "resolution=merge-duplicates,return=minimal" }),
      body: JSON.stringify(chunk)
    });
    if (!r.ok) throw new Error(`${table} 写入失败 ${r.status} ${(await r.text()).slice(0, 120)}`);
  }
}
async function dbDelete(table, query) {
  const r = await fetch(`${CLOUD_EP}/.cloud/database/rest/${table}?${query}`, { method: "DELETE", headers: dbHeaders });
  if (!r.ok) throw new Error(`${table} 删除失败 ${r.status}`);
}

/* ---------- 1. 读状态 + 云端备份 ---------- */
const state = readJSON(STATE, {});
if (!state.sent) state.sent = {};
if (!state.rooms) state.rooms = {};
if (!state.dead) state.dead = {};
/* 每日心跳：即使没有任何房间，state.json 每天也会变一次 → 工作流每天有一次提交，
   避免 GitHub 因为仓库 60 天无活动自动停掉定时任务（那样到点推送就全停了） */
state.lastRunDate = new Date(now + 8 * 3600e3).toISOString().slice(0, 10);

const dbBkRooms = {};      /* top → { items:{id:data}, subs:{dev:{…}}, conf } */
let dbOk = !SKIP_DB;
if (!SKIP_DB) {
  try {
    const [plans, subs] = await Promise.all([
      dbGet("plans", "select=id,room_code,data,updated_at"),
      dbGet("push_subs", "select=device_id,room_code,member_name,endpoint,keys,updated_at")
    ]);
    for (const row of plans || []) {
      const code = row.room_code;
      if (!code) continue;
      const r = dbBkRooms[code] || (dbBkRooms[code] = { items: {}, subs: {}, conf: null });
      if (String(row.id).startsWith("#conf#")) r.conf = row.data; else if (row.data) r.items[row.id] = row.data;
    }
    for (const row of subs || []) {
      if (!row.room_code || !row.endpoint) continue;
      const r = dbBkRooms[row.room_code] || (dbBkRooms[row.room_code] = { items: {}, subs: {}, conf: null });
      r.subs[row.device_id] = { dev: row.device_id, name: str(row.member_name, 30), sub: { endpoint: row.endpoint, keys: row.keys }, at: Number(row.updated_at) || 0 };
    }
  } catch (e) {
    dbOk = false;
    log("读取云端备份失败（这轮只用事件流状态，不写备份）：" + (e && e.message || e));
  }
}

/* ---------- 2. 读注册表：这轮要处理哪些房间 ---------- */
let regEvents = [];
try {
  regEvents = await ntfyPoll(REG_TOPIC);
} catch (e) {
  log("读取房间注册表失败，这轮先跳过（下一轮会重试）：" + (e && e.message || e));
  process.exit(0);
}
const regAt = {}, clrAt = {};
for (const e of regEvents) {
  const ev = e.msg;
  const top = TOP_RE.test(String(ev.top || "")) ? String(ev.top) : "";
  if (!top) continue;
  const at = Number(ev.at) || e.time || 0;
  if (ev.t === "reg") regAt[top] = Math.max(regAt[top] || 0, at);
  else if (ev.t === "clear") clrAt[top] = Math.max(clrAt[top] || 0, at);
}
const clearedRooms = [];   /* 收到 clear 要彻底丢掉（数据库备份也会被当过期数据删掉）的房间 */
for (const top of Object.keys(state.rooms)) {
  if (clrAt[top] && clrAt[top] >= (regAt[top] || 0)) { delete state.rooms[top]; clearedRooms.push(top); }
}
for (const top of Object.keys(regAt)) {
  if (clrAt[top] && clrAt[top] >= regAt[top]) continue;
  if (!state.rooms[top]) state.rooms[top] = { addedAt: now, lastSnapAt: 0, snapHash: "" };
}
/* 数据库里出现过的房间也接着管（定时器自己的长期备份是更可靠的房间名单；已解散的不算） */
for (const top of Object.keys(dbBkRooms)) {
  if (state.rooms[top] || (clrAt[top] && clrAt[top] >= (regAt[top] || 0))) continue;
  if (!TOP_RE.test(top)) continue;
  state.rooms[top] = { addedAt: now, lastSnapAt: 0, snapHash: "" };
}

/* ---------- 3. 逐房间拉事件流，和数据库备份合并 ---------- */
function pickItem(room, it) {
  if (!it || !it.id) return;
  const cur = room.items[it.id];
  if (!cur) { room.items[it.id] = it; return; }
  const a = itemTime(cur), b = itemTime(it);
  if (b > a || (b === a && it.__tomb && !cur.__tomb)) room.items[it.id] = it;
}
function mergeConf(room, c) {
  if (!c || !Array.isArray(c.reminders)) return;
  const next = {
    reminders: Array.from(new Set(c.reminders.map(Number).filter((x) => Number.isFinite(x) && x >= 0))),
    at: Number(c.at) || 0,
    by: str(c.by, 40),
    dev: str(c.dev, 40)
  };
  if (!room.conf || next.at >= (Number(room.conf.at) || 0)) room.conf = next;
}
function mergeSub(room, ev) {
  const s = ev && ev.sub;
  if (!ev || !ev.dev || !s || !s.endpoint || !s.keys) return;
  const cur = room.subs[ev.dev];
  const at = Number(ev.at) || 0;
  if (!cur || at >= (Number(cur.at) || 0)) {
    room.subs[ev.dev] = { dev: String(ev.dev), name: str(ev.name, 30), sub: { endpoint: s.endpoint, keys: s.keys }, at };
  }
}
function mergeMember(room, ev) {
  const id = String(ev.dev || ev.id || "");
  if (!id) return;
  const seenAt = Number(ev.seenAt) || Number(ev.at) || 0;
  const cur = room.members[id];
  if (!cur || seenAt >= (Number(cur.seenAt) || 0)) room.members[id] = { id, name: str(ev.name, 30), plat: str(ev.plat, 20), seenAt };
}
function applyEvent(room, ev, envTime) {
  if (!ev || typeof ev !== "object") return;
  const at = Number(ev.at) || envTime || 0;
  if (ev.dev !== "timer") room.lastActAt = Math.max(room.lastActAt || 0, at);
  switch (ev.t) {
    case "batch":
      for (const sub of Array.isArray(ev.evs) ? ev.evs : []) applyEvent(room, sub, at);
      return;
    case "it": {
      const d = ev.d;
      if (!d || !d.id || d.__tomb) return;
      const it = Object.assign({}, d);
      if (!it.syncAt) it.syncAt = at;
      if (!it.syncBy && ev.by) it.syncBy = str(ev.by, 40);
      pickItem(room, it);
      return;
    }
    case "del": {
      if (!ev.id) return;
      pickItem(room, { __tomb: true, id: String(ev.id), syncAt: at, syncBy: str(ev.by, 40), _dev: str(ev.dev, 40) });
      return;
    }
    case "conf": mergeConf(room, ev); return;
    case "sub": {
      if (!ev.sub || !ev.sub.endpoint) return;
      if (state.dead[ev.dev] && state.dead[ev.dev].endpoint === ev.sub.endpoint && at <= (Number(state.dead[ev.dev].at) || 0)) return;
      mergeSub(room, ev);
      return;
    }
    case "member": mergeMember(room, ev); return;
    case "bye": {
      const id = String(ev.dev || "");
      if (!id) return;
      delete room.members[id];
      delete room.subs[id];    /* 退房 / 切回单人的设备：不再给它推这个房间的提醒 */
      return;
    }
    case "hello": room.hellos.push(at); return;
    case "test": if (ev.id) room.tests.push(ev); return;
    case "snap": {
      room.lastSnapAt = Math.max(room.lastSnapAt, at);
      for (const [id, t] of Object.entries(ev.tombs || {})) pickItem(room, { __tomb: true, id, syncAt: Number(t) || 0, syncBy: "", _dev: str(ev.dev, 40) });
      for (const it of Array.isArray(ev.items) ? ev.items : []) if (it && it.id && !it.__tomb) pickItem(room, it);
      if (ev.conf) mergeConf(room, ev.conf);
      for (const m of Object.values(ev.members || {})) mergeMember(room, m);
      return;
    }
    default: return;
  }
}
function applyChunk(room, ev) {
  const seq = String(ev.seq || "");
  const n = Number(ev.n) || 0;
  const part = Number(ev.part);
  if (!seq || !(n > 0) || !(part >= 0) || part >= n) return;
  const c = room.chunks[seq] || (room.chunks[seq] = { n, parts: {}, at: now });
  c.parts[part] = String(ev.data || "");
  if (Object.keys(c.parts).length < n) return;
  let js = "";
  for (let i = 0; i < n; i++) js += c.parts[i] == null ? "" : c.parts[i];
  delete room.chunks[seq];
  let inner = null;
  try { inner = JSON.parse(js); } catch { return; }
  applyEvent(room, inner, now);
}
function newRoom() {
  return { items: {}, subs: {}, conf: null, members: {}, tests: [], hellos: [], chunks: {}, lastSnapAt: 0, lastActAt: 0 };
}
function buildSnap(room) {
  const items = [], tombs = {};
  for (const [id, it] of Object.entries(room.items)) {
    if (it.__tomb) tombs[id] = itemTime(it);
    else items.push(it);
  }
  const members = {};
  for (const [id, m] of Object.entries(room.members)) {
    if (now - (Number(m.seenAt) || 0) <= 15 * 60e3) members[id] = m;
  }
  return { t: "snap", items, tombs, conf: room.conf || null, members, at: now, dev: "timer" };
}
function snapHash(snap) {
  const core = {
    items: snap.items.slice().sort((a, b) => String(a.id).localeCompare(String(b.id))),
    tombs: Object.fromEntries(Object.entries(snap.tombs).sort((a, b) => a[0].localeCompare(b[0]))),
    conf: snap.conf
  };
  return crypto.createHash("sha1").update(JSON.stringify(core)).digest("hex");
}

const merged = {};   /* top → 合并后的房间状态 */
const tops = Object.keys(state.rooms);
for (let i = 0; i < tops.length; i += 4) {
  await Promise.all(tops.slice(i, i + 4).map(async (top) => {
    const room = newRoom();
    const bk = dbBkRooms[top];
    if (bk) {
      for (const [id, it] of Object.entries(bk.items || {})) pickItem(room, it);
      if (bk.conf) mergeConf(room, bk.conf);
      for (const s of Object.values(bk.subs || {})) mergeSub(room, s);
    }
    try {
      const events = await ntfyPoll(ROOM_PFX + top);
      for (const e of events) {
        if (e.msg.t === "chunk") applyChunk(room, e.msg);
        else applyEvent(room, e.msg, e.time);
      }
    } catch (e) {
      log(`读取房间 ${top} 的事件流失败（这轮沿用备份，不写快照）：` + (e && e.message || e));
      room._pollFailed = true;
    }
    /* 失效订阅过滤：同一个 endpoint 已被推送服务判定失效（404/410），新的 sub 事件（换了 endpoint）才放行 */
    for (const [dev, s] of Object.entries(room.subs)) {
      const d = state.dead[dev];
      if (d && d.endpoint === s.sub.endpoint && (Number(s.at) || 0) <= (Number(d.at) || 0)) delete room.subs[dev];
    }
    /* 过期墓碑不要写进快照（数据库里留 30 天就够） */
    merged[top] = room;
  }));
}

/* 长期没人用、也没有推送订阅的房间：30 天后自动清掉（防止注册表/备份/快照无限累积，白耗额度） */
const prunedRooms = [];
for (const top of Object.keys(merged)) {
  const room = merged[top];
  const meta = state.rooms[top] || (state.rooms[top] = { addedAt: now, lastSnapAt: 0, snapHash: "" });
  const actAt = Math.max(Number(meta.lastActAt) || 0, Number(meta.addedAt) || 0, Number(room.lastActAt) || 0, Number(regAt[top]) || 0);
  meta.lastActAt = actAt;
  if (now - actAt > 30 * 86400000 && !Object.keys(room.subs || {}).length) {
    prunedRooms.push(top);
    delete state.rooms[top];
    delete merged[top];
  }
}

/* ---------- 4. 计算要推的通知 ---------- */
const jobs = [];
for (const [top, room] of Object.entries(merged)) {
  const remind = Array.from(new Set((room.conf && Array.isArray(room.conf.reminders) && room.conf.reminders.length ? room.conf.reminders : DEFAULT_REMIND)
    .map((x) => Number(x)).filter((x) => Number.isFinite(x) && x >= 0)));

  room.tests.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
  for (const test of room.tests) {
    if (!test || !test.id) continue;
    const key = `${top}|test|${test.id}`;
    if (state.sent[key]) continue;
    const testAt = Number(test.at) || 0;
    if (testAt && now - testAt > TEST_MAX_AGE) {   /* 过期测试请求：只标已处理，不补推（不然几小时前点过的测试会突然弹出来） */
      if (!DRY) state.sent[key] = now;
      continue;
    }
    jobs.push({
      top, key,
      title: "测试推送 ✅",
      body: `能看到这条，说明「${test.by || "舍友"}」发起的群推送通了：房间里所有开了推送的手机都能收到。`,
      tag: "plan-test",
      url: "./index.html"
    });
  }

  for (const [id, ev] of Object.entries(room.items || {})) {
    if (!ev || ev.__tomb || ev.done) continue;
    const start = startMs(ev);
    if (!Number.isFinite(start)) continue;
    for (const mins of remind) {
      /* 键里带日期时间：改期后同一条计划会按新时间重新提醒，不会被旧的发送记录挡住 */
      const key = `${top}|${id}|${ev.date}|${ev.time || ""}|${mins}`;
      const trigger = start - mins * 60000;
      if (trigger > now) continue;                       // 还没到
      if (trigger <= now - WINDOW_MIN * 60000) continue; // 太久了，不再补发
      if (state.sent[key]) continue;                     // 发过了
      const label = mins >= 1440 ? "明天的安排" : mins >= 60 ? "还有 " + Math.round(mins / 60) + " 小时" : "快到了";
      const t = ev.time || (ev.isDeadline ? "23:59" : "全天");
      jobs.push({
        top, key,
        title: (ev.isDeadline ? "【截止】" : "") + ev.title,
        body: `${label} · ${human(mins, ev)} · ${t}` + (ev.location ? ` · ${ev.location}` : ""),
        tag: `plan-${top}-${key}`,
        url: "./index.html"
      });
    }
  }
}

const totalSubs = Object.values(merged).reduce((n, r) => n + Object.keys(r.subs || {}).length, 0);
const totalItems = Object.values(merged).reduce((n, r) => n + Object.values(r.items || {}).filter((x) => x && !x.__tomb).length, 0);
log(`房间 ${Object.keys(merged).length} 个，计划 ${totalItems} 条，订阅 ${totalSubs} 个，待发送 ${jobs.length} 条` + (clearedRooms.length ? `，解散房间 ${clearedRooms.length} 个（${clearedRooms.join("、")}）` : "") + `${DRY ? "（DRY 只打日志不发送）" : ""}`);

/* ---------- 5. 发送 ---------- */
let okCount = 0;
const dead = [];   /* [top, dev] 失效订阅 */
if (jobs.length && !DRY && PUB && PRIV) {
  webpush.setVapidDetails(SUBJ, PUB, PRIV);
  for (const job of jobs) {
    const room = merged[job.top];
    const entries = Object.entries((room && room.subs) || {});
    let delivered = 0, transient = 0;
    for (const [dev, s] of entries) {
      try {
        await webpush.sendNotification(s.sub, JSON.stringify({ title: job.title, body: job.body, tag: job.tag, url: job.url }), { TTL: 3600, urgency: "high" });
        okCount++; delivered++;
        log(`已发送：${job.title} → 房间 ${job.top} 设备 ${dev}（${s.name || "?"}）`);
      } catch (err) {
        const status = err && err.statusCode;
        log(`发送失败（房间 ${job.top} 设备 ${dev}，${status || (err && err.message)}）：${job.title}`);
        if (status === 404 || status === 410) dead.push([job.top, dev]);
        else transient++;
      }
    }
    /* 有订阅但一条都没发成功（推送服务临时故障/超时）：先不记「已发送」，下一轮 5 分钟内还能补上 */
    if (!DRY && !(entries.length > 0 && delivered === 0 && transient > 0)) state.sent[job.key] = now;
  }
} else if (jobs.length && !DRY) {
  log("缺少 VAPID 密钥（secrets 未配置），这轮没发送");
  for (const job of jobs) log(`  [未发] ${job.title} · ${job.body}`);
} else if (DRY) {
  for (const job of jobs) log(`  [DRY] 房间 ${job.top} · ${job.title} · ${job.body}`);
}
for (const [top, dev] of dead) {
  const room = merged[top];
  if (room) {
    const s = room.subs[dev];
    state.dead[dev] = { endpoint: s ? s.sub.endpoint : "", at: now };
    delete room.subs[dev];
  }
}

/* ---------- 6. 写回：清理过期记录 + 写快照 + 同步云端备份 ---------- */
const cutoff = now - KEEP_DAYS * 86400000;
for (const k of Object.keys(state.sent)) if (state.sent[k] < cutoff) delete state.sent[k];
for (const top of clearedRooms.concat(prunedRooms)) for (const k of Object.keys(state.sent)) if (k.startsWith(top + "|")) delete state.sent[k];
for (const dev of Object.keys(state.dead)) if ((Number(state.dead[dev].at) || 0) < now - DEAD_DAYS * 86400000) delete state.dead[dev];

const tombCut = now - 30 * 86400000;    /* 删除墓碑在快照/备份里留 30 天，够旧设备重连时被挡住 */
const snaps = [];   /* [top, snap, hash] 要写回房间的全量快照 */
for (const [top, room] of Object.entries(merged)) {
  if (room._pollFailed) continue;
  const snap = buildSnap(room);
  const hash = snapHash(snap);
  const meta = state.rooms[top] || (state.rooms[top] = { addedAt: now, lastSnapAt: 0, snapHash: "" });
  const lastSnapAt = Math.max(Number(meta.lastSnapAt) || 0, room.lastSnapAt);
  const age = now - lastSnapAt;
  const changed = hash !== meta.snapHash;
  const helloNew = room.hellos.some((h) => h > lastSnapAt && now - h < 12 * 3600e3);
  const due = changed || age > SNAP_MS;
  const allowed = age > SNAP_MS || (age > SNAP_MIN_GAP) || (helloNew && age > HELLO_GAP);
  if (due && allowed) {
    snaps.push([top, snap, hash]);
    log(`写快照：房间 ${top}（${snap.items.length} 条计划，${Object.keys(snap.tombs).length} 个墓碑）` + (changed ? "" : "（超时刷新）"));
  }
}

if (!DRY) {
  for (const [top, snap, hash] of snaps) {
    try {
      const msgs = await ntfySendEvent(ROOM_PFX + top, snap);
      state.rooms[top].lastSnapAt = now;
      state.rooms[top].snapHash = hash;
      if (msgs > 1) log(`  快照分 ${msgs} 条发出`);
    } catch (e) {
      log(`写快照失败（房间 ${top}，下一轮再试）：` + (e && e.message || e));
    }
  }
  if (dbOk) {
    try {
      /* 6a. 计划 + 提醒点设置 写进 plans 表（conf 用 #conf#房间号 当 id） */
      const planRows = [], confRows = [];
      const keepIds = new Set();
      for (const [top, room] of Object.entries(merged)) {
        if (room._pollFailed) continue;
        for (const [id, it] of Object.entries(room.items || {})) {
          if (!it) continue;
          if (it.__tomb && itemTime(it) < tombCut) continue;
          keepIds.add(id);
          planRows.push({ id, room_code: top, data: it, updated_at: itemTime(it) || now, updated_by: str(it.syncBy, 40), device_id: str(it._dev, 40) });
        }
        if (room.conf) {
          const cid = "#conf#" + top; keepIds.add(cid);
          confRows.push({ id: cid, room_code: top, data: room.conf, updated_at: Number(room.conf.at) || now, updated_by: str(room.conf.by, 40), device_id: "" });
        }
      }
      await dbUpsert("plans", planRows.concat(confRows));
      /* 清掉 DB 里已经不在合并结果里的旧行（被淘汰的墓碑 / 已解散 / v32 旧房间） */
      const stale = [];
      for (const [top, r] of Object.entries(dbBkRooms)) {
        const m = merged[top];
        if (m && m._pollFailed) continue;    /* 这轮没拉到事件流：备份保持原样，不能误删 */
        for (const id of Object.keys(r.items || {})) if (!keepIds.has(id)) stale.push(id);
        if (r.conf && !keepIds.has("#conf#" + top)) stale.push("#conf#" + top);
      }
      if (stale.length) await dbDelete("plans", "id=in.(" + stale.map((x) => encodeURIComponent('"' + String(x).replace(/"/g, "") + '"')).join(",") + ")");

      /* 6b. 推送订阅写进 push_subs 表；失效的删掉 */
      const subRows = [];
      const keepSub = new Set();
      for (const [top, room] of Object.entries(merged)) {
        if (room._pollFailed) continue;
        for (const [dev, s] of Object.entries(room.subs || {})) {
          subRows.push({ device_id: dev, room_code: top, member_name: str(s.name, 30), endpoint: s.sub.endpoint, keys: s.sub.keys, updated_at: Number(s.at) || now });
          keepSub.add(dev);
        }
      }
      await dbUpsert("push_subs", subRows);
      const staleSubs = [];
      for (const [top, r] of Object.entries(dbBkRooms)) {
        const m = merged[top];
        if (m && m._pollFailed) continue;
        for (const dev of Object.keys(r.subs || {})) if (!keepSub.has(dev)) staleSubs.push(dev);
      }
      for (const dev of new Set(staleSubs)) await dbDelete("push_subs", "device_id=eq." + encodeURIComponent(dev));
    } catch (e) {
      log("写入云端备份失败：" + (e && e.message || e));
    }
  }
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n");
}
log(`完成：成功 ${okCount} 次，失效订阅 ${dead.length} 个，快照 ${snaps.length} 个，清理旧房间 ${prunedRooms.length} 个${DRY ? "（DRY）" : ""}`);
