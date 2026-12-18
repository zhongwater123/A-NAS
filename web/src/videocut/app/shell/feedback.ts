// The desktop's 问题反馈 as Venus would open it (M1-3, M9-3).
/**
 * The desktop's 问题反馈, opened from Venus (M1-3, M9-3) with the work's
 * name and where it was opened from filled in (作品名·来源页, PRD v0.5). The
 * desktop's FeedbackChannel opens only from its own button for now; opening
 * it from elsewhere, with what to fill in, is shared code for main (#784,
 * openFeedback({ text, source })), so this is not available yet.
 */
export function useFeedback() {
  return { available: false, open: (_about: { text: string; source: string }) => undefined };
}
