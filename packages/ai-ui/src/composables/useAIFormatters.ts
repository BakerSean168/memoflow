import { useI18n } from 'vue-i18n';
import type { ChatItem } from './types';
import { useAiUiHost } from '../ai-ui-host';

/** One formatter per locale/options pair; message lists re-render on every stream tick. */
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(
  locale: string,
  key: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const cacheKey = `${locale}:${key}`;
  let formatter = dateFormatters.get(cacheKey);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    dateFormatters.set(cacheKey, formatter);
  }
  return formatter;
}

/**
 * Product-time facade when the renderer provides one. Reading the revision ref
 * during render subscribes the message list to 12/24-hour, date-style, timezone
 * and locale changes, so a settings switch applies without a remount.
 */
function productTime(host: ReturnType<typeof useAiUiHost>) {
  if (typeof host.getProductTime !== 'function') return null;
  void host.productTimeRevision.value;
  return host.getProductTime();
}

export function useAIFormatters() {
  const aiHost = useAiUiHost();
  const { t, locale } = useI18n();

  function typingPlaceholder(item: ChatItem): string {
    return item.role === 'assistant' && item.status === 'generating' ? '...' : '';
  }

  function getMessageStatusLabel(item: ChatItem): string {
    if (item.status === 'aborted') return t('aiAssistant.dialogs.chat.aborted');
    if (item.status === 'error')
      return item.errorMessage || t('aiAssistant.dialogs.chat.sendFailed');
    return '';
  }

  /**
   * Ported from T3 Code `timestampFormat.formatDayAwareTimestamp`: today shows the
   * wall-clock time, yesterday says so, older messages prefix a date. Time and
   * date presentation come from the product-time facade, so the regional
   * 12/24-hour choice and timezone apply here.
   */
  function formatMessageTimestamp(createdAt?: number, nowMs = Date.now()): string {
    if (createdAt === undefined || !Number.isFinite(createdAt)) return '';
    const time = productTime(aiHost);
    if (!time) return formatMessageTimestampFallback(createdAt, nowMs);
    const clock = time.format.hm(createdAt);
    const dayDiff = time.calendar.diffCalendarDays(nowMs, createdAt);
    if (dayDiff <= 0) return clock;
    if (dayDiff === 1) return t('aiAssistant.chatPage.message.yesterdayAt', { time: clock });
    return `${time.format.date(createdAt)} ${clock}`;
  }

  function formatMessageTimestampTooltip(createdAt?: number): string {
    if (createdAt === undefined || !Number.isFinite(createdAt)) return '';
    const time = productTime(aiHost);
    if (time) return time.format.dateTime(createdAt);
    return dateFormatter(locale.value, 'tooltip', {
      dateStyle: 'long',
      timeStyle: 'short',
    }).format(new Date(createdAt));
  }

  function formatExecutionOutcome(status: 'success' | 'partial' | 'failed'): string {
    return {
      success: t('aiAssistant.dialogs.automation.outcomeLabels.success'),
      partial: t('aiAssistant.dialogs.automation.outcomeLabels.partial'),
      failed: t('aiAssistant.dialogs.automation.outcomeLabels.failed'),
    }[status];
  }

  function formatMessageTimestampFallback(createdAt: number, nowMs: number): string {
    const date = new Date(createdAt);
    const now = new Date(nowMs);
    const clock = dateFormatter(locale.value, 'time', {
      hour: 'numeric',
      minute: '2-digit',
    }).format(date);
    const dayDiff = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
    if (dayDiff <= 0) return clock;
    if (dayDiff === 1) return t('aiAssistant.chatPage.message.yesterdayAt', { time: clock });
    const dateLabel = dateFormatter(
      locale.value,
      date.getFullYear() === now.getFullYear() ? 'short-date' : 'short-date-year',
      date.getFullYear() === now.getFullYear()
        ? { month: 'short', day: 'numeric' }
        : { year: 'numeric', month: 'short', day: 'numeric' },
    ).format(date);
    return `${dateLabel} ${clock}`;
  }

  return {
    typingPlaceholder,
    getMessageStatusLabel,
    formatExecutionOutcome,
    formatMessageTimestamp,
    formatMessageTimestampTooltip,
  };
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}
