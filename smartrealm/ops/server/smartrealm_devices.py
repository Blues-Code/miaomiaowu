import re
import base64
import grp
import hmac
import json
import os
import secrets
import sqlite3
from contextlib import closing
import sys
import threading
import time
import uuid
from pathlib import Path
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

import smartrealm_access

STATIC_DEVICES_FILE = Path("/etc/smartrealm-devices.json")
STATE_FILE = Path("/var/lib/smartrealm-notifier/devices.json")
RUNTIME_REGISTRY = Path("/var/lib/smartrealm-monitor/devices.json")
FOLLOW_REGISTRY = Path("/run/smartrealm-follow/devices.json")
DEVICE_SUB_SECRET_FILE = Path("/etc/smartrealm-device-sub.secret")
MMW_DB_PATH = Path("/opt/smartrealm-miaomiaowu/data/traffic.db")

TOKEN_TTL = 600
MAX_DEVICES_PER_FID = 12
MAX_TOKENS_PER_USER = 5

_lock = threading.RLock()


def _now():
    return int(time.time())


def _clean_text(val, max_len=48):
    if not isinstance(val, str):
        return ""
    s = "".join(ch for ch in val.strip() if ch.isprintable())
    return s[:max_len]


def _username(val):
    # 归属比较是逐字比较，用户名不能像展示文本那样截断或清洗。
    return str(val or "").strip()


def _load_static():
    if not STATIC_DEVICES_FILE.exists():
        return {}
    try:
        data = json.loads(STATIC_DEVICES_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _load_state():
    if STATE_FILE.exists():
        try:
            raw = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return {
                    "devices": raw.get("devices") if isinstance(raw.get("devices"), dict) else {},
                    "tokens": raw.get("tokens") if isinstance(raw.get("tokens"), list) else [],
                    "revokedStatic": raw.get("revokedStatic") if isinstance(raw.get("revokedStatic"), list) else [],
                }
        except Exception:
            pass
    return {"devices": {}, "tokens": [], "revokedStatic": []}


def _save_state(state):
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(STATE_FILE)


def sync_runtime_registry(state=None):
    """Write merged static + dynamic devices to /var/lib/smartrealm-monitor/devices.json (0640 root:smartrealm-monitor)."""
    with _lock:
        if state is None:
            state = _load_state()
        merged = {}
        revoked_static = set(state.get("revokedStatic") or [])
        for ident, entry in _load_static().items():
            if ident in revoked_static:
                continue
            if isinstance(entry, dict) and entry.get("public") and entry.get("fid"):
                merged[ident] = {
                    "fid": str(entry["fid"]),
                    "public": entry["public"],
                    "label": _clean_text(entry.get("label") or "", 32),
                    "os": _clean_text(entry.get("os") or "darwin", 24),
                    "arch": _clean_text(entry.get("arch") or "", 24),
                    "hostname": _clean_text(entry.get("hostname") or "", 48),
                    "model": _clean_text(entry.get("model") or "", 48),
                    "source": "static",
                    "createdAt": int(entry.get("createdAt") or 0),
                    "owner": _username(entry.get("owner")),
                }
        for ident, entry in (state.get("devices") or {}).items():
            if isinstance(entry, dict) and entry.get("public") and entry.get("fid"):
                merged[ident] = dict(entry, source="enrolled")

        RUNTIME_REGISTRY.parent.mkdir(parents=True, exist_ok=True)
        tmp = RUNTIME_REGISTRY.with_suffix(".tmp")
        tmp.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            gid = grp.getgrnam("smartrealm-monitor").gr_gid
            os.chown(tmp, 0, gid)
        except KeyError:
            pass
        os.chmod(tmp, 0o640)
        tmp.replace(RUNTIME_REGISTRY)
        try:
            if FOLLOW_REGISTRY.parent.exists():
                public_view = {
                    k: {
                        "fid": str(v.get("fid") or ""),
                        "label": str(v.get("label") or ""),
                        "os": str(v.get("os") or ""),
                        "hostname": str(v.get("hostname") or ""),
                        "owner": str(v.get("owner") or ""),
                        "public": str(v.get("public") or ""),
                        "source": str(v.get("source") or "enrolled"),
                    }
                    for k, v in merged.items()
                }
                ftmp = FOLLOW_REGISTRY.with_suffix(".tmp")
                ftmp.write_text(json.dumps(public_view, ensure_ascii=False, indent=2), encoding="utf-8")
                os.chmod(ftmp, 0o644)
                ftmp.replace(FOLLOW_REGISTRY)
        except Exception as exc:
            print(f"无法更新 {FOLLOW_REGISTRY}: {exc}", file=sys.stderr, flush=True)
        return merged


def _prune_tokens(state):
    t = _now()
    state["tokens"] = [x for x in (state.get("tokens") or []) if int(x.get("expiresAt") or 0) > t]


def list_devices(fids, username="", is_admin=False):
    allowed = {str(x) for x in (fids or [])}
    access = smartrealm_access.directory()
    with _lock:
        state = _load_state()
        _prune_tokens(state)
        merged = sync_runtime_registry(state)
        items = []
        for ident, entry in merged.items():
            if str(entry.get("fid")) not in allowed or not access.allows(username, is_admin, entry):
                continue
            items.append({
                "device": ident[:8],
                "fid": str(entry.get("fid")),
                "label": entry.get("label") or "",
                "os": entry.get("os") or "",
                "arch": entry.get("arch") or "",
                "hostname": entry.get("hostname") or "",
                "model": entry.get("model") or "",
                "source": entry.get("source") or "enrolled",
                "createdAt": int(entry.get("createdAt") or 0),
                "owner": access.owner(entry) or entry.get("owner") or "",
            })
        items.sort(key=lambda x: (0 if x["source"] == "static" else 1, -x["createdAt"], x["device"]))
        pending = [
            {
                "fid": str(tk.get("fid")),
                "label": tk.get("label") or "",
                "expiresAt": int(tk.get("expiresAt") or 0),
            }
            for tk in state["tokens"]
            if str(tk.get("fid")) in allowed and (is_admin is True or tk.get("username") == username)
        ]
        return {"devices": items, "pendingTokens": pending}


def create_pair_token(username, fid, label, fids, is_admin=False, owner=""):
    """签发配对码。设备归属签发人；管理员替成员接入电脑时可用 owner 指定归属人（必须已分配该订阅）。"""
    allowed = {str(x) for x in (fids or [])}
    fid_s = str(fid or "").strip()
    if not fid_s or fid_s not in allowed:
        raise PermissionError("无权为该订阅生成配对码")
    owner_s = _username(owner) or _username(username)
    if owner_s != _username(username):
        if is_admin is not True:
            raise PermissionError("仅管理员可为其他成员生成配对码")
        if owner_s not in smartrealm_access.directory().members.get(fid_s, ()):
            raise ValueError("该成员未分配此订阅，无法作为设备归属人")
    label_s = _clean_text(label or "", 32)
    with _lock:
        state = _load_state()
        _prune_tokens(state)
        merged = sync_runtime_registry(state)
        fid_count = sum(1 for e in merged.values() if str(e.get("fid")) == fid_s)
        if fid_count >= MAX_DEVICES_PER_FID:
            raise ValueError(f"单订阅最多接入 {MAX_DEVICES_PER_FID} 台设备")
        _check_user_device_quota(owner_s, merged)
        user_tokens = [x for x in state["tokens"] if x.get("username") == owner_s]
        if len(user_tokens) >= MAX_TOKENS_PER_USER:
            # Drop oldest token for this user
            oldest = min(user_tokens, key=lambda x: x.get("expiresAt", 0))
            state["tokens"].remove(oldest)
        token = "SR-" + secrets.token_urlsafe(18)
        exp = _now() + TOKEN_TTL
        state["tokens"].append({
            "token": token,
            "fid": fid_s,
            "label": label_s,
            "username": owner_s,
            "createdAt": _now(),
            "expiresAt": exp,
        })
        _save_state(state)
        return {
            "token": token,
            "fid": fid_s,
            "label": label_s,
            "expiresAt": exp,
            "ttlSeconds": TOKEN_TTL,
        }


def enroll_device(token, public_b64, hostname="", os_name="", arch="", label="", model="", os_user="", agent_version="", machine_id=""):
    if not isinstance(token, str) or not token.startswith("SR-") or len(token) > 64:
        raise PermissionError("无效或已过期的配对码")
    if not isinstance(public_b64, str) or len(public_b64) > 128:
        raise ValueError("无效的 Ed25519 公钥")
    try:
        pub_raw = base64.b64decode(public_b64, validate=True)
        if len(pub_raw) != 32:
            raise ValueError("公钥长度必须为 32 字节")
        Ed25519PublicKey.from_public_bytes(pub_raw)
    except Exception as e:
        raise ValueError(f"Ed25519 公钥校验失败: {e}")

    with _lock:
        state = _load_state()
        _prune_tokens(state)
        matched = None
        for tk in state["tokens"]:
            if hmac.compare_digest(str(tk.get("token") or ""), token):
                matched = tk
                break
        if matched is None:
            raise PermissionError("配对码无效、已使用或已过期")

        fid_s = str(matched["fid"])
        merged = sync_runtime_registry(state)
        access = smartrealm_access.directory()
        # 签发配对码后可能刚好改过名，按现用名登记。
        owner = access.owner({"owner": _username(matched.get("username"))})
        if not owner:
            raise ValueError("暂时无法核对归属账号，请稍后重试")
        mid_clean = _clean_text(machine_id or "", 32)
        host_clean = _clean_text(hostname or "", 48)
        os_clean = _clean_text(os_name or "linux", 24)
        user_clean = _clean_text(os_user or "", 64)
        # Deduplicate: if the exact same physical machine (same machineId, or same host+os+osUser)
        # re-enrolls under the same subscription, reuse its UUID slot in-place (zero zombie duplicates!).
        # machineId/hostname are self-reported and visible to others, so a slot is only reused for its own owner;
        # otherwise a co-member of the subscription could replace someone else's device key.
        ident = None
        for existing_id, existing in (state.get("devices") or {}).items():
            if str(existing.get("fid")) != fid_s or access.owner(existing) != owner:
                continue
            if mid_clean and existing.get("machineId") == mid_clean:
                ident = existing_id
                break
            if host_clean and user_clean and existing.get("hostname") == host_clean and existing.get("os") == os_clean and existing.get("osUser") == user_clean:
                ident = existing_id
                break
        if ident is None:
            if sum(1 for e in merged.values() if str(e.get("fid")) == fid_s) >= MAX_DEVICES_PER_FID:
                raise ValueError(f"该订阅已达最大设备上限 ({MAX_DEVICES_PER_FID})")
            _check_user_device_quota(owner, merged)
            ident = str(uuid.uuid4())
        # Consume single-use token
        state["tokens"].remove(matched)
        prev_entry = (state.get("devices") or {}).get(ident) or {}
        final_label = _clean_text(label or matched.get("label") or prev_entry.get("label") or host_clean or f"设备 {ident[:6]}", 32)
        state["devices"][ident] = {
            "fid": fid_s,
            "public": base64.b64encode(pub_raw).decode("ascii"),
            "label": final_label,
            "os": os_clean,
            "arch": _clean_text(arch or "", 24),
            "hostname": host_clean,
            "model": _clean_text(model or "", 64),
            "osUser": user_clean,
            "machineId": mid_clean or prev_entry.get("machineId", ""),
            "agentVersion": _clean_text(agent_version or "", 24),
            "createdAt": prev_entry.get("createdAt") or _now(),
            "owner": owner,
        }
        _save_state(state)
        sync_runtime_registry(state)
        _device_event(ident, state["devices"][ident], False)
        return {
            "device": ident,
            "shortId": ident[:8],
            "fid": fid_s,
            "label": final_label,
        }


def _device_event(ident, entry, revoked, actor=''):
    owner = _username(entry.get('owner'))
    event = 'device.revoked' if revoked else 'device.enrolled'
    print(json.dumps(dict(event=event, device=ident, owner=owner, actor=actor, time=_now())),
          file=sys.stderr, flush=True)
    if not owner:
        return
    title = '设备已解绑' if revoked else '设备已配对'
    text = '已取消该设备的远控授权。' if revoked else '如非本人操作，请立即解绑并修改密码。'
    try:
        with closing(sqlite3.connect(f'file:{MMW_DB_PATH}?mode=rw', uri=True, timeout=1)) as db, db:
            db.execute("""
                INSERT INTO notifications(username, category, level, title, body, action_url, created_by, created_at)
                SELECT username, 'security', 'warn', ?, ?, '/settings', 'system', ?
                FROM users WHERE username=COALESCE(
                    (SELECT new_username FROM username_renames WHERE old_username=?), ?)
            """, (title, f'设备 {ident[:8]}：{text}', _now(), owner, owner))
    except sqlite3.Error as exc:
        print(f'设备安全通知写入失败: {exc}', file=sys.stderr, flush=True)


def revoke_device(short_id, fids, username="", is_admin=False):
    allowed = {str(x) for x in (fids or [])}
    access = smartrealm_access.directory()

    def permitted(entry):
        return str(entry.get("fid")) in allowed and access.allows(username, is_admin, entry)

    sid = _clean_text(short_id or "", 40)
    if not sid:
        raise ValueError("缺少设备 ID")
    with _lock:
        state = _load_state()
        target_id = None
        for ident, entry in (state.get("devices") or {}).items():
            if (ident == sid or ident[:8] == sid) and permitted(entry):
                target_id = ident
                break
        if not target_id:
            # Allow removing offline/legacy static devices via revokedStatic tombstone
            for ident, entry in _load_static().items():
                if (ident == sid or ident[:8] == sid) and permitted(entry):
                    rev_list = state.setdefault("revokedStatic", [])
                    if ident not in rev_list:
                        rev_list.append(ident)
                    _save_state(state)
                    sync_runtime_registry(state)
                    _device_event(ident, entry, True, username)
                    return {"revoked": ident[:8]}
            raise PermissionError("未找到可吊销的设备或无权操作")
        removed = state["devices"].pop(target_id)
        _save_state(state)
        sync_runtime_registry(state)
        _device_event(target_id, removed, True, username)
        return {"revoked": target_id[:8]}


def sync_device_meta(ident, computer='', model='', os_user='', agent_version='', machine_id=''):
    if not ident:
        return False
    ip_re = re.compile(r'^\d{1,3}(?:\.\d{1,3}){3}$')
    with _lock:
        state = _load_state()
        entry = (state.get('devices') or {}).get(ident)
        if not entry:
            return False
        changed = False
        comp = _clean_text(computer or '', 48)
        if comp and not ip_re.match(comp):
            if not entry.get('hostname') or ip_re.match(str(entry.get('hostname') or '')):
                entry['hostname'] = comp
                changed = True
            if not entry.get('label') or ip_re.match(str(entry.get('label') or '')):
                entry['label'] = comp
                changed = True
        mod = _clean_text(model or '', 64)
        if mod and entry.get('model') != mod:
            entry['model'] = mod
            changed = True
        usr = _clean_text(os_user or '', 64)
        if usr and entry.get('osUser') != usr:
            entry['osUser'] = usr
            changed = True
        ver = _clean_text(agent_version or '', 24)
        if ver and entry.get('agentVersion') != ver:
            entry['agentVersion'] = ver
            changed = True
        mid = _clean_text(machine_id or '', 32)
        if mid and entry.get('machineId') != mid:
            entry['machineId'] = mid
            changed = True
        if changed:
            _save_state(state)
            sync_runtime_registry(state)
        return changed


def sign_device_sub_url(dev_id, fid, username, filename, ttl=7 * 86400):
    import hashlib
    import urllib.parse
    if not dev_id or not fid or not username or not filename:
        return ""
    try:
        secret = DEVICE_SUB_SECRET_FILE.read_text(encoding="utf-8").strip()
    except Exception:
        return ""
    if not secret:
        return ""
    exp = int(time.time()) + int(ttl)
    fid_s = str(fid).strip()
    dev_s = str(dev_id).strip()
    user_s = str(username).strip()
    payload = f"v1|{dev_s}|{fid_s}|{user_s}|{exp}".encode("utf-8")
    sig = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    return (
        os.environ.get('SR_CN_ENTRY_ORIGIN','https://mesh.example.com').rstrip('/') + '/api/clash/subscribe?t=clash'
        + "&filename=" + urllib.parse.quote(str(filename))
        + "&dev=" + urllib.parse.quote(dev_s)
        + "&fid=" + urllib.parse.quote(fid_s)
        + "&user=" + urllib.parse.quote(user_s)
        + "&exp=" + str(exp)
        + "&sig=" + sig
    )


def _check_user_device_quota(owner, merged):
    """按归属人核对 users.max_devices（0 = 不限；管理员不受限）。数据库读不到时不拦截配对，只记录日志。"""
    import sqlite3
    from contextlib import closing
    if not owner or not MMW_DB_PATH.exists():
        return
    try:
        with closing(sqlite3.connect(f"file:{MMW_DB_PATH}?mode=ro", uri=True, timeout=2)) as db:
            row = db.execute("SELECT COALESCE(max_devices, 5), role FROM users WHERE username=?", (owner,)).fetchone()
            if not row or row[1] == "admin" or int(row[0] or 0) <= 0:
                return
            max_dev = int(row[0])
            mobile = db.execute(
                "SELECT COUNT(*) FROM mobile_devices WHERE owner=? AND revoked=0 AND id NOT LIKE 'auto-%' "
                "AND (status != 'pending' OR expires_at = 0 OR expires_at > ?)",
                (owner, _now()),
            ).fetchone()[0]
    except (sqlite3.Error, ValueError) as exc:
        print(f"设备配额核对失败，已跳过: {exc}", file=sys.stderr, flush=True)
        return
    access = smartrealm_access.directory()
    total = int(mobile) + sum(1 for e in merged.values() if access.owner(e) == owner)
    if total >= max_dev:
        raise ValueError(f"已达到该账号授权设备上限（{total} / {max_dev} 台），请先吊销闲置设备或联系管理员扩容")


def set_owner(ident, username):
    """把已登记设备改归某个成员（运维命令使用）。"""
    username = _username(username)
    with _lock:
        state = _load_state()
        entry = state["devices"].get(ident)
        if entry is None:
            raise ValueError("未找到已登记设备（静态设备请直接修改 /etc/smartrealm-devices.json 的 owner）")
        if username not in smartrealm_access.directory().members.get(str(entry.get("fid")), ()):
            raise ValueError("该成员未分配此设备所在的订阅")
        entry["owner"] = username
        _save_state(state)
        sync_runtime_registry(state)


def main(argv):
    """运维命令：owners 列出归属；set-owner <完整设备ID> <用户名> 改归属。

    set-owner 会改写 notifier 的状态文件，请先停止 smartrealm-notifier。
    """
    if argv[1:] == ["owners"]:
        access = smartrealm_access.directory()
        merged = {**{i: e for i, e in _load_static().items() if isinstance(e, dict)}, **_load_state()["devices"]}
        for ident, entry in sorted(merged.items(), key=lambda kv: (str(kv[1].get("fid")), kv[0])):
            members = access.members.get(str(entry.get("fid")), [])
            owner = access.owner(entry)
            note = "" if owner in members else "  <- 归属人未分配该订阅，订阅成员看不到此设备"
            print(f"{ident}  订阅={entry.get('fid')}  归属={owner or '(无)'}  成员={','.join(members) or '(无)'}  {entry.get('label') or ''}{note}")
        return 0
    if len(argv) == 4 and argv[1] == "set-owner":
        set_owner(argv[2], argv[3])
        print("OK")
        return 0
    print(main.__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
