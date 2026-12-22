/*! monitor.js — 前端错误上报与关键动作面包屑（无依赖 · ES5 · 永不抛错）
 * 【169】采纳外部优化包中设计克制的 monitor.js，并真正接入 index/susu/draw 三页
 *        （对方版本三页出现 0 次调用，属空转；这里补真实接入 + 懒启动 + 精确出队）。
 *
 * 解决的问题：异常只累计在内存计数，刷新即失，线上无法回答
 *   「哪条链路在坏、影响多少设备、哪个版本开始坏」。
 *
 * 设计约束（全部保留对方原设计）：
 *   · 永不抛错、不阻塞业务：所有入口 try/catch，自身异常全部吞掉
 *   · 60 秒同指纹去重聚合，只累加 count，不刷爆队列与免费额度
 *   · 离线队列：localStorage 环形队列（80 条），失败留队，联网/回前台自动补传
 *   · 默认零外发：未配置上报地址时只在本地留痕（MM_Monitor.dump() 可查），
 *     不发任何网络请求；启用需管理员在「🩺 系统健康」显式点一次
 *   · 不带隐私：不采集输入内容、不采集完整 URL 查询串；设备标识用会话级随机串
 *   · 表名/URL 白名单校验，字段长度上限与 002 SQL 的 RLS check 对齐
 *
 * 【169】相对对方版的三处修正：
 *   ① 懒启动：未配置时完全不装 15 秒定时器，避免每 15 秒空读 localStorage（流畅度）
 *   ② 精确出队：按 fp+ts 移除已发批次，不再用 slice(batch.length) 错位丢并发新入队行
 *   ③ 自动面包屑：旁路 click 委托只记按钮文本/id（截断），不改任何业务函数体
 *
 * 对外 API：MM_Monitor.track(action,data) / .flush() / .dump() / .stats() /
 *          .config(cfg) / .start() / .stop()
 */
(function (global) {
  'use strict';
  if (global.MM_Monitor) { return; }

  var CFG_KEY = 'mm_monitor_cfg_v1';
  var Q_KEY = 'mm_monitor_q_v1';
  var SID_KEY = 'mm_monitor_sid_v1';
  var MAX_QUEUE = 80;
  var BATCH = 20;
  var DEDUP_MS = 60000;
  var MAX_STACK = 1200;
  var MAX_MSG = 300;
  var FLUSH_EVERY_MS = 15000;

  var memQueue = [];
  var dedup = {};
  var breadcrumbs = [];
  var stats = { errors: 0, rejections: 0, sent: 0, failed: 0, dropped: 0 };
  var lastFlushAt = 0;
  var flushing = false;
  var installed = false;
  var timer = 0;

  function safe(fn, arg) { try { return fn(arg); } catch (e) { return undefined; } }
  function now() { return Date.now ? Date.now() : new Date().getTime(); }
  function cut(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; }

  function getCfg() {
    var c = null;
    safe(function () { if (global.__MM_MONITOR_CFG__) c = global.__MM_MONITOR_CFG__; });
    if (!c) safe(function () {
      var raw = global.localStorage.getItem(CFG_KEY);
      if (raw) c = JSON.parse(raw);
    });
    if (!c || typeof c !== 'object') return null;
    var url = String(c.url || '').replace(/\/+$/, '');
    var key = String(c.key || '');
    var table = String(c.table || 'error_logs');
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(url)) return null;
    if (!key || !/^[a-z0-9_]+$/i.test(table)) return null;
    return { url: url, key: key, table: table, trackActions: !!c.trackActions };
  }

  function sessionId() {
    return safe(function () {
      var v = global.sessionStorage.getItem(SID_KEY);
      if (!v) {
        v = 's' + now().toString(36) + Math.random().toString(36).slice(2, 8);
        global.sessionStorage.setItem(SID_KEY, v);
      }
      return v;
    }) || 's0';
  }

  function appTag() {
    return safe(function () {
      var p = String(global.location && global.location.pathname || '');
      if (/draw\.html?$/i.test(p)) return 'draw';
      if (/susu\.html?$/i.test(p)) return 'susu';
      return 'index';
    }) || 'index';
  }

  function readQueue() {
    var q = safe(function () {
      var raw = global.localStorage.getItem(Q_KEY);
      var arr = raw ? JSON.parse(raw) : null;
      return Array.isArray(arr) ? arr : null;
    });
    if (!q) return memQueue.slice();
    return q;
  }

  function writeQueue(q) {
    memQueue = q;
    safe(function () { global.localStorage.setItem(Q_KEY, JSON.stringify(q)); });
  }

  function fingerprint(row) {
    var s = [row.kind, row.msg, row.src, row.line, row.col, row.app].join('|');
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return ('00000000' + h.toString(16)).slice(-8);
  }

  function enqueue(row) {
    safe(function () {
      var t = now();
      var fp = fingerprint(row);
      var d = dedup[fp];
      if (d && t - d.t < DEDUP_MS) {
        d.n++;
        d.row.count = d.n;
        d.t = t;
        var q0 = readQueue();
        for (var i = q0.length - 1; i >= 0; i--) {
          if (q0[i].fp === fp) { q0[i].count = d.n; writeQueue(q0); return; }
        }
        if (d.sent) { d.row.count = d.n; return; }
        d.row.ts = t;
        row = d.row;
      } else {
        d = dedup[fp] = { n: row.count || 1, t: t, row: row, sent: false };
      }
      row.fp = fp;
      var q = readQueue();
      if (q.length >= MAX_QUEUE) { q.shift(); stats.dropped++; }
      q.push(row);
      writeQueue(q);
    });
  }

  function crumbs() { return breadcrumbs.slice(); }

  function baseRow(kind) {
    var info = safe(function () {
      return {
        ver: global.APP_VERSION || '',
        build: global.APP_BUILD || '',
        role: safe(function () { return global.localStorage.getItem('mm_login_type_v1') || ''; }) || ''
      };
    }) || {};
    return {
      ts: new Date(now()).toISOString ? new Date(now()).toISOString() : String(now()),
      kind: kind, app: appTag(), ver: info.ver || '', build: info.build || '',
      role: info.role || '', sid: sessionId(), count: 1,
      ua: cut(safe(function () { return global.navigator.userAgent; }), 160)
    };
  }

  function capture(kind, msg, src, line, col, stack, ctx) {
    safe(function () {
      if (kind === 'error') stats.errors++; else if (kind === 'rejection') stats.rejections++;
      var row = baseRow(kind);
      row.msg = cut(msg, MAX_MSG);
      row.src = cut(src || '', 200);
      row.line = line || 0;
      row.col = col || 0;
      row.stack = cut(stack || '', MAX_STACK);
      row.ctx = cut(ctx ? (typeof ctx === 'string' ? ctx : safe(function () { return JSON.stringify(ctx); })) : '', 300);
      row.crumbs = cut(safe(function () { return JSON.stringify(crumbs()); }), 400);
      enqueue(row);
    });
  }

  function onError(ev) {
    safe(function () {
      var err = ev && ev.error;
      capture('error', ev && ev.message || 'script error', ev && ev.filename,
        ev && ev.lineno, ev && ev.colno, err && (err.stack || String(err)), null);
    });
    return false;   // 不吞浏览器默认控制台报错
  }
  function onRejection(ev) {
    safe(function () {
      var r = ev && ev.reason;
      capture('rejection', r && (r.message || r) || 'unhandledrejection', '', 0, 0,
        r && r.stack || '', null);
    });
    return false;
  }

  function flush() {
    if (flushing) return false;
    var cfg = getCfg();
    if (!cfg) return false;               // 默认零外发
    var q = readQueue();
    if (!q.length) return false;
    var t = now();
    if (t - lastFlushAt < 3000) return false;
    lastFlushAt = t;
    flushing = true;
    var batch = q.slice(0, BATCH);
    var sentRows = batch.map(function (r) {
      return { ts: r.ts, kind: r.kind, app: r.app, ver: r.ver, build: r.build, role: r.role,
        msg: r.msg, src: r.src, line: r.line, col: r.col, stack: r.stack, ctx: r.ctx,
        fp: r.fp, count: r.count, sid: r.sid, ua: r.ua, crumbs: r.crumbs };
    });
    var url = cfg.url + '/rest/v1/' + cfg.table;
    var done = function (ok) {
      flushing = false;
      if (ok) {
        stats.sent += batch.length;
        /* 【169】精确出队：只移除本批 fp+ts 命中的行，期间新入队的行一行不丢 */
        var sent = {};
        batch.forEach(function (r) { sent[r.fp + '|' + r.ts] = 1; });
        var q2 = readQueue().filter(function (r) { return !sent[r.fp + '|' + r.ts]; });
        writeQueue(q2);
        batch.forEach(function (r) { if (dedup[r.fp]) dedup[r.fp].sent = true; });
      } else { stats.failed++; }
    };
    try {
      if (global.fetch) {
        global.fetch(url, {
          method: 'POST',
          headers: { 'apikey': cfg.key, 'Authorization': 'Bearer ' + cfg.key,
            'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
          body: JSON.stringify(sentRows), keepalive: true
        }).then(function (r) { done(!!r && r.ok); }, function () { done(false); });
      } else if (global.XMLHttpRequest) {
        var x = new global.XMLHttpRequest();
        x.open('POST', url, true);
        x.setRequestHeader('apikey', cfg.key);
        x.setRequestHeader('Authorization', 'Bearer ' + cfg.key);
        x.setRequestHeader('Content-Type', 'application/json');
        x.onreadystatechange = function () { if (x.readyState === 4) done(x.status >= 200 && x.status < 300); };
        x.send(JSON.stringify(sentRows));
      } else { done(false); }
    } catch (e) { done(false); }
    return true;
  }

  function track(action, data) {
    safe(function () {
      var item = { t: now() % 100000000, a: cut(action, 60),
        d: cut(data ? (typeof data === 'string' ? data : safe(function () { return JSON.stringify(data); })) : '', 120) };
      breadcrumbs.push(item);
      if (breadcrumbs.length > 12) breadcrumbs.shift();
      var cfg = getCfg();
      if (cfg && cfg.trackActions) {
        var row = baseRow('action');
        row.msg = item.a; row.ctx = item.d;
        enqueue(row);
      }
    });
  }

  /* 【169】自动面包屑：旁路 click 委托，只记按钮/链接的 id 或截断文本，
     不改任何业务函数体、不读输入框内容、不记 URL 查询串。 */
  function onClick(ev) {
    safe(function () {
      var t = ev && ev.target;
      if (!t) return;
      var el = t;
      for (var i = 0; i < 3 && el; i++) {
        if (el.tagName === 'BUTTON' || el.tagName === 'A' || el.className === 'tab-btn') break;
        el = el.parentElement;
      }
      if (!el || !(el.tagName === 'BUTTON' || el.tagName === 'A' || el.className === 'tab-btn')) return;
      var name = cut(String(el.id || el.textContent || '').replace(/\s+/g, ' ').trim(), 60);
      if (name) track('click:' + name);
    });
  }

  function start() {
    if (timer || !getCfg()) return false;   /* 【169】懒启动：未配置不装定时器 */
    timer = global.setInterval(function () {
      try { flush(); } catch (e) {}
    }, FLUSH_EVERY_MS);
    try { flush(); } catch (e) {}
    return true;
  }
  function stop() {
    if (timer) { try { global.clearInterval(timer); } catch (e) {} timer = 0; }
  }

  function install() {
    if (installed) return;
    installed = true;
    safe(function () { global.addEventListener('error', onError, true); });
    safe(function () { global.addEventListener('unhandledrejection', onRejection, true); });
    if (!global.addEventListener) {
      var prev = global.onerror;
      global.onerror = function (m, s, l, c, e) {
        onError({ message: m, filename: s, lineno: l, colno: c, error: e });
        if (typeof prev === 'function') { try { return prev.apply(this, arguments); } catch (x) {} }
      };
    }
    safe(function () { global.addEventListener('click', onClick, true); });
    safe(function () { global.addEventListener('online', function () { flush(); }); });
    safe(function () { global.addEventListener('visibilitychange', function () {
      if (global.document.visibilityState === 'hidden') flush();
      else if (global.document.visibilityState === 'visible') flush();
    }); });
    start();
  }

  global.MM_Monitor = {
    version: '1.1.0', track: track, flush: flush, start: start, stop: stop,
    dump: function () { return readQueue(); },
    stats: function () { return { errors: stats.errors, rejections: stats.rejections,
      sent: stats.sent, failed: stats.failed, dropped: stats.dropped, queued: readQueue().length }; },
    config: function (cfg) {
      return safe(function () {
        if (cfg === undefined) return getCfg();
        if (cfg === null) { global.localStorage.removeItem(CFG_KEY); stop(); return null; }
        global.localStorage.setItem(CFG_KEY, JSON.stringify({ url: cfg.url, key: cfg.key,
          table: cfg.table || 'error_logs', trackActions: !!cfg.trackActions }));
        start();
        return getCfg();
      });
    },
    _capture: capture,
    _reset: function () { writeQueue([]); dedup = {}; breadcrumbs = [];
      stats = { errors: 0, rejections: 0, sent: 0, failed: 0, dropped: 0 }; }
  };
  install();
})(typeof window !== 'undefined' ? window : this);
