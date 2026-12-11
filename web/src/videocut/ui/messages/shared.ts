// Sentences more than one page says, and the shell's own.
export const shared = {
  // The transfer center's name for Venus's uploads (#780).
  uploadLabel: "剪辑 · 素材",
  noLibrary: "没有找到你的个人图库",
  uploadCanceled: "素材的上传已取消",
  uploadFailed: "素材没能传进相册",
  // Why the upload does not move while it waits on its own: the transfer
  // queue's holds, or the member paused it (#719 review).
  uploadHeld: {
    space: "相册所在的硬盘空间不足，素材上传已暂停，腾出空间后自动继续",
    volume: "相册所在的硬盘暂时不可用，恢复后自动继续上传素材",
    offline: "网络已断开，恢复后自动继续上传素材",
    session: "登录已过期，重新登录后自动继续上传素材",
    paused: "素材的上传已在传输中心暂停，点“继续”后接着传",
  },
  uploadRetrying: (why: string) => `素材上传遇到问题，正在重试：${why}`,
  title: "剪辑中心",
  back: "返回",
  exitFullScreen: "退出全屏",
  download: "下载",
  workGone: "作品已不存在",
  loadFailed: "没能读取作品",
  busy: "上一步还在处理",
  readOnly: "导出中，暂不能修改",
  sampleReadOnly: "示例作品不能修改",
  retry: "重试",
  cancel: "取消",
  close: "关闭",
  loading: "正在读取…",
  tooManyRetries: "多次失败，请联系我们",
  queued: "排队中 · 上一条完成后自动开始",
  // The days of a trip (lib/days.ts, the prepare page's days). The server
  // names projects in the same words (domain.VenusName): change both.
  unknownDay: "未知日期",
  dayCount: (n: number) => `${n}天`,
  dayRange: (first: string, last: string) => `${first}至${last}`,
  dayList: (days: readonly string[]) => days.join("、"),
  // Why making the film failed (M5-3), and why an export did (M9-4).
  failure: {
    busy: "服务繁忙",
    corrupt_file: "文件损坏",
    too_few_assets: "素材不足",
    service_down: "服务中断",
    planning_failed: "VNAS 规划未完成",
  },
  // The reason said instead where the failure's cause tells more: DeepSeek
  // refused VNAS's key is not 服务中断, which a retry may mend (#952 b).
  failureCauseReason: { vnas_key_refused: "VNAS 密钥无效" },
  exportFailureReason: {
    busy: "服务繁忙",
    no_space: "空间不足",
    render_failed: "渲染失败",
  },
} as const;
