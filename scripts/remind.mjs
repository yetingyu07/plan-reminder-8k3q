/**
 * 计划提醒 - 云端定时器（GitHub Actions 每 5 分钟跑一次）
 *   1. 连上 MQTT 服务器，把各房间的保留消息收一遍：
 *        planroom/<房间号>/item/<id>   计划（删除=墓碑 {__tomb:true}）
 *        planroom/<房间号>/conf        房间的提醒点设置 {reminders:[分钟…]}
 *        planroom/<房间号>/sub/<设备>   每台手机的 Web Push 订阅
 *        planroom/<房间号>/cmd/test    有人在 App 里点了「测试推送」
 *   2. 跟云端数据库里的备份（plans / push_subs 表）对一遍：
 *        服务器上丢了的保留消息补发回去（自愈）；DB 里没有的补记进去（持久化）
 *   3. 算哪些提醒点到时间了 / 有没有测试请求，用 Web Push 推给该房间「所有」订阅的设备
 *   4. 已发送记录写在 state.json，避免重复；处理完测试请求把保留消息清掉
 */
import fs from "node:fs";
import webpush from "web-push";
import mqtt from "mqtt";

const BROKER = process.env.MQTT_URL || "mqtt://broker.emqx.io:1883";
const CLOUD_EP = process.env.CLOUD_ENDPOINT || "https://plan-reminder-81493.app.workbuddy.host";
const CLOUD_KEY = process.env.CLOUD_KEY || "wbpk_Vc88S5ERMATNNHo2WaxRRq_onT2fd2w4WF03DgMDfd8LmLJCTHwycXd";
const PREFIX = "planroom/";
const STATE = "state.json";
const WINDOW_MIN = 40;      // 覆盖 Actions 可能的延迟
const KEEP_DAYS = 3;        // 已发送记录保留天数
const COLLECT_MS = Number(process.env.COLLECT_MS || 5000);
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

/* ---------- 1. 从 MQTT 服务器收保留消息 ---------- */
async function collect() {
  const client = mqtt.connect(BROKER, {
    clientId: "planbot_" + Math.random().toString(16).slice(2, 10),
    clean: true, keepalive: 30, connectTimeout: 15000, reconnectPeriod: 0
  });
  const rooms = {};
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("连接 MQTT 超时")), 20000);
    client.once("connect", () => { clearTimeout(t); resolve(); });
    client.once("error", (e) => { clearTimeout(t); reject(e); });
  });
  client.on("message", (topic, buf) => {
    const payload = buf ? buf.toString("utf8") : "";
    if (!payload) return;                           /* 空消息 = 保留消息被清除 */
    const t = String(topic);
    if (!t.startsWith(PREFIX)) return;
    const parts = t.slice(PREFIX.length).split("/");
    const code = parts[0];
    if (!code) return;
    const room = rooms[code] || (rooms[code] = { items: {}, subs: {}, conf: null, test: null });
    try {
      if (parts[1] === "item" && parts[2]) room.items[parts[2]] = JSON.parse(payload);
      else if (parts[1] === "sub" && parts[2]) { const s = JSON.parse(payload); if (s && s.sub && s.sub.endpoint && s.sub.keys) room.subs[parts[2]] = s; }
      else if (parts[1] === "conf") room.conf = JSON.parse(payload);
      else if (parts[1] === "cmd" && parts[2] === "test") room.test = JSON.parse(payload);
    } catch { /* 单条脏数据跳过 */ }
  });
  await new Promise((resolve, reject) => {
    client.subscribe(PREFIX + "#", { qos: 0 }, (err) => (err ? reject(err) : resolve()));
  });
  await sleep(COLLECT_MS);                          /* 等保留消息都到齐 */
  return { client, rooms };
}

/* ---------- 2. 读云端备份、跟服务器状态合并 ---------- */
const state = readJSON(STATE, { sent: {} });
if (!state.sent) state.sent = {};

const dbBkRooms = {};
let dbOk = true;
try {
  const [plans, subs] = await Promise.all([
    dbGet("plans", "select=id,room_code,data,updated_at"),
    dbGet("push_subs", "select=device_id,room_code,member_name,endpoint,keys,updated_at")
  ]);
  for (const row of plans || []) {
    const code = row.room_code, r = dbBkRooms[code] || (dbBkRooms[code] = { items: {}, subs: {}, conf: null });
    if (String(row.id).startsWith("#conf#")) r.conf = row.data; else if (row.data) r.items[row.id] = row.data;
  }
  for (const row of subs || []) {
    if (!row.room_code || !row.endpoint) continue;
    const r = dbBkRooms[row.room_code] || (dbBkRooms[row.room_code] = { items: {}, subs: {}, conf: null });
    r.subs[row.device_id] = { name: row.member_name || "", sub: { endpoint: row.endpoint, keys: row.keys }, at: Number(row.updated_at) || 0 };
  }
} catch (e) {
  dbOk = false;
  log("读取云端备份失败（这轮只用服务器状态，不写备份）：" + (e && e.message || e));
}

const collected = process.argv.includes("--no-mqtt") ? { client: null, rooms: {} } : await collect().catch((e) => {
  log("连接 MQTT 失败：" + (e && e.message || e));
  return { client: null, rooms: null };
});
if (collected.rooms === null) {
  log("这轮先跳过（下一轮会重试）");
  process.exit(0);
}
const client = collected.client;
const liveRooms = collected.rooms;

const republish = [];      /* [topicSuffix, payloadObj] 要补发到服务器的保留消息 */
const clearRetained = [];  /* topicSuffix 要清掉的保留消息（失效订阅 / 测试请求） */
const merged = {};

const codes = new Set([...Object.keys(liveRooms), ...Object.keys(dbBkRooms)]);
for (const code of codes) {
  const live = liveRooms[code] || { items: {}, subs: {}, conf: null, test: null };
  const bk = dbBkRooms[code] || { items: {}, subs: {}, conf: null };
  const out = { items: {}, subs: {}, conf: null, test: live.test || null };

  /* 计划条目（含删除墓碑）：后改的赢；服务器缺的 / 比备份旧的 → 用备份补发回去 */
  const ids = new Set([...Object.keys(bk.items || {}), ...Object.keys(live.items || {})]);
  for (const id of ids) {
    const a = (live.items || {})[id] || null;
    const b = (bk.items || {})[id] || null;
    const ta = a ? itemTime(a) : -1, tb = b ? itemTime(b) : -1;
    let pick = a, needPub = false;
    if (!a && b) { pick = b; needPub = true; }                 /* 服务器上没有（可能被清过）→ 补回去 */
    else if (a && b && tb > ta) { pick = b; needPub = true; }  /* 备份比服务器新 → 用备份覆盖 */
    if (!pick) continue;
    out.items[id] = pick;
    if (needPub) republish.push([`${code}/item/${id}`, pick]);
  }
  /* 推送订阅：服务器有就用服务器的，没有就用备份里的补回去 */
  const devs = new Set([...Object.keys(bk.subs || {}), ...Object.keys(live.subs || {})]);
  for (const dev of devs) {
    const a = (live.subs || {})[dev] || null;
    const b = (bk.subs || {})[dev] || null;
    if (a) out.subs[dev] = a;
    else if (b) { out.subs[dev] = b; republish.push([`${code}/sub/${dev}`, b]); }
  }
  /* 房间提醒点设置 */
  const ca = live.conf, cb = bk.conf;
  const cat = Number(ca && ca.at) || 0, cbt = Number(cb && cb.at) || -1;
  if (ca && cbt <= cat) out.conf = ca;
  else if (cb) { out.conf = cb; republish.push([`${code}/conf`, cb]); }
  else if (ca) out.conf = ca;

  /* 测试请求：只在服务器上有；处理完清掉 */
  if (out.test) clearRetained.push(`${code}/cmd/test`);
  merged[code] = out;
}

/* ---------- 3. 计算要推的通知 ---------- */
const jobs = [];
for (const [code, room] of Object.entries(merged)) {
  const remind = (room.conf && Array.isArray(room.conf.reminders) && room.conf.reminders.length ? room.conf.reminders : DEFAULT_REMIND)
    .map((x) => Number(x)).filter((x) => Number.isFinite(x) && x >= 0);

  if (room.test && room.test.id) {
    const key = `${code}|test|${room.test.id}`;
    if (!state.sent[key]) {
      jobs.push({
        code, key,
        title: "测试推送 ✅",
        body: `能看到这条，说明「${room.test.by || "舍友"}」发起的群推送通了：房间里所有开了推送的手机都能收到。`,
        tag: "plan-test",
        url: "./index.html"
      });
    }
    room.test = null;
  }

  for (const [id, ev] of Object.entries(room.items || {})) {
    if (!ev || ev.__tomb || ev.done) continue;
    const start = startMs(ev);
    if (!Number.isFinite(start)) continue;
    for (const mins of remind) {
      /* 键里带日期时间：改期后同一条计划会按新时间重新提醒，不会被旧的发送记录挡住 */
      const key = `${code}|${id}|${ev.date}|${ev.time || ""}|${mins}`;
      const trigger = start - mins * 60000;
      if (trigger > now) continue;                       // 还没到
      if (trigger <= now - WINDOW_MIN * 60000) continue; // 太久了，不再补发
      if (state.sent[key]) continue;                     // 发过了
      const label = mins >= 1440 ? "明天的安排" : mins >= 60 ? "还有 " + Math.round(mins / 60) + " 小时" : "快到了";
      const t = ev.time || (ev.isDeadline ? "23:59" : "全天");
      jobs.push({
        code, key,
        title: (ev.isDeadline ? "【截止】" : "") + ev.title,
        body: `${label} · ${human(mins, ev)} · ${t}` + (ev.location ? ` · ${ev.location}` : ""),
        tag: `plan-${code}-${key}`,
        url: "./index.html"
      });
    }
  }
}

const totalSubs = Object.values(merged).reduce((n, r) => n + Object.keys(r.subs || {}).length, 0);
const totalItems = Object.values(merged).reduce((n, r) => n + Object.values(r.items || {}).filter((x) => x && !x.__tomb).length, 0);
log(`房间 ${Object.keys(merged).length} 个，计划 ${totalItems} 条，订阅 ${totalSubs} 个，待发送 ${jobs.length} 条，补发保留消息 ${republish.length} 条${DRY ? "（DRY 只打日志不发送）" : ""}`);

/* ---------- 4. 发送 ---------- */
let okCount = 0;
const dead = [];   /* [code, devId] 失效订阅 */
if (jobs.length && !DRY && PUB && PRIV) {
  webpush.setVapidDetails(SUBJ, PUB, PRIV);
  for (const job of jobs) {
    const room = merged[job.code];
    const entries = Object.entries((room && room.subs) || {});
    for (const [dev, s] of entries) {
      try {
        await webpush.sendNotification(s.sub, JSON.stringify({ title: job.title, body: job.body, tag: job.tag, url: job.url }), { TTL: 3600, urgency: "high" });
        okCount++;
        log(`已发送：${job.title} → 房间 ${job.code} 设备 ${dev}（${s.name || "?"}）`);
      } catch (err) {
        const status = err && err.statusCode;
        log(`发送失败（房间 ${job.code} 设备 ${dev}，${status || (err && err.message)}）：${job.title}`);
        if (status === 404 || status === 410) dead.push([job.code, dev]);
      }
    }
    if (!DRY) state.sent[job.key] = now;
  }
} else if (jobs.length && !DRY) {
  log("缺少 VAPID 密钥（secrets 未配置），这轮没发送");
  for (const job of jobs) log(`  [未发] ${job.title} · ${job.body}`);
} else if (DRY) {
  for (const job of jobs) log(`  [DRY] 房间 ${job.code} · ${job.title} · ${job.body}`);
}

/* 失效订阅：从备份删掉，并清掉服务器上的保留消息 */
for (const [code, dev] of dead) {
  if (merged[code]) delete merged[code].subs[dev];
  clearRetained.push(`${code}/sub/${dev}`);
}

/* ---------- 5. 写回：清理过期记录 + 同步云端备份 + 补发 / 清理保留消息 ---------- */
const cutoff = now - KEEP_DAYS * 86400000;
for (const k of Object.keys(state.sent)) if (state.sent[k] < cutoff) delete state.sent[k];

const tombCut = now - 30 * 86400000;    /* 删除墓碑在备份里留 30 天，够旧设备重连时被挡住 */
if (!DRY) {
  if (client) {
    for (const [suffix, payload] of republish) {
      await new Promise((res) => client.publish(PREFIX + suffix, JSON.stringify(payload), { qos: 0, retain: true }, () => res()));
    }
    for (const suffix of clearRetained) {
      await new Promise((res) => client.publish(PREFIX + suffix, "", { qos: 0, retain: true }, () => res()));
    }
    await sleep(300);
  }
  if (dbOk) {
    try {
      /* 5a. 计划 + 提醒点设置 写进 plans 表（conf 用 #conf#房间号 当 id） */
      const planRows = [], confRows = [];
      const keepIds = new Set();
      for (const [code, room] of Object.entries(merged)) {
        for (const [id, it] of Object.entries(room.items || {})) {
          if (!it) continue;
          if (it.__tomb && itemTime(it) < tombCut) continue;
          keepIds.add(id);
          planRows.push({ id, room_code: code, data: it, updated_at: itemTime(it) || now, updated_by: String(it.syncBy || "").slice(0, 40), device_id: String(it._dev || "").slice(0, 40) });
        }
        if (room.conf) {
          const cid = "#conf#" + code; keepIds.add(cid);
          confRows.push({ id: cid, room_code: code, data: room.conf, updated_at: Number(room.conf.at) || now, updated_by: String(room.conf.by || "").slice(0, 40), device_id: "" });
        }
      }
      await dbUpsert("plans", planRows.concat(confRows));
      /* 清掉 DB 里已经不在合并结果里的旧行（被淘汰的墓碑 / 已解散的空房间） */
      const stale = [];
      for (const [code, r] of Object.entries(dbBkRooms)) {
        for (const id of Object.keys(r.items || {})) if (!keepIds.has(id)) stale.push(id);
        if (r.conf && !keepIds.has("#conf#" + code)) stale.push("#conf#" + code);
      }
      if (stale.length) await dbDelete("plans", "id=in.(" + stale.map((x) => '"' + String(x).replace(/"/g, "") + '"').join(",") + ")");

      /* 5b. 推送订阅写进 push_subs 表；失效的删掉 */
      const subRows = [];
      const keepSub = new Set();
      for (const [code, room] of Object.entries(merged)) {
        for (const [dev, s] of Object.entries(room.subs || {})) {
          const row = { device_id: dev, room_code: code, member_name: String(s.name || "").slice(0, 30), endpoint: s.sub.endpoint, keys: s.sub.keys, updated_at: Number(s.at) || now };
          subRows.push(row); keepSub.add(dev);
        }
      }
      await dbUpsert("push_subs", subRows);
      const staleSubs = [];
      for (const r of Object.values(dbBkRooms)) for (const dev of Object.keys(r.subs || {})) if (!keepSub.has(dev)) staleSubs.push(dev);
      for (const dev of new Set(staleSubs)) await dbDelete("push_subs", "device_id=eq." + encodeURIComponent(dev));
    } catch (e) {
      log("写入云端备份失败：" + (e && e.message || e));
    }
  }
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n");
}
if (client) { try { await client.endAsync(); } catch { try { client.end(true); } catch {} } }
log(`完成：成功 ${okCount} 次，失效订阅 ${dead.length} 个${DRY ? "（DRY）" : ""}`);
