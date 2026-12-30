import { expect, it } from "vitest";

import type { HealthFinding } from "../api.generated";
import { healthyState } from "../test/fixtures";
import { describeFinding } from "./health";

const disks = [
  { ...healthyState.disks[0], id: "disk:hdd", model: "ST500DM002-1BD142", rotational: true },
  { ...healthyState.disks[0], id: "disk:ssd", model: "Acer SSD N3500CN", rotational: false },
  { ...healthyState.disks[0], id: "disk:nameless", model: "" },
];

it.each<[HealthFinding["code"], Partial<HealthFinding>, string, string]>([
  ["disk_failing", { diskId: "disk:hdd" }, "ST500DM002-1BD142 的 SMART 自检未通过", "把重要文件复制到别处"],
  ["disk_failing", { diskId: "disk:gone" }, "一块硬盘的 SMART 自检未通过", "把重要文件复制到别处"],
  ["disk_warning", { diskId: "disk:hdd" }, "ST500DM002-1BD142 报告了需要注意的状况", "状态与温度"],
  ["disk_health_unknown", { diskId: "disk:nameless" }, "读不到一块硬盘的健康信息", "不支持 SMART"],
  ["disk_hot", { diskId: "disk:hdd", value: 57 }, "ST500DM002-1BD142 温度 57 °C，偏高", "机械硬盘最好低于 55 °C"],
  ["disk_hot", { diskId: "disk:ssd", value: 74 }, "Acer SSD N3500CN 温度 74 °C，偏高", "固态硬盘最好低于 70 °C"],
  ["cpu_hot", { value: 93 }, "处理器温度 93 °C，偏高", "散热器和风扇"],
  ["volume_offline", {}, "数据卷没有挂载", "检查数据盘的连接"],
  ["volume_degraded", { value: 1 }, "数据卷缺少 1 块硬盘", "更换硬盘"],
  ["volume_read_only", {}, "数据卷变成了只读", "先备份重要文件"],
  ["volume_full", { value: 96 }, "数据卷已用 96%，新文件会被拒绝", "清理回收站"],
  ["volume_nearly_full", { value: 91 }, "数据卷已用 91%", "清理回收站"],
  ["volume_errors", { value: 3 }, "数据卷记录到 3 次读写或校验错误", "累计次数"],
  ["volume_reconcile_failed", {}, "数据卷的权限与共享设置没能更新", "Host Agent"],
])("words %s %o", (code, fields, title, advice) => {
  const described = describeFinding({ code, severity: "warning", ...fields }, disks);
  expect(described.title).toBe(title);
  expect(described.detail).toContain(advice);
});
