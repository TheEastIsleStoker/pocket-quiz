import { button, el } from './dom';

export function toast(message: string, undo?: () => void) {
  const node = el('div', 'toast', message);
  const timer = window.setTimeout(() => node.remove(), undo ? 4500 : 3200);
  if (undo) node.append(button('撤销', () => {
    clearTimeout(timer);
    node.remove();
    undo();
  }));
  document.getElementById('toasts')!.append(node);
}
