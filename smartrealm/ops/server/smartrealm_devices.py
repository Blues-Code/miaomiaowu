import re
import base64
import grp
import hmac
import json
import os
import secrets
import threading
import time
import uuid
from pathlib import Path
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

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
                    "owner": _clean_text(entry.get("owner") or "", 32),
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
                        "source": str(v.get("source") or "enrolled"),
                    }
                    for k, v in merged.items()
                }
                ftmp = FOLLOW_REGISTRY.with_suffix(".tmp")
                ftmp.write_text(json.dumps(public_view, ensure_ascii=False, indent=2), encoding="utf-8")
                os.chmod(ftmp, 0o644)
                ftmp.replace(FOLLOW_REGISTRY)
        except Exception:
            pass
        return merged


def _prune_tokens(state):
    t = _now()
    state["tokens"] = [x for x in (state.get("tokens") or []) if int(x.get("expiresAt") or 0) > t]


def list_devices(fids):
    allowed = {str(x) for x in (fids or [])}
    with _lock:
        state = _load_state()
        _prune_tokens(state)
        merged = sync_runtime_registry(state)
        items = []
        for ident, entry in merged.items():
            if str(entry.get("fid")) not in allowed:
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
                "owner": entry.get("owner") or "",
            })
        items.sort(key=lambda x: (0 if x["source"] == "static" else 1, -x["createdAt"], x["device"]))
        pending = [
            {
                "fid": str(tk.get("fid")),
                "label": tk.get("label") or "",
                "expiresAt": int(tk.get("expiresAt") or 0),
            }
            for tk in state["tokens"]
            if str(tk.get("fid")) in allowed
        ]
        return {"devices": items, "pendingTokens": pending}


def create_pair_token(username, fid, label, fids):
    allowed = {str(x) for x in (fids or [])}
    fid_s = str(fid or "").strip()
    if not fid_s or fid_s not in allowed:
        raise PermissionError("无权为该订阅生成配对码")
    label_s = _clean_text(label or "", 32)
    with _lock:
        state = _load_state()
        _prune_tokens(state)
        merged = sync_runtime_registry(state)
        fid_count = sum(1 for e in merged.values() if str(e.get("fid")) == fid_s)
        if fid_count >= MAX_DEVICES_PER_FID:
            raise ValueError(f"单订阅最多接入 {MAX_DEVICES_PER_FID} 台设备")
        user_tokens = [x for x in state["tokens"] if x.get("username") == username]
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
            "username": _clean_text(username or "", 32),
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
        fid_count = sum(1 for e in merged.values() if str(e.get("fid")) == fid_s)
        if fid_count >= MAX_DEVICES_PER_FID:
            raise ValueError(f"该订阅已达最大设备上限 ({MAX_DEVICES_PER_FID})")

        # Consume single-use token
        state["tokens"].remove(matched)
        mid_clean = _clean_text(machine_id or "", 32)
        host_clean = _clean_text(hostname or "", 48)
        os_clean = _clean_text(os_name or "linux", 24)
        user_clean = _clean_text(os_user or "", 64)
        # Deduplicate: if the exact same physical machine (same machineId, or same host+os+osUser)
        # re-enrolls under the same subscription, reuse its UUID slot in-place (zero zombie duplicates!).
        ident = None
        for existing_id, existing in (state.get("devices") or {}).items():
            if str(existing.get("fid")) != fid_s:
                continue
            if mid_clean and existing.get("machineId") == mid_clean:
                ident = existing_id
                break
            if host_clean and user_clean and existing.get("hostname") == host_clean and existing.get("os") == os_clean and existing.get("osUser") == user_clean:
                ident = existing_id
                break
        if ident is None:
            ident = str(uuid.uuid4())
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
            "owner": _clean_text(matched.get("username") or prev_entry.get("owner") or "", 32),
        }
        _save_state(state)
        sync_runtime_registry(state)
        return {
            "device": ident,
            "shortId": ident[:8],
            "fid": fid_s,
            "label": final_label,
        }


def revoke_device(short_id, fids):
    allowed = {str(x) for x in (fids or [])}
    sid = _clean_text(short_id or "", 40)
    if not sid:
        raise ValueError("缺少设备 ID")
    with _lock:
        state = _load_state()
        target_id = None
        for ident, entry in (state.get("devices") or {}).items():
            if (ident == sid or ident[:8] == sid) and str(entry.get("fid")) in allowed:
                target_id = ident
                break
        if not target_id:
            # Allow removing offline/legacy static devices via revokedStatic tombstone
            for ident, entry in _load_static().items():
                if (ident == sid or ident[:8] == sid) and str(entry.get("fid")) in allowed:
                    rev_list = state.setdefault("revokedStatic", [])
                    if ident not in rev_list:
                        rev_list.append(ident)
                    _save_state(state)
                    sync_runtime_registry(state)
                    return {"revoked": ident[:8]}
            raise PermissionError("未找到可吊销的设备或无权操作")
        state["devices"].pop(target_id, None)
        _save_state(state)
        sync_runtime_registry(state)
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


def _check_user_device_quota(fid_s, fallback_owner, merged):
    import sqlite3
    from contextlib import closing
    if not MMW_DB_PATH.exists():
        return
    try:
        with closing(sqlite3.connect(f"file:{MMW_DB_PATH}?mode=ro", uri=True, timeout=2)) as db:
            # Resolve subscription owner (prefer non-admin assigned member)
            row = db.execute(
                "SELECT u.username FROM user_subscriptions us JOIN users u ON u.username=us.username "
                "WHERE us.subscription_id=? ORDER BY (u.role = 'admin') ASC LIMIT 1",
                (int(fid_s),),
            ).fetchone()
            owner = (row[0] if row and row[0] else str(fallback_owner or "").strip())
            if not owner:
                return
            prow = db.execute(
                "SELECT COALESCE(max_devices, 5) FROM users WHERE username=?",
                (owner,),
            ).fetchone()
            if not prow:
                return
            max_dev = int(prow[0] or 0)
            if max_dev <= 0:
                return
            now_ts = int(time.time())
            mob_cnt = db.execute(
                "SELECT COUNT(*) FROM mobile_devices WHERE owner=? AND revoked=0 AND id NOT LIKE 'auto-%' "
                "AND (status != 'pending' OR expires_at = 0 OR expires_at > ?)",
                (owner, now_ts),
            ).fetchone()[0]
            # Count desktop devices belonging to this owner (matching owner or any fid assigned to owner)
            fids_owned = {
                str(r[0]) for r in db.execute("SELECT subscription_id FROM user_subscriptions WHERE username=?", (owner,)).fetchall()
            }
            desk_cnt = 0
            for e in merged.values():
                efid = str(e.get("fid") or "")
                eown = str(e.get("owner") or "")
                if (fids_owned and efid in fids_owned) or (not fids_owned and eown == owner):
                    desk_cnt += 1
            total = int(mob_cnt) + int(desk_cnt)
            if total >= max_dev:
                raise ValueError(f"已达到该账号授权设备上限（{total} / {max_dev} 台），请先吊销闲置设备或联系管理员扩容")
    except ValueError:
        raise
    except Exception:
        return
