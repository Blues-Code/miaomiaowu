import { Component, createRef, type ReactNode } from 'react';
import { reduced } from '../../shared/motion';

type Props = { running: boolean; children: ReactNode };

/** 只过渡高度，不为退场动画保留已失效的验证码或操作入口。 */
export class HostBar extends Component<Props> {
  private bar = createRef<HTMLDivElement>();
  private transition?: Animation;

  getSnapshotBeforeUpdate(prev: Props) {
    return prev.running === this.props.running ? null : this.bar.current!.offsetHeight;
  }

  componentDidUpdate(_prev: Props, _state: unknown, before: number | null) {
    if (before === null) return;
    this.transition?.cancel();
    const el = this.bar.current!;
    const after = el.offsetHeight;
    if (before === after || reduced()) return;
    this.transition = el.animate(
      [{ height: before + 'px', overflow: 'hidden' }, { height: after + 'px', overflow: 'hidden' }],
      { duration: 320, easing: 'cubic-bezier(.3, 0, .15, 1)' },
    );
  }

  render() {
    return <div ref={this.bar} className="host-bar" data-running={this.props.running}>{this.props.children}</div>;
  }
}
