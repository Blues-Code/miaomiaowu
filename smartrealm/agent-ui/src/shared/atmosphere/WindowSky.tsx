import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  cities,
  defaultSky,
  fetchForecast,
  sceneAt,
  skyOf,
  type AtmospherePrefs,
  type Forecast,
  type Sky,
} from './climate';
import { createSkyPainter } from './paintSky';
import './windowSky.css';

interface Reading {
  city: string;
  forecast?: Forecast;
  next: number;
}

function useWeather(city: string, visible: boolean) {
  const [reading, setReading] = useState<Reading>();
  const result = city && reading?.city === city ? reading : undefined;
  useEffect(() => {
    if (!city || !visible) return;
    const controller = new AbortController();
    let timeout: number;
    let disposed = false;
    async function refresh() {
      timeout = window.setTimeout(() => controller.abort(), 9000);
      let forecast: Forecast | undefined;
      try {
        forecast = await fetchForecast(city, controller.signal);
      } catch {
        // 离线时回到本机时间，不用模拟天气冒充实况。
      } finally {
        window.clearTimeout(timeout);
      }
      if (!disposed) setReading({ city, forecast, next: Date.now() + 15 * 60_000 });
    }
    // 按上次查询时间续排。切页、快速换城市和 StrictMode 探测不会重复请求。
    const timer = window.setTimeout(refresh, Math.max(180, (result?.next ?? 0) - Date.now()));
    return () => {
      disposed = true;
      controller.abort();
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
    };
  }, [city, visible, result]);

  return {
    forecast: result?.forecast,
    loading: !!city && !result,
    failed: !!result && !result.forecast,
    retry: () => setReading(undefined),
  };
}

export function useWindowClimate(prefs: AtmospherePrefs, visible: boolean) {
  const [focused, setFocused] = useState(() => document.hasFocus());
  const [now, setNow] = useState(() => new Date());
  const active = visible && focused;
  const automatic = !prefs.fixed;
  const city = prefs.enabled && automatic && cities.has(prefs.city) ? prefs.city : '';
  const weather = useWeather(city, visible);
  useEffect(() => {
    const sync = () => setFocused(document.hasFocus());
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
    };
  }, []);
  useEffect(() => {
    if (!visible || !automatic) return;
    let timer: number;
    function tick() {
      setNow(new Date());
      timer = window.setTimeout(tick, 60_000 - (Date.now() % 60_000));
    }
    tick();
    return () => window.clearTimeout(timer);
  }, [visible, automatic]);
  return { ...weather, active, scene: sceneAt(prefs, now, weather.forecast) };
}

export function WindowSky({ sky, active, strength }: { sky: Sky; active: boolean; strength: number }) {
  const host = useRef<HTMLDivElement>(null);
  const painter = useRef<ReturnType<typeof createSkyPainter> | null>(null);
  const { hour, weather } = sky;
  useLayoutEffect(() => {
    const instance = createSkyPainter(host.current!);
    painter.current = instance;
    return () => instance.dispose();
  }, []);
  useLayoutEffect(() => {
    painter.current?.update({ hour, weather }, active);
  }, [hour, weather, active]);
  return (
    <div className="window-sky" ref={host} aria-hidden="true" style={{ opacity: strength / 100 }}>
      <canvas />
      <canvas />
    </div>
  );
}

export function MiniSky({ prefs = defaultSky, visible }: { prefs?: AtmospherePrefs; visible: boolean }) {
  const { scene, active } = useWindowClimate(prefs, visible);
  return prefs.enabled ? <WindowSky sky={skyOf(scene)} active={active} strength={prefs.strength} /> : null;
}
