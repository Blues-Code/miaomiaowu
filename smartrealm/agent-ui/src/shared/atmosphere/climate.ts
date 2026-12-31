// 请求只使用用户选定城市的公共坐标，绝不从连接信息、出口 IP 或设备定位推断。
export const cities = new Map<string, [number, number]>([
  ['北京', [39.90, 116.40]],
  ['上海', [31.23, 121.47]],
  ['广州', [23.13, 113.26]],
  ['深圳', [22.54, 114.06]],
  ['杭州', [30.27, 120.15]],
  ['成都', [30.57, 104.07]],
  ['重庆', [29.56, 106.55]],
  ['南京', [32.06, 118.80]],
  ['武汉', [30.59, 114.31]],
  ['西安', [34.34, 108.94]],
  ['苏州', [31.30, 120.59]],
  ['天津', [39.12, 117.20]],
  ['青岛', [36.07, 120.38]],
  ['郑州', [34.75, 113.63]],
  ['长沙', [28.23, 112.94]],
  ['济南', [36.65, 117.12]],
  ['福州', [26.08, 119.30]],
  ['厦门', [24.48, 118.09]],
  ['合肥', [31.82, 117.23]],
  ['宁波', [29.87, 121.55]],
  ['沈阳', [41.80, 123.43]],
  ['哈尔滨', [45.80, 126.53]],
  ['长春', [43.82, 125.32]],
  ['大连', [38.91, 121.61]],
  ['昆明', [25.04, 102.71]],
  ['大理', [25.61, 100.27]],
  ['拉萨', [29.65, 91.12]],
  ['三亚', [18.25, 109.51]],
  ['香港', [22.32, 114.17]],
  ['台北', [25.03, 121.57]],
  ['新加坡', [1.35, 103.82]],
  ['东京', [35.68, 139.69]],
  ['首尔', [37.57, 126.98]],
  ['悉尼', [-33.87, 151.21]],
  ['伦敦', [51.51, -.13]],
  ['巴黎', [48.86, 2.35]],
  ['纽约', [40.71, -74.01]],
  ['洛杉矶', [34.05, -118.24]],
  ['旧金山', [37.77, -122.42]],
  ['温哥华', [49.28, -123.12]],
]);

export const conditions = {
  clear: '晴朗', cloud: '多云', rain: '下雨', snow: '落雪', fog: '薄雾', storm: '雷雨',
};
export type Weather = keyof typeof conditions;
export const weatherTypes = Object.keys(conditions) as Weather[];

export interface Scene {
  minute: number;
  weather: Weather;
  // 预览时沿用城市的日照长度，固定后即使离线也能还原当时的光线。
  rise: number;
  set: number;
}

export interface AtmospherePrefs {
  enabled: boolean;
  city: string;
  strength: number;
  fixed?: Scene;
}

export const defaultSky: AtmospherePrefs = { enabled: true, city: '', strength: 80 };
export const standardDay = { rise: 360, set: 1080 };

export interface Sky {
  /** 0…24。调整日照长度后，6 和 18 分别对应当地日出和日落。 */
  hour: number;
  weather: Weather;
}

export interface Forecast extends Omit<Scene, 'minute'> {
  clock: Intl.DateTimeFormat;
}

export const hhmm = (minutes: number) =>
  String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');

function minutes(text: string): number {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) return NaN;
  return Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
}

export function solarHour(min: number, rise = 360, set = 1080) {
  if (min <= rise) return (6 * min) / rise;
  if (min < set) return 6 + (12 * (min - rise)) / (set - rise);
  return 18 + (6 * (min - set)) / (1440 - set);
}

export function dayPhase(hour: number) {
  if (hour < 4.7 || hour >= 22.6) return '深夜';
  if (hour < 5.7) return '黎明';
  if (hour < 7.6) return '清晨';
  if (hour < 11) return '上午';
  if (hour < 13.6) return '正午';
  if (hour < 16.7) return '午后';
  if (hour < 18.7) return '傍晚';
  return '夜晚';
}

// 只用于手动播放一天，不参与真实天气判断。
export function previewWeather(minute: number): Weather {
  const hour = minute / 60;
  if (hour < 2.4) return 'clear';
  if (hour < 5.8) return 'fog';
  if (hour < 10) return 'clear';
  if (hour < 12.6) return 'cloud';
  if (hour < 14.8) return 'rain';
  if (hour < 16.4) return 'storm';
  if (hour < 19.5) return 'clear';
  return hour < 20.9 ? 'rain' : 'snow';
}

export function fromWeatherCode(code: number): Weather | undefined {
  if (code === 0 || code === 1) return 'clear';
  if (code === 2 || code === 3) return 'cloud';
  if (code === 45 || code === 48) return 'fog';
  if ([71, 73, 75, 77, 85, 86].includes(code)) return 'snow';
  if ([95, 96, 99].includes(code)) return 'storm';
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return 'rain';
}

export async function fetchForecast(city: string, signal: AbortSignal): Promise<Forecast> {
  const coords = cities.get(city);
  if (!coords) throw new Error('未知城市');
  const query = new URLSearchParams({
    latitude: coords[0].toFixed(2), longitude: coords[1].toFixed(2),
    current: 'weather_code', daily: 'sunrise,sunset', timezone: 'auto', forecast_days: '1',
  });
  // 不能复用本地 apiGet，它会携带面板访问令牌。
  const response = await fetch('https://api.open-meteo.com/v1/forecast?' + query, {
    signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
  });
  if (!response.ok) throw new Error('天气暂时不可用');
  const data = await response.json();
  const weather = fromWeatherCode(data.current.weather_code);
  const rise = minutes(data.daily.sunrise[0].slice(11));
  const set = minutes(data.daily.sunset[0].slice(11));
  if (!weather || !data.timezone || !(0 < rise && rise < set && set < 1440)) throw new Error('天气数据不完整');
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: data.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return { weather, rise, set, clock };
}

export function sceneAt(prefs: AtmospherePrefs, date: Date, forecast?: Forecast): Scene {
  if (prefs.fixed) return prefs.fixed;
  if (forecast) {
    const { clock, weather, rise, set } = forecast;
    const minute = minutes(clock.format(date));
    if (Number.isFinite(minute)) return { minute, weather, rise, set };
  }
  return { ...standardDay, minute: date.getHours() * 60 + date.getMinutes(), weather: 'clear' };
}

export function skyOf({ minute, rise, set, weather }: Scene): Sky {
  return { hour: solarHour(minute, rise, set), weather };
}
