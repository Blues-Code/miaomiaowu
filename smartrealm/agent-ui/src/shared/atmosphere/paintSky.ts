import { type Sky, type Weather, weatherTypes } from './climate';

type Brush = CanvasRenderingContext2D;
type Layers = Record<Weather, number>;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const wrap = (x: number, n: number) => ((x % n) + n) % n;
function ease(value: number) {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
}
function blend(a: string, b: string, t: number) {
  return (
    '#' +
    [1, 3, 5]
      .map((i) => {
        const start = parseInt(a.slice(i, i + 2), 16);
        const end = parseInt(b.slice(i, i + 2), 16);
        return Math.round(mix(start, end, t))
          .toString(16)
          .padStart(2, '0');
      })
      .join('')
  );
}

// 粒子由同一组种子生成。调整窗口尺寸、切页和隐藏后恢复时不重新随机铺满。
function particles() {
  let seed = 95;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: 310 }, (_, index) => ({
    x: rand(),
    y: rand(),
    r: rand(),
    speed: 11 + rand() * 20,
    drift: rand() * Math.PI * 2,
    flake: index % 9 === 0,
  }));
}
const fall = particles();

function glow(c: Brush, x: number, y: number, w: number, h: number, color: string, power: number) {
  c.save();
  c.translate(x, y);
  c.scale(w, h);
  const g = c.createRadialGradient(0, 0, 0, 0, 0, 1);
  g.addColorStop(0, color);
  g.addColorStop(0.55, color + '72');
  g.addColorStop(1, color + '00');
  c.fillStyle = g;
  c.globalAlpha = power;
  c.fillRect(-1, -1, 2, 2);
  c.restore();
}
// 每组颜色依次是天顶、近地、光晕、远山和色光。浅深主题使用同一条日照曲线。
const palettes: Array<[number, string, string]> = [
  [0, '929bd8 c7d7fb 94e8f3 6778bc a591fb', '101c47 244676 40dccc 0d1634 8560ef'],
  [4.5, '9ba9e0 d6ddfd b1dafa 7885bc c895fc', '162047 3c4876 7cdde3 121b38 774ade'],
  [5.6, 'c3bcef feded4 ffc984 a997c5 eeaff8', '322f62 925777 ff9666 291d44 874b94'],
  [6.5, 'f8d1c2 fff2cf ffc363 b39bb1 ffaa89', '64435e c4845b ffa250 312046 d573a6'],
  [8.3, 'acd4ff fff0d4 fff6b4 82abd6 8cd9e9', '20466c 735d60 ffb350 102445 6dbbc5'],
  [12, '92ceff dcf8fc fffdda 62acd6 52e9e3', '153366 1c647e 9bcfe9 0b2444 11b6cf'],
  [15.7, 'b0d5ff fdf6d7 fff3b7 77a6c1 72d6fc', '204371 375a76 ffd486 142345 438bc4'],
  [17.2, 'd9bee9 ffe3bd ffb04d ac839e faac8a', '4b3761 b46660 ff994c 261f42 b76388'],
  [18, 'f4b5b2 ffdfb2 ff964c 9e7199 d69bea', '563666 b36157 ff8f3c 271d47 c8659c'],
  [18.8, 'ac9add ffcdbc ffa180 7a6aa5 c87cfa', '2c295b 814e73 ff8758 1b1a40 8248db'],
  [20.3, '989fda d2d3ff 99daff 707cbc c59aff', '181b4b 383e82 53cfeb 0e1439 9751e3'],
  [24, '929bd8 c7d7fb 94e8f3 6778bc a591fb', '101c47 244676 40dccc 0d1634 8560ef'],
];
function palette(h: number, night: boolean) {
  const k = Math.max(
      1,
      palettes.findIndex((r) => r[0] >= h),
    ),
    a = palettes[k - 1],
    b = palettes[k],
    i = night ? 2 : 1;
  const colors = b[i].split(' ');
  return a[i].split(' ').map((v, j) => blend('#' + v, '#' + colors[j], ease((h - a[0]) / (b[0] - a[0]))));
}
const arc2 = Math.PI * 2;
function disc(c: Brush, x: number, y: number, r: number, color: string, alpha: number) {
  c.fillStyle = color;
  c.globalAlpha = alpha;
  c.beginPath();
  c.arc(x, y, r, 0, arc2);
  c.fill();
}
function celestial(c: Brush, w: number, h: number, stars: number, clear: number, solar: number, accent: string) {
  const x = w * (w < 550 ? 0.21 : 0.322) + Math.min(29, w * 0.028) * Math.cos(((solar - 12) * Math.PI) / 12);
  const y = w < 550 ? 71 : 67 + Math.min(11, h * 0.018) * Math.cos((solar * Math.PI) / 6);
  const r = Math.min(w * 0.033, h * 0.032, 24);
  const a = ease((stars - 0.24) / 0.76) * clear;
  if (a > 0.01) {
    const count = Math.min(fall.length, Math.round((w * h) / 4400));
    for (let i = 0; i < count; i++) {
      const p = fall[i];
      const x = p.x * w,
        y = p.y * h;
      const alpha = (0.24 + 0.64 * p.r) * a;
      disc(c, x, y, 0.34 + p.r * 1.15, '#ffffff', alpha);
      if (p.r > 0.93) {
        c.fillStyle = '#ffffff';
        c.globalAlpha = alpha * 0.66;
        c.beginPath();
        c.moveTo(x, y - 4);
        c.quadraticCurveTo(x, y, x + 3.2, y);
        c.quadraticCurveTo(x, y, x, y + 4);
        c.quadraticCurveTo(x, y, x - 3.2, y);
        c.quadraticCurveTo(x, y, x, y - 4);
        c.fill();
      }
    }
    glow(c, x, y, 5 * r, 5 * r, '#cff5ff', 0.24 * a);
    c.save();
    c.translate(x, y);
    c.rotate(-0.3);
    c.fillStyle = '#faffff';
    c.globalAlpha = 0.94 * a;
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 1.5);
    c.arc(r * 0.4, -r * 0.4, r * 0.72, -2.159, -5.695, true);
    c.closePath();
    c.fill();
    c.restore();
  }
  const sun = clear * (1 - ease((stars - 0.03) / 0.68));
  if (sun > 0.01) {
    glow(c, x, y, r * 8, r * 7, accent, sun * 0.54);
    glow(c, x, y, r * 3.8, r * 3.8, '#fff4b5', sun * 0.46);
    disc(c, x, y, r, '#fffee6', sun * 0.98);
    disc(c, x, y, r * 1.25, '#fffad5', sun * 0.16);
    const rays = [-1, -0.64, -0.51, -0.2, 0.15];
    for (const rad of rays) {
      const ray = c.createLinearGradient(x, y, x + h * rad, y + h);
      ray.addColorStop(0, '#ffffe9');
      ray.addColorStop(0.85, '#fffff200');
      c.globalAlpha = 0.1 * sun;
      c.fillStyle = ray;
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x + h * (rad - 0.065), h);
      c.lineTo(x + h * (rad + 0.075), h);
      c.closePath();
      c.fill();
    }
  }
  c.globalAlpha = 1;
}
function veilClouds(c: Brush, w: number, h: number, t: number, cover: number, low: boolean, night: boolean) {
  if (cover < 0.005) return;
  const color = night ? '#c0d7ed' : '#ffffff';
  for (let i = 0; i < 8; i++) {
    const p = fall[i + 22],
      u = p.x * 0.85 + 0.106 * Math.sin(t * (0.055 + p.r * 0.032) + p.drift);
    const y = low ? 0.36 + p.y * 0.61 : 0.06 + p.y * 0.65;
    const span = w * (0.12 + p.r * 0.22);
    const height = h * (low ? 0.18 : 0.07 + p.r * 0.055);
    const alpha = (night ? 0.19 : 0.49) * cover;
    glow(c, w * u, y * h, span, height, color, alpha);
    if (!low) {
      glow(c, w * u + 0.19 * span, y * h - height * 0.46, span * 0.42, height * 0.81, color, alpha * 0.95);
      glow(c, w * u - 0.33 * span, y * h + height * 0.17, span * 0.58, height * 0.77, color, alpha * 0.71);
    }
  }
}
function polar(c: Brush, w: number, h: number, t: number, a: number, color: string, night: boolean) {
  if (a < 0.005) return;
  // 色光由相邻的透明光斑构成，不出现酷似另一条线路的硬边。
  c.save();
  c.scale(w, h);
  for (let j = 0; j < 2; j++) {
    const phase = 0.45 * Math.sin(t * 0.18) + j * 0.75;
    for (let i = 0; i < 19; i++) {
      const x = i * 0.045,
        u = 6.1 * x + phase,
        y = 0.52 + 0.15 * j + 0.17 * Math.sin(u);
      c.save();
      c.translate(x, y);
      c.transform(1, 1.037 * Math.cos(u), 0, 1, 0, 0);
      const power = a * (night ? 0.24 : 0.17) * ease((0.87 - x) / 0.36);
      glow(c, 0, 0, 0.105, 0.085 + 0.025 * Math.sin(u + 0.18 * t), j ? '#39e6db' : color, power);
      glow(c, 0, -0.1, 0.108, 0.23, j ? '#4aceed' : color, power * 0.47);
      c.restore();
    }
  }
  c.restore();
}
function hills(c: Brush, w: number, h: number, shade: string, haze: number, night: boolean) {
  c.save();
  c.scale(w, h);
  const peaks = [
    [
      [0, 0.84],
      [0.06, 0.9],
      [0.17, 0.918],
      [0.25, 0.854],
      [0.31, 0.924],
      [0.39, 0.895],
      [0.454, 0.926],
      [0.58, 0.795],
      [0.635, 0.838],
      [0.708, 0.767],
      [0.81, 0.844],
      [1, 0.85],
    ],
    [
      [0, 0.92],
      [0.054, 0.9],
      [0.163, 0.982],
      [0.24, 0.916],
      [0.31, 0.929],
      [0.389, 0.977],
      [0.492, 0.91],
      [0.548, 0.88],
      [0.657, 0.927],
      [0.76, 0.81],
      [1, 0.85],
    ],
    [
      [0, 0.934],
      [0.13, 0.985],
      [0.21, 0.95],
      [0.35, 0.987],
      [0.405, 0.966],
      [0.46, 0.98],
      [0.515, 0.951],
      [0.571, 0.933],
      [0.62, 0.962],
      [0.72, 0.914],
      [1, 0.92],
    ],
  ];
  for (const [z, p] of peaks.entries()) {
    c.beginPath();
    c.moveTo(0, 1);
    c.lineTo(p[0][0], p[0][1]);
    for (let i = 1; i < p.length; i++) {
      const [x, y] = p[i],
        [x0, y0] = p[i - 1];
      for (let j = 1; j <= 16; j++) {
        const n = j / 16,
          u = mix(x0, x, n);
        const v =
          mix(y0, y, 0.42 * ease(n) + 0.58 * n) +
          Math.sin(29 * u + z) * 0.005 +
          Math.cos(u * 184 - z) * 0.003 +
          Math.sin(u * 395 + z) * 0.00145;
        c.lineTo(u, v);
      }
    }
    c.lineTo(1, 1);
    c.closePath();
    const g = c.createLinearGradient(0, 0.81 + z * 0.066, 0, 1);
    g.addColorStop(0, shade);
    g.addColorStop(1, shade + (z === 2 ? 'ee' : '4a'));
    c.fillStyle = g;
    c.globalAlpha = (night ? 0.34 : 0.21) * (1 - haze * 0.55);
    c.fill();
  }
  c.restore();
}
function showers(c: Brush, w: number, h: number, t: number, amount: number, storm: number, night: boolean) {
  if (amount < 0.01) return;
  const n = Math.min(fall.length, Math.round((w * h) / 2450));
  c.save();
  c.lineCap = 'round';
  for (let i = 0; i < n; i++) {
    const p = fall[i],
      speed = 119 + 130 * p.r;
    const y = wrap(p.y * h + t * speed, h + 36) - 18;
    const x = wrap(p.x * w - y * (0.18 + 0.1 * storm), w);
    const clear = ease(y / 38) * ease((h - y) / 25);
    const len = 6 + p.r * 14 + storm * 5;
    c.globalAlpha = amount * clear * (0.16 + p.r * 0.44);
    c.strokeStyle = night || i % 3 === 0 ? '#d4f5ff' : '#6993c1';
    c.lineWidth = 0.5 + p.r * 0.92;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x - len * (0.18 + storm * 0.1), y + len);
    c.stroke();
  }
  for (let i = 0; i < 14; i++) {
    const p = fall[i * 3],
      q = wrap(t * (0.56 + p.r * 0.4) + p.drift, 1);
    c.strokeStyle = night ? '#b5daef' : '#effdff';
    c.lineWidth = 1;
    c.globalAlpha = amount * (1 - q) * 0.72;
    c.beginPath();
    c.ellipse(p.x * w, (0.91 + p.y * 0.09) * h, q * 17, q * 3, 0, 0, arc2);
    c.stroke();
  }
  c.restore();
}
function snow(c: Brush, w: number, h: number, t: number, ice: number, night: boolean) {
  const total = Math.min(fall.length, Math.round((w * h) / 3550));
  const blue = night ? '#e3f7ff' : '#f9fcff';
  for (let n = 0; n < total; n++) {
    const p = fall[n],
      d = p.r;
    const x = p.x * w + 14 * Math.sin(t * 0.28 + p.drift) + 7 * Math.sin(p.drift + t * 0.6);
    const y = ((p.y * h + t * p.speed) % (h + 30)) - 15;
    const fade = ease((y + 10) / 30) * ease((h + 10 - y) / 32);
    if (fade < 0.01) continue;
    const a = (0.54 + 0.45 * d) * fade * ice;
    c.save();
    c.translate(x, y);
    c.rotate(p.drift + t * (0.1 + d * 0.17));
    c.globalAlpha = a;
    if (p.flake) {
      const r = 4 + d * 5;
      c.strokeStyle = blue;
      c.lineCap = 'round';
      c.lineWidth = 1 + d * 0.49;
      if (!night) {
        c.shadowColor = '#6297e1';
        c.shadowBlur = 4;
      }
      c.beginPath();
      for (let i = 0; i < 6; i++) {
        c.moveTo(0, 0);
        c.lineTo(0, r);
        c.moveTo(-r * 0.24, r * 0.71);
        c.lineTo(0, r * 0.5);
        c.lineTo(r * 0.24, r * 0.71);
        c.rotate(Math.PI / 3);
      }
      c.stroke();
    } else {
      c.beginPath();
      c.fillStyle = night ? '#e4f5ff' : d < 0.32 ? '#769cd2' : '#ffffff';
      if (d > 0.72) {
        c.shadowBlur = 6;
        c.shadowColor = night ? '#a1efff' : '#6c94ed';
      }
      c.arc(0, 0, 0.65 + 1.65 * d, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  }
}

// 整窗只共用一片天空。远山、日月与渐变在时间或天气变化时才重画；
// 云、极光和雨雪在另一层缓慢移动，不跟随流量采样重置。
export function createSkyPainter(root: HTMLDivElement) {
  const [base, air] = Array.from(root.querySelectorAll('canvas'));
  const land = base.getContext('2d')!,
    fx = air.getContext('2d')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let w = 0,
    h = 0,
    night = false,
    active = false,
    dirty = true;
  let sky: Sky | undefined,
    amount: Layers,
    from: Layers,
    changed = 0;
  let animation = 0,
    timer = 0,
    elapsed = 0,
    rainTime = 0,
    last = 0;
  let solar = 0;
  let phase: { at: number; start: number; delta: number } | undefined;
  let aura = '#ffffff',
    stars = 0,
    shade = 0;

  function draw(now: number) {
    animation = 0;
    if (!sky || !w || !h || document.hidden) return;
    const moving = active && !reduced.matches;
    const dt = last && moving ? Math.max(0, Math.min(0.3, (now - last) / 1000)) : 0;
    elapsed += dt;
    last = moving ? now : 0;
    if (phase) {
      const progress = moving ? ease((now - phase.at) / 600) : 1;
      solar = wrap(phase.start + phase.delta * progress, 24);
      dirty = true;
      if (progress === 1) phase = undefined;
    }
    if (changed) {
      const zoom = moving ? ease((now - changed) / 850) : 1;
      for (const key of weatherTypes) amount[key] = mix(from[key], Number(key === sky.weather), zoom);
      dirty = true;
      if (zoom === 1) changed = 0;
    }
    const { cloud, rain, snow: ice, fog, storm } = amount,
      wet = rain + storm;
    if (dirty) {
      stars = 1 - ease((solar - 5.05) / 1.25) + ease((solar - 18.03) / 1.35);
      const clear = 1 - 0.65 * cloud - 0.9 * ice - 0.94 * fog - wet;
      shade = 0.42 * cloud + 0.77 * rain + 0.35 * ice + 0.73 * fog + 0.95 * storm;
      const [zenith, horizon, accent, ridge, tint] = palette(solar, night);
      aura = tint;
      const g = land.createLinearGradient(0, 0, w * 0.05, h);
      g.addColorStop(0, blend(zenith, night ? '#243451' : '#8ca3c7', shade));
      g.addColorStop(0.75, blend(horizon, night ? '#3d5575' : '#dceaf6', shade));
      g.addColorStop(1, blend(horizon, night ? '#233753' : '#c2d3e6', shade));
      land.globalAlpha = 1;
      land.fillStyle = g;
      land.fillRect(0, 0, w, h);
      glow(land, w * 0.64, h * 0.4, w * 0.53, h * 0.82, aura, (1 - shade) * 0.43);
      glow(land, w * 0.26, h * 0.91, w * 0.48, h * 0.7, accent, (1 - shade) * 0.44);
      celestial(land, w, h, stars, Math.max(0, clear), solar, accent);
      hills(land, w, h, ridge, fog, night);
      dirty = false;
    }
    fx.clearRect(0, 0, w, h);
    polar(fx, w, h, elapsed, stars * (1 - shade), aura, night);
    veilClouds(fx, w, h, elapsed, 0.14 + 0.86 * cloud + 0.74 * wet + 0.34 * ice, false, night);
    veilClouds(fx, w, h, elapsed, 0.82 * fog + 0.16 * ice + 0.12 * wet, true, night);
    if (storm > 0.01)
      glow(
        fx,
        w * 0.36,
        h * 0.015,
        w * 0.47,
        h * 0.86,
        '#cce4ff',
        storm * (0.03 + 0.29 * Math.pow(0.5 + 0.5 * Math.cos(elapsed * 1.2), 10)),
      );
    if (ice > 0.01) snow(fx, w, h, elapsed, ice, night);
    // 雷雨渐强只改变接下来的速度，不能乘以整个运行时长，否则雨滴会跳位。
    rainTime += dt * (1 + 0.45 * storm);
    showers(fx, w, h, rainTime, wet, storm, night);
    if (moving) {
      // 雨雪、切换约 24 帧，缓慢的云光只需 5–10 帧。不要在高刷屏上每帧空转。
      const interval = changed || phase || wet || ice ? 40 : stars || cloud || fog ? 100 : 200;
      timer = window.setTimeout(() => {
        animation = requestAnimationFrame(draw);
      }, interval - 8);
    }
  }
  function stop() {
    window.clearTimeout(timer);
    cancelAnimationFrame(animation);
  }
  function redraw() {
    stop();
    dirty = true;
    draw(performance.now());
  }
  function resize() {
    w = root.clientWidth;
    h = root.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(devicePixelRatio || 1, 1.5, Math.sqrt(2000000 / (w * h)));
    for (const layer of [land, fx]) {
      layer.canvas.width = Math.round(w * dpr);
      layer.canvas.height = Math.round(h * dpr);
      layer.setTransform(layer.canvas.width / w, 0, 0, layer.canvas.height / h, 0, 0);
    }
    redraw();
  }
  function readTheme() {
    const theme = document.documentElement.dataset.theme;
    const dark = theme === 'deeptide' || theme === 'basalt';
    if (night !== dark) {
      night = dark;
      redraw();
    }
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(root);
  const observer = new MutationObserver(readTheme);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  reduced.addEventListener('change', redraw);
  document.addEventListener('visibilitychange', redraw);
  readTheme();
  resize();
  return {
    update(next: Sky, visible: boolean) {
      if (!sky) {
        amount = { clear: 0, cloud: 0, rain: 0, snow: 0, fog: 0, storm: 0 };
        amount[next.weather] = 1;
      } else if (sky.weather !== next.weather) {
        changed = performance.now();
        from = { ...amount };
      }
      // 刻度跳转走跨午夜的短路径；连贯拖动和播放时直接跟手。
      if (!sky || sky.hour !== next.hour) {
        const delta = wrap(next.hour - solar + 12, 24) - 12;
        if (sky && !phase && Math.abs(delta) > 0.25 && visible && active && !reduced.matches) {
          phase = { at: performance.now(), start: solar, delta };
        } else {
          phase = undefined;
          solar = next.hour;
        }
      }
      sky = next;
      active = visible;
      redraw();
    },
    dispose() {
      stop();
      resizeObserver.disconnect();
      observer.disconnect();
      reduced.removeEventListener('change', redraw);
      document.removeEventListener('visibilitychange', redraw);
    },
  };
}
