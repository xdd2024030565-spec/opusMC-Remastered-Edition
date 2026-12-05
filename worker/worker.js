/**
 * opusMC Remastered Edition — 云端存档代理（Cloudflare Worker）
 *
 * v2：GitHub Contents API → Cloudflare KV
 *   - 云端只保存「一份」存档，键值覆盖写，不产生 commit / blob / 历史堆积
 *   - 浏览器只持有「自定义密码」（X-Save-Password），真实凭据仅存在于 Worker secret
 *
 * 接口（全部走 /api/save，兼容 /opusmc-save/api/save 路由前缀）：
 *   GET    ?file=main                 → { version, data, updatedAt } | 404
 *   GET    ?file=main&head=1          → { version, updatedAt } 轻量版本探测
 *   PUT    ?file=main  { baseVersion, data } → { version } | 409 + 云端 version
 *   DELETE ?file=main                 → { deleted: true }
 *
 * 版本控制（CAS）：
 *   - baseVersion 必须等于云端当前 version 才允许写入，写入后 version + 1
 *   - 首次写入时 baseVersion 必须是 0（或字段缺失视为 0）
 *   - 不匹配返回 409 + 云端当前 version，由前端决定重拉或放弃
 *
 * 分片（由前端负责，Worker 不感知）：
 *   前端把存档拆成 chunk 内容寻址 + manifest，整体作为一份 data 存入 KV 的一个键。
 *   KV 单值上限 25 MB，当前存档 deflate 后约 1.5 MB，富余充足。
 */

// 密码只从 Worker 环境变量读取（Dashboard → Settings → Variables，或
// `wrangler secret put SAVE_PASSWORD`）。源码里不留任何明文密码。
// 未配置时一律拒绝，避免「忘记设置就等于没密码」。

// 键空间：KV 里每个文件一个键
const FILES = {
  save:     'main',
  main:     'main',
  accounts: 'accounts',
  servers:  'servers',
  settings: 'settings',
  keybinds: 'keybinds',
};

// KV 单值上限 25 MB；留出 JSON 包装余量
const MAX_DATA_BYTES = 23 * 1024 * 1024;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Save-Password',
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// SHA-256 后做定长比较，避免普通字符串比较的时序泄漏。
async function eqSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const aa = new Uint8Array(da), bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa[i] ^ bb[i];
  return diff === 0;
}

async function handle(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (request.method !== 'GET' && request.method !== 'PUT' && request.method !== 'DELETE') {
    return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
  }

  // 密码校验（常量时间）
  const pwd = request.headers.get('X-Save-Password') || '';
  const expected = env.SAVE_PASSWORD || '';
  if (!expected) return json({ error: 'SERVER_PASSWORD_MISSING' }, 500);
  if (!(await eqSecret(pwd, expected))) {
    return json({ error: 'BAD_PASSWORD' }, 401);
  }
  if (!env.SAVE_KV) {
    return json({ error: 'SERVER_KV_MISSING' }, 500);
  }

  const url = new URL(request.url);
  if (url.pathname !== '/api/save' && url.pathname !== '/opusmc-save/api/save') {
    return json({ error: 'NOT_FOUND' }, 404);
  }

  const fileKey = (url.searchParams.get('file') || 'main').toLowerCase();
  const key = FILES[fileKey] || 'main';

  try {
    // ---------- GET ----------
    if (request.method === 'GET') {
      const raw = await env.SAVE_KV.get(key);
      if (!raw) return json({ error: 'NOT_FOUND' }, 404);
      let rec;
      try { rec = JSON.parse(raw); } catch (e) {
        return json({ error: 'CORRUPT_RECORD' }, 500);
      }
      // head=1：只回版本信息，前端用来快速比对（不下载数据）
      if (url.searchParams.get('head') === '1') {
        return json({ version: rec.version || 0, updatedAt: rec.updatedAt || null });
      }
      return json({
        version: rec.version || 0,
        updatedAt: rec.updatedAt || null,
        data: rec.data,
      });
    }

    // ---------- DELETE ----------
    if (request.method === 'DELETE') {
      await env.SAVE_KV.delete(key);
      return json({ deleted: true });
    }

    // ---------- PUT ----------
    const bodyText = await request.text();
    let body;
    try { body = JSON.parse(bodyText); } catch (e) { return json({ error: 'BAD_JSON' }, 400); }
    if (typeof body.data !== 'string' || !body.data) return json({ error: 'BAD_CONTENT' }, 400);
    if (body.data.length > MAX_DATA_BYTES) return json({ error: 'TOO_LARGE' }, 413);

    const baseVersion = Number.isFinite(body.baseVersion) ? Math.max(0, Math.floor(body.baseVersion)) : 0;

    // CAS：读当前 → 比对 → 写回。KV 无原子自增，这里用「读-校验-写」+ 单写者假设。
    // 冲突窗口极小（同一用户几乎不会并发写），且前端在进入游戏时已对齐版本。
    const cur = await env.SAVE_KV.get(key);
    let curVersion = 0;
    if (cur) {
      try { curVersion = Number(JSON.parse(cur).version) || 0; } catch (e) { curVersion = 0; }
    }
    if (baseVersion !== curVersion) {
      return json({ error: 'VERSION_CONFLICT', version: curVersion }, 409);
    }

    const nextVersion = curVersion + 1;
    const rec = {
      version: nextVersion,
      updatedAt: new Date().toISOString(),
      data: body.data,
    };
    await env.SAVE_KV.put(key, JSON.stringify(rec));

    return json({ version: nextVersion, updatedAt: rec.updatedAt });
  } catch (e) {
    return json({ error: 'INTERNAL', detail: String((e && e.message) || e) }, 500);
  }
}

export default {
  fetch(request, env) {
    return handle(request, env);
  },
};
