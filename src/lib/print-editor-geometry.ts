/**
 * 打印模板编辑器的几何计算（纯函数，单位均为毫米）：
 * - 智能参考线 / 吸附：拖动或缩放时与其他元素的左/右/上/下边、水平/垂直中心，以及纸张、内容区（页边距安全区）
 *   的边与中心线、用户从标尺拖出的固定参考线对齐；
 * - 独立缩放：8 个控制点（四边只改宽或高、四角自由缩放、按住 Shift 保持比例）；
 * - 排列：左/水平居中/右/顶/垂直居中/底对齐、水平/垂直等距分布、在页面（内容区）居中。
 * 不改变模板数据结构，旧模板渲染结果不受影响。
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnapRect extends Rect {
  id?: string;
}

export type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export const RESIZE_HANDLES: ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export type GuideAxis = 'x' | 'y';

/** 一条临时参考线：axis=x 为竖线（位置 pos 为 x 坐标），从 from 画到 to（y 方向）；axis=y 为横线 */
export interface GuideLine {
  axis: GuideAxis;
  pos: number;
  from: number;
  to: number;
  kind: 'edge' | 'center' | 'page' | 'user';
}

export interface PageBox {
  widthMm: number;
  heightMm: number;
  /** 内容区（页边距安全区），缺省为整张纸 */
  content?: Rect;
}

export interface UserGuides {
  /** 竖直参考线的 x 坐标（mm） */
  v?: number[];
  /** 水平参考线的 y 坐标（mm） */
  h?: number[];
}

interface Target {
  pos: number;
  kind: GuideLine['kind'];
  /** 参考线绘制范围（与对齐对象的跨度合并） */
  from: number;
  to: number;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** 针式连续纸（一/二/三等分）两侧各 14mm 定位孔撕边，编辑器中的内容区以孔边内侧为基准 */
export function editorContentRect(tpl: {
  paperType?: string;
  widthMm: number;
  heightMm: number;
  marginTop?: number;
  marginBottom?: number;
  marginLeft?: number;
  marginRight?: number;
}): Rect {
  const holes = tpl.paperType === 'HALF' || tpl.paperType === 'FULL' || tpl.paperType === 'THIRD' ? 14 : 0;
  const left = holes + Math.max(0, Number(tpl.marginLeft) || 0);
  const right = holes + Math.max(0, Number(tpl.marginRight) || 0);
  const top = Math.max(0, Number(tpl.marginTop) || 0);
  const bottom = Math.max(0, Number(tpl.marginBottom) || 0);
  return {
    x: left,
    y: top,
    w: Math.max(1, tpl.widthMm - left - right),
    h: Math.max(1, tpl.heightMm - top - bottom),
  };
}

function collectTargets(axis: GuideAxis, others: SnapRect[], page: PageBox, user?: UserGuides): Target[] {
  const out: Target[] = [];
  for (const o of others) {
    if (axis === 'x') {
      out.push({ pos: o.x, kind: 'edge', from: o.y, to: o.y + o.h });
      out.push({ pos: o.x + o.w / 2, kind: 'center', from: o.y, to: o.y + o.h });
      out.push({ pos: o.x + o.w, kind: 'edge', from: o.y, to: o.y + o.h });
    } else {
      out.push({ pos: o.y, kind: 'edge', from: o.x, to: o.x + o.w });
      out.push({ pos: o.y + o.h / 2, kind: 'center', from: o.x, to: o.x + o.w });
      out.push({ pos: o.y + o.h, kind: 'edge', from: o.x, to: o.x + o.w });
    }
  }
  const len = axis === 'x' ? page.heightMm : page.widthMm;
  const size = axis === 'x' ? page.widthMm : page.heightMm;
  // 纸张中心线与内容区（安全区）的边、中心线
  out.push({ pos: size / 2, kind: 'page', from: 0, to: len });
  if (page.content) {
    const c = page.content;
    if (axis === 'x') {
      out.push({ pos: c.x, kind: 'page', from: 0, to: len });
      out.push({ pos: c.x + c.w / 2, kind: 'page', from: 0, to: len });
      out.push({ pos: c.x + c.w, kind: 'page', from: 0, to: len });
    } else {
      out.push({ pos: c.y, kind: 'page', from: 0, to: len });
      out.push({ pos: c.y + c.h / 2, kind: 'page', from: 0, to: len });
      out.push({ pos: c.y + c.h, kind: 'page', from: 0, to: len });
    }
  } else {
    out.push({ pos: 0, kind: 'page', from: 0, to: len });
    out.push({ pos: size, kind: 'page', from: 0, to: len });
  }
  for (const pos of (axis === 'x' ? user?.v : user?.h) || []) {
    if (Number.isFinite(pos)) out.push({ pos, kind: 'user', from: 0, to: len });
  }
  return out;
}

/** 移动元素各自参与吸附的线：左/中/右（或上/中/下） */
function movingLines(axis: GuideAxis, r: Rect, which: Array<'start' | 'center' | 'end'>) {
  const start = axis === 'x' ? r.x : r.y;
  const size = axis === 'x' ? r.w : r.h;
  return which.map((k) => ({ key: k, pos: k === 'start' ? start : k === 'center' ? start + size / 2 : start + size }));
}

function bestSnap(
  axis: GuideAxis,
  rect: Rect,
  which: Array<'start' | 'center' | 'end'>,
  targets: Target[],
  threshold: number
): { delta: number; key: 'start' | 'center' | 'end' | null } {
  let best: { delta: number; key: 'start' | 'center' | 'end' | null; dist: number; rank: number } = { delta: 0, key: null, dist: Infinity, rank: 9 };
  const rankOf = (k: Target['kind']) => (k === 'user' ? 0 : k === 'edge' || k === 'center' ? 1 : 2);
  for (const line of movingLines(axis, rect, which)) {
    for (const t of targets) {
      const d = t.pos - line.pos;
      const dist = Math.abs(d);
      if (dist > threshold) continue;
      const rank = rankOf(t.kind);
      if (dist < best.dist - 1e-6 || (Math.abs(dist - best.dist) <= 1e-6 && rank < best.rank)) {
        best = { delta: d, key: line.key, dist, rank };
      }
    }
  }
  return { delta: best.key ? best.delta : 0, key: best.key };
}

/** 吸附后矩形上与目标重合的所有线 → 需要显示的参考线 */
export function guidesFor(rect: Rect, others: SnapRect[], page: PageBox, user?: UserGuides, eps = 0.05): GuideLine[] {
  const out: GuideLine[] = [];
  for (const axis of ['x', 'y'] as const) {
    const targets = collectTargets(axis, others, page, user);
    const seen = new Set<string>();
    for (const line of movingLines(axis, rect, ['start', 'center', 'end'])) {
      for (const t of targets) {
        if (Math.abs(t.pos - line.pos) > eps) continue;
        const key = `${round2(t.pos)}:${t.kind === 'page' || t.kind === 'user' ? t.kind : 'el'}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const selfFrom = axis === 'x' ? rect.y : rect.x;
        const selfTo = axis === 'x' ? rect.y + rect.h : rect.x + rect.w;
        const isFull = t.kind === 'page' || t.kind === 'user';
        out.push({
          axis,
          pos: round2(t.pos),
          from: round2(isFull ? t.from : Math.min(t.from, selfFrom)),
          to: round2(isFull ? t.to : Math.max(t.to, selfTo)),
          kind: line.key === 'center' && t.kind === 'edge' ? 'center' : t.kind,
        });
      }
    }
  }
  return out;
}

/**
 * 拖动吸附：rect 为按鼠标位移计算出的位置（多选时为整体外包框），
 * 返回吸附修正量与需要显示的参考线。threshold 为吸附距离（mm，按缩放换算后的约 6px）。
 */
export function snapMove(
  rect: Rect,
  others: SnapRect[],
  page: PageBox,
  threshold: number,
  user?: UserGuides
): { dx: number; dy: number; guides: GuideLine[] } {
  const sx = bestSnap('x', rect, ['start', 'center', 'end'], collectTargets('x', others, page, user), threshold);
  const sy = bestSnap('y', rect, ['start', 'center', 'end'], collectTargets('y', others, page, user), threshold);
  const snapped = { ...rect, x: rect.x + sx.delta, y: rect.y + sy.delta };
  return { dx: round2(sx.delta), dy: round2(sy.delta), guides: guidesFor(snapped, others, page, user) };
}

export interface ResizeOptions {
  keepRatio?: boolean;
  minW?: number;
  minH?: number;
  /** 纸张范围：缩放结果不超出纸张 */
  bounds?: { widthMm: number; heightMm: number };
}

/** 控制点 → 改动哪些边 */
export function handleEdges(handle: ResizeHandle) {
  return {
    left: handle.includes('w'),
    right: handle.includes('e'),
    top: handle.startsWith('n'),
    bottom: handle.startsWith('s'),
  };
}

/** 不同元素可用的控制点：横线只能改长度，竖线只能改高度，其他元素 8 个控制点 */
export function handlesForType(type: string): ResizeHandle[] {
  if (type === 'line_h') return ['w', 'e'];
  if (type === 'line_v') return ['n', 's'];
  return RESIZE_HANDLES;
}

/**
 * 按控制点独立缩放：四边只改对应方向（n/s 只改高、e/w 只改宽），四角同时改宽高；
 * keepRatio（按住 Shift）时保持原始宽高比（以变化较大的一边为准；边控制点按比例带动另一边并以中心对称）。
 */
export function resizeRect(base: Rect, handle: ResizeHandle, dx: number, dy: number, opts: ResizeOptions = {}): Rect {
  const minW = opts.minW ?? 2;
  const minH = opts.minH ?? 1;
  const { left, right, top, bottom } = handleEdges(handle);
  let w = base.w + (right ? dx : left ? -dx : 0);
  let h = base.h + (bottom ? dy : top ? -dy : 0);
  w = Math.max(minW, w);
  h = Math.max(minH, h);
  if (opts.keepRatio && base.w > 0 && base.h > 0) {
    const ratio = base.w / base.h;
    const horizontal = left || right;
    const vertical = top || bottom;
    if (horizontal && vertical) {
      if (Math.abs(w - base.w) / base.w >= Math.abs(h - base.h) / base.h) h = w / ratio;
      else w = h * ratio;
    } else if (horizontal) {
      h = w / ratio;
    } else if (vertical) {
      w = h * ratio;
    }
    if (w < minW) { w = minW; h = w / ratio; }
    if (h < minH) { h = minH; w = h * ratio; }
  }
  let x = left ? base.x + base.w - w : base.x;
  let y = top ? base.y + base.h - h : base.y;
  // 边控制点 + 保持比例：另一方向以中心对称伸缩
  if (opts.keepRatio && !(left || right)) x = base.x + (base.w - w) / 2;
  if (opts.keepRatio && !(top || bottom)) y = base.y + (base.h - h) / 2;
  if (opts.bounds) {
    const B = opts.bounds;
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x + w > B.widthMm) w = B.widthMm - x;
    if (y + h > B.heightMm) h = B.heightMm - y;
    w = Math.max(minW, w);
    h = Math.max(minH, h);
  }
  return { x: round2(x), y: round2(y), w: round2(w), h: round2(h) };
}

/** 缩放吸附：只让正在移动的边吸附到参考目标，固定的对边保持不动 */
export function snapResize(
  rect: Rect,
  handle: ResizeHandle,
  others: SnapRect[],
  page: PageBox,
  threshold: number,
  user?: UserGuides,
  minW = 2,
  minH = 1
): { rect: Rect; guides: GuideLine[] } {
  const { left, right, top, bottom } = handleEdges(handle);
  const next = { ...rect };
  if (left || right) {
    const s = bestSnap('x', rect, [left ? 'start' : 'end'], collectTargets('x', others, page, user), threshold);
    if (s.key) {
      if (left) {
        const nx = rect.x + s.delta;
        const nw = rect.w - s.delta;
        if (nw >= minW) { next.x = nx; next.w = nw; }
      } else if (rect.w + s.delta >= minW) next.w = rect.w + s.delta;
    }
  }
  if (top || bottom) {
    const s = bestSnap('y', rect, [top ? 'start' : 'end'], collectTargets('y', others, page, user), threshold);
    if (s.key) {
      if (top) {
        const ny = rect.y + s.delta;
        const nh = rect.h - s.delta;
        if (nh >= minH) { next.y = ny; next.h = nh; }
      } else if (rect.h + s.delta >= minH) next.h = rect.h + s.delta;
    }
  }
  const rounded = { x: round2(next.x), y: round2(next.y), w: round2(next.w), h: round2(next.h) };
  return { rect: rounded, guides: guidesFor(rounded, others, page, user) };
}

export function boundingRect(rects: Rect[]): Rect {
  if (rects.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const x2 = Math.max(...rects.map((r) => r.x + r.w));
  const y2 = Math.max(...rects.map((r) => r.y + r.h));
  return { x, y, w: x2 - x, h: y2 - y };
}

export type AlignMode = 'left' | 'hcenter' | 'right' | 'top' | 'vmiddle' | 'bottom';

/**
 * 对齐：选中 1 个元素时以内容区（页面安全区）为基准（如「水平居中」= 页面水平居中）；
 * 选中多个时以所选元素的整体外包框为基准。返回新位置（按传入顺序）。
 */
export function alignRects<T extends Rect>(rects: T[], mode: AlignMode, pageArea: Rect): T[] {
  if (rects.length === 0) return rects;
  const ref = rects.length === 1 ? pageArea : boundingRect(rects);
  return rects.map((r) => {
    switch (mode) {
      case 'left': return { ...r, x: round2(ref.x) };
      case 'hcenter': return { ...r, x: round2(ref.x + (ref.w - r.w) / 2) };
      case 'right': return { ...r, x: round2(ref.x + ref.w - r.w) };
      case 'top': return { ...r, y: round2(ref.y) };
      case 'vmiddle': return { ...r, y: round2(ref.y + (ref.h - r.h) / 2) };
      case 'bottom': return { ...r, y: round2(ref.y + ref.h - r.h) };
    }
  });
}

/** 整体在页面（内容区）内居中：多选时保持相对位置，整体平移 */
export function centerGroupOnPage<T extends Rect>(rects: T[], pageArea: Rect, axis: 'x' | 'y' | 'both'): T[] {
  if (rects.length === 0) return rects;
  const box = boundingRect(rects);
  const dx = axis === 'y' ? 0 : pageArea.x + (pageArea.w - box.w) / 2 - box.x;
  const dy = axis === 'x' ? 0 : pageArea.y + (pageArea.h - box.h) / 2 - box.y;
  return rects.map((r) => ({ ...r, x: round2(r.x + dx), y: round2(r.y + dy) }));
}

/** 等距分布（需至少 3 个元素）：首尾元素不动，中间元素间距相等 */
export function distributeRects<T extends Rect>(rects: T[], axis: 'x' | 'y'): T[] {
  if (rects.length < 3) return rects;
  const order = rects.map((r, i) => ({ r, i })).sort((a, b) => (axis === 'x' ? a.r.x - b.r.x : a.r.y - b.r.y));
  const first = order[0].r;
  const last = order[order.length - 1].r;
  const span = axis === 'x' ? last.x + last.w - first.x : last.y + last.h - first.y;
  const sizes = order.reduce((s, o) => s + (axis === 'x' ? o.r.w : o.r.h), 0);
  const gap = (span - sizes) / (order.length - 1);
  const out = [...rects];
  let cursor = axis === 'x' ? first.x : first.y;
  for (const o of order) {
    out[o.i] = axis === 'x' ? { ...o.r, x: round2(cursor) } : { ...o.r, y: round2(cursor) };
    cursor += (axis === 'x' ? o.r.w : o.r.h) + gap;
  }
  return out;
}
