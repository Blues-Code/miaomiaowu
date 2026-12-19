"""电脑硬件清单(Agent access 心跳里的 hw 字段)的白名单清洗。

Agent 端结构见 smartrealm/agent/inventory.go 的 Inventory;前端类型见 route-controls.tsx 的
ComputerInventory。三处字段名必须一致,新增字段要同时改。

为什么要白名单:消息虽然经过 Ed25519 验签,但签名只能证明“来自已登记的设备”,
不能证明内容合理;清洗后再入库,防止异常值或超长字符串撑爆面板和存储。
规则:未知键丢弃;字符串去空白、必须可打印、按上限截断;数值越界丢弃;列表限条数。
"""

# 键 → (类型, 上限)。str 的上限是最大字符数,int/float 是最大值,list 是最大条数。
HW_FIELDS = {
    'serial': (str, 64),
    'manufacturer': (str, 64),
    'modelId': (str, 64),
    'productName': (str, 96),
    'partNumber': (str, 48),
    'chip': (str, 96),
    'cpuCores': (int, 1024),
    'cpuDetail': (str, 48),
    'gpu': (str, 96),
    'memoryGB': (float, 16384),
    'diskTotalGB': (float, 1000000),
    'diskFreeGB': (float, 1000000),
    'osName': (str, 96),
    'arch': (str, 16),
    'bootTime': (int, 10 ** 10),
    'batteryPercent': (int, 100),
    'charging': (bool, None),
    'batteryCycles': (int, 100000),
    'batteryHealth': (int, 200),
    'displays': (list, 8),
    'lanIp': (str, 45),
    'mac': (str, 17),
    'timezone': (str, 64),
    'language': (str, 32),
    'collectedAt': (int, 10 ** 10),
}


def _text(v, limit):
    if isinstance(v, str) and v.strip() and v.isprintable():
        return v.strip()[:limit]
    return None


def _int(v, limit):
    # bool 是 int 的子类,必须排除,否则 True 会被当成 1
    return v if type(v) is int and 0 <= v <= limit else None


def _float(v, limit):
    return round(float(v), 1) if type(v) in (int, float) and 0 <= v <= limit else None


def _bool(v, _):
    return v if isinstance(v, bool) else None


def _list(v, limit):
    if not isinstance(v, list):
        return None
    items = [t for t in (_text(x, 96) for x in v) if t][:limit]
    return items or None


# 类型 → 清洗函数(表驱动,新增类型加一行)
_CLEANERS = {str: _text, int: _int, float: _float, bool: _bool, list: _list}


def clean_hw(raw):
    """返回清洗后的 dict;输入不是 dict 或清洗后为空时返回 None(调用方据此保留旧值)。"""
    if not isinstance(raw, dict):
        return None
    out = {}
    for key, (typ, limit) in HW_FIELDS.items():
        value = _CLEANERS[typ](raw.get(key), limit)
        if value is not None:
            out[key] = value
    return out or None
