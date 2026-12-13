# opusMC Remastered Edition

> ## 🎮 立即游玩（推荐，最快）：https://opusmc.yongjiu.ccwu.cc/
>
> 备用线路 1（帽子云 CDN）：https://opusmc-10h3d8c30u.maozi.io/
> 备用线路 2（GitHub Pages）：https://xdd2024030565-spec.github.io/opusMC-Remastered-Edition/
>
> 三个地址是同一份代码、同一个云端存档，随便用哪个，进度互通。手机 / 电脑浏览器打开即可。首次进入输入存档密码（见下方），之后自动加载云端存档、自动保存。本仓库是个人学习 / 备份用途的游戏还原版。

> **联机（实验性）**：多人游戏界面已改成原版风格的服务器列表，能连接真实的 Minecraft 服务器。但它需要一个运行中的「联机桥」在中间中转（浏览器不能直接开 TCP）——部署与穿透步骤见 [bridge/README.md](bridge/README.md)。桥不在默认位置时，在网页地址后加 `?proxy=wss://你的桥地址/ws` 指定（HTTPS 页面必须 `wss://`）。
>
> **多版本自动适配**：桥按目标服务器的协议号自动选版（支持 1.7 ~ 26.1，共 30 个版本），高于上限的协议（如 26.3）自动向下取整到 26.1，交由服务器端的 ViaVersion 翻译；区块解码按版本试错（1.8~1.16 传 bitMap、1.18+ 用 256 高），并统一映射到客户端的 384 高坐标系。实测可进 `mc.gamster.org` 等离线服（正版验证服需微软账号，不支持）。默认公网桥 `wss://mc.yongjiu.ccwu.cc`（国内云主机出口，经 Cloudflare 命名隧道暴露，地址固定）。

网页版 Minecraft（OpusMC / MC EDITION，原名 YYMC）的个人还原版，游戏本体完整保留，**存档完全托管在云端**：进入自动加载云端存档，游玩中自动保存，**本地不留任何存档**，刷新 / 换设备进度都不丢。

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

- 密码只保存在当前浏览器 `localStorage` 的 `opusmc_remastered_password` 键里，**服务端密码只存在于 Cloudflare Worker 的 secret（`SAVE_PASSWORD`）**，浏览器与仓库里都没有明文。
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
| 保存提示 | 走游戏内**消息栏**（和原版聊天栏同一处），不是网页浮层：自动保存前 10 秒逐秒倒数「自动保存将在 N 秒后进行」，存完显示「世界已保存 · 下次自动保存 45 秒后」，由改动触发的推送显示「已同步到云端 · vN」 |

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
  - 如果删掉了最后一个世界，云端存档（KV 键 `main`）会**一并删除**（否则下次进入又会把旧进度拉回来，等于没删）。
  - 只要还剩至少一个世界，云端存档就保留，只删除该世界的方块与元数据。

## 打开游戏

- 推荐（Cloudflare Pages，brotli 压缩 + HTTP/2，国内实测 8~25 秒进游戏）：<https://opusmc.yongjiu.ccwu.cc/>
- 备用 1（帽子云 CDN，未压缩，约 60 秒）：<https://opusmc-10h3d8c30u.maozi.io/>
- 备用 2（GitHub Pages）：<https://xdd2024030565-spec.github.io/opusMC-Remastered-Edition/>
- 本地：在本目录起一个静态服务器，例如 `python3 -m http.server 8080`，浏览器访问 `http://localhost:8080/`。

> 目录结构：`index.html`（小首页）+ `js/`（97 个游戏脚本，含 `cloud-github.js` 云存档层）+ `mods/`（8 个模组）。首页用真实的 `<script src>` 逐个加载，方便浏览器缓存与压缩传输。

> 注意：需要通过 http(s) 打开（`file://` 下浏览器会拒绝跨域存档 API）。

## 操作

与网页版 MC 一致：WASD 移动、空格跳跃、鼠标左键破坏 / 右键放置、E 背包、Esc 菜单。手机端用屏幕触控（游戏内自带虚拟按键）。

## 管理员：部署与维护

- 站点（三份，同一份代码 + 同一云端存档）：
  - **Cloudflare Pages**：`opusmc` 项目，自定义域 `opusmc.yongjiu.ccwu.cc`（CNAME 到 `opusmc-9b2.pages.dev`，已代理）。**不会跟随 git 推送自动部署**，需要手动上传（见下）。
  - 帽子云：`opusmc-10h3d8c30u.maozi.io`，导入本仓库 `main` 分支，推送后约 45 秒自动重建。
  - GitHub Pages：`xdd2024030565-spec.github.io/opusMC-Remastered-Edition/`。
- **CF Pages 手动部署**（三份站点里唯一需要手动的一步）：Cloudflare Pages 的直传接口要分三步，不能一次把文件塞进部署请求：
  1. `GET /accounts/{id}/pages/projects/opusmc/upload-token` 拿 `jwt`；
  2. 用该 `jwt` 调 `POST /pages/assets/check-missing`（body `{"hashes":[...]}`）和 `POST /pages/assets/upload`（body 是 `[{key,value,metadata:{contentType},base64:true}]`，每批 ≤ 40 MB）；
  3. 最后用 **API token** 调 `POST /accounts/{id}/pages/projects/opusmc/deployments`，multipart 只带 `manifest` 字段（`{"/路径": hash}`）。
  - 踩坑：漏掉第 2 步会返回 500、站点空白 —— 文件必须先进 Pages 资源库，再引用。
- 帽子云不动：GitHub 仓库授权后推送即自动部署。
- 存档代理：Cloudflare Worker `opusmc-save`，绑定 KV 命名空间 `opusmc-save`（键空间见 `worker.js` 的 `FILES`），路由 `yongjiu.ccwu.cc/opusmc-save/*`。Worker 源码见 [worker/worker.js](worker/worker.js)，**不含任何明文凭据**（密码与 KV 绑定走 Worker 环境变量 / binding）。
- 部署：`POST /accounts/{id}/workers/scripts/opusmc-save`（multipart，`metadata` 里声明 `kv_namespace` 绑定 `SAVE_KV`）。
- 更新密码：在 Worker 设置里改 `SAVE_PASSWORD` 环境变量即可，前端无需改动。
- 存档已不再经过 GitHub，**GitHub token 不再需要**；`saves/` 目录已从仓库移除（见下）。

## 更新记录

| 日期 | 内容 |
| --- | --- |
| 2026-12-13 | 联机加载阶段显示服务器发来的**大标题与聊天**（此前只在进入世界后绘制，4U4N 这类服务器的绿色「已登录成功」和「单击左键以加入」根本看不到）；加载中点击鼠标左键会向服务器**发一次挥手**（`swing`），服大厅门禁因此能点进去；主标题与副标题各自计时，标题清除后副标题不再被一并清掉；等待文字改成底部细条（「服务器尚未发送区块：标题提示点击左键时请点一下」） |
| 2026-12-13 | 联机桥 1.1.1：按坐标读取每个方块，避免整段重复首格；修正含水等布尔属性、客户端命名空间匹配、心跳分流。标题和聊天保留颜色，打开聊天后按文字片段点击，建议命令仅填入输入框。更新桥时需安装依赖并重启；在 `bridge` 目录执行 `node test-terrain.js` 可逐格校验五种协议的模拟区块。 |
| 2026-12-13 | 修复「从服务器列表点进去连不上、进度条一直不动最后失败」：这条路径原先**不传服务器登录密码**，桥遇到登录/注册弹窗时无密码可填，只能停在弹窗上（桥日志 `show_dialog: 注册` → `no password configured`）。现在「编辑服务器」里新增**服务器登录密码**输入框，密码随条目保存并在加入时带给桥。同时桥端新增 **25 秒登录看门狗**（`LOGIN_TIMEOUT_MS` 可调），超时主动回报原因而不是静默卡住；客户端把中转发来的 `error` 从「只写控制台」改为**弹窗显示具体原因**（需要登录 / 连接超时 / 中转不可达） |
| 2026-12-13 | `js/mp-config.js` 改为不缓存（新增 `_headers`，`no-cache, no-store`），并在 `index.html` 引用上加版本号：此前该文件被缓存 4 小时，换隧道后手机仍在用已失效的旧地址，表现同样是「进度条不动」 |
| 2026-12-13 | 联机桥改用 **Cloudflare 命名隧道**（`mc.yongjiu.ccwu.cc`），地址固定不会随重启变化；此前用 quick tunnel 的 `trycloudflare.com` 临时域名，重启即变且会被 429 限流。隧道 ingress 指向本机 `127.0.0.1:8799`，DNS 为 CNAME 到 `<tunnel-id>.cfargotunnel.com` |
| 2026-12-13 | 联机桥默认地址改到**国内出口**：`wss://opusmc.wisp.uno`（罗马尼亚）连不上被按 IP 地域封锁的服务器（如 4U4N，configuration 阶段直接断 TCP、连 kick 都不发），改用国内云主机 + Cloudflare Tunnel 暴露。实测同一账号经新桥连 4U4N 收到 330 个区块帧，与本机直连一致 |
| 2026-12-12 | 联机桥支持带登录弹窗的服务器：configuration 阶段自动填密码并点登录（LoginPool / AuthMe，密码走 `MC_PASSWORD`/`MC_PASSWORDS`/hello 字段，不入库）；自动应对「单击左键加入」大厅门禁（代发一次挥手才加载区块）；补 1.20.5+ 传送确认 `teleport_confirm`。实测 `4u4n.qiunaruto.top` 可进世界、地形正常显示 |
| 2026-12-12 | 联机界面新增「地址\|密码」写法：在服务器地址框填 `4u4n.qiunaruto.top\|你的密码` 即可连需要登录弹窗的服；密码只随本次连接的 `hello` 送到桥，**不写入服务器列表、不进地址历史、不进云存档**。桥端选按钮改为优先「登录」再「注册」，老账号不会被误点注册 |
| 2026-12-06 | 修复 1.8.x 老服务器无法看到地形：1.8 用 `map_chunk_bulk` 批量区块包（1.9+ 才是单块 `map_chunk`），桥新增批量包拆分与解码，段平移到客户端 gen2 坐标系；实测 1.8.8/1.12.2/1.16.5/1.20.1 均可正常收到区块 |
| 2026-12-06 | 修复服务端蜡制铜门物品图标缺失（`i_waxed_*` 回落到未蜡制贴图，外观本就相同）；修复音频 `EncodingError`：本地版无音频文件时不再请求注定 404 的路径，改由振荡器合成音效兜底，消除控制台报错 |
| 2026-12-06 | 修复联机实体渲染：1.21.4+ 的 `spawn_entity` 是通用包，只把玩家发成玩家（否则满屏实体名字变成 entityId 数字串）；玩家名为空时从皮肤纹理的 `profileName` 解出真名（Velocity 代理隐藏玩家）；修正 1.9+ 坐标由定点数改为 double 的解析 |
| 2026-12-06 | 联机桥多版本升级：按协议号自动选版（1.7~26.1）、高协议向下取整、区块多策略解码 + 段映射修复 1.18+ 与老版本地形、新增 `spawn_entity`/玩家名缓存/聊天文本兼容；公网桥 `opusmc.wisp.uno` 已更新部署 |
| 2026-12-06 | 新增 Cloudflare Pages 站点 `opusmc.yongjiu.ccwu.cc`（brotli + HTTP/2，实测加载 8~25 秒，对比帽子云约 60 秒）；三个站点共用同一云端存档 |
| 2026-12-05 | 云存档改为 Cloudflare KV 单键覆盖 + 版本号 CAS + 本地 WAL 兜底；`saves/` 移出仓库 |
| 2026-12-05 | 打开世界不再整页重载（离线包下直接进世界，红色启动页不再重走一遍）；移除页面上的 AI 生成标识；修复世界改名后列表不刷新；保存提示改为游戏内消息栏（倒计时 / 下次保存时间 / 改动驱动同步） |

## 隐私提示

存档保存在 Cloudflare KV 中，**不再进入本公开仓库**，任何人无法通过 GitHub 直接下载。仓库历史上曾有 `saves/` 目录（旧方案遗留），现已移除并加入 `.gitignore`。
