/**
 * 计划提醒 - 定时器脚本
 * 由 GitHub Actions 每 5 分钟运行一次：
 *   1. 读取 push.json（App 同步上来的订阅 + 计划）
 *   2. 计算哪些提醒点刚好到时间
 *   3. 用 Web Push 发到手机
 *   4. 记录已发送，避免重复
 */
import fs from "node:fs";
import webpush from "web-push";

const DATA = "push.json";
const STATE = "state.json";
const WINDOW_MIN = 40;   // 覆盖 Actions 可能的延迟（最坏 20 分钟）
const KEEP_DAYS = 3;     // 已发送记录保留天数

const PUB = process.env.VAPID_PUBLIC_KEY || "";
const PRIV = process.env.VAPID_PRIVATE_KEY || "";
const SUBJ = process.env.VAPID_SUBJECT || "mailto:plan-bot@users.noreply.github.com";
const TEST = String(process.env.TEST_PUSH || "").toLowerCase() === "true";

function readJSON(p, def) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return def; }
}
function b64urlToUint8(s) {
  return Uint8Array.from(Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64"));
}

const data = readJSON(DATA, { subs: [], events: [] });
const state = readJSON(STATE, { sent: {} });
const subs = (data.subs || []).filter((s) => s && s.endpoint && s.keys);
const events = Array.isArray(data.events) ? data.events : [];

const now = Date.now();
const log = (...a) => console.log(new Date(now).toISOString(), ...a);

log(`订阅 ${subs.length} 个，计划 ${events.length} 条，测试模式=${TEST}`);

if (!PUB || !PRIV) {
  log("缺少 VAPID 密钥（secrets 未配置），退出");
  process.exit(0);
}
if (!subs.length) {
  log("还没有任何订阅。先在手机上点「开启到点推送」，再点「保存并同步计划」。");
  process.exit(0);
}
webpush.setVapidDetails(SUBJ, PUB, PRIV);

function startMs(ev) {
  // ev.time 为空时：截止类按 23:59，其它按 09:00
  const t = ev.time || (ev.isDeadline ? "23:59" : "09:00");
  const [h, m] = String(t).split(":").map((x) => parseInt(x, 10));
  // 统一按北京时间 (+08:00) 解析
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

const jobs = [];

if (TEST) {
  jobs.push({
    title: "测试推送 ✅",
    body: "如果你看到这条通知，说明到点推送已经通了。",
    tag: "plan-test",
    url: "./index.html"
  });
} else {
  for (const ev of events) {
    if (!ev || ev.done) continue;
    const start = startMs(ev);
    if (!Number.isFinite(start)) continue;
    const remind = Array.isArray(ev.reminders) ? ev.reminders : [];
    for (const mins of remind) {
      /* 键里带日期时间：改期后同一条计划会重新按新时间提醒，不会被旧的发送记录挡住 */
      const key = `${ev.id}|${ev.date}|${ev.time || ""}|${mins}`;
      const trigger = start - Number(mins) * 60000;
      if (trigger > now) continue;                  // 还没到
      if (trigger <= now - WINDOW_MIN * 60000) continue; // 太久了，不再补发
      if (state.sent[key]) continue;                // 发过了
      const label = mins >= 1440 ? "明天的安排" : mins >= 60 ? "还有 " + Math.round(mins / 60) + " 小时" : "快到了";
      const t = ev.time || (ev.isDeadline ? "23:59" : "全天");
      jobs.push({
        key,
        title: (ev.isDeadline ? "【截止】" : "") + ev.title,
        body: `${label} · ${human(mins, ev)} · ${t}` + (ev.location ? ` · ${ev.location}` : ""),
        tag: `plan-${key}`,
        url: "./index.html"
      });
    }
  }
}

log(`待发送 ${jobs.length} 条`);

let dead = new Set();
let okCount = 0;
for (const job of jobs) {
  for (let i = 0; i < subs.length; i++) {
    if (dead.has(i)) continue;
    try {
      await webpush.sendNotification(subs[i], JSON.stringify(job), { TTL: 3600, urgency: "high" });
      okCount++;
      log(`已发送：${job.title} → 订阅#${i}`);
    } catch (err) {
      const code = err && err.statusCode;
      log(`发送失败（订阅#${i}，${code || err.message}）：${job.title}`);
      if (code === 404 || code === 410) dead.add(i);
    }
  }
  if (job.key) state.sent[job.key] = now;
}

// 清理过期记录
const cutoff = now - KEEP_DAYS * 86400000;
for (const k of Object.keys(state.sent)) if (state.sent[k] < cutoff) delete state.sent[k];

fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n");
log(`完成：成功 ${okCount} 次，失效订阅 ${dead.size} 个`);
