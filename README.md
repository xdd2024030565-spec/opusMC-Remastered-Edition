# opusMC Remastered Edition

> ## 🎮 立即游玩（国内推荐，秒开）：https://opusmc-10h3d8c30u.maozi.io/
>
> 备用线路（GitHub Pages）：https://xdd2024030565-spec.github.io/opusMC-Remastered-Edition/
>
> 两个地址是同一份代码、同一个云端存档，随便用哪个，进度互通。手机 / 电脑浏览器打开即可。首次进入输入存档密码（见下方），之后自动加载云端存档、自动保存。本仓库是个人学习 / 备份用途的游戏还原版。

> **联机（实验性）**：多人游戏界面已改成原版风格的服务器列表，能连接真实的 Minecraft 服务器。但它需要一个运行中的「联机桥」在中间中转（浏览器不能直接开 TCP）——部署与穿透步骤见 [bridge/README.md](bridge/README.md)。桥不在默认位置时，在网页地址后加 `?proxy=wss://你的桥地址/ws` 指定（HTTPS 页面必须 `wss://`）。

网页版 Minecraft（OpusMC / MC EDITION，原名 YYMC）的个人还原版，游戏本体完整保留，**存档完全托管在 GitHub**：进入自动加载云端存档，游玩中自动保存，**本地不留任何存档**，刷新 / 换设备进度都不丢。

## 这是什么

- 原项目：B 站 UP「土豆味小哲」用 Claude Opus 开发的网页版 MC（2026-11 从 B 站下架）。
- 游戏本体取自 2026-11-14 的最新开源镜像 `cswfwm/opusmc-web`（含原版 11-04 之后全部 bug 修复），并拆成「小首页 + 真实 js/ 目录 + 真实 mods/ 目录」的结构——首页只有 116KB，不再内联 24MB 数据块，手机不会卡在红色加载页。
- 只改造存档层与登录方式，游戏玩法、材质、手感、模组内容与原网页版一致。
- 原项目说明见 [ORIGINAL_README.md](ORIGINAL_README.md)。

## 内置模组

| 模组 | 说明 |
| --- | --- |
| 匠魂 Tinkers' Construct | 匠魂工具系统（141 个文件，含手册、冶炼炉、精灵图） |
| 农夫乐事 Farmer's Delight | 厨具、作物、食物（40 个文件，含音效） |
| 连锁挖矿 Veinminer | 挖一个方块挖掉整条矿脉 |
| 夜视 Night Vision | 可开关的夜视效果 |
| 移动光源 Dynamic Lights | 手持光源实时照亮周围 |
| 沉浸盔甲 Immersive Armor | 10 套材料 × 4 件 = 40 件盔甲，含专属穿戴层外观 |
| 匠魂教程地图 / 农夫乐事教程地图 | 打开即玩的示范世界 |

模组贴图与音效全部走真实文件路径（`mods/<id>/textures|sounds`），地形生成与区块网格化的 Web Worker 也会加载模组数据，所以模组方块在世界里显示正常、不会缺面。

## 登录（存档密码）

游戏**不再使用 GitHub token、B站登录、识别码或离线账号**。入口统一为一个存档密码框：

1. 打开游戏页面（上方游玩链接），首次会弹出「登录 · 云端存档」。
2. 输入站点管理员告知的存档密码，点「登录并进入」。
3. 验证通过后自动从云端载入存档并进入游戏；密码错误无法进入，可重试。

- 密码只保存在当前浏览器 `localStorage` 的 `opusmc_remastered_password` 键里，**真实 GitHub token 永远只在 Cloudflare Worker 服务端**，浏览器接触不到。
- 密码验证在 Cloudflare Worker 完成（SHA-256 定长比较）；密码错误返回 401，前端不允许进入。
- 登录态只在本页内存中，**刷新页面需重新验证密码**（但密码已记住时自动静默验证，无感进入）。
- 游戏内的「登录」入口（左上角 / 选项 → 账号）也走同一个密码框，用于更换密码。

## 云端存档（核心）

| 行为 | 说明 |
| --- | --- |
| 进入游戏 | 自动从云端拉取存档并载入；**拉不到就不让进**（fail-closed），避免在错误状态上继续玩 |
| 游玩中 | 存档变更约 3 秒内写入本地 WAL；有实质变化且距上次推送 ≥ 90 秒才推云端 |
| 立即推送 | 退出世界、切后台、关页面时强制推送一次 |
| 本地 | IndexedDB WAL 保存「未推送的进度」，崩溃 / 断网 / 刷新后可恢复 |
| 上传/下载按钮 | **没有**——全自动，进度以云端为准 |

**存储链路**：浏览器 → Cloudflare Worker（校验密码）→ **Cloudflare KV**。

- 云端**只有一份存档**（KV 键 `main`），覆盖写，**不产生历史堆积**（旧版走 GitHub Contents API，每次保存新增一个 commit，一天可达数百个）。
- 存档格式：JSON → deflate → hex 文本，整体作为 KV 值。当前约 8 MB JSON / 1.4 MB 压缩。
- **版本号 CAS**：每次写入带 `baseVersion`，与云端一致才允许写，成功后 `version + 1`；不一致返回 409，前端重新对齐而不是覆盖。
- **内容未变不写**：推送前先算内容哈希，与上次成功推送一致就跳过，不浪费 KV 写入额度。
- KV 免费额度为每天 1000 次写；90 秒最小间隔 + 变化驱动，正常游玩一天约 200 次，余量充足。

**为什么不按区块分键存储**：KV 按「键」计费写入，一次保存若拆成 11 个键（区块 + manifest），免费额度一天只够存 90 次；单键整包同样是「一次保存一次写」，额度利用率高一个数量级。区块级哈希仍保留，用于判定「这次到底有没有变化」。

**本地 WAL**：IndexedDB 库 `opusmc-wal`，记录 `baseVersion` + 未推送的完整快照。启动时若云端版本与 WAL 的 `baseVersion` 一致，就把本地增量重放回内存（无感恢复）；若云端已被别的设备推进，则把本地内容另存到 `localStorage.opusmc_pending_recovery` 供人工找回，**不自动合并、不静默丢弃**。

## 世界管理

在「选择世界」界面可以：

- **编辑世界**：改名（随时可改）、切换游戏模式（生存 / 创造 / 旁观）、调整难度、开关「允许命令」。
  - 和原版一致：**没有开启「允许命令」时，游戏模式与难度是锁定的**（会提示原因）；极限模式下两者都锁死。「允许命令」本身在极限模式下也不能开。
  - 世界正在游玩中时改这几项，保存后立即生效。
- **删除世界**：**三次确认**（继续 → 我确定 → 永久删除）才会真正删除。
  - 如果删掉了最后一个世界，云端 `saves/main.json` 会**一并删除**（否则下次进入又会把旧进度拉回来，等于没删）。
  - 只要还剩至少一个世界，云端存档就保留，只删除该世界的方块与元数据。

## 打开游戏

- 国内（推荐，帽子云 CDN）：<https://opusmc-10h3d8c30u.maozi.io/>
- 备用（GitHub Pages）：<https://xdd2024030565-spec.github.io/opusMC-Remastered-Edition/>
- 本地：在本目录起一个静态服务器，例如 `python3 -m http.server 8080`，浏览器访问 `http://localhost:8080/`。

> 目录结构：`index.html`（小首页）+ `js/`（97 个游戏脚本，含 `cloud-github.js` 云存档层）+ `mods/`（8 个模组）。首页用真实的 `<script src>` 逐个加载，方便浏览器缓存与压缩传输。

> 注意：需要通过 http(s) 打开（`file://` 下浏览器会拒绝跨域存档 API）。

## 操作

与网页版 MC 一致：WASD 移动、空格跳跃、鼠标左键破坏 / 右键放置、E 背包、Esc 菜单。手机端用屏幕触控（游戏内自带虚拟按键）。

## 管理员：部署与维护

- 站点：帽子云（`opusmc-10h3d8c30u.maozi.io`，导入本仓库 `main` 分支，国内 CDN 加速，推送自动重建）+ GitHub Pages（`xdd2024030565-spec.github.io/opusMC-Remastered-Edition/`，备用）。两者同一份代码、同一云端存档。
- 帽子云保存密码后不需要重复配置：GitHub 仓库授权后推送即自动部署。
- 存档代理：Cloudflare Worker `opusmc-save`，绑定 KV 命名空间 `opusmc-save`（键空间见 `worker.js` 的 `FILES`），路由 `yongjiu.ccwu.cc/opusmc-save/*`。Worker 源码见 [worker/worker.js](worker/worker.js)，**不含任何明文凭据**（密码与 KV 绑定走 Worker 环境变量 / binding）。
- 部署：`POST /accounts/{id}/workers/scripts/opusmc-save`（multipart，`metadata` 里声明 `kv_namespace` 绑定 `SAVE_KV`）。
- 更新密码：在 Worker 设置里改 `SAVE_PASSWORD` 环境变量即可，前端无需改动。
- 存档已不再经过 GitHub，**GitHub token 不再需要**；`saves/` 目录已从仓库移除（见下）。

## 隐私提示

存档保存在 Cloudflare KV 中，**不再进入本公开仓库**，任何人无法通过 GitHub 直接下载。仓库历史上曾有 `saves/` 目录（旧方案遗留），现已移除并加入 `.gitignore`。
