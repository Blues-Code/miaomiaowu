import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  conditions,
  defaultSky,
  fetchForecast,
  fromWeatherCode,
  hhmm,
  previewWeather,
  sceneAt,
  skyOf,
  solarHour,
  standardDay,
} from './climate';

describe('时段与天气', () => {
  it('没有城市或天气不可用时，使用本机时间而不是出口所在时区', () => {
    expect(sceneAt(defaultSky, new Date(2026, 11, 31, 18, 30))).toEqual({
      ...standardDay,
      minute: 1110,
      weather: 'clear',
    });
  });
  it('以实际日出日落为晨昏，整天连续，跨午夜回到同一个颜色', () => {
    const hours = Array.from({ length: 1441 }, (_, i) => solarHour(i, 455, 1018));
    expect([hours[0], hours[455], hours[1018], hours[1440]]).toEqual([0, 6, 18, 24]);
    expect(hours.every((h, i) => i === 0 || (h > hours[i - 1] && h - hours[i - 1] < 0.03))).toBe(true);
    expect(hhmm(455)).toBe('07:35');
    expect(hhmm(1439)).toBe('23:59');
  });
  it('只有模拟演示会按时间编排天气', () => {
    const demo = Array.from({ length: 1440 }, (_, i) => previewWeather(i));
    expect(new Set(demo)).toEqual(new Set(Object.keys(conditions)));
    expect(previewWeather(23 * 60)).toBe('snow');
    expect(sceneAt(defaultSky, new Date(2026, 11, 31, 23)).weather).toBe('clear');
  });
  it('区分雨、雪、雾和雷雨，不把未知代码当成晴天', () => {
    expect([0, 1, 2, 3, 45, 48, 51, 67, 71, 77, 82, 85, 86, 95, 99, 999].map(fromWeatherCode)).toEqual([
      'clear',
      'clear',
      'cloud',
      'cloud',
      'fog',
      'fog',
      'rain',
      'rain',
      'snow',
      'snow',
      'rain',
      'snow',
      'snow',
      'storm',
      'storm',
      undefined,
    ]);
  });
});

describe('城市天气联动', () => {
  afterEach(() => vi.unstubAllGlobals());
  const signal = new AbortController().signal;
  const daily = { sunrise: ['2026-12-31T07:35'], sunset: ['2026-12-31T16:58'] };
  it('仅发送选中城市的公共坐标，使用城市时区，不带本地面板的凭据', async () => {
    const send = vi.fn().mockResolvedValue(
      Response.json({
        timezone: 'Asia/Shanghai',
        current: { weather_code: 73 },
        daily,
      }),
    );
    vi.stubGlobal('fetch', send);
    const forecast = await fetchForecast('北京', signal);
    const [url, opts] = send.mock.calls[0];
    const address = new URL(url);
    expect(address.origin).toBe('https://api.open-meteo.com');
    expect([...address.searchParams.keys()].sort()).toEqual([
      'current',
      'daily',
      'forecast_days',
      'latitude',
      'longitude',
      'timezone',
    ]);
    expect(address.searchParams.get('latitude')).toBe('39.90');
    expect(opts).toEqual({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal });
    const now = new Date('2026-12-30T23:35:00Z');
    const scene = sceneAt(defaultSky, now, forecast);
    expect(scene).toEqual({ minute: 455, rise: 455, set: 1018, weather: 'snow' });
    expect(skyOf(scene)).toEqual({ hour: 6, weather: 'snow' });
    const fixed = { ...scene, minute: 1018, weather: 'fog' as const };
    expect(sceneAt({ ...defaultSky, fixed }, now, forecast)).toEqual(fixed);
    expect(skyOf(sceneAt({ ...defaultSky, fixed }, now))).toEqual({ hour: 18, weather: 'fog' });
  });
  it('没有选择有效城市时不联网', async () => {
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    await expect(fetchForecast('', signal)).rejects.toThrow();
    await expect(fetchForecast('未配置', signal)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
  it('拒绝无效时间、时区、未知天气和失败的响应', async () => {
    const data = { timezone: 'Asia/Shanghai', current: { weather_code: 1 }, daily };
    for (const response of [
      Response.json({ ...data, daily: { ...daily, sunrise: ['2026-12-31T25:00'] } }),
      Response.json({ ...data, timezone: 'invalid' }),
      Response.json({ ...data, current: { weather_code: -1 } }),
      new Response('', { status: 503 }),
    ]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
      await expect(fetchForecast('北京', signal)).rejects.toThrow();
    }
  });
});
