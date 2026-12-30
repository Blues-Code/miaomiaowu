import './power.css';

export type PowerLook = 'on' | 'off' | 'busy' | 'blocked';

/** 电源键该是什么样子。正在开关时先不亮绿灯；出口熔断时网站打不开，也不能显示成正常。 */
export function powerLook(p: { online: boolean; busy: boolean; blocked: boolean }): PowerLook {
  if (p.busy) return 'busy';
  if (!p.online) return 'off';
  return p.blocked ? 'blocked' : 'on';
}

const STATUS: Record<Exclude<PowerLook, 'busy'>, string> = { on: '已连接', off: '未开启', blocked: '出口已熔断' };

interface PowerTextProps {
  look: PowerLook;
  busyText: string;
  /** 内置内核在运行时点了是关闭；用外部代理时点了是换成内置内核。 */
  builtin: boolean;
  sub: string;
}

/** 电源键下面的两行字：当前状态和网速。鼠标放在电源键上时，第一行换成点击后的动作。 */
export function PowerText({ look, busyText, builtin, sub }: PowerTextProps) {
  const running = look === 'on' || look === 'blocked';
  return (
    <div className={`power-text is-${look}`}>
      <b className={running ? 'has-act' : ''}>
        <span className="now">{look === 'busy' ? busyText : STATUS[look]}</span>
        {running ? <span className="act">{builtin ? '点击关闭' : '换成内置内核'}</span> : null}
      </b>
      <span className="sub">{sub}</span>
    </div>
  );
}
