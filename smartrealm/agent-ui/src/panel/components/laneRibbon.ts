import { laneIntensity, type LaneView, type SourceShare } from '../pages/lanes';

export interface RibbonScene {
  lanes: LaneView[];
  heights: number[];
  mini: boolean;
  selected?: LaneView;
  sources: SourceShare[];
  focus?: string;
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
function smooth(x: number) {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}

// 同一条三次曲线用于轮廓、光迹和鼠标命中。横坐标线性，所以可直接求出任意位置的高度。
function curve(x: number, y: number, end: number, to: number) {
  const step = (end - x) / 3;
  return `C${x + step} ${y} ${end - step} ${to} ${end} ${to}`;
}

export function rowPosition(index: number, count: number) {
  return .56 + (index - (count - 1) / 2) * (count === 2 ? .38 : .285);
}

type Direction = 'up' | 'down';
interface Clock { up: number; down: number; width: number; shade: number }
interface Exit { y: number; color: string; width: number }
interface Branch {
  offset: number;
  width: number;
  y: number;
  source: SourceShare;
  emphasis: number;
}
interface Band {
  start: number; y: number; joint: number; exit: number; end: number; width: number;
}

// 正向路程为上传。相位按帧间隔积分，不随采样帧、速率或来源排序重置。
function pulses(c: CanvasRenderingContext2D, band: Band, branch: Branch | null,
  direction: Direction, phase: number, level: number, scale: number, flash: number) {
  const { start, joint, y, exit, width, end } = band;
  const dir = direction === 'up' ? 1 : -1;
  const rate = branch?.source[direction];
  if (rate === 0) return;
  const speed = rate === undefined ? 1 : (37 + 124 * laneIntensity(rate)) / (37 + 124 * level);
  const span = scale * (54 + 32 * level);
  const gap = scale * (285 - 112 * level);
  const trunk = joint - start;
  const length = trunk + (end - joint) / speed;
  const guide = Math.min(trunk * .48, width * 2.5);
  const point = (d: number) => {
    const after = Math.max(0, d - trunk) * speed;
    const k = branch ? smooth(1 + (d - trunk) / guide) : 0;
    const w = branch ? mix(width, branch.width, k) : width;
    const startY = mix(y, exit, smooth(d / trunk));
    const base = branch ? mix(startY + branch.offset * k, branch.y, smooth(after / (end - joint))) : startY;
    return { x: start + Math.min(d, trunk) + after, y: base + dir * w * .21, w };
  };
  function draw(head: number, size: number, glow: number) {
    const from = Math.max(0, head - size), to = Math.min(length, head);
    if (to - from < 1) return;
    const at = (t: number) => point(dir > 0 ? t : length - t);
    const a = at(from), b = at(to);
    const gradient = c.createLinearGradient(a.x, a.y, b.x, b.y);
    gradient.addColorStop(0, '#ffffff00');
    gradient.addColorStop(.35, '#ffffff22');
    gradient.addColorStop(.7, '#ffffff98');
    gradient.addColorStop(.85, '#fff');
    gradient.addColorStop(1, '#ffffff00');
    c.beginPath();
    c.moveTo(a.x, a.y);
    for (let i = 1; i <= 14; i++) {
      const p = at(mix(from, to, i / 14));
      c.lineTo(p.x, p.y);
    }
    const alpha = c.globalAlpha * Math.min(1, (to - from) / (size * .8)) * glow;
    c.strokeStyle = gradient;
    for (const [w, opacity] of [[.52, .12], [.4, .19], [.29, .27], [.17, .38], [.1, .55]]) {
      c.lineWidth = Math.max(1, w * b.w);
      c.globalAlpha = alpha * opacity;
      c.stroke();
    }
  }
  c.save();
  // 下载从末端返回；以主干为相位基准，避免不同长度的支路在汇合后出现多道重影。
  const first = (phase * gap + (dir < 0 ? length : 0)) % gap;
  for (let head = first; head < length + span; head += gap) draw(head, span, 1);
  if (flash > 0 && flash < 1) draw((length + span) * flash, span * 1.55, 1);
  c.restore();
}

// 未选线路保留原宽度与命中范围。只衰减颜色，末端不露出圆头或尖角。
function drawTrail(c: CanvasRenderingContext2D, band: Band, color: string, opacity: number) {
  const { start, y, joint, exit, width } = band;
  const half = width / 2;
  const path = new Path2D(`M${start} ${y - half}` + curve(start, y - half, joint, exit - half)
    + `L${joint} ${exit + half}` + curve(joint, exit + half, start, y + half) + 'Z');
  const g = c.createLinearGradient(start, 0, joint, 0);
  g.addColorStop(0, color + '06');
  g.addColorStop(.25, color + '20');
  g.addColorStop(.36, color + '22');
  g.addColorStop(.53, color + '1c');
  g.addColorStop(.72, color + '0e');
  g.addColorStop(.89, color + '03');
  g.addColorStop(.98, color + '00');
  c.save();
  c.globalAlpha = opacity;
  c.fillStyle = g;
  c.fill(path);
  c.restore();
}

// 整条主带和所有支路只填色一次，接合处不会出现裁切竖缝。
function drawBand(c: CanvasRenderingContext2D, band: Band, color: string, branches: Branch[],
  lane: LaneView, clock: Clock, scale: number, flash: number, motion: boolean) {
  const { start, y, joint, exit, end, width } = band;
  const half = width / 2;
  const shape = new Path2D(`M${start} ${y - half}` + curve(start, y - half, joint, exit - half));
  if (!branches.length) shape.arc(joint, exit, half, -Math.PI / 2, Math.PI / 2);
  for (const b of branches) {
    const mid = exit + b.offset, h = b.width / 2, step = (end - joint) / 3;
    shape.bezierCurveTo(joint + step, mid - h, end - step, b.y - h, end, b.y - h);
    shape.arc(end, b.y, h, -Math.PI / 2, Math.PI / 2);
    shape.bezierCurveTo(end - step, b.y + h, joint + step, mid + h, joint, mid + h);
  }
  const step = (joint - start) / 3;
  shape.bezierCurveTo(joint - step, exit + half, start + step, y + half, start, y + half);
  shape.closePath();
  const g = c.createLinearGradient(start, 0, end, 0);
  const split = (joint - start) / (end - start);
  g.addColorStop(0, color + '20');
  g.addColorStop(split * .58, color + 'ba');
  g.addColorStop(split, color);
  const focus = Math.min(1, branches.reduce((n, b) => n + b.emphasis, 0));
  if (branches.length) {
    g.addColorStop(mix(split, 1, .38), color + Math.round(232 - 182 * focus).toString(16));
    g.addColorStop(1, color + Math.round(200 - 164 * focus).toString(16));
  }
  c.save();
  c.fillStyle = g;
  c.fill(shape);
  c.clip(shape);
  for (const b of branches) {
    if (!b.emphasis) continue;
    const highlight = c.createLinearGradient(joint, 0, end, 0);
    highlight.addColorStop(0, color + '00');
    highlight.addColorStop(.36, color);
    c.globalAlpha = b.emphasis;
    c.strokeStyle = highlight;
    c.lineWidth = b.width * 1.12;
    c.stroke(new Path2D(`M${joint} ${exit + b.offset}` + curve(joint, exit + b.offset, end, b.y)));
  }
  if (motion && lane.traffic) {
    for (const dir of ['down', 'up'] as const) {
      if (!lane.traffic[dir]) continue;
      const level = laneIntensity(lane.traffic[dir]);
      for (const b of branches.length ? branches : [null]) {
        c.globalAlpha = b ? 1 - focus + b.emphasis : 1;
        if (c.globalAlpha > .001) pulses(c, band, b, dir, clock[dir], level, scale, b?.emphasis ? flash : 0);
      }
    }
  }
  c.restore();
}

export function createRibbonRenderer(root: HTMLDivElement) {
  const canvas = root.querySelector('canvas')!;
  const ctx = canvas.getContext('2d')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const clocks = new Map<string, Clock>();
  const emphasis = new Map<string, number>();
  let scene: RibbonScene;
  let frame = 0, last = 0, flashAt = -1000;
  let w = 0, h = 0, label = 0;
  let colors: string[] = [];
  let current: Exit | undefined;
  let turn: (Exit & { at: number; shades: Map<string, number> }) | undefined;

  function draw(now: number) {
    frame = 0;
    if (!scene || !w || !h || document.hidden) return;
    const { lanes, selected, heights, mini, sources, focus } = scene;
    const motion = !reduced.matches;
    const dt = Math.min(.06, Math.max(0, now - last) / 1000);
    last = now;
    const scale = mini ? .4 : 1;
    const start = mini ? 54 : w * .1229, y = mini ? 50 : h * .504;
    const normal = mini ? 158 : w * (innerWidth <= 1010 ? .514 : .572);
    const split = mini ? 125 : Math.min(w * .43, label - 146);
    const t = turn && motion ? smooth((now - turn.at) / 430) : 1;
    let animate = t < 1;
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';
    // 先画背景线路，再画选中的出口。命中区和动态曲线使用相同的坐标。
    const order = lanes.filter(l => l !== selected);
    if (selected) order.push(selected);
    for (const lane of order) {
      const index = lanes.indexOf(lane);
      const active = lane === selected, dim = !!selected && !active;
      const rate = lane.traffic;
      const busy = !!(rate?.up || rate?.down);
      const clock = clocks.get(lane.id) || { up: .36, down: .78, width: lane.width, shade: Number(dim) };
      clocks.set(lane.id, clock);
      const amount = motion ? 1 - Math.exp(-dt * 10) : 1;
      clock.width = mix(clock.width, lane.width, amount);
      if (Math.abs(clock.width - lane.width) < .08) clock.width = lane.width;
      animate ||= busy || clock.width !== lane.width;
      let width = Math.max(2, clock.width * scale);
      const joint = selected && sources.length ? split : normal;
      let exit = heights[index] * h, color = colors[index];
      if (!mini && selected && sources.length) exit = Math.max(38 + width / 2, exit);
      const d = `M${start} ${y}` + curve(start, y, joint, exit);
      const hit = root.querySelector(`[data-lane="${lane.id}"]`);
      if (hit?.getAttribute('d') !== d) hit?.setAttribute('d', d);
      if (lane.status === 'blocked') {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.setLineDash([3, mini ? 6 : 9]);
        ctx.stroke(new Path2D(d));
        ctx.restore();
        continue;
      }
      if (busy && motion) for (const dir of ['down', 'up'] as const) {
        const level = laneIntensity(rate?.[dir] || 0);
        clock[dir] = (clock[dir] + dt * (37 + 124 * level) / (285 - 112 * level)) % 1;
      }
      clock.shade = mix(turn?.shades.get(lane.id) ?? Number(dim), Number(dim), t);
      if (clock.shade > 0) drawTrail(ctx, { start, y, joint, exit, end: joint, width }, color, clock.shade);
      if (dim) continue;
      if (active) {
        if (turn) {
          const previous = turn;
          exit = mix(previous.y, exit, t);
          width = mix(previous.width, width, t);
          color = '#' + [1, 3, 5].map(k => Math.round(mix(parseInt(previous.color.slice(k, k + 2), 16),
            parseInt(color.slice(k, k + 2), 16), t)).toString(16).padStart(2, '0')).join('');
          if (t === 1) turn = undefined;
        }
        current = { y: exit, color, width };
      }
      const branches: Branch[] = [];
      if (active && sources.length) {
        let offset = -width / 2;
        const sum = sources.reduce((v, r) => v + r.part, 0);
        sources.forEach((source, k) => {
          const target = Number(source.name === focus);
          let weight = mix(emphasis.get(source.name) || 0, target, amount * (2 - amount));
          if (Math.abs(target - weight) < .005) weight = target;
          emphasis.set(source.name, weight);
          const size = width * (.17 + (1 - .17 * sources.length) * source.part / sum);
          const mid = offset + size / 2, to = rowPosition(k, sources.length) * h;
          const path = `M${joint} ${exit + mid}` + curve(joint, exit + mid, label, to);
          const hit = root.querySelector(`[data-arm="${k}"]`);
          if (hit?.getAttribute('d') !== path) hit?.setAttribute('d', path);
          branches.push({ offset: mid, y: to, width: size, source, emphasis: weight });
          offset += size;
        });
      }
      ctx.globalAlpha = busy ? 1 : .43;
      drawBand(ctx, { start, y, joint, exit, end: branches.length ? label : joint, width },
        color, branches, lane, clock, scale, (now - flashAt) / 780, motion);
      ctx.globalAlpha = 1;
    }
    if (animate && motion) frame = requestAnimationFrame(draw);
  }

  function refresh() {
    if (!scene) return;
    const style = getComputedStyle(root);
    colors = scene.lanes.map(l => style.getPropertyValue(l.status === 'blocked' ? '--p-bad' :
      l.status === 'flow' ? '--lane-' + l.tone : '--p-t3').trim());
    w = root.clientWidth;
    h = root.clientHeight;
    const hub = root.querySelector<HTMLElement>('.source-hub');
    label = hub ? hub.parentElement!.offsetLeft + hub.offsetWidth / 2 : 0;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    }
    cancelAnimationFrame(frame);
    draw(performance.now());
  }
  const resize = new ResizeObserver(refresh);
  resize.observe(root);
  const theme = new MutationObserver(refresh);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  reduced.addEventListener('change', refresh);
  document.addEventListener('visibilitychange', refresh);
  return {
    update(next: RibbonScene) {
      if (next.selected?.id !== scene?.selected?.id) {
        turn = next.selected && current ? {
          ...current, at: performance.now(), shades: new Map(Array.from(clocks, ([id, c]) => [id, c.shade])),
        } : undefined;
        current = undefined;
        emphasis.clear();
      }
      for (const name of emphasis.keys()) if (!next.sources.some(s => s.name === name)) emphasis.delete(name);
      if (next.focus !== scene?.focus) flashAt = next.focus ? performance.now() : -1000;
      scene = next;
      refresh();
    },
    dispose() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      theme.disconnect();
      reduced.removeEventListener('change', refresh);
      document.removeEventListener('visibilitychange', refresh);
    },
  };
}
