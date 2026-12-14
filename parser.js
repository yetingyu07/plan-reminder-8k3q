/* 日程解析引擎：从中文群消息中抽取事项、日期、时间、地点、要求
   纯函数，无 DOM 依赖，浏览器与 Node 共用同一份实现 */
(function (root) {
  "use strict";

  var WEEK = "\u65e5\u4e00\u4e8c\u4e09\u56db\u4e94\u516d"; /* 日一二三四五六 */
  var CN = { "\u3007": 0, "\u96f6": 0, "\u4e00": 1, "\u4e8c": 2, "\u4e24": 2, "\u4e09": 3, "\u56db": 4, "\u4e94": 5, "\u516d": 6, "\u4e03": 7, "\u516b": 8, "\u4e5d": 9, "\u5341": 10, "\u5341\u4e00": 11, "\u5341\u4e8c": 12, "\u5341\u4e09": 13, "\u5341\u56db": 14, "\u5341\u4e94": 15, "\u5341\u516d": 16, "\u5341\u4e03": 17, "\u5341\u516b": 18, "\u5341\u4e5d": 19, "\u4e8c\u5341": 20, "\u4e09\u5341": 30 };

  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function ymd(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function addDays(s, n) { var p = s.split("-"); var d = new Date(+p[0], +p[1] - 1, +p[2]); d.setDate(d.getDate() + n); return ymd(d); }
  function lastDayOfMonth(y, m) { return new Date(y, m, 0).getDate(); }
  function cn2num(s) { if (!s) return NaN; if (/^\d+$/.test(s)) return parseInt(s, 10); return CN[s] != null ? CN[s] : NaN; }

  var JUNK = /^\[(图片|表情|动画表情|语音|视频|文件|位置|名片|链接|红包|转账|聊天记录)\]$|撤回了一条消息|加入了群聊|邀请.*加入了|修改群名|以上是打招呼|开启了群聊|^\s*$/;

  function stripSender(line) {
    var s = line;
    s = s.replace(/^\s*\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\s*/, "");
    s = s.replace(/^\s*\d{1,2}:\d{2}(?::\d{2})?\s+/, "");
    s = s.replace(/^([\u4e00-\u9fa5A-Za-z0-9_\-]{1,12})\s+\d{1,2}:\d{2}(?::\d{2})?\s*/, "");
    /* 只有“名字：”才算发送人；冒号后紧跟数字的（如 18:00）不动 */
    s = s.replace(/^\s*([\u4e00-\u9fa5A-Za-z_\-]{1,6})\s*[:\uff1a]\s*(?!\d)/, function (m, name) {
      if (/^(通知|公告|注意|提醒|时间|地点|备注|备注信息|ps|PS|注)$/.test(name)) return m;
      /* 冒号前本身就是事件词时（如“批改网作文：”“预习任务：”），不是人名，保留 */
      if (/作业|作文|报告|测验|习题|任务|论文|实验|考试|讲座|会议|班会|报名|选题|预习|复习|活动|比赛|培训|体检|缴费|提交/.test(name)) return m;
      return "";
    });
    return s.trim();
  }

  function norm(text) {
    return String(text || "")
      .replace(/[\uff10-\uff19]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 65248); })
      .replace(/[\uff1a]/g, ":")
      .replace(/\u3000/g, " ")
      .replace(/\r\n?/g, "\n");
  }

  var REL_DAY = {};
  REL_DAY["\u4eca\u5929"] = 0; REL_DAY["\u4eca\u65e5"] = 0; REL_DAY["\u4eca\u665a"] = 0;
  REL_DAY["\u4eca\u513f"] = 0; REL_DAY["\u660e\u5929"] = 1; REL_DAY["\u660e\u65e5"] = 1;
  REL_DAY["\u660e\u665a"] = 1; REL_DAY["\u540e\u5929"] = 2; REL_DAY["\u5927\u540e\u5929"] = 3;

  var PERIOD = { "凌晨": "am", "早上": "am", "早晨": "am", "上午": "am", "中午": "noon",
    "下午": "pm", "傍晚": "pm", "晚上": "pm", "夜里": "pm", "晚间": "pm", "晚": "pm", "夜": "pm" };
  var PERIOD_RE = "(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|晚间|晚|夜)?";

  /* 返回 {date, time, hits:[[text]], deadlineHint} */
  function scanTime(str, base) {
    var s = str, date = null, time = "", hits = [];

    var m = s.match(/(\d{4})\s*[-\/.\u5e74]\s*(\d{1,2})\s*[-\/.\u6708]\s*(\d{1,2})\s*[\u65e5\u53f7]?/);
    if (m) { date = m[1] + "-" + pad(+m[2]) + "-" + pad(+m[3]); hits.push(m[0]); }
    if (!date) {
      m = s.match(/(\d{1,2})\s*\u6708\s*(\d{1,2})\s*[\u65e5\u53f7]?/);
      if (m && +m[1] >= 1 && +m[1] <= 12 && +m[2] >= 1 && +m[2] <= 31) {
        date = base.getFullYear() + "-" + pad(+m[1]) + "-" + pad(+m[2]); hits.push(m[0]);
      }
    }
    if (!date) {
      m = s.match(/(?<![\d.])(\d{1,2})\s*[\/\-]\s*(\d{1,2})(?![\d.])(?!\s*[\u8282\u5468\u4e2a\u5929])/);
      if (m && +m[1] >= 1 && +m[1] <= 12 && +m[2] >= 1 && +m[2] <= 31) {
        date = base.getFullYear() + "-" + pad(+m[1]) + "-" + pad(+m[2]); hits.push(m[0]);
      }
    }
    if (!date) {
      var ks = Object.keys(REL_DAY).sort(function (a, b) { return b.length - a.length; });
      for (var i = 0; i < ks.length; i++) {
        if (s.indexOf(ks[i]) >= 0) { date = addDays(ymd(base), REL_DAY[ks[i]]); hits.push(ks[i]); break; }
      }
    }
    if (!date) {
      m = s.match(/\u4e0b(?:\u4e2a)?\u6708\s*(\d{1,2})\s*[\u65e5\u53f7]/);
      if (m) {
        var ny = base.getFullYear(), nm = base.getMonth() + 2;
        if (nm > 12) { nm = 1; ny += 1; }
        date = ny + "-" + pad(nm) + "-" + pad(+m[1]); hits.push(m[0]);
      }
    }
    if (!date) {
      if (/\u6708\u5e95|\u6708\u672b/.test(s)) {
        m = s.match(/(\u4e0b)?(\u672c)?\u6708(\u5e95|\u672b)/);
        var y = base.getFullYear(), mo = base.getMonth() + 1;
        if (m && m[1]) { mo += 1; if (mo > 12) { mo = 1; y += 1; } }
        date = y + "-" + pad(mo) + "-" + pad(lastDayOfMonth(y, mo)); hits.push(m[0]);
      } else if (/\u4e0b\u6708\u521d|\u4e0b\u4e2a\u6708\u521d/.test(s)) {
        var yy = base.getFullYear(), mm2 = base.getMonth() + 2;
        if (mm2 > 12) { mm2 = 1; yy += 1; }
        date = yy + "-" + pad(mm2) + "-01"; hits.push("\u4e0b\u6708\u521d");
      }
    }
    if (!date) {
      m = s.match(/(\u4e0b\u4e0b|\u4e0b|\u672c|\u8fd9|\u4e0a)?\s*(?:\u5468|\u661f\u671f|\u793c\u62dc)\s*([\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929])/);
      if (m) {
        var wd = WEEK.indexOf(m[2] === "\u5929" ? "\u65e5" : m[2]);
        var cur = base.getDay();
        var diff = (wd - cur + 7) % 7;
        if (m[1] === "\u4e0b") diff += 7;
        else if (m[1] === "\u4e0b\u4e0b") diff += 14;
        date = addDays(ymd(base), diff); hits.push(m[0]);
      }
    }

    /* 时刻：允许把“上午/下午/晚上”一起纳入命中，便于从标题里连根拔掉 */
    var t2 = s.match(new RegExp("(?<!\\d)" + PERIOD_RE + "\\s*(\\d{1,2})\\s*[:]\\s*(\\d{2})(?!\\d)"));
    if (t2 && +t2[2] <= 24 && +t2[3] <= 59) {
      var per2 = t2[1] ? PERIOD[t2[1]] : null;
      var raw2 = +t2[2], mm2 = +t2[3];
      var hh = raw2 === 24 ? 0 : raw2;
      if ((per2 === "pm" || per2 === "noon") && hh < 12) hh += 12;
      if (per2 === "am" && hh === 12) hh = 0;
      /* 24:00 与“晚上12点”都表示当天结束，按 23:59 处理，避免落到次日 00:00 */
      if (raw2 === 24 || (per2 === "pm" && raw2 === 12)) { hh = 23; mm2 = 59; }
      time = pad(hh) + ":" + pad(mm2);
      hits.push(t2[0]);
    }
    if (!time) {
      var t3 = s.match(new RegExp(PERIOD_RE + "\\s*(\\d{1,2}|[\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]{1,3})\\s*[\u70b9\u65f6]\\s*(\u534a|\\d{1,2}\\s*\u5206?|[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]{1,2}\\u5206?)?"));
      if (t3) {
        var per = t3[1] ? PERIOD[t3[1]] : null;
        var h = cn2num(t3[2]);
        if (!isNaN(h)) {
          var isEndOfDay = (per === "pm" && h === 12);
          if (per === "pm" && h < 12) h += 12;
          if (per === "noon" && h < 12) h += 12;
          if (per === "am" && h === 12) h = 0;
          var mi = 0;
          if (t3[3]) {
            if (t3[3] === "\u534a") mi = 30;
            else { var q = cn2num(t3[3].replace(/\s*\u5206/g, "")); if (!isNaN(q)) mi = q; }
          }
          if (isEndOfDay) { h = 23; mi = 59; }
          if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) { time = pad(h) + ":" + pad(mi); hits.push(t3[0]); }
        }
      }
    }
    return { date: date, time: time, hits: hits };
  }

  function scanPlace(s) {
    var m;
    m = s.match(/(?:\u5730\u70b9|\u5730\u5740|\u4f1a\u573a)\s*[:\uff1a\u662f\u5728]\s*([^\s,\uff0c\u3002;\uff1b]{2,22})/);
    if (m) return m[1].replace(/[.,\u3002\uff0c]$/, "");
    m = s.match(/(?:\u5728|\u4e8e|\u5230|\u53bb)\s*([A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5\-]{0,18}?(?:A\d{2,4}|[A-Z]\d{3,4}|\d{3,4}\u5ba4|[\u4e00-\u9fa5]{1,4}(?:\u6559\u5ba4|\u4f1a\u8bae\u5ba4|\u5b9e\u9a8c\u5ba4|\u62a5\u544a\u5385|\u697c|\u5ba4|\u9986|\u5385|\u4e2d\u5fc3|\u5e7f\u573a|\u98df\u5802|\u64cd\u573a|\u56fe\u4e66\u9986|\u673a\u623f|\u529e\u516c\u5ba4)))/);
    if (m) {
      var after = s.slice(m.index + m[0].length);
      var ext = after.match(/^([A-Za-z]?\d{2,4})/);
      return ext ? m[1] + ext[1] : m[1];
    }
    m = s.match(/(?:\u5728|\u4e8e)\s*([^\s\u5728\u70b9\u65e5\u53f7\uff0c,\u3002;\uff1b]{2,12}?)(?=\u8fdb\u884c|\u53c2\u52a0|\u5f00\u5c55|\u4e3e\u884c|\u4e3e\u529e|\u4f53\u6d4b|\u4f53\u68c0|\u8bad\u7ec3|\u6bd4\u8d5b|\u6392\u7ec3|\u96c6\u5408|\u4e0a\u8bfe|\u5f00\u4f1a|\u7b7e\u5230|\u8bb2\u5ea7|\u542c|\u4ea4|\u9886|\u53c2\u52a0|\u4e3e\u884c|\u4e3e\u529e|\u62a5\u5230|\u6392\u961f|\u70b9\u540d|\u51fa\u53d1|\u89c1|\u53d6|\u5f00|\u505a)/);
    if (m) return m[1];
    m = s.match(/(\u6559[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\d]{1,2}[A-Za-z]?\d{2,4})/);
    if (m) return m[1];
    m = s.match(/([A-Za-z]?\d{3,4}\s*(?:\u6559\u5ba4|\u4f1a\u8bae\u5ba4|\u5ba4))/);
    if (m) return m[1];
    m = s.match(/(?<![\u4e00-\u9fa5A-Za-z0-9])([A-Z]{1,2}\d{3,4})(?!\d)/);
    if (m) return m[1];
    m = s.match(/(\u817e\u8baf\u4f1a\u8bae|\u9489\u9489|\u96e8\u8bfe\u5802|\u5b66\u4e60\u901a|QQ\u7fa4|\u5fae\u4fe1\u7fa4|\u7ebf\u4e0a|\u76f4\u64ad\u95f4|\u4e91\u6559\u5ba4|\u8d85\u661f|\u4f1a\u8bae\u5ba4)/);
    if (m) return m[1];
    return "";
  }

  var VERBS = ("\u63d0\u4ea4|\u4ea4\u9f50|\u4e0a\u4ea4|\u8865\u4ea4|\u4ea4|\u9886\u53d6|\u9886|\u62a5\u540d|\u7f34\u8d39|\u4ea4\u8d39|\u5f00\u73ed|\u5f00\u4f1a|\u53ec\u5f00|\u4e3e\u884c|\u4e3e\u529e|\u53c2\u52a0|\u51fa\u5e2d|\u7b7e\u5230|\u6253\u5361|\u8003\u8bd5|\u8865\u8003|\u6d4b\u9a8c|\u6d4b\u8bd5|\u7b54\u8fa9|\u5f00\u9898|\u4e2d\u671f\u68c0\u67e5|\u6c47\u62a5|\u8bb2\u5ea7|\u4e0a\u8bfe|\u5b9e\u9a8c|\u5b9e\u8bad|\u5b9e\u4e60|\u4f53\u68c0|\u9762\u8bd5|\u7b14\u8bd5|\u57f9\u8bad|\u6392\u7ec3|\u5f69\u6392|\u62cd\u6444|\u62cd|\u5408\u5f71|\u503c\u65e5|\u503c\u73ed|\u4f8b\u4f1a|\u805a\u9910|\u642c|\u8fd8\u4e66|\u5f52\u8fd8|\u586b\u5199|\u586b\u8868|\u586b|\u5b8c\u6210|\u4fee\u6539|\u68c0\u67e5|\u81ea\u4e60|\u89c2\u770b|\u6536\u770b|\u6536\u542c|\u7533\u8bf7|\u9009\u8bfe|\u9000\u8bfe|\u8c03\u8bfe|\u52a0\u7fa4|\u6253\u5370|\u590d\u5370|\u88c5\u8ba2|\u6392\u7248|\u91c7\u8d2d|\u6253\u626b|\u6e05\u626b|\u6574\u7406|\u5e03\u7f6e|\u56de\u6536|\u53d1\u653e|\u53d1|\u6838\u5bf9|\u786e\u8ba4|\u590d\u6838|\u9001|\u5bc4|\u53d6|\u529e\u7406|\u9884\u7ea6|\u6c47\u6b3e|\u4e0a\u4f20|\u4e0b\u8f7d|\u88c5|\u642d\u5efa|\u8c03\u8bd5|\u6f14\u793a|\u8def\u6f14|\u7b54\u7591|\u4e13\u8bb2|\u7ec4\u4f1a|\u6d3b\u52a8|\u5c55\u89c8|\u6bd4\u8d5b|\u7ade\u8d5b|\u7ade\u9009|\u521d\u8bd5|\u590d\u8bd5|\u62db\u8058|\u5ba3\u8bb2|\u8bfb|\u80cc|\u62c4|\u753b|\u6f14").split("|")
    .sort(function (a, b) { return b.length - a.length; });

  function verbAt(s) {
    var best = -1, len = 0;
    for (var i = 0; i < VERBS.length; i++) {
      var p = s.indexOf(VERBS[i]);
      if (p >= 0 && (best < 0 || p < best)) { best = p; len = VERBS[i].length; }
    }
    return best < 0 ? null : { at: best, len: len };
  }

  var LEAD = /^(?:\u3010[^\u3011]{0,14}\u3011|\u3011|\[[^\]]{0,12}\]|\u901a\u77e5|\u516c\u544a|\u6ce8\u610f|\u63d0\u9192|\u6e29\u99a8\u63d0\u793a|\u91cd\u8981\u901a\u77e5|\u5404\u4f4d\u540c\u5b66|\u5404\u4f4d\u8001\u5e08|\u5404\u4f4d|\u540c\u5b66\u4eec|\u5927\u5bb6\u597d|\u5927\u5bb6|\u8bf7\u5404\u4f4d|\u8bf7\u5927\u5bb6|\u8bf7|\u9ebb\u70e6|\u8bb0\u5f97|\u52a1\u5fc5|\u9700\u8981|\u8fd8\u6709|\u53e6\u5916|\u6b64\u5916|\u540c\u65f6|\u672c\u6b21|\u672c\u5b66\u671f|\u8fd1\u671f|\u5e76|\u53e6|\u90fd|\u5747|\u4e00\u8d77|\u8fd8\u6709\u4e00\u4e2a|\u63d0\u9192\u4e00\u4e0b|\u4e4b\u524d|\u4ee5\u524d|\u524d|\u5728|\u4e8e|\u5230|\u7ed9|\u628a|\u5c06|\u5fc5\u987b|\u9700|\u8981)+/;

  var TAIL = /(?:[\uff0c,\u3002\uff1b;\u3001\s]*(?:\u8c22\u8c22|\u591a\u8c22|\u611f\u8c22|\u6536\u5230\u8bf7\u56de\u590d|\u6536\u5230\u8bf7\u6263\s*1|\u671b\u5468\u77e5|\u8bf7\u77e5\u6089|\u7279\u6b64\u901a\u77e5|\u8bf7\u76f8\u4e92\u8f6c\u544a|\u8f6c\u544a\u4e00\u4e0b|\u8c22\u8c22\u914d\u5408|\u5c3d\u5feb|\u4ee5\u4e0a|\u5982\u6709\u7591\u95ee\u8bf7\u8054\u7cfb\u6211|\u6709\u95ee\u9898\u968f\u65f6\u8054\u7cfb|\u5b8c\u6210\u540e\u56de\u590d|\u56de\u590d\u4e00\u4e0b|\u544a\u77e5\u4e00\u4e0b|\u8d77\u89c1))*[\s\u3002\uff0c,~\uff5e!\uff01?\uff1f]*$/;

  var KEEP_TO = /(?:\u7b7e\u5230|\u6536\u5230|\u8fdf\u5230|\u62a5\u9053|\u62a5\u5230|\u8fbe\u5230|\u5f97\u5230|\u9047\u5230|\u770b\u5230|\u60f3\u5230|\u5b66\u5230|\u505a\u5230)$/;

  function cleanTitle(s) {
    var t = s
      .replace(/[\uff08(][^\uff09)]{0,14}[\uff09)]/g, "")
      .replace(/(?:\u4e0b\u4e0b|\u4e0b|\u672c|\u8fd9|\u4e0a)?(?:\u5468|\u661f\u671f|\u793c\u62dc)[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929]/g, "")
      .replace(/(?:\d{1,2}\u6708)?\d{1,2}[\u65e5\u53f7]/g, "")
      .replace(/\d{1,2}\s*[:\uff1a]\s*\d{2}/g, "")
      .replace(/(?:\u51cc\u6668|\u65e9\u4e0a|\u65e9\u6668|\u4e0a\u5348|\u4e2d\u5348|\u4e0b\u5348|\u508d\u665a|\u665a\u4e0a|\u591c\u91cc|\u665a|\u591c)?\s*\d{1,2}\s*[\u70b9\u65f6]\s*(?:\u534a|\d{1,2}\s*\u5206?)?/g, "")
      .replace(/(?:\u4eca\u5929|\u660e\u5929|\u540e\u5929|\u5927\u540e\u5929|\u4eca\u665a|\u660e\u665a)/g, "");
    t = t.replace(LEAD, "");
    t = t.replace(TAIL, "");
    var hasLatin = /[A-Za-z]/.test(t);
    if (hasLatin) {
      t = t.replace(/[\u3000]+/g, " ").replace(/\s{2,}/g, " ").trim();
    } else {
      t = t.replace(/[\s\u3000]+/g, "");
    }
    t = t.replace(/^[\u7684\u4e86\u554a\u5440\u54e6\u5427\u5462\uff0c,:\uff1a\u3001]+/, "");
    for (var k = 0; k < 3; k++) {
      var before = t;
      t = t.replace(/(?:\u622a\u6b62|\u622a\u81f3|\u4e4b\u524d|\u4ee5\u524d|\u524d\u4e00\u4e0b)+$/, "");
      t = t.replace(/[\u7684\u4e86\u554a\u5440\u54e6\u5427\u5462\u597d\uff0c,:\uff1a\u3001\u4e00\u4e0b]+$/, "");
      if (!KEEP_TO.test(t)) t = t.replace(/[\u5230\u7ed9\u5728\u4e8e]+$/, "");
      if (t === before) break;
    }
    if (t.length > 20) {
      var cut = t.slice(0, 20);
      var p = Math.max(cut.lastIndexOf("\u7684"), cut.lastIndexOf("\u548c"), cut.lastIndexOf("\u4e0e"));
      t = p >= 8 ? cut.slice(0, p) : cut;
    }
    return t;
  }

  /* “把材料交到X” → “交材料” */
  function rewriteBa(s) {
    var m = s.match(/\u628a([^\uff0c,]{1,12}?)(\u63d0\u4ea4|\u4e0a\u4ea4|\u4ea4|\u9001|\u53d1|\u4f20|\u586b|\u4e0a\u4f20)/);
    if (!m) return s;
    return s.slice(0, m.index) + m[2] + m[1];
  }

  /* ---- 事件名词：把“开主题班会”“进行体测”这类动宾短语锚出来 ---- */
  var EV_NOUNS = ("课程设计报告|实习基地|实训基地|预习任务|单元测验|课程论文|读书报告|听课记录|大作业|小组作业|作文|习题|题库|小测|互评|讨论|任务|周报|日志|毕业设计论文|实验报告|考研报名|四六级报名|主题班会|党支部会议|支部会议|课程设计|毕业设计|学术报告|报告会|交流会|座谈会|宣讲会|招聘会|双选会|运动会|志愿活动|志愿服务|中期检查|申请材料|大扫除|主题讲座|学术讲座|年级大会|开题报告|四六级|班委会|表演|论文|作业|实验|实习|实训|答辩|开题|体检|体测|军训|献血|考试|补考|缓考|测验|测试|面试|笔试|培训|排练|彩排|演出|晚会|展览|比赛|竞赛|活动|聚餐|值日|值班|清扫|选课|退课|评教|注册|报名|缴费|交费|领取|签到|参观|班会|组会|例会|会议|党课|团课|讲座|材料")
    .split("|").sort(function (a, b) { return b.length - a.length; });

  var PRE1 = "去开上听办做打讲读背写画买借还交发送填领报选考查复改检收搬洗取付缴赔消参聚召排演跑搜照录打";
  var PRE2 = ["举行", "举办", "开展", "组织", "参加", "进行", "召开", "参与", "准备", "完成", "提交", "上交", "领取", "报名", "负责", "安排", "落实", "核对", "确认", "整理", "统计", "收集", "报考", "考取", "复习", "预习"];
  var ATTR = ["考研", "保研", "考公", "教资", "四六级", "转专业", "辅修", "奖学金", "助学金", "评优", "评奖", "困难", "助学", "入党", "转正", "期末", "期中", "补考", "重修", "国家", "学院", "班级", "团委"];

  function nounAt(s) {
    for (var i = 0; i < EV_NOUNS.length; i++) {
      var p = s.indexOf(EV_NOUNS[i]);
      if (p >= 0) return { at: p, len: EV_NOUNS[i].length };
    }
    return null;
  }

  /* 把分句塑造成“动词+宾语”式的事件名 */
  function shapeTitle(c) {
    var s = (c || "").replace(LEAD, "").replace(TAIL, "");
    s = s.replace(/^(?:准时|按时|尽快|赶紧|一定要|务必|统一|集中|一起|全部|均|都|请|记得|需要|提前)+/, "");
    s = s.replace(/^(?:之前|以前|到|在|于|给|向)+/, "");
    s = s.replace(/^(?:有|是|将|会|要)+/, "");
    s = s.replace(/[：:-]+$/, "");
    s = cleanTitle(s);
    if (!s) return "";

    var n = nounAt(s);
    if (n) {
      var st = n.at, end = n.at + n.len;
      /* 向前：第7章/第3讲/实验/单元 等限定词 */
      var qm = s.slice(0, n.at).match(/(?:第[一二三四五六七八九十\d]{1,3}[章讲次周节课]|阶段|模块|专题)[\s]*$/);
      if (qm) st -= qm[0].length;
      /* 向后：实验报告四、作业2 这类序号 */
      var pm2 = s.slice(end).match(/^[一二三四五六七八九十\d]{1,2}(?![点分秒章节])/);
      if (pm2) end += pm2[0].length;
      var p2 = s.slice(Math.max(0, st - 2), st);
      var p1 = s.slice(Math.max(0, st - 1), st);
      if (PRE2.indexOf(p2) >= 0) st -= 2;
      else if (PRE1.indexOf(p1) >= 0) st -= 1;
      if (st > 0) {
        for (var a = 0; a < ATTR.length; a++) {
          if (s.slice(Math.max(0, st - ATTR[a].length), st) === ATTR[a]) { st -= ATTR[a].length; break; }
        }
      }
      var t2 = s.slice(Math.max(0, st), end);
      if (t2.length >= 2) return t2;
    }

    var v = verbAt(s);
    if (v) {
      var t3 = cleanTitle(s.slice(v.at, v.at + 16));
      if (t3.length >= 2) return t3;
    }
    return s.length > 16 ? s.slice(0, 16) : s;
  }

  /* 在多个分句里挑最像“一件事”的那句 */
  function pickTitle(clauses) {
    var best = null, bestSc = -1e9;
    for (var i = 0; i < clauses.length; i++) {
      var c = clauses[i];
      if (!c || c.length < 2) continue;
      var hasN = !!nounAt(c), hasV = !!verbAt(c);
      if (!hasN && !hasV) continue;
      var sc = -i * 0.8;
      if (hasN) sc += 4;
      if (hasV) sc += 2;
      if (c.length >= 3 && c.length <= 14) sc += 2;
      if (/^(?:请|各位|全体|同学|大家|所有|每个|必须|记得|尽快|务必)/.test(c)) sc -= 4;
      if (/(?:截止|之前|以前)$/.test(c)) sc -= 1.5;
      if (/(?:有兴趣的|符合条件的|如需|如有)/.test(c)) sc -= 4;
      if (sc > bestSc) { bestSc = sc; best = c; }
    }
    return shapeTitle(best || clauses[0] || "");
  }

  /* ---- 在线教学平台：出现在地点里要剔掉，并单独记到备注 ---- */
  var PLATFORMS = ["中国大学MOOC", "学堂在线", "智慧树", "知到", "雨课堂", "课堂派", "学习通", "超星", "批改网",
    "MOOC", "慕课", "U校园", "iSmart", "钉钉", "腾讯课堂", "教务系统", "学在城院", "泛雅", "云班课"];
  function scanPlatform(str) {
    var s = String(str || "");
    for (var i = 0; i < PLATFORMS.length; i++) {
      if (s.indexOf(PLATFORMS[i]) >= 0) return PLATFORMS[i];
    }
    return "";
  }

  var NOTE_HINT = /(?:\u5e26|\u643a\u5e26|\u81ea\u5907|\u51c6\u5907|\u7a7f|\u4f69\u6234|\u6750\u6599|\u8d39\u7528|\u5143|\u6821\u56ed\u5361|\u5b66\u751f\u8bc1|\u8eab\u4efd\u8bc1|\u53e3\u7f69|\u8868\u683c|\u62a5\u544a|\u8bba\u6587|\u53d1\u5230|\u90ae\u7bb1|\u63a5\u9f99|\u5206\u7ec4|\u5206\u5de5|\u4e0d\u5f97|\u7981\u6b62|\u8fdf\u5230|\u8bf7\u5047|\u4e8b\u5047|\u63d0\u524d|\u5ef6\u671f|\u7b2c[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\d]{1,3}\u8282)/;

  function pickNote(clauses, title) {
    for (var i = 0; i < clauses.length; i++) {
      var c = clauses[i].replace(/^[\s\u3002\uff0c,\u5728\u5230\u7ed9]+/, "");
      if (!c || c.length < 2) continue;
      if (title && (title.indexOf(c) >= 0 || c.indexOf(title) >= 0)) continue;
      if (/^(\u4e4b\u524d|\u4ee5\u524d|\u524d|\u5230|\u7ed9|\u4ea4\u5230|\u9001\u5230)/.test(c)) continue;
      if (NOTE_HINT.test(c)) return c.length > 60 ? c.slice(0, 60) : c;
    }
    return "";
  }

  function splitEvents(text) {
    var segs = [];
    var lines = norm(text).split("\n");
    for (var i = 0; i < lines.length; i++) {
      var line = stripSender(lines[i]);
      if (!line || JUNK.test(line)) continue;
      var pieces = line.split(/[\u3002;\uff1b!\uff01?\uff1f]+/);
      for (var k = 0; k < pieces.length; k++) {
        var p = pieces[k].trim();
        if (p.length >= 2) segs.push(p);
      }
    }
    var groups = [], base = new Date();
    for (var a = 0; a < segs.length; a++) {
      var clauses = segs[a].split(/[,\uff0c\u3001]/).map(function (x) { return x.trim(); }).filter(Boolean);
      var cur = [];
      for (var b = 0; b < clauses.length; b++) {
        var cl = clauses[b];
        var tNew = scanTime(cl, base), tAcc = scanTime(cur.join("\uff0c"), base);
        var vAcc = verbAt(cur.join("\uff0c")) !== null, vNew = verbAt(cl) !== null;
        if (cur.length && tAcc.date && (tNew.date || tNew.time) && (vAcc || vNew)) {
          groups.push(cur.join("\uff0c")); cur = [cl];
        } else cur.push(cl);
      }
      if (cur.length) groups.push(cur.join("\uff0c"));
    }
    return groups;
  }

  function parsePlan(text, now) {
    var base = now ? new Date(now) : new Date();
    var src = norm(text);
    var groups = splitEvents(src);

    /* “都在体育馆”这类共用地点的回填 */
    var shared = "";
    var sm = src.match(/(?:\u90fd|\u5747|\u5168\u90e8)\s*[\u5728\u4e8e]\s*([A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5\-]{1,18}?)(?=[\uff0c,\u3002;\uff1b\s]|$)/);
    if (sm) shared = sm[1];

    var out = [], seen = {};
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      var t = scanTime(g, base);
      if (!t.date && !t.time) continue;
      var date = t.date || ymd(base);

      var loc = scanPlace(g) || shared;
      var isDeadline = /(截[止至]|之前|以前|前交|前提交|前发|前完成|前上传|前交齐|报名截止|截止时间|deadline|ddl|最晚|不得晚于|(?:(?:周|星期|礼拜)[一二三四五六日天]|\d{1,2}\s*[点日号时]|\d{1,2}\s*月\s*\d{1,2}\s*[日号])\s*(?:之)?前)/i.test(g);

      /* 去掉时间与地点文字 */
      var rest = g;
      for (var h = 0; h < t.hits.length; h++) rest = rest.split(t.hits[h]).join(" ");
      if (loc) rest = rest.split(loc).join(" ");
      rest = rest.replace(/(?:\u5730\u70b9|\u5730\u5740|\u4f1a\u573a)\s*[:\uff1a]\s*/g, " ").replace(/(?:\u5728|\u4e8e)\s*$/g, " ");
      rest = rewriteBa(rest);
      var week = rest.match(/(?:\u7b2c)?[\d\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]{1,2}\s*[-~\u81f3\u5230]?\s*[\d\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]{0,2}\s*\u8282/);
      var periodNote = week ? week[0] : "";
      if (week) rest = rest.replace(week[0], " ");
      var clauses = rest.split(/[\uff0c,]+/).map(function (x) { return x.trim(); }).filter(Boolean);

      var title = pickTitle(clauses);
      if (!title) title = cleanTitle(clauses[0] || g.replace(/[\d:\-\/\u6708\u65e5\u53f7]/g, ""));
      title = title.replace(/^(?:\u5728|\u4e8e|\u5230|\u7ed9|\u628a|\u5c06|\u548c|\u4e0e|\u53ca|\u5411)+/, "");
      if (!title) title = "\u672a\u547d\u540d\u4e8b\u9879";

      /* 平台名既不能当地点，也不能塞进标题，单独记到备注 */
      var plat = scanPlatform(g) || scanPlatform(loc);
      if (loc && scanPlatform(loc)) loc = "";

      /* 课程名《机器人学》放到标题前，便于一眼看清是哪门课 */
      var courseM = g.match(/《([^》]{1,18})》/);
      var course = courseM ? courseM[1].trim() : "";
      if (course && title.indexOf(course) < 0 && (course.length + title.length) <= 16) {
        title = "《" + course + "》" + title;
      }

      var note = pickNote(clauses, title) || periodNote;
      var extra = [];
      if (course && title.indexOf("《" + course + "》") < 0) extra.push("课程：" + course);
      if (plat) extra.push("平台：" + plat);
      if (extra.length) note = (note ? note + "；" : "") + extra.join("；");

      var key = title + "|" + date + "|" + t.time;
      if (seen[key]) continue;
      seen[key] = 1;
      out.push({ title: title, date: date, time: t.time, location: loc, note: note, isDeadline: isDeadline });
    }
    out.sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
    return out;
  }

  root.parsePlan = parsePlan;
  if (typeof module !== "undefined" && module.exports) module.exports = { parsePlan: parsePlan, scanTime: scanTime, scanPlace: scanPlace };
})(typeof window !== "undefined" ? window : globalThis);
