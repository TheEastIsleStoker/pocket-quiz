import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Question } from '../src/types';
import { search } from '../src/ui/dom';
import { flushNoteDrafts, noteEditor } from '../src/ui/question';
import { keyOf } from '../src/ui/round';
import type { AppState } from '../src/ui/state';

// Only the form events and attachment state matter here; no layout engine required.
class Control {
  isConnected = true;
  value = '';
  oninput?: () => void;
  onblur?: () => void;
  append() {}
  setAttribute() {}
  typeText(value: string) {
    this.value = value;
    this.oninput?.();
  }
}

let textarea: Control;
beforeEach(() => {
  vi.stubGlobal('document', {
    createElement(tag: string) {
      const control = new Control();
      if (tag === 'textarea') textarea = control;
      return control;
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('学习列表', () => {
  it('重建编辑器不会丢失未失焦的草稿，同题号的不同题库分别保存，延迟失焦不会覆盖新笔记', () => {
    const a = { bankId: 'a', id: '1' } as Question;
    const b = { bankId: 'b', id: '1' } as Question;
    const stats = { [keyOf(a)]: { note: '原笔记' }, [keyOf(b)]: { note: '待删除' } };
    const note = vi.fn((q: Question, text: string) => { stats[keyOf(q)].note = text; });
    const app = { stats, note } as unknown as AppState;
    noteEditor(app, a);
    const old = textarea;
    old.typeText('草稿');
    noteEditor(app, b);
    textarea.typeText('');
    noteEditor(app, a);
    expect(textarea.value).toBe('草稿');
    textarea.typeText('新版');
    flushNoteDrafts(app);
    old.onblur?.();
    flushNoteDrafts(app);
    expect(stats[keyOf(a)].note).toBe('新版');
    expect(stats[keyOf(b)].note).toBe('');
    expect(note).toHaveBeenCalledTimes(2);
  });

  it('立即操作使最新检索生效一次，离开视图后待执行的检索不再触发', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    const change = vi.fn();
    const input = search('检索', 180, change);
    const control = input as unknown as Control;
    control.typeText('旧');
    control.typeText('  New  ');
    input.flush();
    expect(change).toHaveBeenCalledWith('new');
    vi.advanceTimersByTime(200);
    control.typeText('离开');
    input.cancel();
    vi.advanceTimersByTime(200);
    expect(change).toHaveBeenCalledTimes(1);
  });
});
