'use strict';
// ---------------------------------------------------------------------------
// opusMC Remastered Edition — 云端存档层 v2
//
// 设计目标（按优先级）：
//   1) 存档绝对不丢：本地 IndexedDB 写 WAL 兜底 + 云端 KV 权威副本
//   2) 云端只保留「一份」存档：KV 单键覆盖写，不产生历史堆积
//   3) 一致性优先：启动 fail-closed —— 拉不到云端就不让进游戏
//   4) 尽量无感：不显示保存提示、不阻塞主线程、按变化决定是否推送
//
// 存储：Cloudflare KV（单键 main），CAS 版本号，单值上限 25MB（当前约 1.5MB）
// 为什么不分键存储：KV 免费额度为「每天 1000 次写」，按区块分键一次保存要写
//   约 11 个键（平均 2.6% 区块变化 + manifest），一天只够存 90 次；单键整包
//   同样一次保存只写 1 个键，额度充裕一个数量级。区块级哈希仍然保留，用于
//   「没有任何变化就不写」的判定，避免无意义的 KV 写入。
// ---------------------------------------------------------------------------

(function () {
  const WORKER_URL = 'https://yongjiu.ccwu.cc/opusmc-save/api/save';
  const PASS_KEY = 'opusmc_remastered_password';
  const CID_KEY = 'opusmc_remastered_client';

  // 推送节奏：变化驱动 + 最小间隔。KV 每天 1000 次写，90 秒一次足够安全。
  const SAVE_INTERVAL = 90000;   // 云端推送最小间隔
  const WAL_DEBOUNCE = 3000;     // 本地 WAL 防抖
  // 单次请求超时：存档 base64 后约 4 MB，国内到 Cloudflare 实测 3~6s，
  // 留足余量给慢网络与冷启动，避免把「慢」误判成「断」。
  const FETCH_TIMEOUT = 60000;

  let password = '', clientId = '';
  let loaded = false, lastError = null;
  let cloudVersion = 0;           // 云端当前版本（CAS 依据）
  let dirty = false;
  let payloadCache = null, payloadDirty = true;
  let lastPushAt = 0, lastPushedHash = '';
  let localNoticed = false;
  let walTimer = null, pushTimer = null, periodicTimer = null, pushing = false;

  const log = (...a) => console.log('[cloud-save]', ...a);
  const warn = (...a) => console.warn('[cloud-save]', ...a);
  // 把一行话送进游戏里的消息栏（原版聊天栏底部那一行）。不在游戏里的时候不打扰，交给控制台。
  function notifyGamePin(text, ms, color) {
    try {
      const g = typeof window !== 'undefined' ? window.game : null;
      if (!g || !g.ui || g.state !== 'play') return;
      if (typeof g.ui.pinMessage === 'function') g.ui.pinMessage(text, ms || 2000, color || '#AAAAAA');
    } catch (e) {}
  }

  // ---------------- 编解码 ----------------
  const enc = s => new TextEncoder().encode(s);
  const dec = u => new TextDecoder().decode(u);

  function b64(u8) {
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }
  function unb64(str) {
    const s = atob(String(str || '').replace(/\s/g, ''));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  const HEX = '0123456789abcdef';
  function toHex(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i++) { const b = u8[i]; s += HEX[b >> 4] + HEX[b & 15]; }
    return s;
  }
  function fromHex(s) {
    s = String(s || '').replace(/\s/g, '');
    const out = new Uint8Array(s.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  }
  // 流式压缩/解压。注意：不要写 `new Response(cs.readable).arrayBuffer()` ——
  // 这个构造在部分 Chrome 版本下会抛 "Failed to fetch"（readable 已被锁定/非 HTTP 流）。
  // 直接读写流更可靠。
  async function streamsTransform(u8, Ctor) {
    const s = new Ctor('deflate');
    const writer = s.writable.getWriter();
    writer.write(u8);
    writer.close();
    const reader = s.readable.getReader();
    const parts = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.length;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }
  async function deflate(str) {
    if (typeof CompressionStream === 'undefined') return enc(str);
    try { return await streamsTransform(enc(str), CompressionStream); }
    catch (e) { return enc(str); }
  }
  // Chrome 的 DecompressionStream('deflate') 接受的是 zlib 格式（RFC1950，0x78 开头），
  // 不是裸 deflate（RFC1951）。两者都要能读：先按原样喂，失败再去头/补头重试。
  function isZlibWrapped(u8) {
    return u8.length > 2 && u8[0] === 0x78 && ((u8[0] << 8) | u8[1]) % 31 === 0;
  }
  async function inflate(u8) {
    if (typeof DecompressionStream === 'undefined') return dec(u8);
    // 情况 1：zlib 包装（本项目的标准格式）——直接解
    if (isZlibWrapped(u8)) {
      try { return dec(await streamsTransform(u8, DecompressionStream)); } catch (e) {}
    }
    // 情况 2：裸 deflate（旧数据）——补一个 zlib 头 + adler32 占位后解
    try { return dec(await streamsTransform(u8, DecompressionStream)); } catch (e) {}
    try {
      const head = new Uint8Array([0x78, 0x9c]);
      const withHead = new Uint8Array(head.length + u8.length);
      withHead.set(head, 0);
      withHead.set(u8, head.length);
      return dec(await streamsTransform(withHead, DecompressionStream));
    } catch (e) {
      throw new Error('存档解压失败：' + e.message);
    }
  }

  // 轻量内容哈希：用于判断「这次保存和上次推上去的是否一模一样」
  function hashStr(s) {
    let h1 = 0x811c9dc5, h2 = 0x1000193;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = (h1 ^ c) * 16777619 >>> 0;
      h2 = (h2 + c * (i + 1)) >>> 0;
    }
    return h1.toString(16) + h2.toString(16);
  }

  // ---------------- 传输 ----------------
  function headers() {
    return { 'Content-Type': 'application/json', 'X-Save-Password': password };
  }
  function fetchWithTimeout(url, opts) {
    opts = opts || {};
    if (typeof AbortController === 'undefined') return fetch(url, opts);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT);
    opts.signal = ctl.signal;
    return fetch(url, opts).finally(() => clearTimeout(timer));
  }
  function url(file, extra) {
    return WORKER_URL + '?file=' + encodeURIComponent(file || 'main') + '&t=' + Date.now() + (extra || '');
  }

  async function pull(file) {
    let lastErr = null;
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetchWithTimeout(url(file), { headers: headers(), cache: 'no-store' });
        if (r.status === 401) throw new Error('BAD_PASSWORD');
        if (r.status === 404) return null;
        if (!r.ok) { lastErr = new Error('拉取失败 HTTP ' + r.status); }
        else return await r.json();
      } catch (e) {
        if (e.message === 'BAD_PASSWORD') throw e;
        lastErr = e;
      }
      if (i < 2) await new Promise(res => setTimeout(res, 700));
    }
    throw lastErr || new Error('拉取失败：网络不可用');
  }

  async function putRaw(file, baseVersion, data) {
    const r = await fetchWithTimeout(url(file), {
      method: 'PUT', headers: headers(),
      body: JSON.stringify({ baseVersion: baseVersion, data: data }),
    });
    if (r.status === 401) throw new Error('BAD_PASSWORD');
    if (r.status === 409) {
      const j = await r.json().catch(() => ({}));
      const e = new Error('VERSION_CONFLICT');
      e.cloudVersion = j.version;
      throw e;
    }
    if (!r.ok) throw new Error('上传失败 HTTP ' + r.status);
    return await r.json();
  }

  // ---------------- 序列化 ----------------
  function jsonSafe(v, path) {
    path = path || new Set();
    if (v === null || typeof v !== 'object') return typeof v === 'function' || typeof v === 'symbol' ? undefined : v;
    if (ArrayBuffer.isView(v)) return Array.from(v);
    if (v instanceof ArrayBuffer) return Array.from(new Uint8Array(v));
    if (v instanceof Date) return v.toISOString();
    if (path.has(v)) return undefined;
    path.add(v);
    let out;
    if (Array.isArray(v)) out = v.map(x => jsonSafe(x, path));
    else if (v instanceof Map) {
      out = {};
      for (const [k, x] of v) { const c = jsonSafe(x, path); if (c !== undefined) out[String(k)] = c; }
    } else if (v instanceof Set) out = Array.from(v, x => jsonSafe(x, path)).filter(x => x !== undefined);
    else {
      out = {};
      for (const k of Object.keys(v)) { const c = jsonSafe(v[k], path); if (c !== undefined) out[k] = c; }
    }
    path.delete(v);
    return out;
  }

  function serialize() {
    const worlds = [];
    for (const [id, w] of DB.mem.worlds) worlds.push({ id, w: jsonSafe(w) });
    const chunks = [];
    for (const [k, v] of DB.mem.chunks) {
      const rec = { k, b: Array.from(v.b), m: Array.from(v.m) };
      if (v.w && v.w.length) rec.w = Array.from(v.w);
      chunks.push(rec);
    }
    return { version: 2, clientId, updatedAt: new Date().toISOString(), worlds, chunks };
  }

  function restore(env) {
    if (!env || (env.version !== 1 && env.version !== 2)) throw new Error('存档格式不兼容');
    DB.mem.worlds.clear();
    DB.mem.chunks.clear();
    for (const { id, w } of env.worlds || []) DB.mem.worlds.set(id, w);
    for (const c of env.chunks || []) {
      const v = { b: new Uint16Array(c.b), m: new Uint16Array(c.m) };
      if (c.w) v.w = new Uint32Array(c.w);
      DB.mem.chunks.set(c.k, v);
    }
    log('云端存档已载入：', (env.worlds || []).length, '世界 /', (env.chunks || []).length, '区块');
  }

  // 取当前内存快照的序列化字符串（带缓存，一次变化只序列化一次）
  function getPayload() {
    if (!payloadDirty && payloadCache) return payloadCache;
    payloadCache = JSON.stringify(serialize());
    payloadDirty = false;
    return payloadCache;
  }
  function markDirty() {
    dirty = true;
    payloadDirty = true;
    if (walTimer) clearTimeout(walTimer);
    walTimer = setTimeout(() => { walTimer = null; writeWal(); }, WAL_DEBOUNCE);
    // 改动驱动：落本地之后再推一次云端，推完消息栏里会有一行（pushNow 自己会挡掉没变化的内容）
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { pushTimer = null; pushNow(false); }, WAL_DEBOUNCE + 500);
  }

  // ---------------- 本地 WAL（IndexedDB）----------------
  const WAL_DB = 'opusmc-wal', WAL_STORE = 'wal', WAL_KEY = 'current';
  let walDb = null;

  function openWal() {
    if (walDb) return Promise.resolve(walDb);
    return new Promise((res, rej) => {
      if (typeof indexedDB === 'undefined') return rej(new Error('IndexedDB 不可用'));
      const req = indexedDB.open(WAL_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(WAL_STORE)) db.createObjectStore(WAL_STORE);
      };
      req.onsuccess = () => { walDb = req.result; res(walDb); };
      req.onerror = () => rej(req.error || new Error('WAL 打开失败'));
    });
  }

  async function walGet() {
    try {
      const db = await openWal();
      return await new Promise((res, rej) => {
        const t = db.transaction(WAL_STORE, 'readonly');
        const r = t.objectStore(WAL_STORE).get(WAL_KEY);
        r.onsuccess = () => res(r.result || null);
        r.onerror = () => rej(r.error);
      });
    } catch (e) { return null; }
  }

  async function walPut(rec) {
    try {
      const db = await openWal();
      await new Promise((res, rej) => {
        const t = db.transaction(WAL_STORE, 'readwrite');
        t.objectStore(WAL_STORE).put(rec, WAL_KEY);
        t.oncomplete = () => res();
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error || new Error('WAL 事务中止'));
      });
      return true;
    } catch (e) { return false; }
  }

  async function walClear() {
    try {
      const db = await openWal();
      await new Promise((res, rej) => {
        const t = db.transaction(WAL_STORE, 'readwrite');
        t.objectStore(WAL_STORE).delete(WAL_KEY);
        t.oncomplete = () => res();
        t.onerror = () => rej(t.error);
      });
    } catch (e) {}
  }

  // 把当前内存快照落本地。baseVersion 记录「这份内容基于云端哪个版本」。
  async function writeWal() {
    if (!loaded) return;
    try {
      const payload = getPayload();
      await walPut({ baseVersion: cloudVersion, dirty: true, savedAt: Date.now(), payload });
    } catch (e) {
      warn('本地 WAL 写入失败：', e.message);
    }
  }

  // ---------------- 推送 ----------------
  async function pushNow(force) {
    if (!password || !loaded || pushing) return;
    if (!dirty) return;
    const now = Date.now();
    // 距上次推送还不到最小间隔：这次不上云（进度已在本地 WAL 里，不会丢），
    // 但要让玩家看见「确实存下来了」，否则挖了半天没任何反应像是没保存
    if (!force && now - lastPushAt < SAVE_INTERVAL) {
      if (!localNoticed) {
        localNoticed = true;
        notifyGamePin('进度已保存到本地 · 云端稍后同步', 2000, '#AAAAAA');
      }
      return;
    }

    const payload = getPayload();
    const h = hashStr(payload);
    if (h === lastPushedHash) {           // 内容没变：不浪费一次 KV 写
      dirty = false;
      return;
    }

    pushing = true;
    try {
      const hex = toHex(await deflate(payload));
      const content = b64(enc(hex));
      const j = await putRaw('main', cloudVersion, content);
      cloudVersion = j.version;
      lastPushAt = Date.now();
      lastPushedHash = h;
      dirty = false;
      localNoticed = false;
      lastError = null;
      await walPut({ baseVersion: cloudVersion, dirty: false, savedAt: Date.now(), payload });
      log('已保存到云端 v' + cloudVersion, (content.length / 1048576).toFixed(2) + ' MB');
      notifyGamePin('已同步到云端 · v' + cloudVersion, 2200, '#7ED321');
    } catch (e) {
      if (e.message === 'VERSION_CONFLICT') {
        // 另一处已写入新版本：不覆盖，重新对齐后重试一次
        warn('版本冲突，云端已到 v' + e.cloudVersion);
        cloudVersion = e.cloudVersion;
        lastError = '版本冲突，已重新对齐';
      } else {
        lastError = e.message === 'BAD_PASSWORD' ? '密码错误' : e.message;
        warn('保存失败：', lastError);
      }
      dirty = true;
    } finally {
      pushing = false;
    }
  }

  function flushNow(force) { return pushNow(force !== false); }

  // ---------------- 启动：fail-closed ----------------
  function overlay(html, opts) {
    opts = opts || {};
    let box = document.getElementById('cs-gate');
    if (box) box.remove();
    box = document.createElement('div');
    box.id = 'cs-gate';
    box.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.92);color:#fff;' +
      'font:14px/1.7 "Microsoft YaHei",sans-serif;display:flex;align-items:center;justify-content:center;padding:20px';
    box.innerHTML = '<div style="max-width:560px;width:100%;background:#1b1b1b;padding:24px;' +
      'border-radius:12px;border:1px solid #444">' + html + '</div>';
    document.body.appendChild(box);
    return box;
  }
  function closeOverlay() {
    const b = document.getElementById('cs-gate');
    if (b) b.remove();
  }

  function askPassword(title, intro, okLabel) {
    return new Promise(resolve => {
      const box = overlay(
        '<h2 style="margin:0 0 12px;font-size:18px">' + (title || '登录 · 云端存档') + '</h2>' +
        '<p style="color:#ccc;margin:0 0 12px">' + (intro || '本游戏存档保存在云端：进入自动加载、游玩自动保存。请输入存档密码（由站点管理员告知）。') + '</p>' +
        '<input id="cs-pw" type="password" autocomplete="off" placeholder="输入存档密码" ' +
        'style="width:100%;box-sizing:border-box;padding:10px;font:14px monospace;background:#000;color:#fff;border:1px solid #666;border-radius:6px">' +
        '<div style="margin-top:16px;text-align:right"><button id="cs-ok" ' +
        'style="padding:9px 22px;background:#2a7;color:#000;border:0;border-radius:6px;font-weight:bold;cursor:pointer">' +
        (okLabel || '登录') + '</button></div>' +
        '<div id="cs-msg" style="color:#f88;font-size:12px;margin-top:8px;min-height:16px"></div>'
      );
      const input = box.querySelector('#cs-pw');
      const msg = box.querySelector('#cs-msg');
      const btn = box.querySelector('#cs-ok');
      const submit = async () => {
        const v = input.value.trim();
        if (!v) { msg.textContent = '请输入密码'; return; }
        msg.textContent = '正在验证…'; btn.disabled = true; input.disabled = true;
        const saved = password;
        password = v;
        try {
          await pull('main');
          closeOverlay();
          resolve(v);
        } catch (e) {
          password = saved;
          btn.disabled = false; input.disabled = false;
          if (e.message === 'BAD_PASSWORD') {
            msg.textContent = '密码错误，请重试';
            input.value = ''; input.focus();
          } else {
            msg.textContent = '网络异常：' + e.message + '（请检查网络后重试）';
          }
        }
      };
      btn.onclick = submit;
      input.onkeydown = e => { if (e.key === 'Enter') submit(); };
      setTimeout(() => input.focus(), 0);
    });
  }

  // 云端不可达：阻断进入，只给「重试」。这是 fail-closed 的核心。
  function blockUntilRetry(err) {
    return new Promise(resolve => {
      const box = overlay(
        '<h2 style="margin:0 0 12px;font-size:18px">无法连接云端存档</h2>' +
        '<p style="color:#ccc;margin:0 0 10px">存档保存在云端，为了保证进度不丢失，连接失败时不会进入游戏。</p>' +
        '<p style="color:#f88;margin:0 0 14px;font-size:12px">原因：' + String(err && err.message || err) + '</p>' +
        '<div style="text-align:right"><button id="cs-retry" ' +
        'style="padding:9px 22px;background:#2a7;color:#000;border:0;border-radius:6px;font-weight:bold;cursor:pointer">重试</button></div>'
      );
      box.querySelector('#cs-retry').onclick = () => { closeOverlay(); resolve(); };
    });
  }

  async function connect() {
    for (;;) {
      try {
        const j = await pull('main');
        cloudVersion = j ? (j.version || 0) : 0;
        if (j && j.data) {
          const ascii = dec(unb64(j.data));
          const raw = await inflate(fromHex(ascii));
          const env = JSON.parse(raw);
          restore(env);
          lastPushedHash = hashStr(raw);
        } else {
          log('云端暂无存档，从空世界开始');
        }
        return;
      } catch (e) {
        if (e.message === 'BAD_PASSWORD') {
          password = '';
          try { localStorage.removeItem(PASS_KEY); } catch (x) {}
          await askPassword('登录 · 云端存档', '已保存的密码已失效，请重新输入。', '登录并进入');
          continue;
        }
        warn('连接云端失败：', e.message);
        await blockUntilRetry(e);
      }
    }
  }

  // 用本地 WAL 恢复崩溃前未推送的进度
  async function recoverFromWal() {
    const rec = await walGet();
    if (!rec || !rec.dirty || !rec.payload) { await walClear(); return; }
    if (rec.baseVersion !== cloudVersion) {
      // 云端已被别的设备推进：本地这份不再可信，保留到 pending-recovery 供人工找回，不自动合并
      try { localStorage.setItem('opusmc_pending_recovery', rec.payload); } catch (e) {}
      warn('本地有未推送内容但云端版本已变（' + rec.baseVersion + ' → ' + cloudVersion + '），已另存待恢复');
      await walClear();
      return;
    }
    // 版本一致：本地是上次成功推送后的增量，重放回内存
    try {
      const env = JSON.parse(rec.payload);
      restore(env);
      dirty = true;
      payloadDirty = true;
      log('已从本地恢复未推送进度');
    } catch (e) {
      warn('本地恢复失败：', e.message);
      await walClear();
    }
  }

  function installHook() {
    if (typeof DB === 'undefined') return;
    for (const m of ['putWorld', 'putChunks', 'deleteWorld']) {
      if (typeof DB[m] !== 'function') continue;
      const orig = DB[m].bind(DB);
      DB[m] = function (...a) { const r = orig(...a); markDirty(); return r; };
    }
    log('已挂钩 DB 写操作');
  }

  function markAccountLoggedIn() {
    if (typeof Account === 'undefined') return;
    Account.token = 'cloud';
    if (!Account.data) {
      Account.data = { name: '云端玩家', nick: '云端玩家', id: 'cloud', created: Date.now(),
        unlocks: { follow: true, triple: true }, super: false };
    }
    Account.offline = false;
  }

  async function load() {
    if (typeof window.__bootCreep === 'function') window.__bootCreep(45, '正在连接云端存档');
    clientId = (() => { try { return localStorage.getItem(CID_KEY) || ''; } catch (e) { return ''; } })();
    if (!clientId) {
      try { clientId = crypto.randomUUID(); } catch (e) {
        clientId = 'cl-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      }
      try { localStorage.setItem(CID_KEY, clientId); } catch (e) {}
    }
    password = (() => { try { return localStorage.getItem(PASS_KEY) || ''; } catch (e) { return ''; } })();
    if (!password) await askPassword('登录 · 云端存档', undefined, '登录并进入');

    await connect();
    await recoverFromWal();

    try { localStorage.setItem(PASS_KEY, password); } catch (e) {}
    markAccountLoggedIn();
    loaded = true;

    if (typeof window.__bootStop === 'function') window.__bootStop();
    if (typeof window.__bootProgress === 'function') window.__bootProgress(70, '云端存档已载入');

    installHook();
    periodicTimer = setInterval(() => { if (dirty) pushNow(false); }, SAVE_INTERVAL);
    try {
      addEventListener('pagehide', () => { if (dirty) { writeWal(); pushNow(true); } });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && dirty) { writeWal(); pushNow(true); }
      });
    } catch (e) {}
  }

  async function deleteRemote(reason) {
    if (!password) throw new Error('未配置密码');
    const r = await fetchWithTimeout(url('main'), { method: 'DELETE', headers: headers() });
    if (r.ok || r.status === 404) {
      cloudVersion = 0; dirty = false; lastPushedHash = '';
      await walClear();
      log('云端存档已删除', reason || '');
      return { deleted: true };
    }
    throw new Error('删除云端存档失败 HTTP ' + r.status);
  }

  function setPassword(p) {
    password = p;
    try { localStorage.setItem(PASS_KEY, p); } catch (e) {}
    cloudVersion = 0;
  }
  function statusText() {
    if (!password) return '未配置密码';
    if (lastError) return '同步异常：' + lastError;
    return dirty ? '待保存…' : '云端存档已同步';
  }

  // ---------------- 通用 KV（账号 / 服务器列表）----------------
  const kvVer = {};
  async function kvLoad(name) {
    if (!password) throw new Error('未配置密码');
    const j = await pull(name);
    if (!j) { kvVer[name] = 0; return null; }
    kvVer[name] = j.version || 0;
    if (!j.data) return null;
    const raw = await inflate(fromHex(dec(unb64(j.data))));
    return JSON.parse(raw);
  }
  async function kvSave(name, obj, message) {
    if (!password) throw new Error('未配置密码');
    const content = b64(enc(toHex(await deflate(JSON.stringify(obj)))));
    const j = await putRaw(name, kvVer[name] || 0, content);
    kvVer[name] = j.version;
    return j.version;
  }
  async function kvDelete(name) {
    if (!password) return false;
    const r = await fetchWithTimeout(url(name), { method: 'DELETE', headers: headers() });
    if (r.ok || r.status === 404) { kvVer[name] = 0; return true; }
    throw new Error('删除 ' + name + ' 失败 HTTP ' + r.status);
  }

  // 游戏内「重新登录」：验证密码并把云端最新版本对齐，不重载页面。
  async function promptLogin() {
    await askPassword('登录 · 云端存档', '输入存档密码，重新对齐云端进度。', '登录');
    try {
      const j = await pull('main');
      cloudVersion = j ? (j.version || 0) : 0;
      if (j && j.data) {
        const env = JSON.parse(await inflate(fromHex(dec(unb64(j.data)))));
        restore(env);
        lastPushedHash = hashStr(getPayload());
      }
      dirty = false;
      lastError = null;
      markAccountLoggedIn();
      log('已重新登录并对齐云端 v' + cloudVersion);
    } catch (e) {
      lastError = e.message === 'BAD_PASSWORD' ? '密码错误' : e.message;
      throw e;
    }
  }

  window.CloudGitHub = {
    load, markDirty, flushNow, setPassword, statusText, deleteRemote, promptLogin,
    kvLoad, kvSave, kvDelete,
    get loaded() { return loaded; },
    get dirty() { return dirty; },
    get version() { return cloudVersion; },
  };
})();
