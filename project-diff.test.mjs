import assert from 'node:assert/strict';
import test from 'node:test';
import { lineDiff } from './web/line-diff.mjs';

test('多处差异避开未改动行，保留中文、空行、行尾与新增文件内容', () => {
  for (const [before, after] of [
    ['一\n中间\n三\n', '改一\n中间\n改三\n'], ['\n', ''], [null, '<script>\n😀\n'],
    ['abc\r\n', 'abc\n'], ['a\nb\n', 'a\nb'], ['\n\n\n', 'x\ny\n'], ['', ''],
  ]) {
    const result = lineDiff(before, after);
    assert.equal(result.before.map((part) => part.text).join(''), before ?? '');
    assert.equal(result.after.map((part) => part.text).join(''), after);
    if (before?.includes('中间')) {
      assert.deepEqual(result.after.filter((part) => !part.changed).map((part) => part.text), ['中间\n']);
    }
  }
});

test('大范围修改改为高亮整段，避免创建无上限的比较矩阵', () => {
  const after = 'same\n' + 'one\n'.repeat(30000) + 'end\n';
  const result = lineDiff('same\n' + 'two\n'.repeat(30000) + 'end\n', after);
  assert.equal(result.coarse, true);
  assert.equal(result.after.length, 3);
  assert.equal(result.after.map((part) => part.text).join(''), after);
});
