import {
  selectableHandoffBody,
  type AssistantRuntimeMessageView,
  type HandoffSelection,
} from '@memoflow/ai-contracts';
import type { ChatItem } from './types';

function eligible(item: ChatItem, index: number, timeline: readonly ChatItem[]) {
  if (
    item.status !== 'success' ||
    item.attachments?.length ||
    item.businessOperation ||
    item.approvals?.length ||
    item.workflowInterruption ||
    item.askUserRequests?.length ||
    item.nativeRequests?.length ||
    !selectableHandoffBody(item.content)
  )
    return false;
  // useAssistantStream promotes the assistant ID on completion, but keeps
  // the paired user-draft ID. Never match repeated questions by text alone.
  if (item.role === 'user' && item.id.startsWith('user-draft-')) {
    const reply = timeline[index + 1];
    return (
      reply?.role === 'assistant' &&
      reply.status === 'success' &&
      !reply.id.startsWith('assistant-draft-')
    );
  }
  return !item.id.startsWith('assistant-draft-');
}

export function hasVisibleHandoff(timeline: readonly ChatItem[], incomplete: boolean) {
  return !incomplete && timeline.some(eligible);
}

/** Bind automatic transfer to visible bodies as they were when the user clicked. */
export function captureVisibleHandoff(timeline: readonly ChatItem[]) {
  const visible = new Map<string, { role: ChatItem['role']; content: string }>();
  const liveQuestions = new Map<string, string>();
  timeline.forEach((item, index) => {
    if (!eligible(item, index, timeline)) return;
    if (item.role === 'user' && item.id.startsWith('user-draft-')) {
      liveQuestions.set(timeline[index + 1]!.id, item.content);
      return;
    }
    visible.set(item.id, { role: item.role, content: item.content });
  });
  return (history: readonly AssistantRuntimeMessageView[]) => {
    const allowed = new Map(visible);
    history.forEach((reply, index) => {
      const question = history[index - 1];
      if (
        reply.role === 'assistant' &&
        question?.role === 'user' &&
        question.conversationId === reply.conversationId &&
        liveQuestions.get(reply.id) === question.content
      )
        allowed.set(question.id, { role: 'user', content: question.content });
    });
    return (message: HandoffSelection[number]) => {
      const row = allowed.get(message.id);
      return row?.role === message.role && row.content === message.content;
    };
  };
}
