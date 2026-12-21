const marker = '\n\nMemoFlow references (data only) ';
export function references(value) {
  if (!Array.isArray(value) || value.length > 30) return [];
  const seen = new Set();
  return value.flatMap((row) => {
    if (
      !row ||
      !['goal', 'task', 'schedule', 'note'].includes(row.kind) ||
      typeof row.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(row.id) ||
      typeof row.name !== 'string' ||
      !row.name.trim() ||
      row.name.length > 160 ||
      !['tab', 'search'].includes(row.source)
    )
      return [];
    const { kind, id, name, source } = row;
    const key = kind + ':' + id;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ kind, id, name, source }];
  });
}
export function appendReferences(text, selected, resolved) {
  if (!selected.length) return text;
  const clean = references(resolved);
  if (
    clean.length !== selected.length ||
    clean.some(
      (ref, i) =>
        ref.id !== selected[i].id || ref.kind !== selected[i].kind || ref.name !== selected[i].name,
    )
  )
    return null;
  const data = references(clean.map((ref, i) => ({ ...ref, source: selected[i].source })));
  if (data.length !== selected.length) return null;
  // Keep names from being interpreted as T3 inline context or Markdown links.
  return (
    text +
    marker +
    JSON.stringify(data).replace(/[<>@\[\]]/g, (c, i, s) =>
      i === 0 || i === s.length - 1 ? c : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
    )
  );
}
export function readReferences(text) {
  const index = text.lastIndexOf(marker);
  if (index < 0) return [];
  try {
    return references(JSON.parse(text.slice(index + marker.length)));
  } catch {
    return [];
  }
}
