import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { apiPost } from '../../shared/api';
import {
  cities,
  conditions,
  dayPhase,
  defaultSky,
  hhmm,
  previewWeather,
  skyOf,
  standardDay,
  weatherTypes,
  type AtmospherePrefs,
  type Scene,
  type Weather,
} from '../../shared/atmosphere/climate';
import { useWindowClimate, WindowSky } from '../../shared/atmosphere/WindowSky';
import './atmosphere.css';

interface Sample {
  scene: Scene;
  strength: number;
}

interface Props {
  saved?: AtmospherePrefs;
  ready: boolean;
  visible: boolean;
  onSaved: (next: AtmospherePrefs) => void;
  onError: (msg: string) => void;
  children: ReactNode;
}

function useAtmosphere({ saved: prefs = defaultSky, visible, onSaved, onError }: Props) {
  const [saving, setSaving] = useState(false);
  const [strength, setStrength] = useState<number>();
  const [preview, setPreview] = useState<Sample>();
  const climate = useWindowClimate(prefs, visible);
  async function save(patch: Partial<AtmospherePrefs>) {
    if (saving) return;
    const next = { ...prefs, ...patch };
    setSaving(true);
    try {
      await apiPost('/api/action', { action: 'setAtmosphere', atmosphere: next });
      onSaved(next);
      setPreview(undefined);
    } catch {
      onError('无法保存背景设置，请重试');
    } finally {
      setStrength(undefined);
      setSaving(false);
    }
  }
  return { prefs, climate, preview, setPreview, saving, save, strength, setStrength };
}

type Controls = ReturnType<typeof useAtmosphere>;
const Climate = createContext<Controls | null>(null);

// 画布属于窗口而不是页面。切换页面只替换 PageStage，预览进度和粒子都连续。
export function PanelWindow(props: Props) {
  const controls = useAtmosphere(props);
  const { prefs, climate, preview, strength } = controls;
  return (
    <Climate.Provider value={controls}>
      <div className="app">
        {props.ready && (preview || prefs.enabled) && (
          <WindowSky
            sky={skyOf(preview?.scene ?? climate.scene)}
            active={climate.active}
            strength={preview?.strength ?? strength ?? prefs.strength}
          />
        )}
        {props.children}
      </div>
    </Climate.Provider>
  );
}

const glyphs = {
  clear: (
    <>
      <circle cx="12" cy="12" r="4.5" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
    </>
  ),
  cloud: (
    <path d="M4 11a4 4 0 0 1 4-5 5 5 0 0 1 9 2M6 20a4.5 4.5 0 0 1 .3-9 6 6 0 0 1 11.3 1.5A3.8 3.8 0 1 1 18 20Z" />
  ),
  rain: <path d="M6 14a4 4 0 0 1 0-8 6 6 0 0 1 11.3 1A3.6 3.6 0 1 1 18 14ZM8 17l-1.5 4m7-4L12 21m7-4-1.5 4" />,
  snow: (
    <path d="M12 2v20M3.34 7l17.32 10M3.34 17l17.32-10M9.6 4l2.4 2.4L14.4 4M9.6 20l2.4-2.4 2.4 2.4M4 10l3-1-.7-3.1M4 14l3 1-.7 3.1M20 10l-3-1 .7-3.1M20 14l-3 1 .7 3.1" />
  ),
  fog: <path d="M4 8h11a2.5 2.5 0 1 0-2.5-2.5M2 12h17M6 16h13a2.5 2.5 0 1 1-2.5 2.5M3 20h8" />,
  storm: <path d="M6.5 15a4.6 4.6 0 0 1-.3-9.2A6 6 0 0 1 17.5 8a3.8 3.8 0 1 1 .5 7M13 10l-4 6h5l-4 6" />,
  moon: <path d="M20.8 14a9.3 9.3 0 0 1-11-11 9.3 9.3 0 1 0 11 11ZM17 3v5m-2.5-2.5h5" />,
};

function SkyIcon({ weather, hour = 12 }: { weather: Weather; hour?: number }) {
  const key = weather === 'clear' && (hour < 5.6 || hour > 18.7) ? 'moon' : weather;
  return (
    <svg
      aria-hidden="true"
      className={'sky-icon sky-' + key}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {glyphs[key]}
    </svg>
  );
}

function Strength({
  value,
  setValue,
  commit,
  disabled,
}: {
  value: number;
  setValue: (v: number) => void;
  commit?: () => void;
  disabled?: boolean;
}) {
  return (
    <label className="sky-strength">
      强度
      <input
        type="range"
        aria-label="背景强度"
        min="1"
        max="100"
        value={value}
        disabled={disabled}
        onChange={(e) => setValue(e.currentTarget.valueAsNumber)}
        onPointerUp={commit}
        onPointerCancel={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <output>{value}%</output>
    </label>
  );
}

export function AtmosphereSettings({ onOpenSource }: { onOpenSource: () => void }) {
  const controls = useContext(Climate);
  if (!controls) return null;
  const { prefs, climate, preview, setPreview, saving, save, strength, setStrength } = controls;
  const { scene, forecast, loading, failed } = climate;
  const { hour, weather } = skyOf(preview?.scene ?? scene);
  const off = !prefs.enabled;
  let summary = '跟随本机时间，选择城市后同步天气';
  if (off) summary = '已关闭，使用主题原有背景';
  else if (prefs.fixed) summary = '固定背景';
  else if (failed) summary = '天气暂不可用，已跟随本机时间';
  else if (loading) summary = '正在同步天气…';
  else if (forecast) summary = '日出 ' + hhmm(forecast.rise) + ' · 日落 ' + hhmm(forecast.set);
  const commit = () => {
    if (strength !== undefined && strength !== prefs.strength) void save({ strength });
    else setStrength(undefined);
  };
  return (
    <div className="set-card sky-settings">
      <div className="set-row">
        <span className="sky-badge">
          <SkyIcon weather={weather} hour={hour} />
        </span>
        {preview ? (
          <div className="sky-caption">
            <div className="set-row-title">
              整窗预览
              <span>
                {hhmm(preview.scene.minute)} {dayPhase(hour)} · {conditions[weather]}
              </span>
            </div>
            <div className="set-row-sub">可切换页面查看效果，按 Esc 恢复原背景</div>
          </div>
        ) : (
          <>
            <div className="sky-caption">
              <div className="set-row-title">
                环境氛围
                {!off && (
                  <span>
                    {prefs.fixed ? '固定' : '自动'} · {hhmm(scene.minute)} {dayPhase(hour)}
                    {(prefs.fixed || forecast) && ' · ' + conditions[weather]}
                  </span>
                )}
              </div>
              <div className="set-row-sub">
                {summary}
                {failed && (
                  <button type="button" className="link-btn" onClick={climate.retry}>
                    重试
                  </button>
                )}
                {forecast && (
                  <button type="button" role="link" className="link-btn" onClick={onOpenSource}
                    data-tip="背景依据 Open-Meteo 天气数据绘制，查看数据来源与 CC BY 4.0 许可">
                    Open-Meteo ↗
                  </button>
                )}
              </div>
            </div>
            {!off &&
              (prefs.fixed ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={saving}
                  onClick={() => save({ fixed: undefined })}
                >
                  恢复自动
                </button>
              ) : (
                <select
                  className="sky-city"
                  aria-label="天气城市"
                  value={prefs.city}
                  disabled={saving}
                  data-tip="选定城市后，仅使用该城市的公共坐标向 Open-Meteo 查询天气"
                  onChange={(e) => save({ city: e.target.value })}
                >
                  <option value="">仅本机时间</option>
                  {Array.from(cities.keys(), (city) => (
                    <option key={city}>{city}</option>
                  ))}
                </select>
              ))}
            {!off && (
              <Strength
                value={strength ?? prefs.strength}
                setValue={setStrength}
                disabled={saving}
                commit={commit}
              />
            )}
            <button
              className="btn btn-sm"
              type="button"
              disabled={saving}
              onClick={() => setPreview({ scene, strength: prefs.strength })}
            >
              整窗预览
            </button>
            <button
              className={'switch' + (off ? '' : ' on')}
              type="button"
              role="switch"
              aria-label="环境氛围"
              disabled={saving}
              aria-checked={!off}
              onClick={() => save({ enabled: off })}
            />
          </>
        )}
      </div>
    </div>
  );
}

export function AtmospherePreview() {
  const controls = useContext(Climate);
  if (!controls?.preview) return null;
  const { preview, setPreview, climate, saving, save } = controls;
  return (
    <SkyPreview
      sample={preview}
      active={climate.active}
      saving={saving}
      change={setPreview}
      apply={() => save({ enabled: true, fixed: preview.scene, strength: preview.strength })}
    />
  );
}

interface PreviewProps {
  sample: Sample;
  active: boolean;
  saving: boolean;
  change: (s?: Sample) => void;
  apply: () => void;
}

// 时间轴与画面使用同一套日出日落，不把所有城市都画成六点天亮。
function dayGradient({ rise, set }: Scene) {
  const stops: [number, string][] = [
    [0, '#474996'],
    [4, '#9282cb'],
    [6, '#ffb582'],
    [7, '#ffe4a8'],
    [9, '#8ed7f9'],
    [12, '#60bff6'],
    [15.6, '#9ed9f9'],
    [18, '#ffb582'],
    [19.2, '#cc84ae'],
    [21, '#736bb1'],
    [24, '#474996'],
  ];
  const colors = stops.map(([h, color]) => {
    const min =
      h <= 6
        ? (h * rise) / 6
        : h <= 18
          ? rise + ((h - 6) * (set - rise)) / 12
          : set + ((h - 18) * (1440 - set)) / 6;
    return color + ' ' + min / 14.4 + '%';
  });
  return 'linear-gradient(90deg,' + colors.join(',') + ')';
}

function SkyPreview({ sample, active, saving, change, apply }: PreviewProps) {
  const [playback, setPlayback] = useState<'idle' | 'playing' | 'paused'>('idle');
  const elapsed = useRef(0);
  const { scene, strength } = sample;
  const { minute, weather } = scene;
  const playing = playback === 'playing';
  const update = (patch: Partial<Scene>) => {
    setPlayback('idle');
    change({ ...sample, scene: { ...scene, ...patch } });
  };
  function togglePlayback() {
    if (playback === 'idle') {
      elapsed.current = 0;
      change({ scene: { ...standardDay, minute: 300, weather: previewWeather(300) }, strength });
    }
    setPlayback(playing ? 'paused' : 'playing');
  }
  // 48 秒播放一整天。切到后台暂停，播放完恢复原背景，不改保存的设置。
  useEffect(() => {
    if (!playing || !active || saving) return;
    let last = performance.now();
    const id = window.setInterval(() => {
      const now = performance.now();
      elapsed.current += now - last;
      last = now;
      if (elapsed.current >= 48000) {
        window.clearInterval(id);
        change();
        return;
      }
      const min = (300 + Math.floor(elapsed.current * 0.03)) % 1440;
      change({ scene: { ...standardDay, minute: min, weather: previewWeather(min) }, strength });
    }, 100);
    return () => window.clearInterval(id);
  }, [active, playing, saving, change, strength]);
  useEffect(() => {
    const exit = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || saving || e.defaultPrevented) return;
      if (
        !document.querySelector(
          '.modal-backdrop.open, .log-overlay.open, [aria-modal=true], .lane-activity.inspecting, .rail-pop',
        )
      )
        change();
    };
    window.addEventListener('keydown', exit);
    return () => window.removeEventListener('keydown', exit);
  }, [change, saving]);
  return (
    <section className="sky-preview" aria-label="整窗天气预览" data-nodrag="1">
      <div className="sky-row">
        <div className="sky-caption">
          <b>预览</b> <time>{hhmm(minute)}</time> {dayPhase(skyOf(scene).hour)}
        </div>
        <div className="sky-time">
          <input
            aria-label="预览时间"
            aria-valuetext={hhmm(minute)}
            type="range"
            min={0}
            max={1439}
            style={{ backgroundImage: dayGradient(scene) }}
            value={minute}
            onChange={(e) => update({ minute: e.target.valueAsNumber })}
            disabled={saving}
          />
          <div>
            {[0, 6, 12, 18, 24].map((h) => (
              <button
                type="button"
                key={h}
                disabled={saving}
                onClick={() => update({ minute: Math.min(h * 60, 1439) })}
              >
                {h === 24 ? '23:59' : hhmm(h * 60)}
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="btn btn-sm" disabled={saving} onClick={togglePlayback}>
          {playing ? '暂停预览' : playback === 'paused' ? '继续预览' : '播放一天'}
        </button>
      </div>
      <div className="sky-row">
        <div className="sky-options">
          {weatherTypes.map((type) => (
            <button
              type="button"
              key={type}
              disabled={saving}
              aria-pressed={type === weather}
              onClick={() => update({ weather: type })}
            >
              <SkyIcon weather={type} />
              {conditions[type]}
            </button>
          ))}
        </div>
        <Strength value={strength} setValue={(value) => change({ scene, strength: value })} disabled={saving} />
        <button type="button" className="btn btn-sm" disabled={saving} onClick={() => change()}>
          退出预览
        </button>
        <button type="button" className="btn btn-sm btn-primary" disabled={saving} onClick={apply}>
          固定此景
        </button>
      </div>
    </section>
  );
}
