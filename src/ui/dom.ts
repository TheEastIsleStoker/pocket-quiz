export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

export function row(...children: (Node | string)[]) {
  return el('div', 'row', ...children);
}

export function muted(text: string) {
  return el('span', 'muted', text);
}

export function button(label: string, action: () => void, className = '', disabled = false) {
  const node = el('button', className, label);
  node.type = 'button';
  node.disabled = disabled;
  node.onclick = action;
  return node;
}

export function chip(label: string, active: boolean, action: () => void) {
  const node = button(label, action, 'chip');
  node.setAttribute('aria-pressed', String(active));
  return node;
}

export function toggle(label: string, checked: boolean, change: (value: boolean) => void) {
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.onchange = () => change(input.checked);
  return el('label', 'toggle', input, label);
}

export function select(label: string, choices: [string, string][], value: string, change: (value: string) => void) {
  const node = el('select');
  node.setAttribute('aria-label', label);
  for (const [id, title] of choices) node.add(new Option(title, id));
  node.value = value;
  node.onchange = () => change(node.value);
  return node;
}

export function search(placeholder: string, delay: number, change: (text: string) => void) {
  const input = el('input');
  input.type = 'search';
  input.placeholder = placeholder;
  input.setAttribute('aria-label', placeholder);
  let timer: number | undefined;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }
  function flush() {
    if (timer === undefined) return false;
    cancel();
    if (!input.isConnected) return false;
    change(input.value.trim().toLowerCase());
    return true;
  }
  input.oninput = () => {
    cancel();
    timer = window.setTimeout(flush, delay);
  };
  return Object.assign(input, { flush, cancel });
}

export function pager(page: number, pages: number, change: (page: number) => void) {
  const nav = el('nav', 'pager');
  if (pages > 1) nav.append(
    button('上一页', () => change(page - 1), '', page <= 1),
    muted(`第 ${page} / ${pages} 页`),
    button('下一页', () => change(page + 1), '', page >= pages),
  );
  return nav;
}

export function percent(value: number) {
  return `${Math.round(value * 100)}%`;
}

export function clock(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function progress(value: number) {
  const bar = el('progress');
  bar.value = value;
  return bar;
}
