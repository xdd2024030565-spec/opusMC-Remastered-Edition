/* opusMC 联机桥固定地址（可选）
 *
 * 联机需要运行 bridge/server.js 中转。若桥不在默认的「网页同源:8780」位置，
 * 在这里填它的 WebSocket 地址，就不用每次在网址后加 ?proxy= 参数。
 *
 * 当前：国内云主机上的桥，经 Cloudflare **命名隧道**暴露为固定公网域名。
 * 用国内出口是为了能连被按 IP 地域封锁的服务器（如 4U4N），
 * 境外出口（Wispbyte 罗马尼亚、日本节点）连这类服会在握手阶段被断开。
 * 命名隧道地址固定，不会因重启而变化（quick tunnel 的 trycloudflare.com 会变）。
 *   window.MP_PROXY = 'wss://mc.yongjiu.ccwu.cc';
 *
 * 例（局域网直连，HTTP 页面用 ws://）：
 *   window.MP_PROXY = 'ws://192.168.1.5:8780';
 *
 * 留空 = 使用默认（同源 8780），也可临时用网址参数 ?proxy=wss://... 覆盖。
 * 详见 bridge/README.md。
 */
window.MP_PROXY = 'wss://mc.yongjiu.ccwu.cc';
