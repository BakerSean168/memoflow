import { useEffect, useState } from 'react';
import { ContextChip, ContextChipAction, ContextChipLabel } from './components/ContextChip';

const labels = { goal: '目标', task: '任务', schedule: '日程', note: '笔记' };
const describe = (ref) => labels[ref.kind] + ' · ' + (ref.source === 'tab' ? '标签页' : '搜索');
const identity = (ref) => ref.kind + ':' + ref.id;
const key = ({ kind, id }) => ({ kind, id });
export async function lookup(request) {
  try {
    return (await window.memoFlowReferences?.(request)) ?? null;
  } catch {
    return null;
  }
}
export function useReferenceItems(query, target, selected) {
  const [page, setPage] = useState(null);
  useEffect(() => {
    if (query == null || !window.memoFlowReferences) {
      setPage(null);
      return;
    }
    let stale = false;
    const timer = setTimeout(
      async () => {
        const refs = await lookup({ action: 'search', query });
        if (!stale) setPage({ query, target, refs });
      },
      query ? 180 : 0,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [query, target]);
  if (query == null || page?.query !== query || page.target !== target || selected.length >= 30)
    return [];
  return (page.refs ?? [])
    .filter((ref) => !selected.some((r) => identity(r) === identity(ref)))
    .map((ref) => ({
      type: 'business',
      id: 'business:' + identity(ref),
      label: ref.name,
      description: describe(ref),
      ref,
      query,
      target,
    }));
}
function Chip({ item, remove }) {
  const [expired, setExpired] = useState(false);
  return (
    <ContextChip
      kind="mention"
      state={expired ? 'invalid' : undefined}
      className="rounded-md bg-message px-2 py-1 text-xs"
    >
      <button
        type="button"
        className="min-w-0 cursor-pointer"
        title={item.name}
        onClick={async () =>
          setExpired(!(await lookup({ action: 'open', key: key(item) }))?.length)
        }
        onKeyDown={(event) => {
          if (
            remove &&
            !event.nativeEvent.isComposing &&
            ['Delete', 'Backspace'].includes(event.key)
          ) {
            event.preventDefault();
            event.stopPropagation();
            remove(item);
          }
        }}
      >
        <ContextChipLabel>
          {describe(item)} · {item.name}
          {expired ? ' · 已失效' : ''}
        </ContextChipLabel>
      </button>
      {remove && (
        <ContextChipAction aria-label={'移除 ' + item.name} onClick={() => remove(item)}>
          ×
        </ContextChipAction>
      )}
    </ContextChip>
  );
}
export function References({ items, remove }) {
  if (!items?.length) return null;
  return (
    <div className="flex flex-wrap gap-1 pb-1">
      {items.map((item) => (
        <Chip key={identity(item)} item={item} remove={remove} />
      ))}
    </div>
  );
}
