export const lyricsText = {
  en: {
    fullscreenLoading: "Loading fullscreen components…", fullscreenFailed: "Fullscreen could not load. Please retry.", retry: "Retry", close: "Close",
    feedback: "Report lyrics problem", retryLyrics: "Retry lyrics", missing: "No lyrics available",
    hint: "All fields are optional. The song, lyrics and source will be attached to your report.",
    category: "Problem type", other: "Other / unspecified", lyrics: "Incorrect lyrics", timing: "Timing out of sync",
    version: "Wrong song version", display: "Display problem", details: "Details (optional)", detailsHint: "What seems wrong?",
    email: "Email (optional)", emailHint: "For a follow-up, if needed", cancel: "Cancel", submit: "Submit report",
    sending: "Sending report…", saved: "Report saved", done: "Done",
    timedOut: "The request timed out. Your input is still here. Please retry.",
    failed: "Could not send the report. Please retry.", rateLimited: "Too many requests. Try again in a minute.",
  },
  zh: {
    fullscreenLoading: "正在加载全屏组件…", fullscreenFailed: "全屏组件加载失败，请重试。", retry: "重试", close: "关闭",
    feedback: "反馈歌词问题", retryLyrics: "重新加载歌词", missing: "暂无歌词",
    hint: "所有字段均为选填。反馈会附上当前歌曲、歌词和来源。",
    category: "问题类型", other: "其他 / 未指定", lyrics: "歌词错误", timing: "时间轴不同步",
    version: "歌曲版本不匹配", display: "显示问题", details: "补充说明（选填）", detailsHint: "请描述遇到的问题",
    email: "邮箱（选填）", emailHint: "如需跟进，可留下邮箱", cancel: "取消", submit: "提交反馈",
    sending: "正在发送反馈…", saved: "反馈已保存", done: "完成",
    timedOut: "请求超时，填写的内容仍在。请重试。",
    failed: "反馈发送失败，请重试。", rateLimited: "操作过于频繁，请一分钟后重试。",
  },
};

export const lyricsLanguage = (locale: string): keyof typeof lyricsText => /^zh(?:[-_]|$)/i.test(locale) ? "zh" : "en";
