/* 连上 Wi-Fi 后，先确认和热点（路由器）之间真的通了，再发请求。见 link_wait.c。 */
#pragma once

/* ping 网关（没有网关就 ping DNS 服务器）：全回就返回；时通时断就接着 ping，最多再等 max_ms；
 * 一个都没回过就当这个网络不回 ping，马上返回。会喂任务看门狗。 */
void link_wait(int max_ms);
