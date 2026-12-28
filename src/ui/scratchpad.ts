import { button, chip, el, row } from './dom';

interface Stroke { path: Path2D; ink: string; width: number }
interface ActiveStroke { id: number; stroke: Stroke; x: number; y: number }
// Coordinates stay fixed across resizes; brush widths are in CSS pixels.
const pageWidth = 1200;
const pageHeight = 540;
const tools = [['黑笔', '#17202b'], ['蓝笔', '#195fd4'], ['红笔', '#ce3030'], ['橡皮', '']];

// Keep vector image data per question, not a full-size bitmap for every undo step.
export class Scratchpad {
  private pages = new Map<string, Stroke[]>();
  private ink = tools[0][1];
  private width = 4;
  private open = false;
  private canvas = el('canvas');
  private panel = el('aside', 'scratch', this.canvas);
  private strokes: Stroke[] = [];
  private active?: ActiveStroke;
  private ctx: CanvasRenderingContext2D;
  private cssWidth = 0;
  private resizeObserver: ResizeObserver;
  private resolution?: MediaQueryList;

  constructor(readonly sessionId: string) {
    const canvas = this.canvas;
    canvas.style.aspectRatio = `${pageWidth} / ${pageHeight}`;
    canvas.setAttribute('aria-label', '本题草稿');
    this.ctx = canvas.getContext('2d')!;
    this.resizeObserver = new ResizeObserver(([entry]) => this.resize(entry.contentRect));
    this.resizeObserver.observe(canvas);
    this.watchResolution();
    const toolbar = row();
    const size = el('input');
    size.type = 'range';
    size.min = '1';
    size.max = '18';
    size.value = String(this.width);
    size.setAttribute('aria-label', '笔画宽度');
    size.oninput = () => { this.width = size.valueAsNumber; };
    const pens = tools.map(([name, ink]) => chip(name, ink === this.ink, () => {
      this.ink = ink;
      pens.forEach((pen, i) => pen.setAttribute('aria-pressed', String(tools[i][1] === ink)));
    }));
    toolbar.append(...pens, el('label', 'toggle', '粗细', size),
      button('撤销一笔', () => { this.endStroke(); this.strokes.pop(); this.redraw(); }),
      button('清空', () => { this.endStroke(); this.strokes.length = 0; this.redraw(); }));
    this.panel.prepend(toolbar);
    canvas.onpointerdown = e => {
      if (this.active || e.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      this.resize(rect);
      const x = (e.clientX - rect.left) * pageWidth / rect.width;
      const y = (e.clientY - rect.top) * pageHeight / rect.height;
      canvas.setPointerCapture(e.pointerId);
      const path = new Path2D();
      path.moveTo(x, y);
      path.lineTo(x + 0.01, y);
      const stroke = { path, ink: this.ink, width: this.ink ? this.width : this.width * 6 };
      this.strokes.push(stroke);
      this.active = { id: e.pointerId, stroke, x: x + 0.01, y };
      this.draw(stroke);
    };
    canvas.onpointermove = e => {
      const active = this.active;
      if (!active || active.id !== e.pointerId) return;
      const rect = canvas.getBoundingClientRect();
      const x = (e.clientX - rect.left) * pageWidth / rect.width;
      const y = (e.clientY - rect.top) * pageHeight / rect.height;
      active.stroke.path.lineTo(x, y);
      // The full Path2D is only for replay, not the live pointer hot path.
      const ctx = this.ctx;
      ctx.beginPath();
      ctx.moveTo(active.x, active.y);
      ctx.lineTo(x, y);
      ctx.stroke();
      active.x = x;
      active.y = y;
    };
    canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = e => {
      if (this.active?.id === e.pointerId) this.endStroke();
    };
  }

  private endStroke() {
    const id = this.active?.id;
    this.active = undefined;
    if (id !== undefined && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
  }

  // Moving a window between displays can change DPR without changing the CSS box.
  private watchResolution = () => {
    this.resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    this.resolution.addEventListener('change', this.watchResolution, { once: true });
    this.resize(this.canvas.getBoundingClientRect());
  };

  private resize({ width, height }: DOMRectReadOnly) {
    if (!width || !height) return;
    const canvas = this.canvas;
    const w = Math.round(width * window.devicePixelRatio);
    const h = Math.round(height * window.devicePixelRatio);
    if (this.cssWidth === width && canvas.width === w && canvas.height === h) return;
    this.cssWidth = width;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    this.ctx.setTransform(w / pageWidth, 0, 0, h / pageHeight, 0, 0);
    this.ctx.lineJoin = this.ctx.lineCap = 'round';
    this.redraw();
  }

  private draw(stroke: Stroke) {
    this.ctx.globalCompositeOperation = stroke.ink ? 'source-over' : 'destination-out';
    this.ctx.strokeStyle = stroke.ink || 'black';
    this.ctx.lineWidth = stroke.width * pageWidth / this.cssWidth;
    this.ctx.stroke(stroke.path);
  }

  private redraw() {
    this.ctx.clearRect(0, 0, pageWidth, pageHeight);
    for (const stroke of this.strokes) this.draw(stroke);
  }

  dispose() {
    this.endStroke();
    this.resizeObserver.disconnect();
    this.resolution?.removeEventListener('change', this.watchResolution);
    this.pages.clear();
    this.strokes = [];
    this.panel.remove();
  }

  mount(key: string, container: HTMLElement) {
    this.endStroke();
    const page = this.pages.get(key) ?? [];
    if (this.strokes !== page) {
      this.strokes = page;
      this.pages.set(key, page);
      this.redraw();
    }
    this.panel.hidden = !this.open;
    container.append(this.panel);
    const trigger = button('📝 草稿板', () => {
      this.open = !this.open;
      if (!this.open) this.endStroke();
      this.panel.hidden = !this.open;
      trigger.setAttribute('aria-expanded', String(this.open));
    });
    trigger.setAttribute('aria-expanded', String(this.open));
    return trigger;
  }
}
