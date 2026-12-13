'use strict';
// ---------------------------------------------------------------------------
// OpusMC Remastered · 联机中转（bridge）
//
// 浏览器开不了 TCP，而真实的 Minecraft 服务器都是 TCP + Minecraft 协议。这个程序做两件事：
//   1. 把网页客户端的 WebSocket 连上来（ws://host:8780/ws）；
//   2. 用 minecraft-protocol 作为「客户端」连到真实服务器，把它的世界翻译成 OpusMC 客户端
//      能画的协议（states / login / 区块二进制帧 / block / pos / chat …）。
//
// 客户端协议见 js/net.js 的 NetClient 与 js/mp.js：它只发 {t:'hello'|'settings'|'tick'|'dig'|
// 'place'|'chat'|…}，只收 JSON 消息 + 两种二进制帧。这里不需要任何 HTTP API、房间或鉴权。
//
// 用法：
//   npm install
//   node server.js                  # 监听 8780
//   PORT=9000 node server.js
//   ALLOW_HOSTS=mc.example.com,play.example.com node server.js   # 只允许连这些服务器（防 SSRF）
//
// 网页那边：服务器列表会连 <当前域名>:8780/ws；部署到别处时用 ?proxy=wss://your-bridge/ws，
// 或在 js/mp-config.js 里写 window.MP_PROXY。
// ---------------------------------------------------------------------------

const http = require('http');
const { WebSocketServer } = require('ws');
const mc = require('minecraft-protocol');
const mcDataOf = require('minecraft-data');
const { buildStates } = require('./states');

// ---------------------------------------------------------------------------
// .env 支持：Node 19 及更早不支持 `node --env-file`，托管面板又常常只写 .env
// 文件而不注入真实环境变量，所以这里自己读一遍。
// 注意：面板给 PORT 塞了默认值（8780），会让 .env 里的 PORT 失效，
// 因此 .env 里的值优先于已存在的环境变量。
function readDotEnv() {
  const out = {};
  try {
    const fs = require('fs');
    const path = require('path');
    const dirs = [__dirname, process.cwd()];
    const names = ['.env', 'env'];
    for (const d of dirs) for (const n of names) {
      const file = path.join(d, n);
      if (!fs.existsSync(file)) continue;
      for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const i = line.indexOf('=');
        if (i <= 0) continue;
        const k = line.slice(0, i).trim();
        let v = line.slice(i + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (k) out[k] = v;
      }
    }
  } catch (e) { /* .env 可选，读失败就忽略 */ }
  return out;
}
const ENV_FILE = readDotEnv();
// 取配置：.env 优先，其次真实环境变量，最后默认值
const cfg = (k, def) => {
  if (ENV_FILE[k] !== undefined && ENV_FILE[k] !== '') return ENV_FILE[k];
  if (process.env[k] !== undefined && process.env[k] !== '') return process.env[k];
  return def;
};

const PORT = +(cfg('PORT', 0) || cfg('SERVER_PORT', 0) || cfg('SERVERPORT', 0) || 8780);
const HOST = cfg('HOST', '0.0.0.0');
// 允许连的目标服务器（逗号分隔）；留空 = 不限制（本机自用；放到公网请务必填）
const ALLOW_HOSTS = String(cfg('ALLOW_HOSTS', ''))
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
// '*' / 'all' / 'any' 表示允许任意目标（留空也表示不限）
const allowAnyHost = ALLOW_HOSTS.length === 0 || ALLOW_HOSTS.some(h => h === '*' || h === 'all' || h === 'any');
const hostAllowed = h => allowAnyHost || ALLOW_HOSTS.includes(String(h).toLowerCase());
// 默认连哪个 MC 版本：不填就问服务器（ping），以服务器为准
const DEFAULT_VERSION = cfg('MC_VERSION', '');
// 部分服务器（如登录簿 / AuthMe 类）在 configuration 阶段弹「输入密码」对话框，
// 客户端必须回一个带密码的 custom_click_action 才能真正进服。
// MC_PASSWORD 是全局默认密码；MC_PASSWORDS 可按主机单独配："host1:pass1,host2:pass2"。
// 前端也可以在 hello 消息里带 password 字段，按本次连接传入。
const MC_PASSWORD = cfg('MC_PASSWORD', '');
const MC_PASSWORDS = {};
for (const pair of String(cfg('MC_PASSWORDS', '')).split(',')) {
  const i = pair.indexOf(':');
  if (i > 0) MC_PASSWORDS[pair.slice(0, i).trim().toLowerCase()] = pair.slice(i + 1).trim();
}
const MAX_CLIENTS = +(cfg('MAX_CLIENTS', 32));
const LOG = cfg('QUIET', '') ? () => {} : (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const VERBOSE_PKTS = cfg('VERBOSE_PKTS', '') ? true : false;
// 有些服务器（如 4U4N）在登录成功后要求「单击左键以加入」作为大厅门禁：
// 客户端必须先发一次 arm_animation（左键挥手）服务器才会开始发区块。
// 自动检测标题/副标题里的点击提示并代发一次挥手；默认开，可被 AUTO_JOIN_CLICK=0 关闭。
const AUTO_JOIN_CLICK = cfg('AUTO_JOIN_CLICK', '') !== '0'; // 默认开（普通服挥手无害）

let live = 0;

// ---------------------------------------------------------------------------
// 方块状态表：把 MC 的 stateId（数字）变成客户端认识的 "minecraft:xxx[prop=v]"
// ---------------------------------------------------------------------------
const stateCache = new Map(); // version -> {list, count}
function statesFor(version) {
  let s = stateCache.get(version);
  if (!s) {
    s = buildStates(version);
    stateCache.set(version, s);
    LOG('states built for', version, '->', s.length, 'entries');
  }
  return s;
}

// ---------------------------------------------------------------------------
// 一个网页客户端 <-> 一台真实服务器
// ---------------------------------------------------------------------------
class Session {
  constructor(ws, hello) {
    this.ws = ws;
    this.name = String(hello.name || 'Player').slice(0, 16) || 'Player';
    this.rd = Math.max(2, Math.min(32, hello.rd | 0 || 6));
    this.closed = false;
    this.client = null;
    this.host = '';
    // 登录弹窗用的密码：hello 里传的优先，其次按主机配的 MC_PASSWORDS，最后全局 MC_PASSWORD
    this.password = String(hello.password || '');
    this.authHandled = false;
    this.autoClicked = false;
    this.swingTimer = null;
    this.chunkCount = 0;
    this.version = '';
    this.mode = ''; // 服务器给的游戏模式，login/respawn 时透传给客户端
    this.states = null;
    this.stateIndex = new Map(); // "minecraft:stone" -> stateId（用于反向）
    this.entityId = 1;
    this.chunkQueue = [];
    this.chunkTimer = null;
    // 客户端发来的东西先缓冲，直到进世界
    this.playerPos = [0.5, 64, 0.5];
    this.ready = false;
  }

  send(o) {
    if (this.closed || this.ws.readyState !== 1) return;
    try { this.ws.send(JSON.stringify(o)); } catch (e) {}
  }

  sendBinary(buf) {
    if (this.closed || this.ws.readyState !== 1) return;
    try { this.ws.send(buf, { binary: true }); } catch (e) {}
  }

  fail(msg) {
    if (this.closed) return;
    this.clearLoginWatchdog();
    this.send({ t: 'error', msg });
    LOG('session fail:', msg);
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearLoginWatchdog();
    try { this.client && this.client.end('bridge closed'); } catch (e) {}
    try { this.ws.close(); } catch (e) {}
    live = Math.max(0, live - 1);
  }

  // ---- 连到真实服务器 ------------------------------------------------------
  async connect(host, port) {
    if (!hostAllowed(host)) {
      return this.fail('这个中转不允许连接 ' + host + '（管理员可设 ALLOW_HOSTS）');
    }
    this.host = String(host).toLowerCase();
    if (!this.password) this.password = MC_PASSWORDS[this.host] || MC_PASSWORD;
    LOG('connect', host + ':' + port, 'as', this.name);
    // 先 ping 一次拿版本与 MOTD（也给网页的服务器列表用），再按那个版本登录
    let info = null;
    try {
      info = await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('ping 超时')), 8000);
        try {
          mc.ping({ host, port, closeTimeout: 6000 }, (err, r) => {
            clearTimeout(t);
            if (err) rej(err); else res(r);
          });
        } catch (e) { clearTimeout(t); rej(e); }
      });
    } catch (e) {
      LOG('ping failed (continue anyway):', e.message);
    }
    // MOTD 里的版本名经常骗人（"Velocity 1.7.2-26.3" 其实是 1.21.11；"Requires MC 1.8 / 1.21" 也可能只收新版本）。
    // 唯一可靠的是 ping 回包里的协议号。
    const proto = info && info.version && info.version.protocol;
    // 协议号高于库上限（如 26.3=777）时精确反查会落空，向下取最接近的受支持版本
    // （26.1=775），让 ViaVersion 类服务器自然把老客户端向上翻译。
    const usable = DEFAULT_VERSION || versionByProtocol(proto) || versionFloor(proto) || pickVersion(info && info.version && info.version.name);
    LOG('target proto:', proto, 'name:', info && info.version && info.version.name, '-> using', usable);
    this.version = usable;
    this.states = statesFor(usable);
    this.stateByKey = new Map();
    for (let i = this.states.length - 1; i >= 0; i--) this.stateByKey.set(this.states[i], i);

    let client;
    try {
      client = mc.createClient({
        host, port,
        username: this.name,
        auth: 'offline',
        version: usable,
        hideErrors: true,
        brand: 'OpusMC-Remastered'
      });
    } catch (e) {
      return this.fail('连不上 ' + host + ':' + port + '：' + e.message);
    }
    this.client = client;

    client.on('error', e => {
      LOG('client error:', e.message);
      this.fail('服务器连接出错：' + e.message);
    });
    client.on('end', reason => {
      if (this.closed) return;
      this.send({ t: 'kick', reason: reason || '服务器关闭了连接' });
      this.close();
    });
    client.on('kick_disconnect', p => {
      this.send({ t: 'kick', reason: chatText(p.reason) });
      this.close();
    });
    // 新版 minecraft-protocol 的正版服拒绝包叫 disconnect（不是 kick_disconnect），
    // 不监听的话玩家只会看到裸 "socketClosed"，看不到真实原因（如"未登录微软账号"）。
    client.on('disconnect', p => {
      this.send({ t: 'kick', reason: chatText(p && p.reason) || '服务器断开了连接' });
      this.close();
    });
    // minecraft-protocol@1.68 的客户端侧进世界后发 success → playerJoin，
    // **不发 login**（login 只在服务端侧）。只听 login 会导致永远不进世界。
    // 两个事件都监听以兼容不同版本；enterWorld 内部有 this.ready 防重入。
    const enter = () => this.enterWorld();
    client.on('success', enter);
    client.on('playerJoin', enter);
    client.on('packet', (data, meta) => {
      try { this.onPacket(data, meta); } catch (e) { /* 单个包出错不影响别的 */ }
    });
    client.on('state', s => {
      LOG('  state:', s);
      // 进了 play 就说明登录弹窗（如果有）已经过掉，撤掉登录看门狗。
      if (s === 'play') this.clearLoginWatchdog();
    });
    // 登录看门狗：服务器一直不回 play（比如停在登录弹窗等输入、或者被 AuthMe
    // 之类挡住）时，客户端那边只会看到进度条不动。超时后主动告诉它原因并断开。
    this.startLoginWatchdog(host, port);
  }

  // 服务器登录阶段的看门狗（默认 25 秒）。进入 play 或任何一条 error 都会撤掉。
  startLoginWatchdog(host, port) {
    this.clearLoginWatchdog();
    const ms = Number(cfg('LOGIN_TIMEOUT_MS', 25000)) || 25000;
    this.loginTimer = setTimeout(() => {
      this.loginTimer = null;
      if (this.closed || this.ready) return;
      this.fail('连接 ' + host + ':' + port + ' 超时：服务器没有在 ' + Math.round(ms / 1000) +
        ' 秒内让你进入游戏。常见原因是这个服需要登录/注册（请填「服务器登录密码」），' +
        '或者服务器拒绝了这个离线账号。');
    }, ms);
  }

  clearLoginWatchdog() {
    if (this.loginTimer) {
      clearTimeout(this.loginTimer);
      this.loginTimer = null;
    }
  }

  // ---- 进世界：把客户端的 enterWorld 需要的东西一次发过去 -------------------
  enterWorld() {
    if (this.ready || this.closed) return; // success 与 playerJoin 可能都触发，只进一次世界
    const c = this.client;
    LOG('logged in; dimension:', c.game && c.game.dimension);
    this.ready = true;
    // 1) states 必须先发（客户端的 onBinary 在 stateMap 空时直接 return）
    this.send({ t: 'states', list: this.states });
    // 2) login：dimension 名要在客户端的三个维度之一
    const dim = dimOf(c.game && c.game.dimension);
    this.entityId = (c.entity && c.entity.id) || 1;
    // 服务器可能在 login 之后才发 game_mode（也有在 login 前就进的），
    // 这里用已记下的模式，避免进服瞬间被重置成生存又被服务器改回来。
    const startMode = this.mode || 'survival';
    this.send({
      t: 'login',
      eid: this.entityId,
      dim,
      minY: -64,
      mode: startMode
    });
    // 3) 传送到服务器给的位置（否则客户端从 (0.5,100,0.5) 掉下去）
    const p = this.playerPosFromServer();
    this.send({ t: 'pos', x: p[0], y: p[1], z: p[2], yaw: 0, pitch: 0, rel: {}, id: 1 });
    // 4) 让客户端知道世界高度（gen 2 = 384 高）
    // （客户端在 login 里拿 minY，自己按 SECTIONS=24 走）
    this.send({ t: 'time', day: 0, rate: 20 });
    // 5) 天气、血量、背包
    this.send({ t: 'health', hp: 20, food: 20, sat: 5 });
    this.send({ t: 'xp', level: 0, bar: 0 });
    this.send({ t: 'players', list: [{ uuid: String(this.entityId), name: this.name }] });
  }

  playerPosFromServer() {
    const c = this.client;
    const e = c && c.entity;
    if (e && e.position) return [e.position.x, e.position.y, e.position.z];
    if (c && c.game && c.game.position) return [c.game.position.x, c.game.position.y, c.game.position.z];
    return this.playerPos;
  }

  // ---- 服务器发来的包 -> OpusMC 协议 --------------------------------------
  onPacket(data, meta) {
    const n = meta.name;
    const c = this.client;
    if (VERBOSE_PKTS) LOG('  PKT <-', n);
    // 1.21 起客户端进 play 后必须先回一个 player_loaded（原版行为），
    // 服务器才会认为「玩家已就绪」并开始下发区块（level_chunks_load_start 之后的地形）。
    // 缺这一步的典型症状：服务器一直卡在「单击左键以加入」/ 一片混乱地形。
    if (n === 'login' || n === 'respawn') {
      try {
        c.write('player_loaded', {});
      } catch (e) {}
    }
    // 大厅门禁：标题/副标题提示「单击左键 / 点击加入」时，代发左键挥手。
    // 服务器要的就是 arm_animation；一直在发直到区块真的来了才停（4U4N 只在第 1~2 次
    // 之后的某个窗口认，发一次两次经常被忽略，所以做成短间隔重试）。
    if (AUTO_JOIN_CLICK && !this.autoClicked && this.ready &&
        (n === 'set_title_text' || n === 'set_title_subtitle' || n === 'title' || n === 'action_bar')) {
      const txt = chatText(data && (data.text !== undefined ? data.text : data));
      if (/单击左键|点击.*加入|左键.*加入|click.*join|left.?click/i.test(txt)) {
        this.autoClicked = true;
        LOG('auto-join click:', txt.slice(0, 40));
        if (!this.swingTimer) {
          let n2 = 0;
          this.swingTimer = setInterval(() => {
            if (this.closed || this.chunkCount > 0 || ++n2 > 16) {
              clearInterval(this.swingTimer);
              this.swingTimer = null;
              return;
            }
            try {
              this.client.write('arm_animation', { hand: 0 });
            } catch (e) {}
          }, 1500);
          // 第一次立刻发，别干等一个间隔
          try {
            this.client.write('arm_animation', { hand: 0 });
          } catch (e) {}
        }
      }
    }
    switch (n) {
      case 'set_title_text':
        this.send({ t: 'stitle', text: chatText(data.text !== undefined ? data.text : data), kind: 'title' });
        break;
      case 'set_title_subtitle':
        this.send({ t: 'stitle', text: chatText(data.text !== undefined ? data.text : data), kind: 'subtitle' });
        break;
      case 'set_title_time':
        // 淡入/停留/淡出（tick）。客户端只用来决定停留时长。
        this.send({
          t: 'stitletime',
          fadeIn: data.fadeIn !== undefined ? data.fadeIn : 10,
          stay: data.stay !== undefined ? data.stay : 70,
          fadeOut: data.fadeOut !== undefined ? data.fadeOut : 20
        });
        break;
      case 'clear_titles':
        this.send({ t: 'stitleclear', reset: !!data.reset });
        break;
      case 'action_bar':
        this.send({ t: 'chat', text: chatText(data.text !== undefined ? data.text : data), color: '#FFFFFF', bar: true });
        break;
      case 'position':
        this.playerPos = [data.x, data.y, data.z];
        // 1.20.5+：服务器在客户端确认传送前不会发任何区块（level_chunks_load_start 会挂起）。
        // 必须回 teleport_confirm 带同一个 teleportId，否则永远看不到地形。
        if (data.teleportId !== undefined) {
          try { c.write('teleport_confirm', { teleportId: data.teleportId }); }
          catch (e) { LOG('teleport_confirm failed:', e.message); }
        }
        // 服务器要求传送（刚进世界 / 重生）
        this.send({ t: 'pos', x: data.x, y: data.y, z: data.z, yaw: data.yaw || 0, pitch: data.pitch || 0, rel: data.flags ? {} : {}, id: 1 });
        break;
      case 'update_time':
        this.send({ t: 'time', day: data.time !== undefined ? (data.time % 24000) : 0, rate: 20 });
        break;
      case 'game_state_change':
        // data.reason 是 mapper 解出来的**字符串**（'change_game_mode' / 'start_raining' / ...），
        // 不是数字 1/2/3。老代码拿它和数字比较，所以天气和游戏模式**从来没生效过**——
        // 这就是进服后一直是生存模式、服务器却把我们放进了旁观者（gamemode 2）时
        // 玩家看起来"陷在虚空里"的根源。这里同时兼容数字（旧库/手写包）和字符串两种形式。
        {
          const reason = data.reason;
          const asNum = typeof reason === 'number' ? reason
            : ({ no_respawn_block_available: 0, start_raining: 1, stop_raining: 2,
                 change_game_mode: 3, win_game: 4, demo_event: 5,
                 play_arrow_animation: 6, rain_level_change: 7, rain_level: 7,
                 thunder_level_change: 8, thunder_level: 8,
                 pufferfish_sting: 9, elder_guardian_mob_appearance: 10,
                 respawn_screen: 11, limited_crafting: 12 })[reason];
          if (asNum === 1) this.send({ t: 'rain', on: true });
          else if (asNum === 2) this.send({ t: 'rain', on: false });
          else if (asNum === 7) this.send({ t: 'rain', level: data.gameMode / 20 });
          else if (asNum === 3) {
            const modes = ['survival', 'creative', 'adventure', 'spectator'];
            const mode = modes[data.gameMode] || 'survival';
            this.mode = mode;
            this.send({ t: 'mode', mode });
          }
        }
        break;
      case 'chat':
      case 'system_chat':
        // 带颜色片段和 clickEvent：客户端据此上色、并把「[点击此处打开签到界面]」这类提示做成可点
        this.send({ t: 'chat', ...chatPayload(data.message !== undefined ? data.message : data.content) });
        break;
      case 'player_chat':
        this.send({ t: 'chat', ...chatPayload(data.unsignedChatContent || data.signedChatContent || data.message) });
        break;
      case 'player_info':
        this.onPlayerInfo(data);
        break;
      case 'show_dialog':
        // 登录簿 / AuthMe 类服务器在 configuration 阶段弹「输入密码」对话框，
        // 必须回一个带密码的 custom_click_action 才会继续。没有密码就如实告知用户。
        this.onShowDialog(data);
        break;
      case 'named_entity_spawn':
      case 'spawn_entity':
        // named_entity_spawn（≤1.20.4）= 仅玩家；spawn_entity（1.20.2+）= 通用包，
        // 怪物/物品/玩家共用，唯一字段是 objectUUID、还有 type（实体类型 id）。
        // 必须只把玩家发成 type:'player'，否则满屏实体都被当玩家、名字回退成 entityId 数字串。
        {
          const isOld = n === 'named_entity_spawn';
          const uuid = isOld ? data.playerUUID : (data.objectUUID || data.uuid);
          // named_entity_spawn 本身就是玩家专用包（isOld ⇒ 一定是玩家）；
          // spawn_entity 是通用包，靠 player_info 名字或实体类型 id 判定是不是 player。
          const named = uuid && this.playerNames && this.playerNames.get(uuid);
          let isPlayer = isOld || !!named;
          if (!isOld && !isPlayer) {
            try {
              const pid = mcDataOf(this.version).entitiesByName.player.id;
              isPlayer = data.type === pid;
            } catch (e) {}
          }
          if (!isPlayer) break; // 非玩家实体：客户端会用别的包/元数据渲染，别当玩家发
          const name = named || uuid || String(data.entityId);
          // 只有 1.8.x 的 named_entity_spawn 坐标是 i32 定点数（/32）；1.9.4 起就是 f64。
          const fixed = isOld && /^1\.8(\.|$)/.test(this.version);
          const k = fixed ? 1 / 32 : 1;
          this.send({
            t: 'spawn', id: data.entityId, type: 'player',
            x: (data.x || 0) * k,
            y: (data.y || 0) * k,
            z: (data.z || 0) * k,
            uuid, name
          });
        }
        break;
      case 'entity_move_look':
      case 'rel_entity_move':
        this.send({
          t: 'move', id: data.entityId,
          x: (data.dX || 0) / 32, y: (data.dY || 0) / 32, z: (data.dZ || 0) / 32,
          yaw: data.yaw, pitch: data.pitch, tp: n !== 'rel_entity_move'
        });
        break;
      case 'entity_teleport':
        this.send({ t: 'move', id: data.entityId, x: data.x, y: data.y, z: data.z, yaw: data.yaw, pitch: data.pitch, tp: true });
        break;
      case 'entity_head_rotation':
        this.send({ t: 'head', id: data.entityId, yaw: data.headYaw });
        break;
      case 'entity_destroy':
        this.send({ t: 'remove', ids: data.entityIds || [] });
        break;
      case 'block_change':
        this.send({ t: 'block', x: data.location.x, y: data.location.y, z: data.location.z, s: this.stateOf(data.type) });
        break;
      case 'multi_block_change':
        this.onMultiBlockChange(data);
        break;
      case 'map_chunk':
        this.onMapChunk(data);
        break;
      case 'map_chunk_bulk':
        // 1.8.x 用批量区块包（一个包里拼多个区块），1.9+ 才改成单块 map_chunk。
        this.onMapChunkBulk(data);
        break;
      case 'update_health':
        this.send({ t: 'health', hp: data.health, food: 20, sat: 5 });
        break;
      case 'experience':
        this.send({ t: 'xp', level: data.level, bar: data.experience });
        break;
      case 'respawn':
        this.send({ t: 'respawn', eid: this.entityId, dim: dimOf(data.worldName !== undefined ? data.worldName : data.dimension), minY: -64, mode: this.mode || 'survival' });
        break;
      case 'unload_chunk':
        this.send({ t: 'unload', cx: data.chunkX, cz: data.chunkZ });
        break;
      default:
        break;
    }
  }

  stateOf(stateId) {
    // MC 的 stateId 就是 states 数组下标
    return stateId | 0;
  }

  onPlayerInfo(d) {
    // 缓存 uuid->名字，供 1.21.4+ 的 spawn_entity 包补玩家名。
    // 1.20.1+ 名字在 p.player.name；Velocity 等代理对部分玩家发空名字，
    // 但皮肤纹理属性 base64 的 profileName 里带真名，作为兜底解出来。
    if (!this.playerNames) this.playerNames = new Map();
    for (const p of (d.data || [])) {
      if (!p || !p.uuid) continue;
      const name = (p.player && p.player.name) || p.name ||
        profileNameFromProps(p.player && p.player.properties) ||
        (typeof p.displayName === 'string' ? p.displayName : null);
      if (name) this.playerNames.set(p.uuid, name);
    }

    const add = d.added ? d.data.filter(x => x.uuid !== this.uuid) : [];
    if (!add.length) return;
    for (const p of add) {
      const name = (p.player && p.player.name) || p.name ||
        profileNameFromProps(p.player && p.player.properties) ||
        (typeof p.displayName === 'string' ? p.displayName : p.uuid);
      this.send({
        t: 'spawn', id: 0, type: 'player', x: 0, y: 0, z: 0,
        uuid: p.uuid, name
      });
    }
  }

  // 登录弹窗（1.21.6+ 的 show_dialog，登录簿 / AuthMe / LoginPool 一类插件）：
  // 服务器在 configuration 阶段下发一个带输入框的对话框，客户端必须回 custom_click_action
  // 携带填好的表单（NBT compound），否则永远停在这个弹窗进不了世界。
  // 表单结构因插件而异，所以按 dialog.inputs 实际给的 key/type 动态生成：
  //   文本类（password / code / …）填密码；布尔类（terms_of_service…）填 true 表示同意条款。
  onShowDialog(d) {
    if (this.authHandled) return; // 只处理一次，避免反复弹窗死循环
    const dialog = plainNbt(d && (d.dialog !== undefined ? d.dialog : d));
    if (!dialog || typeof dialog !== 'object') return;
    // inputs / actions 都是 NBT list，plainNbt 后是数组；但少数版本会包成
    // {type:'list',value:{type:'compound',value:[...]}}，所以再解一次并兜住单值。
    const listOf = (v) => {
      let a = v;
      if (a && typeof a === 'object' && !Array.isArray(a) && a.type === 'list') a = plainNbt(a);
      if (a && typeof a === 'object' && !Array.isArray(a) && a.value !== undefined) a = a.value;
      if (a && typeof a === 'object' && !Array.isArray(a) && a.type === 'compound') a = plainNbt(a);
      if (!Array.isArray(a)) a = a ? [a] : [];
      // 每一项也可能还包着 {type:'compound',value:{...}} 或 {value:{...}}
      return a.map(x => {
        if (x && typeof x === 'object' && x.type === 'compound') x = plainNbt(x);
        if (x && typeof x === 'object' && !x.type && x.value && typeof x.value === 'object' && !Array.isArray(x.value)) x = x.value;
        return x;
      });
    };
    const inputs = listOf(dialog.inputs);
    const actions = listOf(dialog.actions);
    const title = nbtText(dialog.title);
    LOG('show_dialog:', title || '(login dialog)', 'inputs=', inputs.map(i => i && i.key).join(','), 'actions=', actions.map(a => a && a.action && a.action.id).join(','));

    // 不是密码弹窗（比如纯公告）就不自动填，直接跳过，避免误点。
    const hasPassword = inputs.some(i => /pass|密码|code|token/i.test(String((i && i.key) || '') + (nbtText(i && i.label) || '')));
    if (!hasPassword) {
      LOG('show_dialog: no password field, skip auto-fill');
      return;
    }
    if (!this.password) {
      this.send({ t: 'error', msg: '这个服务器需要登录密码。请到「编辑服务器」里填写「服务器登录密码」后重连（也可以在地址框里用 地址|密码 的形式直连）。' });
      LOG('show_dialog: no password configured');
      return;
    }

    // 按 input 的 key/type 生成 NBT compound，值就是密码 / true
    const fields = {};
    for (const inp of inputs) {
      const key = inp && inp.key;
      if (!key) continue;
      const type = String(inp.type || '');
      if (/boolean/i.test(type)) fields[key] = { type: 'byte', value: 1 };
      else if (/int|number|float|long|double/i.test(type)) fields[key] = { type: 'int', value: 0 };
      else fields[key] = { type: 'string', value: this.password }; // text / password / 其它一律填密码
    }
    const nbt = { type: 'compound', value: fields };

    // 选登录按钮：优先 login/auth（已有账号），其次 register（新号才走这里），最后任意非 cancel。
    // 不能一上来就点 register：老号点注册会被服务器拒绝，反过来新号点登录也会失败，所以按优先级排。
    let actionId = null;
    const pickAction = (re) => {
      for (const a of actions) {
        const id = a && a.action && a.action.id;
        if (!id || /cancel|取消/i.test(id)) continue;
        if (re.test(id)) return id;
      }
      return null;
    };
    actionId = pickAction(/login|auth_login|signin|登录/i) ||
      pickAction(/register|auth_register|signup|注册/i) ||
      pickAction(/login|register|auth|提交|确认|loginpool/i);
    if (!actionId) {
      for (const a of actions) {
        const id = a && a.action && a.action.id;
        if (id && !/cancel|取消/i.test(id)) { actionId = id; break; }
      }
    }
    if (!actionId) actionId = 'loginpool:auth_login'; // 兜底：4U4N 等 LoginPool 插件的 id

    this.authHandled = true;
    try {
      this.client.write('custom_click_action', { id: actionId, nbt });
      LOG('show_dialog: clicked', actionId, 'with', Object.keys(fields).join(','));
    } catch (e) {
      // 有些版本 nbt 字段叫 payload / 不接受，退回只发 id + password 顶层的写法
      try {
        this.client.write('custom_click_action', { id: actionId, password: this.password });
        LOG('show_dialog: clicked', actionId, '(fallback payload)');
      } catch (e2) {
        LOG('show_dialog: click failed:', e.message, '/', e2.message);
        this.authHandled = false;
      }
    }
  }

  onMultiBlockChange(d) {
    const list = [];
    for (const r of d.records || []) {
      const pos = r.location || r.position || r.pos;
      if (!pos) continue;
      list.push(pos.x, pos.y, pos.z, this.stateOf(r.blockId !== undefined ? r.blockId : r.stateId));
    }
    if (list.length) this.send({ t: 'blocks', list });
  }

  // ---- 区块：MC 的分段格式 -> OpusMC 的调色板二进制帧 ---------------------
  onMapChunk(d) {
    const buf = this.encodeChunk(d);
    if (buf) {
      this.chunkCount++;
      this.sendBinary(buf);
    }
  }

  // 1.8.x 的 map_chunk_bulk：meta=[{x,z,bitMap}...]，data 是所有区块裸 buffer
  // 顺序拼接。每段固定 16×16×16 个 u16 stateId(8192B) + 光照(4096/6144B)，
  // 未包含的段（bitMap 位为 0）不占字节，末尾每块再跟 256B biome。
  // 用 prismarine-chunk 1.8 的 load(buf, bitMap, skyLightSent, true) 切分并解码。
  onMapChunkBulk(d) {
    if (!Array.isArray(d.meta) || !Buffer.isBuffer(d.data)) return;
    const SECTION = d.skyLightSent ? 12288 : 10240; // 段大小：带天空光 3/2 字节/方块 = 6144；不带 = 5120
    let off = 0;
    for (const m of d.meta) {
      let cnt = 0, bm = m.bitMap || 0;
      for (let i = 0; i < 16; i++) if (bm & (1 << i)) cnt++;
      const len = SECTION * cnt + 256; // +256B biome
      const buf = d.data.slice(off, off + len);
      off += len;
      if (buf.length < len) break;
      try {
        const C = require('prismarine-chunk')('1.8.8');
        const ch = new C();
        ch.load(buf, bm, d.skyLightSent !== false, true);
        // 1.8 section.data 是裸 Buffer（u16 stateId），没有 container.get()。
        const sections = [];
        for (let s = 0; s < ch.sections.length; s++) {
          const sec = ch.sections[s];
          if (!sec || !sec.data) continue;
          const db = sec.data;
          const ids = new Uint16Array(4096);
          for (let i = 0; i < 4096; i++) ids[i] = db.readUInt16LE(i * 2);
          sections.push({ minY: s * 16, ids });
        }
        const out = this.encode1x8Sections(m.x, m.z, sections);
        if (out) {
          this.chunkCount++;
          this.sendBinary(out);
        }
      } catch (e) {
        LOG('bulk chunk decode failed:', m.x, m.z, e.message);
      }
    }
  }

  // 1.8.x 的 stateId = blockId<<4 | metadata，直接就是 states 数组下标（见 states.js）。
  encode1x8Sections(cx, cz, sections) {
    const out = { cx, cz, sections: new Array(24).fill(null) };
    for (const sec of sections) {
      // 1.8 世界 minY=0 / 16 段 → 平移到客户端 gen2 的段 4..19
      const target = Math.round((sec.minY + 64) / 16);
      if (target < 0 || target >= 24) continue;
      const ids = sec.ids;
      const pal = [], idxOf = new Map(), idx = new Uint16Array(4096);
      for (let i = 0; i < 4096; i++) {
        const sid = ids[i];
        let k = idxOf.get(sid);
        if (k === undefined) { k = pal.length; pal.push(sid); idxOf.set(sid, k); }
        idx[i] = k;
      }
      out.sections[target] = { pal, idx };
    }
    return packChunkFrame(out);
  }

  // OpusMC 客户端 onBinary 要的格式：
  //   u8 type(1) | i32 cx | i32 cz | u8 n(段数)
  //   每段：u16 len + len×u16 调色板 + (len>1 ? 4096×(u8|u16) 索引) + u8 flags(+光照)
  //   末尾 256B biome
  encodeChunk(d) {
    // 实测：minecraft-protocol@1.68 的 map_chunk.chunkData 是裸 Buffer，必须用
    // prismarine-chunk 解析。难点：同一协议版本，服务器实际发的区块高度可能不同——
    //   跨版本服（ViaVersion 类，如 mc.gamster.org）：16 段 / minY=0 / 256 高；
    //   原生 1.18+ 服：24 段 / minY=-64 / 384 高。
    // 而且 1.18+ 的 prismarine-chunk 默认 worldHeight=384，直接 new C().load(buf)
    // 对 256 高的区块会抛 "Attempted to read beyond the bounds"，旧代码静默吞掉
    // 导致客户端永远收不到地形。
    // 修法：多策略试解码（384/256/plain × 带不带 bitMap），取第一个不抛错的；
    // 再按服务器 minY 把段映射到客户端固定的 gen2(384, minY=-64) 的 24 段里，
    // 这样客户端 net.js 完全不用改。
    let cx, cz;
    if (d.chunkX !== undefined) { cx = d.chunkX; cz = d.chunkZ; }
    else if (d.x !== undefined) { cx = d.x; cz = d.z; }
    else return null;
    if (!Buffer.isBuffer(d.chunkData)) return null;
    const buf = d.chunkData, bitMap = d.bitMap;
    let ch = null;
    try {
      const C = require('prismarine-chunk')(this.version || '1.21.4');
      const attempts = [
        { opts: { minY: -64, worldHeight: 384 }, bm: true },
        { opts: { minY: 0, worldHeight: 256 }, bm: true },
        { opts: null, bm: true },
        { opts: { minY: -64, worldHeight: 384 }, bm: false },
        { opts: { minY: 0, worldHeight: 256 }, bm: false },
        { opts: null, bm: false }
      ];
      for (const a of attempts) {
        try {
          const c = a.opts ? new C(a.opts) : new C();
          if (a.bm && bitMap !== undefined && bitMap !== null) c.load(buf, bitMap);
          else c.load(buf);
          ch = c;
          if (!this._decodeHits) this._decodeHits = 0;
          if (this._decodeHits < 3) {
            this._decodeHits++;
            LOG('chunk decode: strategy=' + JSON.stringify(a.opts) + ' bm=' + a.bm +
              ' -> minY=' + c.minY + ' sections=' + c.sections.length);
          }
          break;
        } catch (e) { /* 试下一种解码策略 */ }
      }
    } catch (e) { return null; }
    if (!ch) { LOG('chunk decode failed:', this.version, buf.length, 'bytes'); return null; }

    // 客户端固定 gen2：minY=-64、24 段。把服务器段平移到对应位置。
    // 服务器 minY=0（256 高）→ 段 0..15 放到客户端段 4..19；minY=-64 → 原样 0..23。
    const serverMinY = ch.minY || 0;
    const offset = Math.round((serverMinY + 64) / 16);
    const out = { cx, cz, sections: new Array(24).fill(null) };
    for (let s = 0; s < ch.sections.length; s++) {
      const target = s + offset;
      if (target < 0 || target >= 24) continue;
      const sec = ch.sections[s];
      if (!sec || !sec.data) continue;
      const ids = new Uint16Array(4096);
      try {
        // 【重要】必须用 sec.get(i)，不能用 sec.data.get(i)：
        //   data 是一个调色板容器（PaletteContainer），data.get(i) 返回的是「调色板索引」，
        //   还要再查 palette 才得 stateId；只有 sec.get(i) 帮你做了这层翻译
        //   （prismarine-chunk CommonChunkSection.getBlock / PaletteContainer.get 的区别）。
        //   用错就表现为「地形变成一片乱七八糟的方框」——索引被当成 stateId 去查 states 表了。
        //   i 的序是 (y&15)<<8 | (z&15)<<4 | (x&15)，与客户端索引序一致。
        for (let i = 0; i < 4096; i++) ids[i] = sec.get(i);
      } catch (e) {
        if (process.env.DEBUG_CHUNK && (!this._dbgErr || this._dbgErr < 12)) {
          this._dbgErr = (this._dbgErr || 0) + 1;
          LOG('DBG section ' + s + ' get failed: ' + e.message);
        }
        continue;
      }
      // 调色板压缩（stateId 就是 states 数组下标，客户端 map[raw] 会翻译成方块）
      const pal = [], idxOf = new Map(), idx = new Uint16Array(4096);
      for (let i = 0; i < 4096; i++) {
        const sid = ids[i];
        let k = idxOf.get(sid);
        if (k === undefined) { k = pal.length; pal.push(sid); idxOf.set(sid, k); }
        idx[i] = k;
      }
      out.sections[target] = { pal, idx };
    }
    if (process.env.DBGENC && (!this._n || this._n < 3)) {
      this._n = (this._n || 0) + 1;
      LOG("ENC " + cx + "," + cz + " " + out.sections.map((x, i) => i + ":" + (x ? x.pal.length + "/" + x.pal.slice(0, 5).join(",") : "-")).join(" "));
    }
    return packChunkFrame(out);
  }

  // ---- 客户端 -> 服务器 ---------------------------------------------------
  onClientMessage(m) {
    const c = this.client;
    if (!c || this.closed) return;
    try {
      switch (m.t) {
        case 'settings':
          // render distance：1.18+ 用 client_information，老版本用 settings
          try {
            c.write('settings', { locale: 'zh_CN', viewDistance: Math.min(32, this.rd), chatColors: true, skinParts: 0x7f, mainHand: 1 });
          } catch (e) {
            try { c.write('client_information', { locale: 'zh_CN', viewDistance: Math.min(32, this.rd), chatColors: true, skinParts: 0x7f, mainHand: 1, enableTextFiltering: false, allowServerListings: true }); } catch (e2) {}
          }
          break;
        case 'tpok':
          break;
        case 'tick': {
          // 客户端权威移动：把它的位置写给服务器。
          // 1.20.2+ 的 position_look 末字段是 flags(MovementFlags u8：bit0=onGround,bit1=横向碰撞)，
          // 1.20.1 及以前是 onGround(bool)。两个都传：协议只会读自己声明的字段，多余的忽略。
          // 只传 onGround 会让新版本的 flags=undefined → 序列化抛 "reading '_value'" → 玩家一动就断线。
          const p = m.pos || [];
          const onGround = !!p[5];
          const flags = (onGround ? 1 : 0) | (p[6] ? 2 : 0);
          try {
            c.write('position_look', {
              x: p[0], y: p[1], z: p[2],
              yaw: p[3], pitch: p[4],
              onGround, flags
            });
          } catch (e) {}
          break;
        }
        case 'dig':
          try {
            c.write('block_dig', { status: m.status === 2 ? 2 : 0, location: { x: m.x, y: m.y, z: m.z }, face: m.face | 0 });
          } catch (e) {}
          break;
        case 'place':
          try {
            c.write('block_place', {
              location: { x: m.x, y: m.y, z: m.z }, face: m.face | 0,
              hand: 0, cursorX: 0.5, cursorY: 0.5, cursorZ: 0.5, insideBlock: false, sequence: 0
            });
          } catch (e) {}
          break;
        case 'swing':
          try { c.write('arm_animation', { hand: 0 }); } catch (e) {}
          break;
        case 'chat':
          try { sendChat(c, this.version, String(m.text || '').slice(0, 256)); } catch (e) {}
          break;
        case 'held':
          try { c.write('held_item_slot', { slotId: m.slot | 0 }); } catch (e) {}
          break;
        case 'ping':
          this.send({ t: 'pong', i: m.i });
          break;
        default:
          break;
      }
    } catch (e) {
      LOG('client->server failed for', m.t, e.message);
    }
  }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

// 把 chat message（字符串 / {text,extra} / NBT 包裹结构）变成纯文本。
// 1.19.3+ 的 system_chat 内容是 minecraft-protocol 解出的 NBT 树：
//   {type:'compound', value:{extra:{type:'list',value:{type:'compound',value:[...]}}}}
// 每个节点形如 {type:'string'|'compound'|'list', value:...}，需要递归剥壳。
// 聊天/命令发包必须按目标版本选包名和字段，否则服务端直接熔断连接。
// 实测：连 Gamster（1.21.4）用旧的 `chat` 包发任何东西（含 `/home`）都会秒踢
// "An internal server connection error occurred."；改用 chat_message/chat_command 立刻正常。
// 各时代结构差异很大（minecraft-data 实测）：
//   <=1.18.2 (758) : 只有 chat
//   1.19~1.19.2(759/760): chat_message=[message,timestamp,salt,signature(buffer),signedPreview,(previousMessages,lastRejectedMessage)]
//   1.19.3 (761)+   : chat_message=[message,timestamp,salt,signature?(option),offset,acknowledged(3B)]
//   1.19.3~1.20.4   : chat_command 带 timestamp/salt/argumentSignatures/(signedPreview)/messageCount/acknowledged
//   1.20.6 (766)+   : chat_command 简化成 [command]，签名版另走 chat_command_signed
//   26.1   (775)    : chat_message 末尾多 u8 checksum
// 所以这里不硬编码协议号，而是读该版本的字段定义，只填它真正有的字段。
function chatFieldNames(d, packet) {
  try {
    const t = d.protocol.play.toServer.types;
    const def = t['packet_' + packet];
    if (!def) return null;
    return def[1].map(f => f.name);
  } catch (e) {
    return null;
  }
}

function sendChat(c, version, text) {
  const d = mcDataOf(version);
  const isCommand = text.charAt(0) === '/';
  const body = isCommand ? text.slice(1) : text;

  // 老版本只有 chat 包，命令也走它（保留前导斜杠）
  if (chatFieldNames(d, 'chat_message') === null) {
    c.write('chat', { message: text });
    return;
  }

  const packet = isCommand && chatFieldNames(d, 'chat_command') ? 'chat_command' : 'chat_message';
  const fields = chatFieldNames(d, packet) || [];
  const out = {};
  for (const f of fields) {
    switch (f) {
      case 'message': out.message = text; break;
      case 'command': out.command = body; break;
      case 'timestamp': out.timestamp = BigInt(Date.now()); break;
      case 'salt': out.salt = BigInt(0); break;
      case 'signature': out.signature = null; break;
      case 'signedPreview': out.signedPreview = false; break;
      case 'offset': out.offset = 0; break;
      case 'acknowledged': out.acknowledged = Buffer.alloc(3); break;
      case 'argumentSignatures': out.argumentSignatures = []; break;
      case 'messageCount': out.messageCount = 0; break;
      case 'previousMessages': out.previousMessages = []; break;
      case 'lastRejectedMessage': out.lastRejectedMessage = null; break;
      case 'checksum': out.checksum = 0; break;
      default: break;
    }
  }
  c.write(packet, out);
}

function chatText(m) {
  if (m == null) return '';
  if (typeof m === 'string') return m;
  if (typeof m === 'number' || typeof m === 'boolean') return String(m);
  if (Array.isArray(m)) return m.map(chatText).join('');
  // NBT 节点：按 type 递归取 value
  if (m.type === 'string' || m.type === 'json') return chatText(m.value);
  if (m.type === 'compound' || m.type === 'list') return chatText(m.value);
  if (m.type === 'byte' || m.type === 'int' || m.type === 'float' || m.type === 'long') return String(m.value);
  // JSON 文本组件：text + translate/with + extra（extra/with 可能是单个对象，包成数组）
  let s = '';
  if (m.text !== undefined) s += chatText(m.text);
  if (m.translate !== undefined) {
    if (!s) s = String(m.translate);
    const withArr = Array.isArray(m.with) ? m.with : m.with ? [m.with] : [];
    for (const e of withArr) s += chatText(e);
  }
  const extraArr = Array.isArray(m.extra) ? m.extra : m.extra ? [m.extra] : [];
  for (const e of extraArr) s += chatText(e);
  if (s) return s;
  if (m.value !== undefined) return chatText(m.value);
  if (m.content !== undefined) return chatText(m.content);
  return '';
}

// 原版聊天颜色名 -> 客户端用的十六进制。服务器的聊天组件只带颜色名（green / gold / red …），
// 以前 chatText() 把整条消息压成一个白字符串，玩家名、物品名、系统提示的颜色全丢了。
const MC_COLORS = {
  black: '#000000',
  dark_blue: '#0000AA',
  dark_green: '#00AA00',
  dark_aqua: '#00AAAA',
  dark_red: '#AA0000',
  dark_purple: '#AA00AA',
  gold: '#FFAA00',
  gray: '#AAAAAA',
  dark_gray: '#555555',
  blue: '#5555FF',
  green: '#55FF55',
  aqua: '#55FFFF',
  red: '#FF5555',
  light_purple: '#FF55FF',
  yellow: '#FFFF55',
  white: '#FFFFFF'
};
function mcColor(name) {
  return MC_COLORS[String(name || '').toLowerCase()] || null;
}

// 把服务器的聊天组件拆成 [文本, 颜色] 片段。客户端 drawChat 的 `parts` 就是按这个逐段上色的。
// 颜色是继承的（原版行为）：子节点没写 color 就沿用父节点的。
function chatParts(m) {
  const out = [];
  const walk = (node, col) => {
    if (node == null) return;
    if (typeof node === 'string') {
      if (node) out.push([node, col]);
      return;
    }
    if (typeof node === 'number' || typeof node === 'boolean') {
      out.push([String(node), col]);
      return;
    }
    if (Array.isArray(node)) {
      for (const e of node) walk(e, col);
      return;
    }
    if (Buffer.isBuffer(node)) return;
    const c = mcColor(node.color) || col;
    if (node.text !== undefined) {
      if (node.text && typeof node.text === 'object') walk(node.text, c);
      else if (String(node.text)) out.push([String(node.text), c]);
    }
    if (node.translate !== undefined) {
      out.push([String(node.translate), c]);
      const w = Array.isArray(node.with) ? node.with : node.with ? [node.with] : [];
      for (const e of w) walk(e, c);
    }
    const ex = Array.isArray(node.extra) ? node.extra : node.extra ? [node.extra] : [];
    for (const e of ex) walk(e, c);
  };
  try {
    walk(plainNbt(m), null);
  } catch (e) {
    return [];
  }
  return out;
}

// 一条聊天消息：纯文本 + 颜色片段 + 第一段可点击动作（原版 clickEvent）。
// 服务器的「[点击此处打开签到界面]」这类提示靠 clickEvent 才点得动。
function chatPayload(m) {
  const text = chatText(m);
  const parts = chatParts(m);
  const click = chatClick(m);
  const out = { text, color: parts.length ? parts[0][1] || '#FFFFFF' : '#FFFFFF' };
  if (parts.length) out.parts = parts;
  if (click) out.click = click;
  return out;
}

// 递归找第一个 clickEvent：{action:'run_command'|'open_url'|'suggest_command', value}
function chatClick(m) {
  const seen = new Set();
  const walk = (node, depth) => {
    if (node == null || depth > 8) return null;
    if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return null;
    if (Buffer.isBuffer(node)) return null;
    if (Array.isArray(node)) {
      for (const e of node) {
        const r = walk(e, depth + 1);
        if (r) return r;
      }
      return null;
    }
    if (seen.has(node)) return null;
    seen.add(node);
    const ce = node.clickEvent || node.click_event;
    if (ce && typeof ce === 'object') {
      const action = String(ce.action && ce.action.value !== undefined ? ce.action.value : ce.action || '');
      const value = ce.value !== undefined ? ce.value : ce.command !== undefined ? ce.command : ce.url;
      const v = typeof value === 'object' && value !== null ? value.value : value;
      if (v !== undefined && v !== null && v !== '') return { action, value: String(v) };
    }
    const ex = Array.isArray(node.extra) ? node.extra : node.extra ? [node.extra] : [];
    for (const e of ex) {
      const r = walk(e, depth + 1);
      if (r) return r;
    }
    if (node.text && typeof node.text === 'object') {
      const r = walk(node.text, depth + 1);
      if (r) return r;
    }
    return null;
  };
  try {
    return walk(plainNbt(m), 0);
  } catch (e) {
    return null;
  }
}


// 把 minecraft-protocol 解出的 NBT 树转成普通 JS 值，便于读 show_dialog 的 inputs/actions。
// NBT 节点形如 {type:'compound'|'list'|'string'|'byte'|'int'…, value:...}。
function plainNbt(n) {
  if (n == null || typeof n !== 'object' || Buffer.isBuffer(n)) return n;
  if (Array.isArray(n)) return n.map(plainNbt);
  if (n.type === 'compound') {
    const o = {};
    for (const [k, v] of Object.entries(n.value || {})) o[k] = plainNbt(v);
    return o;
  }
  if (n.type === 'list') return plainNbt(((n.value || {}).value) || []);
  if (n.type === 'string' || n.type === 'json') return plainNbt(n.value);
  if (n.type === 'byteArray' || n.type === 'intArray' || n.type === 'longArray') return n.value;
  if (n.type !== undefined && n.value !== undefined) return plainNbt(n.value); // byte/int/float/long…
  // 无 type 的普通对象（list 里的元素就是这种：字段值是 NBT 节点）：逐字段递归
  const o = {};
  for (const [k, v] of Object.entries(n)) o[k] = plainNbt(v);
  return o;
}
// 取文本组件里的纯文字（NBT 包裹的 chat component：{extra:[{text}], text}）。
function nbtText(n) {
  const p = plainNbt(n);
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object') {
    let s = p.text ? String(p.text) : '';
    const extra = Array.isArray(p.extra) ? p.extra : p.extra ? [p.extra] : [];
    for (const e of extra) s += typeof e === 'string' ? e : (e && e.text ? String(e.text) : '');
    return s;
  }
  return '';
}

// 从 player_info 的皮肤纹理属性里解出真实 profileName。
// Velocity 等代理对部分玩家发空 player.name，但 textures 的 base64 JSON 里带 profileName。
function profileNameFromProps(props) {
  for (const p of (props || [])) {
    if (p && p.name === 'textures' && p.value) {
      try {
        const j = JSON.parse(Buffer.from(p.value, 'base64').toString('utf8'));
        if (j && j.profileName) return String(j.profileName);
      } catch (e) {}
    }
  }
  return null;
}

function dimOf(name) {
  const s = String(name || '').toLowerCase();
  if (s.includes('nether')) return 'nether';
  if (s.includes('end')) return 'end';
  return 'overworld';
}

// 从 "Requires MC 1.8 / 1.21" 或 "Paper 1.21.4" 里挑一个 minecraft-protocol 支持的版本
// 用协议号精确反查版本（minecraft-data 的 d.version.version 就是协议号）
let protoMap = null;
function versionByProtocol(proto) {
  if (!proto) return null;
  if (!protoMap) {
    protoMap = new Map();
    for (const v of mc.supportedVersions) {
      try {
        const d = mcDataOf(v);
        if (d && d.version && d.version.version) protoMap.set(d.version.version, v);
      } catch (e) {}
    }
  }
  return protoMap.get(proto) || null;
}

// 协议号向下取整：取 <= proto 的最大受支持协议号对应的版本。
// 16w 类跨版本服（ViaVersion）会把老协议向上翻译，所以连不上 26.3 时用 26.1 通常可行。
function versionFloor(proto) {
  if (!proto || !protoMap) return null;
  let best = -1;
  for (const p of protoMap.keys()) if (p <= proto && p > best) best = p;
  return best > 0 ? protoMap.get(best) : null;
}

function pickVersion(s) {
  if (!s) return '1.21.4';
  const supported = Object.values(mc.supportedVersions);
  const nums = String(s).match(/\d+\.\d+(\.\d+)?/g) || [];
  // 先找完全匹配的
  for (const n of nums) if (supported.includes(n)) return n;
  // 再找同主次的
  for (const n of nums) {
    const mm = n.match(/^(\d+\.\d+)/);
    if (mm) {
      const hit = supported.filter(v => v.startsWith(mm[1] + '.') || v === mm[1]);
      if (hit.length) return hit.sort().pop();
    }
  }
  return '1.21.4';
}

// 从 BitArray / Buffer 里读 bits
function readBits(data, bitOffset, bits) {
  if (!data) return 0;
  if (typeof data.get === 'function') return data.get(bitOffset / bits | 0) | 0;
  const buf = data;
  let v = 0, got = 0, byte = bitOffset >> 3, shift = bitOffset & 7;
  while (got < bits) {
    const b = buf[byte] || 0;
    v |= ((b >> shift) & 0xff) << got;
    got += 8 - shift;
    shift = 0;
    byte++;
  }
  return v & ((1 << bits) - 1);
}

// 把区块打包成客户端要的二进制帧。
// 必须与 js/net.js 的 onBinary 逐字节对齐（那里是权威）：
//   len u16 | len×u16 调色板 | 仅当 len>1 时 4096×(u8 若 len<=256 否则 u16) 索引
//   | flags u8 | 仅当 flags&1 时 2048B 天光 | 仅当 flags&2 时 2048B 方块光
// 之后 24 段写完，末尾 256B biome。
// 关键：len=1 时没有索引区；flags=0 时没有光照区——多写一个字节后面全错位。
// 光照全交给客户端补（noSky -> 0xF0 满天空光），所以这里 flags 恒为 0。
function packChunkFrame(c) {
  const SECTIONS = 24;
  const parts = [];
  const head = Buffer.alloc(10);
  head[0] = 1; // type: 方块（客户端据此 new Chunk）
  head.writeInt32LE(c.cx | 0, 1);
  head.writeInt32LE(c.cz | 0, 5);
  head[9] = SECTIONS;
  parts.push(head);
  for (let s = 0; s < SECTIONS; s++) {
    const sec = c.sections[s];
    if (!sec || !sec.pal || !sec.pal.length) {
      // 空段：len=1、palette[0]=air(0)、无索引、flags=0 => 共 5 字节
      const b = Buffer.alloc(5);
      b.writeUInt16LE(1, 0);
      b.writeUInt16LE(0, 2);
      b[4] = 0; // flags
      parts.push(b);
      continue;
    }
    const pal = sec.pal, idx = sec.idx;
    const len = pal.length;
    const useU8 = len <= 256;
    const body = Buffer.alloc(2 + len * 2 + (len > 1 ? (useU8 ? 4096 : 8192) : 0) + 1);
    let o = 0;
    body.writeUInt16LE(len, o); o += 2;
    for (let i = 0; i < len; i++) { body.writeUInt16LE(pal[i] & 0xffff, o); o += 2; }
    if (len > 1) {
      if (useU8) { for (let i = 0; i < 4096; i++) body[o + i] = (idx && idx[i] || 0) & 0xff; o += 4096; }
      else { for (let i = 0; i < 4096; i++) { body.writeUInt16LE((idx && idx[i]) || 0, o); o += 2; } }
    }
    body[o] = 0; // flags: 无光照数据，客户端自动补 0xF0 满天空光
    parts.push(body);
  }
  const biome = Buffer.alloc(256); // 全 0 => client 用 VB_BASE
  parts.push(biome);
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// WebSocket + HTTP 服务（共享一个端口：Wispbyte 这类托管只给一个端口）
// ---------------------------------------------------------------------------
function startServer() {
// 健康检查 + 简单首页：托管平台用它判断「还活着」，也方便你打开看状态
const server = http.createServer((req, res) => {
  if (req.url === '/healthz' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok\n');
    return;
  }
  if (req.url === '/' || req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      name: 'opusmc-bridge',
      online: true,
      clients: live,
      maxClients: MAX_CLIENTS,
      allowHosts: allowAnyHost ? '*' : ALLOW_HOSTS
    }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found\n');
});

const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 * 1024 });
server.listen(PORT, HOST, () => {
  LOG('bridge listening on http://' + HOST + ':' + PORT + '  (WS 路径任意，健康检查 /healthz，状态 /status)');
  LOG('ALLOW_HOSTS=' + (ALLOW_HOSTS.join(',') || '*') + '  MAX_CLIENTS=' + MAX_CLIENTS);
});

wss.on('connection', (ws, req) => {
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (live >= MAX_CLIENTS) {
    try { ws.send(JSON.stringify({ t: 'error', msg: '中转已满，稍后再试' })); ws.close(); } catch (e) {}
    return;
  }
  live++;
  LOG('ws from', ip, 'live=' + live);
  let session = null;
  let greeted = false;

  ws.on('message', (raw, isBinary) => {
    if (isBinary) return; // 客户端不发二进制
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }

    // 服务器列表的 ping：{t:'ping', host, port}
    if (m.t === 'ping') {
      if (!hostAllowed(m.host)) {
        ws.send(JSON.stringify({ t: 'error', msg: '不允许连接 ' + m.host }));
        return;
      }
      const t0 = Date.now();
      mc.ping({ host: m.host, port: m.port || 25565, closeTimeout: 6000 }, (err, r) => {
        if (ws.readyState !== 1) return;
        if (err || !r) { ws.send(JSON.stringify({ t: 'ping', online: -1 })); return; }
        ws.send(JSON.stringify({
          t: 'ping',
          online: r.players ? r.players.online : 0,
          max: r.players ? r.players.max : 0,
          version: r.version ? r.version.name : '',
          motd: chatText(r.description).slice(0, 80),
          ms: Date.now() - t0
        }));
      });
      return;
    }

    // 真正要进服务器
    if (m.t === 'hello') {
      if (greeted) return;
      greeted = true;
      // 目标主机两种来源：hello 消息里带（m.host），或 WebSocket URL 查询串
      // （js/mp.js 的 ws() 把 host/port 拼在 ?host=&port= 上）。
      // 必须先合并查询串再判空——否则前端只发查询串时会被误判「没有服务器地址」。
      const u = new URL(req.url, 'ws://x');
      const h = u.searchParams.get('host') || m.host || m.server || '';
      const p = +(u.searchParams.get('port') || m.port || 25565);
      if (!h) {
        ws.send(JSON.stringify({ t: 'error', msg: '没有服务器地址' }));
        ws.close();
        return;
      }
      session = new Session(ws, m);
      session.connect(h, p).catch(e => session.fail('连接失败：' + e.message));
      return;
    }

    if (session) session.onClientMessage(m);
  });

  ws.on('close', () => {
    LOG('ws closed, live=' + (live - 1));
    if (session) session.close(); else live = Math.max(0, live - 1);
  });
  ws.on('error', () => {
    if (session) session.close(); else live = Math.max(0, live - 1);
  });
});

process.on('SIGINT', () => { LOG('bye'); process.exit(0); });
}

// 直接运行时才真正监听端口；被 require 时只导出工具函数（供验证脚本用）
if (require.main === module) startServer();
module.exports = { packChunkFrame, Session, statesFor, pickVersion, versionByProtocol, chatText, chatParts, chatPayload, dimOf };

