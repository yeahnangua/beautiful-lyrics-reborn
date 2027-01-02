export const lyricsText = {
  en: {
    fullscreenLoading: "Loading fullscreen components…", fullscreenFailed: "Fullscreen could not load. Please retry.", retry: "Retry", close: "Close",
    feedback: "Report lyrics problem", retryLyrics: "Retry lyrics", missing: "No lyrics available",
    hint: "Your report includes the song, lyrics and source. Reporting incorrect lyrics, timing or version may switch this song’s source for everyone for 30 days.",
    choose: "Select a problem", dailyLimit: "Daily report limit reached. Try again after 00:00 UTC.",
    limited: "Report saved. The automatic switch limit was reached.", protected: "Report saved. An administrator has restored this source.",
    switching: "Report saved. Looking for another source…", switched: "Report saved. Lyrics switched.",
    kept: "Report saved. Keeping the current lyrics until another source is available.",
    category: "Problem type", other: "Other", lyrics: "Incorrect lyrics", timing: "Timing out of sync",
    version: "Wrong song version", display: "Display problem", details: "Details (optional)", detailsHint: "What seems wrong?",
    email: "Email (optional)", emailHint: "For a follow-up, if needed", cancel: "Cancel", submit: "Submit report",
    sending: "Sending report…", saved: "Report saved", done: "Done",
    timedOut: "The request timed out. Your input is still here. Please retry.",
    failed: "Could not send the report. Please retry.", rateLimited: "Too many requests. Try again in a minute.",
  },
  zh: {
    fullscreenLoading: "正在加载全屏组件…", fullscreenFailed: "全屏组件加载失败，请重试。", retry: "重试", close: "关闭",
    feedback: "反馈歌词问题", retryLyrics: "重新加载歌词", missing: "暂无歌词",
    hint: "反馈会附上歌曲、歌词和来源。反馈歌词错误、时间轴或版本问题，可能为所有用户停用这首歌的该类来源 30 天。",
    choose: "请选择问题类型", dailyLimit: "当天反馈额度已用完，请在 UTC 00:00 后重试。",
    limited: "反馈已保存，自动屏蔽额度已用完。", protected: "反馈已保存，该来源处于管理员恢复保护期。",
    switching: "反馈已保存，正在查找其他来源…", switched: "反馈已保存，已切换歌词。",
    kept: "反馈已保存，暂时没有可用的替代来源，继续显示当前歌词。",
    category: "问题类型", other: "其他", lyrics: "歌词错误", timing: "时间轴不同步",
    version: "歌曲版本不匹配", display: "显示问题", details: "补充说明（选填）", detailsHint: "请描述遇到的问题",
    email: "邮箱（选填）", emailHint: "如需跟进，可留下邮箱", cancel: "取消", submit: "提交反馈",
    sending: "正在发送反馈…", saved: "反馈已保存", done: "完成",
    timedOut: "请求超时，填写的内容仍在。请重试。",
    failed: "反馈发送失败，请重试。", rateLimited: "操作过于频繁，请一分钟后重试。",
  },
};

export const lyricsLanguage = (locale: string): keyof typeof lyricsText => /^zh(?:[-_]|$)/i.test(locale) ? "zh" : "en";
