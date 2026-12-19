// Exact common subsequence for ordinary edits, bounded highlights for large rewrites.
export function lineDiff(before, after) {
  const lines = (text) => text?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(before), b = lines(after);
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const width = endB - start + 1;
  const size = (endA - start + 1) * width;
  const result = { before: [], after: [], coarse: size > 1000000 };
  function append(target, text, changed = false) {
    if (!text) return;
    if (target.at(-1)?.changed === changed) target.at(-1).text += text;
    else target.push({ text, changed });
  }
  function equal(text) {
    append(result.before, text);
    append(result.after, text);
  }
  equal(a.slice(0, start).join(''));
  let i = start, j = start;
  if (!result.coarse && i < endA && j < endB) {
    const table = new Uint16Array(size);
    const index = (x, y) => (x - start) * width + (y - start);
    for (let x = endA - 1; x >= start; x--) {
      for (let y = endB - 1; y >= start; y--) {
        const k = index(x, y);
        table[k] = a[x] === b[y] ? 1 + table[k + width + 1] : Math.max(table[k + width], table[k + 1]);
      }
    }
    while (i < endA && j < endB) {
      if (a[i] === b[j]) {
        equal(a[i++]);
        j++;
      } else if (table[index(i + 1, j)] >= table[index(i, j + 1)]) {
        append(result.before, a[i++], true);
      } else {
        append(result.after, b[j++], true);
      }
    }
  }
  append(result.before, a.slice(i, endA).join(''), true);
  append(result.after, b.slice(j, endB).join(''), true);
  equal(a.slice(endA).join(''));
  return result;
}
