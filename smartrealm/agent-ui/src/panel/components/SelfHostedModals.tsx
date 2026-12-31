import { useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ProfilesSnapshot } from '../../shared/types';
import { shortHostOfURL, isTailscale, TAILSCALE_CONTROL } from '../../shared/serviceStatus';
import { DeploymentGuide } from './DeploymentGuide';

interface SelfHostedModalProps {
  open: boolean;
  profiles?: ProfilesSnapshot;
  onClose: () => void;
  onSaved: () => void;
  onCopyText: (txt: string, msg: string) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

const DOCKER_RELAY_CMD = String.raw`(
  set -eC
  umask 077
  docker build -t cloudrealm-relay .
  mkdir -p "$HOME/.config/cloudrealm"
  envfile="$HOME/.config/cloudrealm/relay.env"
  key=$(openssl rand -hex 32)
  printf 'RELAY_KEY=%s\n' "$key" > "$envfile"
  docker run -d --name cloudrealm-relay \
    --restart unless-stopped \
    -p 127.0.0.1:8090:8090 \
    -v cloudrealm-relay-data:/data \
    --env-file "$envfile" cloudrealm-relay
)`;

const HEADSCALE_KEY_CMD = `(
  hs() { docker exec cloudrealm-headscale headscale "$@"; }
  hs users list &&
  printf 'Headscale 用户 ID: ' &&
  read -r HS_USER_ID &&
  hs preauthkeys create --user "$HS_USER_ID" --expiration 1h
)`;

export function SelfHostedRemoteModal(props: SelfHostedModalProps) {
  return props.open ? <ServiceForm {...props} kind="remote" /> : null;
}

export function SelfHostedMeshModal(props: SelfHostedModalProps) {
  return props.open ? <ServiceForm {...props} kind="mesh" /> : null;
}

function ServiceForm({
  kind,
  profiles,
  onClose,
  onSaved,
  onCopyText,
  onToast,
}: SelfHostedModalProps & { kind: 'remote' | 'mesh' }) {
  const remote = kind === 'remote';
  const title = remote ? '配置中转' : '配置组网';
  const savedUrl = (remote ? profiles?.customRemoteRelayUrl : profiles?.customMeshControlUrl) || '';
  const hasKey = remote ? profiles?.customRemoteHasKey : profiles?.customMeshHasAuthKey;
  const command = remote ? DOCKER_RELAY_CMD : HEADSCALE_KEY_CMD;

  const [tailscale, setTailscale] = useState(!remote && (savedUrl ? isTailscale(savedUrl) : !profiles?.selfHosted));
  const [urlVal, setUrlVal] = useState(isTailscale(savedUrl) ? '' : savedUrl);
  const [keyVal, setKeyVal] = useState('');
  const [stunVal, setStunVal] = useState(profiles?.customRemoteStun || '');
  const [pending, setPending] = useState<'test' | 'save' | 'clear' | null>(null);
  const [testInfo, setTestInfo] = useState<{ ok: boolean; msg: string } | null>(null);
  const busy = pending !== null;

  // Match the agent's trailing slash handling. An empty endpoint means "clear" on both APIs.
  const address = tailscale ? TAILSCALE_CONTROL : urlVal.trim().replace(/\/+$/, '');
  const changed = !!savedUrl && address !== savedUrl.replace(/\/+$/, '');
  const canKeepKey = !!savedUrl && !!hasKey && !changed;
  // Tailscale 的不同网络共用控制地址。明确输入密钥时，按钮说明会重新注册。
  const resetState = !remote && !!savedUrl && !!keyVal.trim();
  // An already registered Headscale node may have local state but no stored pre-auth key.
  const needsKey = !remote && (!savedUrl || changed) && !keyVal.trim();

  async function submit(action: 'test' | 'save' | 'clear') {
    const clear = action === 'clear';
    const testOnly = action === 'test';
    const url = clear ? '' : address;
    const key = clear ? '' : keyVal.trim();
    const keepKey = !clear && canKeepKey && !key;
    setPending(action);
    setTestInfo(null);
    try {
      const payload = remote
        ? { url, key, stun: clear ? '' : stunVal.trim(), keepKey, testOnly }
        : { controlUrl: url, authKey: key, keepKey, testOnly, resetState: !testOnly && !clear && resetState };
      const res = await apiPost<{ ok: boolean; latencyMs?: number; onlineHosts?: number; error?: string }>(
        `/api/selfhosted/${kind}`,
        payload,
      );
      if (!res.ok) throw new Error(res.error || `${title}失败`);
      if (testOnly) {
        setTestInfo({
          ok: true,
          msg: remote
            ? `中转可达 · ${res.latencyMs} ms · ${res.onlineHosts ?? 0} 台设备在线`
            : `服务器已响应 · ${res.latencyMs} ms。连接时才会验证密钥。`,
        });
        return;
      }
      if (clear) {
        onToast(remote ? '已清除自建中转配置' : '已清除组网配置');
      } else {
        onToast(remote ? `已启用自建中转 · ${shortHostOfURL(url)}` : `正在连接组网 · ${tailscale ? "Tailscale" : shortHostOfURL(url)}`);
      }
      onSaved();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '操作失败';
      setTestInfo({ ok: false, msg });
      onToast(msg, true);
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="modal prof-import-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <div>
            <div className="modal-title">{title}</div>
            <div className="modal-sub">
              {remote
                ? '两台电脑使用同一个可信的 cloudrealm-relay 地址和接入密钥，无需组网。'
                : '使用灵域内置组网，让不同网络下的设备加入同一个专网。'}
            </div>
          </div>
          <button type="button" className="modal-close" onClick={onClose} disabled={busy} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="prof-form" style={{ overflowY: 'auto' }} onChange={() => setTestInfo(null)}>
          {!remote ? (
            <div className="setup-actions" role="group" aria-label="组网方式">
              {[true, false].map((cloud) => (
                <button key={String(cloud)} type="button" disabled={busy} aria-pressed={tailscale === cloud}
                  className={tailscale === cloud ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
                  onClick={() => {
                    if (cloud === tailscale) return;
                    setTailscale(cloud);
                    setKeyVal('');
                    setTestInfo(null);
                  }}>
                  {cloud ? 'Tailscale 托管' : 'Headscale 自建'}
                </button>
              ))}
            </div>
          ) : null}
          {tailscale ? (
            <div className="modal-sub">
              无需部署服务器。在 Tailscale 管理台的 Settings → Keys 为这台电脑生成一次性 Auth Key。
              灵域会作为独立设备加入，不会接管系统 Tailscale。
            </div>
          ) : (
            <label className="prof-field">
              <span>{remote ? '中转服务器地址' : 'Headscale 服务器地址'}（公网请用 HTTPS）</span>
              <input
                type="url"
                className="field-input"
                placeholder={remote ? 'https://relay.example.com' : 'https://mesh.example.com'}
                value={urlVal}
                onChange={(e) => {
                  setUrlVal(e.target.value);
                  setKeyVal('');
                }}
                disabled={busy}
              />
            </label>
          )}

          <label className="prof-field">
            <span>{remote ? '接入密钥（RELAY_KEY）' : tailscale ? 'Tailscale 授权密钥（Auth Key）' : '预授权密钥（Pre-Auth Key）'}</span>
            <input
              type="password"
              autoComplete="off"
              className="field-input"
              placeholder={
                canKeepKey
                  ? remote ? '留空保留已保存的密钥' : '留空沿用本机身份，输入密钥将重新注册'
                  : remote
                    ? '服务端未设密钥时可留空'
                    : '首次加入、更换服务器或重新注册时必填'
              }
              value={keyVal}
              onChange={(e) => setKeyVal(e.target.value)}
              disabled={busy}
            />
          </label>

          {remote ? (
            <label className="prof-field">
              <span>附加 STUN 地址（可选，用逗号分隔）</span>
              <input
                type="text"
                className="field-input"
                placeholder="留空使用默认公共 STUN 服务"
                value={stunVal}
                onChange={(e) => setStunVal(e.target.value)}
                disabled={busy}
              />
            </label>
          ) : changed || resetState ? (
            <div className="prof-import-notice">
              重新注册会移除原节点身份，停止共享本机端口，并关闭同用户信任。组网 IP 可能改变。
            </div>
          ) : savedUrl ? (
            <div className="modal-sub">只需重连时请留空。清除配置后将停止端口共享和同用户信任。</div>
          ) : null}

          {testInfo ? (
            <div role="status" className={`prof-test-res ${testInfo.ok ? 'ok' : 'err'}`}>{testInfo.msg}</div>
          ) : null}

          {tailscale ? <DeploymentGuide initial="mesh" /> : (
          <details>
            <summary className="link-btn">
              {remote ? '如何部署中转服务器？' : '如何生成预授权密钥？'}
            </summary>
            <div className="prof-deploy-box">
              <div className="prof-deploy-head">
                <span>{remote ? '首次部署 · smartrealm/relay' : '独立部署 · Headscale 0.26.1'}</span>
                <button type="button" className="link-btn" onClick={() => onCopyText(command, '已复制命令')}>
                  复制命令
                </button>
              </div>
              <div className="modal-sub">
                {remote
                  ? '在装有 Docker 和 OpenSSL 的 Linux 服务器上进入上述目录。命令会生成密钥，不会覆盖已有文件。'
                  : '在服务器上执行，按提示输入目标用户的数字 ID。如果还没有用户，先执行 docker exec cloudrealm-headscale headscale users create home。'}
              </div>
              <code style={{ whiteSpace: 'pre-wrap' }}>{command}</code>
              <div className="modal-sub">
                {remote
                  ? '将 HTTPS 和 WebSocket 反向代理到 127.0.0.1:8090。两端填写域名地址和 ~/.config/cloudrealm/relay.env 中 RELAY_KEY 等号后的值。'
                  : '每台设备单独生成一枚，1 小时内有效，只能使用一次。使用完整服务端时，将 docker exec cloudrealm-headscale 换成 docker compose exec -T headscale。'}
              </div>
              <DeploymentGuide initial={kind} />
            </div>
          </details>
          )}
        </div>

        <div className="modal-foot" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn btn-sm" disabled={busy || !address} onClick={() => void submit('test')}>
              {pending === 'test' ? '测试中…' : '测试连通性'}
            </button>
            {savedUrl ? (
              <button type="button" className="btn btn-sm btn-danger-soft" disabled={busy} onClick={() => void submit('clear')}>
                {pending === 'clear' ? '清除中…' : '清除配置'}
              </button>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
            <button type="button" className="btn" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={busy || !address || needsKey} onClick={() => void submit('save')}>
              {pending === 'save' ? '校验中…' : remote ? '校验并启用' : resetState ? '重新注册并连接' : tailscale ? '连接 Tailscale' : '连接 Headscale'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
