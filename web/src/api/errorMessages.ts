import { accountErrors } from "../auth/accountRules";
import { nameErrors } from "../lib/fileNames";
import { passwordRuleText, ssidRuleText } from "../settings/network/rules";
import { APIError } from "./client";

export const dropReadMessage = "无法读取拖入的文件";

// Only known product copy reaches the interface. Server/browser messages
// remain diagnostic data on APIError, never the fallback presented to users.
const messages: Record<string, string> = {
  photos_unavailable: "相册暂时不可用：数据卷未就绪，或此设备尚未启用相册",
  videocut_unavailable: "剪辑中心暂不可用，请稍后重试",
  ai_unavailable: "暂时无法识别图片，请稍后再试",
  ...accountErrors,
  ...nameErrors,
  volume_unavailable: "数据卷当前不可用，请检查存储状态后重试",
  source_changed: "源文件在复制期间被修改，请停止写入后重试",
  network_error: "网络连接中断，请检查网络后重试",
  authentication_required: "登录已失效或账号不可用，请重新登录",
  csrf_failed: "登录状态已变化，请刷新页面后重试",
  forbidden: "没有权限执行这项操作",
  not_found: "内容已不存在，请刷新后重试",
  insufficient_storage: "数据卷剩余空间不足",
  validation_failed: "填写的内容不符合要求",
  malformed_response: "服务返回的内容不完整，请稍后重试",
  not_allowed_for_vnas: "没有允许 VNAS 这一步，什么都没有改",
  request_failed: "请求失败，请稍后重试",
  file_unreadable: "无法读取本地文件，可能已被修改、移动或删除",
  destination_changed: "复制期间目标内容已变化，请核对目标文件夹后重试",
};
const domains = {
  phoneHotspot: {
    invalid_ssid: ssidRuleText,
    invalid_password: passwordRuleText,
  },
  imageSearch: {
    unsupported_media_type: "无法读取这张图片，换一张试试",
    too_large: "图片太大，换一张小一些的试试",
    search_expired: "这次图片搜索已过期，请重新载入。",
  },
  photoList: {
    forbidden: "没有权限查看这些照片。",
    not_found: "这个列表已不存在，或你已无法查看。",
    invalid_cursor: "分页状态已失效，请重新载入照片。",
    read_interrupted: "载入中断，请重试。",
  },
  photos: {
    unsupported_media_type: "支持 JPEG、PNG、HEIC 照片与 MP4、MOV 等常见视频",
    too_large: "文件超过导入大小上限：照片 256 MiB，视频 4 GiB",
    media_unavailable: "设备的媒体解码服务暂不可用，请稍后重试",
    media_busy: "设备正在同时转换太多视频，请稍后再试",
    forbidden: "你不能修改这张照片",
    conflict: "名称已存在，或照片状态已经变化",
    validation_failed: "名称无效",
    not_found: "照片或相册已不存在",
    unreadable_media: "视频无法读取，请选择未修改的原件",
    invalid_motion_photo: "动态照片无效：视频须完整且不超过 30 秒",
    interrupted: "相册服务重启，这个文件没有导入完，请重新上传",
  },
  shares: {
    request_id_unavailable: "浏览器无法生成请求标识，请更新浏览器后重试。",
    share_not_found: "找不到这次分享，可能已被删除",
    share_recipient_unavailable: "所选成员的账号当前不可用",
    share_inactive: "分享已到期或已撤回",
    invalid_share_request: "请求无效，请刷新后重试",
    share_request_conflict: "请求与之前的提交不一致，请刷新后重试",
    share_busy: "正在处理的分享任务较多，请稍后重试",
    shares_unavailable: "分享服务暂不可用，请稍后重试",
  },
  transfers: {
    csrf_failed: "登录状态已变化",
    forbidden: "没有写入这个位置的权限",
    not_found: "目标文件夹已不存在",
    name_conflict: "目标位置已有同名文件",
    folder_blocked: "已有同名文件，无法创建文件夹",
    validation_failed: "文件名无效，或 NAS 不接受这个请求",
    file_too_large: "文件大于数据卷可用空间",
    too_many_uploads: "未完成的上传过多",
    upload_engine_unavailable: "上传组件加载失败，请重试。如果仍无法加载，请刷新页面后重新选择文件",
    upload_lost: "NAS 上的上传进度已丢失",
    upload_cancellation_unknown: "找不到取消记录，文件可能已保存，请检查目标文件夹",
    upload_history_missing: "找不到上传记录，文件可能已经保存，请检查目标文件夹",
    upload_result_unknown: "NAS 没有确认保存结果，重试前请检查目标文件夹",
    upload_receipt_failed: "NAS 报告上传失败，重试前请检查目标文件夹",
    upload_creation_unconfirmed: "文件可能已经保存，请检查目标文件夹；确认没有文件后再手动上传",
    service_restarted: "NAS 服务重启，上传需要重新开始",
    expired: "超过一天没有继续，已自动清除",
    not_started: "浏览器没有开始下载，可能被拦截",
    canceled: "已在其他设备上取消",
    archive_changed: "打包时文件发生变化，请等写入结束后重新下载",
    interrupted: "连接中断",
    transfer_state: "传输状态已变化",
    internal_error: "NAS 处理失败",
  },
  backup: {
    forbidden: "没有权限执行这项操作",
    not_found: "快照或文件已不存在，请刷新后重试",
    name_conflict: "目标位置已有同名项目",
    validation_failed: "填写的内容不符合要求",
  },
  trash: {
    forbidden: "只有删除它的人可以恢复或永久删除",
    not_found: "这个项目已不在回收站，请刷新后重试",
    name_conflict: "目标位置已有同名项目",
    validation_failed: "名称不符合要求",
  },
  media: {
    media_unavailable: "影视中心暂时不可用。",
    media_busy: "设备正在为其他人转码，请稍后再试。",
    folders_overlap: "所选文件夹已属于另一个媒体库。",
    name_conflict: "这个文件夹里已经有同名的文件。",
    invalid_name: "名称不能为空，也不能以 . 开头。",
    video_extension_required: "文件名需要保留视频扩展名。",
    show_title_taken: "媒体库里已有同名的剧。",
    show_without_folder: "这部剧没有自己的文件夹，文件名里也没有剧名，请分别重命名各集的片源。",
    forbidden: "你没有权限执行这个操作。",
    not_found: "内容不存在或已被移除。",
  },
  apps: {
    plan_read_timeout: "读取安装计划超时，未提交安装",
    plan_changed: "应用清单已变化，请重新确认安装计划",
    app_busy: "另一个应用正在安装或卸载，请稍候",
    already_installed: "该应用已经安装",
    not_installed: "该应用尚未安装",
    port_in_use: "端口已被占用",
    name_in_use: "容器名已被占用",
    policy_violation: "该应用不符合安装安全策略",
    address_pool_missing: "Docker 尚未配置 A-NAS 网络地址池，暂不能安装会新建网络的应用",
    system_storage_full:
      "系统盘或 Docker 存储空间不足，暂不能安装应用。请在设置概览中查看系统盘空间，卸载不用的应用后重试",
    docker_runtime_outdated: "Docker 或 Docker Compose 版本过旧，无法把应用限制在它的文件夹内，请先升级",
    apps_unavailable: "无法连接容器代理",
  },
  music: { not_found: "内容已不存在", playlist_changed: "歌单已更改，请核对后再操作" },
  nasVideo: {
    validation_failed: "文件名不符合要求，请重新选择视频原片",
    not_found: "原片已移动、已删除或当前无法访问，请重新选择",
    original_unavailable: "原片暂时打不开，请稍后重试",
    forbidden: "当前账号没有读取原片的权限",
    source_changed: "原片已更改，请重新选择",
    too_large: "单段素材不能超过 4 GiB",
    unsupported_media_type: "请使用 MP4 或 MOV 视频",
    unreadable_media: "视频无法读取，请确认原片可播放",
    media_unavailable: "媒体服务暂不可用，请稍后重试",
  },
  videocut: {
    not_found: "作品已不存在",
    not_implemented: "这项功能还在开发中",
    project_state: "作品的状态已经变化，页面已刷新",
    upload_busy: "有作品正在上传，传完再试",
    sample_read_only: "示例作品不能修改",
    too_many_files: "一个作品最多 200 段素材，成片页加的也算在内",
    file_too_large: "单段素材不能超过 4 GB",
    too_many_stars: "最多星标 5 段",
    too_many_projects: "作品已满999个，请先删除一些不要的作品",
    files_unread: "还有素材没读完，读完再开始生成",
    nothing_selected: "至少勾选1段",
    song_unusable: "配乐不可用，请换一首",
    timeline_conflict: "作品在别处改过，已刷新",
    nothing_to_undo: "没有可撤销的修改",
    nothing_to_redo: "没有可重做的修改",
    assistant_unavailable: "没能登记 VNAS 的规划授权，请稍后重试",
    source_changed: "素材引用已更改，请重新选择原片",
    assets_unavailable: "无法使用所选视频，请检查原片是否仍在原处，且你有读取权限",
    conflict: "这次请求和上一次不同，请重试",
    song_too_large: "歌曲超过 100 MiB",
    song_length: "歌曲要在30秒到8分钟之间",
    song_not_ready: "这首歌还没分析完",
    not_audio: "这个文件不是音频",
    media_unavailable: "媒体服务暂不可用，请稍后重试",
  },

  workspace: {
    workspace_unavailable: "共享工作区暂时不可用（数据盘未就绪），请稍后再试",
    workspace_forbidden: "管理员没有让你使用共享工作区",
    page_changed: "页面在你打开之后有了新版本",
    deleted_again: "页面恢复后又被删除过，请核对回收站",
    not_found: "页面或版本已不存在",
    forbidden: "只有上传这个页面的人和管理员能删除它",
    validation_failed: "要上传 UTF-8 编码的 HTML 文件，标题最多 200 个字",
    request_too_large: "页面不能超过 20 MB",
    // Said in the browser before a file is sent (workspace/parts.tsx).
    empty_page: "文件是空的",
    not_utf8: "不是 UTF-8 编码，在编辑器里另存为 UTF-8 再上传",
    agent_token_limit: "每个账号最多连接 20 个 agent，先撤销不用的",
  },
  // The family service serves the to-dos, so its codes name the family; here
  // they name the to-dos.
  todos: {
    family_unavailable: "待办暂时不可用（数据盘未就绪），请稍后再试",
    validation_failed: "填写的内容不符合要求，请检查标题、日期、金额和“谁的”",
    changed: "别人刚改过这件事，已刷新，请再改一次",
    conflict: "这件事已经处理或忽略了，不能再推迟",
    not_found: "这件事已不存在",
  },
  eink: {
    family_unavailable: "墨水屏暂时不可用（数据盘未就绪），请稍后再试",
    validation_failed: "填写的内容不符合要求，名字要 1–6 个字",
    conflict: "已经有一块屏叫这个名字",
    not_found: "这块屏已经移除了",
    forbidden: "只有管理员能管理墨水屏",
  },
  einkVisitor: {
    family_unavailable: "墨水屏暂时不可用（数据盘未就绪），请稍后再试",
    validation_failed: "Wi-Fi 名称最多 32 字节（约 10 个汉字），密码要 8–63 个英文字母、数字或符号",
    forbidden: "只有管理员能管理墨水屏",
  },
  // Listing the screens finds no screen to have been removed: a not_found
  // there means this NAS does not serve them.
  einkList: {
    family_unavailable: "墨水屏暂时不可用（数据盘未就绪），请稍后再试",
    not_found: "这台 NAS 还没有墨水屏功能",
    forbidden: "只有管理员能管理墨水屏",
  },
  webSearch: {
    web_search_disabled: "管理员已关闭网页搜索",
    torrent_search_disabled: "管理员已关闭种子搜索",
    too_many_searches: "搜索太频繁，请稍后再试",
    web_search_unavailable: "网页搜索暂时不可用，请稍后再试",
    invalid_query: "搜索内容为空或太长",
    search_interrupted: "搜索中断，请重试",
  },
  assistantKey: {
    invalid_key: "这不是 DeepSeek 的 API 密钥，请检查后重新粘贴",
    key_refused: "DeepSeek 拒绝了这个密钥，没有保存。请确认粘贴的是 DeepSeek 开放平台的 API 密钥",
    acknowledgement_required: "请先确认同意这些内容发往 DeepSeek",
    assistant_unavailable: "没能完成，请稍后重试",
  },
  systemUpdate: {
    update_busy: "更新正在进行，请等它结束",
    update_not_ready: "更新的状态已经变化，请看页面上的最新状态",
    update_waiting: "数据卷正在转换或有应用正在安装，结束后再试",
    update_unavailable: "更新服务暂时不可用，请稍后重试",
  },
  storage: {
    volume_busy: "数据卷正在转换、分散文件或缺少硬盘，现在不能加入新硬盘。",
    disk_too_small: "这块硬盘比缺少的硬盘小，请换一块容量不小于它的硬盘。",
    replace_one_disk: "更换硬盘时只能选择一块硬盘。",
    invalid_layout: "这个冗余方式与硬盘数量不符。",
    layout_change_unsupported: "由多块硬盘组成的数据卷加入新硬盘时，冗余方式保持不变。",
    layout_too_small: "数据卷上的文件放不进所选的冗余方式，请换一种方式。",
    disk_not_eligible: "这块硬盘不能使用：它可能已被挂载、正被其他阵列使用，或不是 SATA/NVMe 硬盘。",
    plan_state_conflict: "另一个存储计划正在执行，或这个计划已被取消、取代，请等它结束后再试。",
    volume_exists: "设备上已经有一个没有登记的数据卷，可能来自一次没有完成的操作。请重试那次操作来接管它，不要新建。",
    no_conversion: "数据卷已经在转换，或者没有需要转换的内容。",
  },
} satisfies Record<string, Record<string, string>>;
export type ErrorDomain = keyof typeof domains;
export function errorCodeText(code: string, domain?: ErrorDomain): string | undefined {
  const overrides: Record<string, string> | undefined = domain ? domains[domain] : undefined;
  return overrides && Object.hasOwn(overrides, code)
    ? overrides[code]
    : Object.hasOwn(messages, code)
      ? messages[code]
      : undefined;
}
export function errorText(error: unknown, domain?: ErrorDomain): string {
  if (error instanceof DOMException && error.name === "AbortError") return "";
  if (error instanceof TypeError) return messages.network_error;
  if (error instanceof APIError) {
    return (
      errorCodeText(error.code, domain) ??
      (error.status === 401
        ? messages.authentication_required
        : error.status >= 500
          ? "服务暂时不可用，请稍后重试"
          : messages.request_failed)
    );
  }
  return messages.request_failed;
}
