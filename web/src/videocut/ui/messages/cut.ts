// The film page (M5–M9).
export const cut = {
  inspector: "检查器",
  // The inspector's head while the film is made, under 1200 wide (PRD M6-6;
  // PRD and the prototype call the panel M5-2 生成设置). Wider, M5-2 says it.
  makingInspector: "生成设置",
  playhead: "播放头",
  shot: (slot: number) => `镜头 ${slot}`,
  // After 镜头 N in 分镜's head: the part it is in (the prototype's .clip-sub).
  shotPart: (part: string) => ` · ${part}`,
  shotsAfterGenerating: "生成完成后出现",
  // The top bar: the film's length after its name, once it is made (M6-6),
  // and the line under it while the network is down (PRD A.2).
  topBarLength: (length: string) => `· ${length}`,
  offline: "网络中断，请重试",
  // The player (M6-1): the transport row, the shot under the picture, and
  // a shot whose video has not loaded, or failed to in 10 seconds.
  player: "播放器",
  transport: "播放控制",
  play: "播放",
  pause: "暂停",
  fullScreen: "全屏",
  pictureLoading: "加载中",
  pictureFailed: "这段画面加载失败",
  // A toast: the song could not be played, and the film paused (the user's default of 12-04).
  songFailed: "音乐播放失败",
  playingShot: (part: string, slot: number) => `${part} · 镜头 ${slot}`,
  // The shot track (M6-2).
  shotTrack: "镜头轨",
  // The shot track's label in the tracks' left column (the prototype's .tl-lbl).
  shots: "镜头",
  shotCount: (n: number) => `${n} 个镜头`,
  // A part is named by the song's section it is cut from, numbered where the
  // section comes more than once (the user's ask of 12-08).
  sections: { intro: "前奏", verse: "主歌", chorus: "副歌", outro: "尾奏" },
  partName: (section: string, n?: number) => (n === undefined ? section : `${section} ${n}`),
  partSummary: "段落描述",
  fewAssets: "素材较少，成片可能重复",
  // The film's pictures were chosen by a model that saw them
  // (docs/specs/venus-pick-by-pictures.md): too few good ones for the length
  // asked for, or for even the shortest.
  shortened: "好看的画面不够，已改成较短的版本",
  fewGoodPictures: "好看的画面较少",
  slow: "比预计慢，仍在处理",
  // 生成中 (M5-1): the three bars, then the estimate line's three parts,
  // joined by · as the spec and the prepare page write them (12-06).
  makingBars: { upload: "上传", analysis: "分析", generate: "生成" },
  makingCount: (done: number, of: number) => `${done} / ${of}`,
  makingPercent: (percent: number) => `${percent}%`,
  // The generate bar before arranging starts (the contract's percent absent).
  makingNotYet: "—",
  // What is happening now, under the bars (the user's ask of 12-08).
  makingNow: {
    uploading: (n: number, of: number) => `正在上传第 ${n} 段，共 ${of} 段`,
    analysing: "正在识别画面内容",
    planning: "正在挑选镜头、对齐音乐节拍",
    arranging: "正在拼接成片",
  },
  makingMinutes: (minutes: number) => `约${minutes}分钟`,
  makingThen: "上传完成后自动分析和生成",
  makingKeepOpen: "上传期间请勿关闭页面",
  makingStage: {
    waiting_vnas: "正在等待 VNAS",
    picking: "正在挑选画面",
    planning: "正在排片",
    arranging: "正在拼接成片",
  },
  // 生成失败 (M5-3), as the prototype's #wait-fail: the reason after it.
  makingFailed: (reason: string) => `生成失败 · ${reason}`,
  // What else 服务中断 says when DeepSeek refused VNAS's key: only an
  // administrator mends it (#952 P0-9; not in PRD 附录 A).
  failureCause: { vnas_key_refused: "VNAS 的密钥无效，请管理员在“设置 → VNAS”中检查后重试" },
  backToPrepare: "回准备页",
  // 生成设置 (M5-2), the prototype's five rows and the grey line under them.
  makingSettings: {
    song: "配乐",
    aspect: "比例",
    length: "成片长度",
    style: "剪辑风格",
    files: "素材",
    songLength: (length: string) => `· ${length}`,
    filmLength: (length: string) => `主歌 + 副歌 · 约 ${length}`,
    // Before the song's analysis gives the length (the prepare page's words).
    filmLengthPending: "主歌 + 副歌 · 分析后得出",
    // The member's words, cut after 12 characters as the prototype's startGen does.
    custom: (text: string, cut: boolean) => `自定义：${text}${cut ? "…" : ""}`,
    // A preset with the member's words after it, cut the same way (12-06).
    preset: (name: string, text: string, cut: boolean) => `${name} · ${text}${cut ? "…" : ""}`,
    filesUnit: "段",
    none: "—",
    note: "生成开始后不能改设置；要改请回开始页新建作品",
  },
  generated: "生成完成",
  skipped: (count: number) => `${count} 段无法分析，已跳过`,
  pickShotFirst: "先在时间轴上点一个镜头",
  // 生成中 once the server put the song before in place of an unusable
  // imported one (PRD v0.5 3.4).
  songReplaced: (title: string) => `导入的歌识别不到节拍，已改用「${title}」`,
  notMade: "成片生成后才能修改",
  status: { generating: "生成中", failed: "生成失败" },
  // 撤销、重做与刷新 (M6-5): the top bar's three icons, their toasts (PRD A.3).
  undone: "已撤销",
  undo: "撤销",
  redo: "重做",
  redone: "已重做",
  refresh: "刷新",
  refreshed: "已刷新",
  nothingToUndo: "没有可撤销的修改",
  nothingToRedo: "没有可重做的修改",
  // 段落总览与换序 (M6-3): the row's label (the prototype's .tl-lbl and
  // .segchips), the tool row's hint, and the anchors a swap could not keep.
  parts: "段落",
  dragPartsHint: "拖段落块换顺序",
  anchorsLeftOut: (n: number) => `${n}个改过的镜头没有放下`,
  // Slots a swap filled from another part of their videos, for want of
  // candidates (spec M6-3, the user's decision of 12-03; 待产品确认: PRD A.3 has no line).
  unfilled: (n: number) => `${n} 个镜头没有补到新素材，可以搜索或添加素材替换`,
  // 调整入点 (M7-2): the prototype's label and 源素材 0:14; a video shorter than its slot is slowed.
  inPoint: "调整入点",
  sourceLength: (length: string) => `源素材 ${length}`,
  sourceSlowed: (seconds: string) => `源素材只有 ${seconds} 秒，已放慢`,
  // 删除镜头 (M7-3).
  deleteShot: "删除",
  deleteNote: "删除后自动补入下一候选，总时长不变",
  noneToFill: "没有候选可补，试试搜索或添加素材",
  thisShot: "分镜",
  candidates: "候选片段",
  candidate: (n: number) => `候选 ${n}`,
  // No candidate left, as the prototype writes it: 搜索 is a link to 助手.
  noCandidates: { before: "没有更多候选，试试", search: "搜索", after: "或添加素材" },
  candidatesFailed: "没能读取候选片段",
  // 添加素材 (M7-4): the button under the candidates and its dialog, in the
  // prototype's words (#dlg-add, renderAddLib); its two tabs are 已导入素材
  // and 本机文件.
  addFootage: "添加素材",
  // 本机文件 (M7-4): the prototype's drop zone and hint (#add-file), what
  // the shot card shows meanwhile, its ×, and PRD A.3's line for an upload
  // interrupted.
  localFiles: "本机文件",
  dropFootage: "拖放视频或文件夹到此处，或点击选择",
  placeAfterUpload: "上传并分析后自动放进镜头",
  shotUploading: "上传中",
  shotAnalysing: "分析中",
  cancelUpload: (slot: number) => `取消镜头 ${slot} 的上传`,
  footageInterrupted: "素材上传中断，已恢复原镜头",
  // The slot was changed while the video uploaded: it is not put in, and
  // stays in 已导入素材 (docs/specs/venus.md#镜头操作, 默认做法; the words
  // are 待产品确认: PRD A.3 has no line).
  footageKept: (slot: number) => `镜头 ${slot} 已改过，新素材留在已导入素材里`,
  placeInto: (slot: number, part: string) => `放进镜头 ${slot} · ${part}`,
  importedFootage: "已导入素材",
  importedByDay: "这趟已导入的素材，按天",
  importedFailed: "没能读取已导入素材",
  footageCount: (n: number) => `${n} 段`,
  footageItem: (day: string, n: number) => `${day} 第 ${n} 段`,
  // A video whose preview proxy could not be made: listed, greyed, not put in (#848, 12-06).
  unpreviewable: "无法预览",
  footageUnpreviewable: (day: string, n: number) => `${day} 第 ${n} 段，无法预览`,
  // A video a shot of the film already uses: listed and may be put in, marked
  // so (#952 P2-4; the words are 待产品确认: PRD A.3 has no line).
  footageUsed: "已在片中",
  footageUsedItem: (day: string, n: number) => `${day} 第 ${n} 段，已在片中`,
  // A day's videos past the first five: the tile, and what a click on it shows.
  footageMoreCount: (n: number) => `+${n}`,
  footageMore: (day: string, n: number) => `${day} 还有 ${n} 段，展开`,
  bars: (n: number) => `${n} 小节`,
  // The inspector's tabs (M8-1); 分镜 is thisShot. Under 1200 wide its head
  // has the tab's name and 收起; 处理中 shows there after a second (M7).
  assistant: "助手",
  collapse: "收起",
  processing: "处理中",
  exportProgress: "导出进度",
  // The top bar's 导出 (M9-1) and the line left of 反馈 while it exports
  // (M9-2), spaced as the prototype writes them; from 约 on the line shows
  // 1024 wide and more, 约 only once there is an estimate (用户 12-04).
  export: "导出",
  exporting: "导出中",
  exportingLine: "正在导出 1080p",
  exportMinutes: (minutes: number) => ` · 约 ${minutes} 分钟`,
  exportReadOnly: " · 导出期间不能修改",
  // 导出 greyed while a shot's own video is uploading (M7-4, A.5), as a tooltip.
  footageUploading: "有素材在上传",
  // 下载 left of 导出 once exported: its tooltip, and the toast a click shows (the prototype's).
  downloadAgain: "重新下载已导出的文件",
  downloading: (name: string) => `开始下载 ${name}.mp4`,
  // Where 反馈 was opened from, filled in after the work's name (PRD M9-3).
  cutFeedbackSource: "成片页",
  // A toast that always offers the download: a browser may block it without a word (M9-1).
  exported: (size?: string) => `已导出，正在下载到浏览器默认位置 · 1080p${size ? ` · ${size}` : ""}`,
  downloadHere: "点此下载",
  exportFailed: "导出失败",
  // The assistant (M8): its panel, the sentence each kind of reply is written
  // in (the prototype's where it has one, else PRD appendix A.3, word for
  // word; the server sends only the kind),
  // and the rating under each reply (M8-7). {标签} is the project's tag.
  chat: {
    title: "AI 助手",
    log: "对话",
    // {标签} before the project has its own (PRD M8-1).
    defaultTag: "海",
    greeting: (tag: string) => `可以帮你找片段，或告诉你某个镜头的拍摄信息。例如：找一段有${tag}的 / 这段是哪天拍的`,
    placeholder: "找片段，或问镜头信息",
    waitingPlaceholder: "处理中…",
    exportingPlaceholder: "导出完成后可用",
    input: "向 AI 助手提问",
    send: "发送",
    target: (slot: number) => `针对第 ${slot} 镜`,
    untarget: "取消选中",
    // A group of results: its keyword and how many, and what a click does (the prototype's line).
    group: (keyword: string, n: number) => `${keyword} ${n}`,
    clickToReplace: (slot: number) => `点击替换镜头 ${slot}`,
    dragToReplace: "拖到想替换的镜头",
    result: (n: number) => `结果 ${n}`,
    // A click on a result with no shot selected (A.3 候选与镜头).
    dragHint: "拖到想替换的镜头上",
    noneFound: "没有找到相关片段",
    searchUnavailable: "搜索暂不可用，稍后再试",
    timeout: "搜索超时，请再发一次",
    // A request that failed otherwise than 503 (which is searchUnavailable,
    // #952 P2-2): the page cannot tell a search from a question before the
    // reply, so one sentence for both (待产品确认).
    failed: "这次没查到，请再发一次",
    unsupported: {
      overall: () => "初版不支持整体调整。想改设置，回开始页新建一个作品。",
      merge: () => "初版不支持合并镜头。",
      quality: (tag: string) => `初版不能按稳、亮、远近换镜头。描述想要的画面可以直接找，例如：找一段有${tag}的。`,
    },
    // 初版不支持{类别}。 alone: the word of an effect (M8-6), or of a question
    // about a shot or the project (M8-5), which has no second sentence.
    notInFirst: (word: string) => `初版不支持${word}。`,
    effects: { subtitle: "字幕", transition: "转场", color: "调色", filter: "滤镜", voiceover: "配音" },
    // The words of M8-5's 地点、人物身份 and 问整个作品的; the last is 待产品确认.
    topics: { location: "地点", identity: "人物身份", project_stats: "整个作品的统计" },
    // Where the page does it: the prototype's sentences (route(), 688–692),
    // which differ from A.3's; where the prototype has one, it is followed (用户 12-04).
    guide: {
      delete: "这个在「分镜」里操作：点镜头，再点「删除」",
      in_point: "这个在「分镜」里操作：点镜头，再拖「调整入点」",
      reorder: "这个在段落总览里操作：拖段落块换顺序",
      undo: "撤销在顶栏，或按 Ctrl + Z",
      add_footage: "这个在「分镜」里操作：点镜头，再点「添加素材」",
    },
    fallback: (tag: string) => `没听懂。可以这样说：找一段有${tag}的 / 这段是哪天拍的`,
    // 第 3 镜：11 月 20 日 14:32 拍，源素材 12 秒，1080p 横屏，画面是…… (M8-5, the prototype's spacing).
    answer: (slot: number, facts: string[]) => `第 ${slot} 镜：${facts.join("，")}`,
    takenAt: (month: string, day: string, time: string) => `${month} 月 ${day} 日 ${time} 拍`,
    sourceLength: (seconds: number) => `源素材 ${seconds} 秒`,
    // Square, it has no 横 or 竖: the resolution alone.
    picture: (height: number, landscape?: boolean) =>
      landscape === undefined ? `${height}p` : `${height}p ${landscape ? "横屏" : "竖屏"}`,
    shows: (description: string) => `画面是${description}`,
    // 赞 and 踩 (M8-7), named as the prototype names them.
    up: "有用",
    down: "没用",
    whatsWrong: "哪里不对",
    reasons: {
      irrelevant: "结果不相关",
      not_found: "没找到想要的",
      misunderstood: "没听懂我的意思",
      too_slow: "太慢",
      other: "其他",
    },
    wanted: "说说你想要的",
    submit: "提交",
    recorded: "已记录，谢谢",
  },
  // What an edit says when done, word for word as PRD A.3; an in point moved
  // says nothing (A.3 has no line for it).
  done: {
    replace: (slot: number) => `已替换镜头 ${slot}`,
    remove: () => "已删除，补入下一候选",
    move_shot: (slot: number) => `已把镜头移到第 ${slot} 镜`,
    reorder_parts: () => "已调整段落顺序，镜头按新段落的卡位重排",
    place: (slot: number) => `新素材已放进镜头 ${slot}`,
  },
} as const;
