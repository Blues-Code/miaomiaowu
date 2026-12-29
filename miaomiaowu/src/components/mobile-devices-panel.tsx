import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { QRCodeCanvas } from "qrcode.react";
import { Check, ChevronDown, Copy, Download, Pencil, Plus, ScanLine, Smartphone, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { confirmDialog } from "@/lib/confirm-dialog";
import { SR_CN_ENTRY_ORIGIN } from "@/lib/smartrealm-config";
import { api } from "@/lib/api";
import { useNowSec } from "@/hooks/use-now-sec";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * 手机专属订阅(后端见 internal/handler/mobile_enroll.go、mobile_devices.go)。
 *
 * 一台手机 = 一个设备 token = 一条链接 /api/mobile/sub/<token>:
 * - 手机相机/微信扫码 → 浏览器打开登记页,上报机型、系统版本、屏幕后给出一键导入按钮;
 * - 客户端内置扫码器扫码 → 直接当订阅拉取,只能记录客户端名称和 IP;
 * - 吊销只让这条链接返回 403,不影响用户主链接和其他手机。
 *
 * 本文件同时导出类型、链接构造和数据 hook,订阅页的"手机订阅"条带复用同一套逻辑,
 * 两处看到的设备状态始终一致(共用 react-query 缓存键 MOBILE_DEVICES_KEY)。
 */

export interface MobileDeviceRecord {
  id: string;
  fid: number;
  owner: string;
  label: string;
  platform: "android" | "ios" | "";
  clientHint: string;
  client: string;
  userAgent?: string;
  lastIp?: string;
  createdAt: number;
  lastSeen: number;
  pullCount: number;
  revoked: boolean;
  /** 只有带凭证的设备才有 token;UA 自动发现的记录为空 */
  token?: string;
  status: "pending" | "active";
  model: string;
  osVersion: string;
  screen: string;
  expiresAt: number;
  enrolledAt: number;
  /** false = 仅凭 UA 自动发现,UA 可伪造,只作参考 */
  verified: boolean;
  /** 登记页采集的扩展信息(后端 storage.MobileDeviceDetails);老设备或未在浏览器打开过的为空对象 */
  details?: MobileDeviceDetails;
  /** lastIp 的来源类别:local-proxy = 经本机节点(VPN 已连接时看到的是容器地址) */
  lastIpVia?: "local-proxy" | "public";
  /** 手机 VPN 实时心跳 / 3X-UI 专属凭证在线时间（秒）与在线状态 */
  lastVpnPing?: number;
  vpnOnline?: boolean;
  xuiEmail?: string;
  xuiLastOnline?: number;
  xuiUp?: number;
  xuiDown?: number;
}

/** 字段全部可选:不同浏览器开放的能力不同,展示时有什么显示什么 */
export interface MobileDeviceDetails {
  brand?: string;
  product?: string;
  productCandidates?: string[];
  arch?: string;
  bitness?: string;
  cpuCores?: number;
  memoryGB?: number;
  gpu?: string;
  touchPoints?: number;
  colorDepth?: number;
  language?: string;
  timezone?: string;
  darkMode?: boolean;
  browser?: string;
  browserVersion?: string;
  inApp?: string;
  network?: string;
  battery?: number;
  charging?: boolean;
  reportedAt?: number;
}

export interface SubMetaEntry {
  id: number;
  name: string;
}

export const MOBILE_DEVICES_KEY = ["mobile-devices"] as const;

/**
 * 两个入口:管理员看全部设备(监控中心),普通用户只看自己名下的(订阅页)。
 * 查询键带上作用域,失效时用前缀 MOBILE_DEVICES_KEY 一次刷新两边。
 */
export type MobileDeviceScope = "admin" | "user";
const MOBILE_API: Record<MobileDeviceScope, string> = {
  admin: "/api/admin/mobile-devices",
  user: "/api/mobile-devices",
};

/** 有待扫码的配对时轮询间隔:手机扫完几秒内面板就能显示机型 */
const PENDING_POLL_MS = 3000;

/** 设备专属订阅地址。默认走国内加密反代入口（裸网扫码免翻墙），可切换海外主站。 */
export function mobileDeviceURL(token: string, useDomestic = true): string {
  const fallbackOrigin =
    typeof window !== "undefined" ? window.location.origin : "http://localhost";
  const origin = useDomestic && SR_CN_ENTRY_ORIGIN ? SR_CN_ENTRY_ORIGIN : fallbackOrigin;
  return `${origin}/api/mobile/sub/${encodeURIComponent(token)}`;
}

/** 离线兜底：直接导出该手机专属的 v2rayNG Xray JSON 配置文件，可通过微信/隔空投送发给手机离线导入。 */
export async function downloadMobileOfflineConfig(d: MobileDeviceRecord): Promise<void> {
  if (!d.token) return;
  try {
    const origin =
      typeof window !== "undefined" ? window.location.origin : "http://localhost";
    const res = await fetch(
      `${origin}/api/mobile/sub/${encodeURIComponent(d.token)}?t=v2rayng`,
      { cache: "no-store" },
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const text = await res.text();
    const blob = new Blob([text], { type: "application/json;charset=utf-8" });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeLabel = (d.label || d.id).replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "_");
    a.href = blobUrl;
    a.download = `SmartRealm-${safeLabel}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    toast.success("已导出离线配置 JSON（可在 v2rayNG 里直接导入本地配置）");
  } catch (err) {
    toast.error(`导出离线配置失败：${err instanceof Error ? err.message : "请重试"}`);
  }
}

const CLIENT_LABELS: Record<string, string> = {
  clash: "Clash Meta / FlClash",
  v2ray: "v2rayNG",
  v2rayng: "v2rayNG",
  v2box: "V2Box",
  shadowrocket: "Shadowrocket",
  stash: "Stash",
  surge: "Surge",
  loon: "Loon",
  "sing-box": "sing-box",
  surfboard: "Surfboard",
  qx: "QuantumultX",
  egern: "Egern",
};

const PLATFORM_LABELS: Record<string, string> = {
  android: "Android",
  ios: "iOS",
  harmonyos: "HarmonyOS",
};

function osLabel(d: MobileDeviceRecord): string {
  return d.osVersion
    ? `${PLATFORM_LABELS[d.platform] ?? ""} ${d.osVersion}`.trim()
    : PLATFORM_LABELS[d.platform] ?? "";
}

/** 把采集到的机型信息拼成一行说明,缺什么略过什么;有产品名时用产品名代替型号代码 */
export function describeMobileDevice(d: MobileDeviceRecord): string {
  return [d.details?.product || d.model, osLabel(d), d.screen, CLIENT_LABELS[d.client] ?? d.client]
    .filter(Boolean)
    .join(" · ");
}

const NETWORK_LABELS: Record<string, string> = {
  wifi: "Wi-Fi",
  cellular: "蜂窝网络",
  ethernet: "有线",
  "4g": "4G 或更快",
  "3g": "3G",
  "2g": "2G",
  "slow-2g": "很慢",
};

/** IP 的展示文案:经本机节点时直接说明原因,避免用户把容器地址当成手机地址 */
export function describeMobileIP(d: MobileDeviceRecord): string {
  if (!d.lastIp) return "";
  return d.lastIpVia === "local-proxy" ? "上次拉取经本机节点" : d.lastIp;
}

function fmtDateTime(ts?: number): string {
  if (!ts) return "";
  return new Date(ts * 1000).toLocaleString("zh-CN", { hour12: false });
}

/**
 * 详情面板的字段表(表驱动):每行 [标签, 取值函数],取值为空的行自动隐藏。
 * 调整展示顺序或增删字段只改这张表。
 */
const MOBILE_DETAIL_FIELDS: Array<[string, (d: MobileDeviceRecord, x: MobileDeviceDetails) => string]> = [
  ["产品", (_, x) => x.product ?? ""],
  ["候选机型", (_, x) => ((x.productCandidates?.length ?? 0) > 1 ? x.productCandidates!.join("、") : "")],
  ["品牌", (_, x) => x.brand ?? ""],
  ["型号代码", (d) => d.model],
  ["系统", (d) => osLabel(d)],
  ["屏幕", (d, x) => [d.screen, x.colorDepth ? `${x.colorDepth} 位色` : ""].filter(Boolean).join(" · ")],
  ["CPU", (_, x) =>
    [x.cpuCores ? `${x.cpuCores} 核` : "", x.arch, x.bitness ? `${x.bitness} 位` : ""].filter(Boolean).join(" · ")],
  // 浏览器给的是档位,最高只报 8,不能当精确值
  ["内存", (_, x) => (x.memoryGB ? (x.memoryGB >= 8 ? "8 GB 或以上" : `约 ${x.memoryGB} GB`) : "")],
  ["GPU", (_, x) => x.gpu ?? ""],
  ["触控", (_, x) => (x.touchPoints ? `${x.touchPoints} 点触控` : "")],
  ["浏览器", (_, x) =>
    [x.browser, x.browserVersion].filter(Boolean).join(" ") + (x.inApp && !x.browser?.includes(x.inApp) ? `（${x.inApp}内）` : "")],
  ["语言", (_, x) => x.language ?? ""],
  ["时区", (_, x) => x.timezone ?? ""],
  ["深色模式", (_, x) => (x.darkMode === undefined ? "" : x.darkMode ? "开启" : "关闭")],
  ["网络", (_, x) => (x.network ? NETWORK_LABELS[x.network] ?? x.network : "")],
  ["电量", (_, x) =>
    x.battery === undefined ? "" : `${x.battery}%${x.charging ? " · 充电中" : x.charging === false ? " · 未充电" : ""}`],
  ["客户端", (d) => CLIENT_LABELS[d.client] ?? d.client],
  ["最近 IP", (d) =>
    d.lastIpVia === "local-proxy" ? `${d.lastIp}（本机节点容器地址，手机开着 VPN 时拿不到真实 IP）` : d.lastIp ?? ""],
  ["登记时间", (d) => fmtDateTime(d.enrolledAt)],
  ["信息上报", (_, x) => fmtDateTime(x.reportedAt)],
];

/** 展开后的全部字段;没有任何内容时返回空数组,调用方据此不显示“详情”入口 */
export function mobileDetailRows(d: MobileDeviceRecord): Array<[string, string]> {
  const x = d.details ?? {};
  return MOBILE_DETAIL_FIELDS.map(([label, get]) => [label, get(d, x)] as [string, string]).filter(([, v]) => v);
}

/** 详情网格,监控中心卡片和订阅页共用 */
export function MobileDetailGrid({ device }: { device: MobileDeviceRecord }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-background/60 p-2.5 text-[11px]">
      {mobileDetailRows(device).map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="whitespace-nowrap text-muted-foreground">{label}</dt>
          <dd className="break-all text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * 设备列表。存在待扫码设备时自动轮询,全部认领后停止。
 * forcePoll:调用方正在等某台已登记手机补报机型(弹着补全二维码)时传 true,
 * 此时没有 pending 设备也要轮询,否则扫完要等 staleTime 过期才能看到结果。
 */
export function useMobileDevices(
  enabled: boolean,
  scope: MobileDeviceScope,
  forcePoll = false,
) {
  return useQuery({
    queryKey: [...MOBILE_DEVICES_KEY, scope],
    queryFn: async () => {
      const res = await api.get<{ devices?: MobileDeviceRecord[] }>(MOBILE_API[scope]);
      return res.data?.devices ?? [];
    },
    enabled,
    staleTime: 15_000,
    retry: false,
    refetchInterval: (q) =>
      forcePoll || (q.state.data ?? []).some((d) => d.status === "pending")
        ? PENDING_POLL_MS
        : 30_000,
  });
}

/** 创建、改名、吊销的统一封装,失败时把后端的中文错误提示给用户 */
export function useMobileDeviceActions(scope: MobileDeviceScope) {
  const qc = useQueryClient();
  const base = MOBILE_API[scope];
  const refresh = () => qc.invalidateQueries({ queryKey: MOBILE_DEVICES_KEY });
  const errText = (err: unknown, fallback: string) =>
    (err as { response?: { data?: { error?: string } } })?.response?.data
      ?.error || fallback;

  return {
    /** 作废没人扫的配对码。是否仍待扫码由后端判断:手机刚好扫完时不会被误吊销 */
    async cancelPending(id: string): Promise<void> {
      try {
        await api.post(`${base}/${encodeURIComponent(id)}/cancel-pending`);
        await refresh();
      } catch {
        // 清理失败不影响使用,未认领的配对码 24 小时后自动过期
      }
    },
    async createPair(fid: number): Promise<MobileDeviceRecord | null> {
      try {
        const res = await api.post<{ device: MobileDeviceRecord }>(base, {
          fid,
          mode: "pair",
        });
        await refresh();
        return res.data.device;
      } catch (err) {
        toast.error(errText(err, "生成手机二维码失败"));
        return null;
      }
    },
    async createManual(input: {
      fid: number;
      label: string;
      platform: "android" | "ios" | "harmonyos";
    }): Promise<MobileDeviceRecord | null> {
      try {
        const res = await api.post<{ device: MobileDeviceRecord }>(base, {
          ...input,
          mode: "manual",
        });
        await refresh();
        return res.data.device;
      } catch (err) {
        toast.error(errText(err, "登记手机失败"));
        return null;
      }
    },
    async rename(id: string, label: string): Promise<boolean> {
      try {
        await api.patch(`${base}/${encodeURIComponent(id)}`, { label });
        await refresh();
        return true;
      } catch (err) {
        toast.error(errText(err, "修改名称失败"));
        return false;
      }
    },
    async revoke(d: MobileDeviceRecord): Promise<boolean> {
      const ok = await confirmDialog({
        title: d.verified
          ? `确认吊销「${d.label || "待扫码设备"}」？`
          : `确认移除自动发现的记录「${d.label}」？`,
        description: d.verified
          ? "吊销后这台手机的专属链接立即返回 403，不影响你的电脑和其他手机。"
          : "它没有独立凭证，不影响订阅使用，下次拉取会重新出现。",
        confirmText: d.verified ? "确认吊销" : "确认移除",
        destructive: true,
      });
      if (!ok) return false;
      try {
        await api.delete(`${base}/${encodeURIComponent(d.id)}`);
        await refresh();
        toast.success(d.verified ? "已吊销这台手机" : "已移除记录");
        return true;
      } catch (err) {
        toast.error(errText(err, "吊销失败"));
        return false;
      }
    },
  };
}

/**
 * 已登记但还没有机型信息的手机。
 * VPN 客户端(v2rayNG 等)拉订阅只带 "客户端名/版本号" 的 UA,服务端拿不到机型;
 * 只有手机浏览器打开一次专属链接、登记页上报后才会有 model。
 */
export function needsModelReport(d: MobileDeviceRecord): boolean {
  // iPhone 永远没有型号代码,不能只看 model;以“登记页是否上报过”为准(旧版本上报过的安卓有 model)
  return d.status === "active" && !d.revoked && Boolean(d.token) && !d.model && !d.details?.reportedAt;
}

function fmtTime(ts: number): string {
  if (!ts) return "尚未拉取";
  return new Date(ts * 1000).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** 扫码配对二维码:轮询到认领后切换成已登记信息,过期给出重新生成入口 */
export function MobilePairQR({
  device,
  subName,
  onRegenerate,
  size = 176,
}: {
  device: MobileDeviceRecord;
  subName: string;
  onRegenerate?: () => void;
  size?: number;
}) {
  // 定时刷新的本地时钟,二维码到期后无需等轮询也能切到"已过期"
  const nowSec = useNowSec(5_000);
  const [useDomestic, setUseDomestic] = useState(true);
  const expired =
    device.status === "pending" && device.expiresAt > 0 && device.expiresAt < nowSec;
  const url = device.token
    ? `${mobileDeviceURL(device.token, useDomestic)}#${encodeURIComponent(subName)}`
    : "";

  if (device.status === "active") {
    return (
      <div className="flex flex-col items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/8 p-4 text-center">
        <Check className="size-6 text-emerald-600" />
        <strong className="text-sm">已登记：{device.label}</strong>
        <span className="text-xs text-muted-foreground">
          {describeMobileDevice(device) || "等待手机上报详细信息"}
        </span>
      </div>
    );
  }
  if (expired || !url) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
        二维码已过期（24 小时内未扫码）
        {onRegenerate && (
          <Button size="sm" variant="outline" onClick={onRegenerate}>
            重新生成
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-2">
      {SR_CN_ENTRY_ORIGIN && (
        <div className="inline-flex rounded-lg border border-border bg-muted/50 p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setUseDomestic(true)}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
              useDomestic
                ? "bg-background text-emerald-600 shadow-xs dark:text-emerald-400"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            国内直连（免翻墙）
          </button>
          <button
            type="button"
            onClick={() => setUseDomestic(false)}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
              !useDomestic
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            海外主站
          </button>
        </div>
      )}
      <div className="rounded-xl bg-white p-2.5">
        <QRCodeCanvas value={url} size={size} level="M" />
      </div>
      <span className="text-center text-xs text-muted-foreground">
        用手机相机或微信扫码，或复制专属链接发微信粘贴进 V2Box / 小火箭 / v2rayNG（国内裸网直连）
      </span>
      <button
        type="button"
        onClick={() =>
          void navigator.clipboard
            .writeText(url)
            .then(() => toast.success("已复制手机专属链接（24 小时内首次导入即绑定该手机）"))
            .catch(() => toast.error("复制失败，请手动复制"))
        }
        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:border-primary/60 hover:text-primary"
      >
        <Copy className="size-3.5" />
        复制手机专属链接（适合微信转发）
      </button>
      <span className="text-[11px] text-amber-600">
        等待扫码或导入…（24 小时内有效，仅限一台手机，导入后永久绑定）
      </span>
    </div>
  );
}

/** 单台手机卡片：供「总览 · 订阅明细」展开区与「全部终端」视图共用 */
export function MobileDeviceCard({
  device: d,
  nowSec,
  subLabel,
  scope = "admin",
  expanded,
  onToggleExpand,
  onReportModel,
  hideSubLabel = false,
}: {
  device: MobileDeviceRecord;
  nowSec: number;
  subLabel: string;
  scope?: MobileDeviceScope;
  expanded: boolean;
  onToggleExpand: () => void;
  onReportModel: () => void;
  hideSubLabel?: boolean;
}) {
  const actions = useMobileDeviceActions(scope);
  const [editing, setEditing] = useState(false);
  const [aliasDraft, setAliasDraft] = useState("");
  const isVpnOnline = Boolean(d.vpnOnline);
  const missingModel = needsModelReport(d);
  const pingAgoSec =
    d.lastVpnPing && d.lastVpnPing > 0
      ? Math.max(0, Math.floor(nowSec - d.lastVpnPing))
      : null;

  const copyLink = async () => {
    if (!d.token) return;
    try {
      await navigator.clipboard.writeText(
        `${mobileDeviceURL(d.token)}#${encodeURIComponent(subLabel)}`,
      );
      toast.success(`已复制「${d.label || "手机"}」的专属订阅链接`);
    } catch {
      toast.error("复制失败，请手动复制");
    }
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-border/85 bg-card/85 p-3 transition-colors hover:border-primary/35">
      {editing ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await actions.rename(d.id, aliasDraft.trim())) setEditing(false);
          }}
        >
          <input
            autoFocus
            maxLength={40}
            value={aliasDraft}
            onChange={(e) => setAliasDraft(e.target.value)}
            className="h-7 flex-1 rounded-md border border-primary bg-background px-2 text-xs outline-none"
          />
          <button
            type="submit"
            className="inline-flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground"
          >
            <Check className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground"
          >
            <X className="size-3.5" />
          </button>
        </form>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold text-foreground">
            <span
              className={`size-2 shrink-0 rounded-full ${
                d.status === "pending"
                  ? "bg-amber-400"
                  : isVpnOnline
                    ? "bg-emerald-500 ring-2 ring-emerald-500/30"
                    : "bg-muted-foreground/40"
              }`}
            />
            <span className="truncate">{d.label || "待扫码设备"}</span>
            {isVpnOnline ? (
              <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                VPN 在线
              </span>
            ) : d.status !== "pending" ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                离线
              </span>
            ) : null}
            {((d.xuiUp ?? 0) + (d.xuiDown ?? 0)) > 0 && (
              <span className="shrink-0 rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {(((d.xuiUp ?? 0) + (d.xuiDown ?? 0)) / (1024 * 1024) >= 1024
                  ? `${(((d.xuiUp ?? 0) + (d.xuiDown ?? 0)) / (1024 ** 3)).toFixed(2)} GiB`
                  : `${(((d.xuiUp ?? 0) + (d.xuiDown ?? 0)) / (1024 ** 2)).toFixed(1)} MiB`)}
              </span>
            )}
            {!d.verified && (
              <span
                className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground"
                title="仅凭客户端 UA 识别，可能不准确"
              >
                未验证
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-0.5">
            {d.verified && (
              <button
                type="button"
                title="改名"
                onClick={() => {
                  setEditing(true);
                  setAliasDraft(d.label);
                }}
                className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Pencil className="size-3.5" />
              </button>
            )}
            {missingModel && (
              <button
                type="button"
                title="补全机型"
                onClick={onReportModel}
                className="inline-flex size-6.5 items-center justify-center rounded-md text-amber-600 hover:bg-amber-500/10 dark:text-amber-400"
              >
                <ScanLine className="size-3.5" />
              </button>
            )}
            {d.token && (
              <>
                <button
                  type="button"
                  title="导出离线 JSON 配置（无网兜底）"
                  onClick={() => void downloadMobileOfflineConfig(d)}
                  className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Download className="size-3.5" />
                </button>
                <button
                  type="button"
                  title="复制专属链接（国内直连）"
                  onClick={() => void copyLink()}
                  className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Copy className="size-3.5" />
                </button>
              </>
            )}
            <button
              type="button"
              title={d.verified ? "吊销" : "移除"}
              onClick={() => void actions.revoke(d)}
              className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 className="size-3.5" />
            </button>
          </span>
        </div>
      )}

      <span className="text-xs text-muted-foreground">
        {d.status === "pending"
          ? "等待扫码登记"
          : describeMobileDevice(d) || "已登记"}
      </span>

      {missingModel && (
        <button
          type="button"
          onClick={onReportModel}
          className="self-start text-left text-[11px] font-medium text-amber-600 hover:underline dark:text-amber-400"
        >
          未上报机型 · 点此扫码补全
        </button>
      )}

      <span className="text-[11px] text-muted-foreground">
        {!hideSubLabel && <>{subLabel} · </>}
        {isVpnOnline
          ? `VPN 心跳 ${pingAgoSec !== null && pingAgoSec < 60 ? `${pingAgoSec}s 前` : "刚刚"}`
          : d.lastVpnPing
            ? `上次 VPN ${fmtTime(d.lastVpnPing)}`
            : `最近拉取 ${fmtTime(d.lastSeen)}`}
        {" · 共 "}
        {d.pullCount} 次
        {d.lastIp ? ` · ${describeMobileIP(d)}` : ""}
      </span>
      {d.status === "active" && !d.lastVpnPing && d.token && (
        <span className="text-[10.5px] text-muted-foreground/80">
          在手机客户端点一次「更新订阅」即可启用实时 VPN 在线检测
        </span>
      )}

      {d.status === "active" && mobileDetailRows(d).length > 0 && (
        <button
          type="button"
          onClick={onToggleExpand}
          className="flex items-center gap-0.5 self-start text-[11px] font-medium text-primary hover:underline"
        >
          {expanded ? "收起详情" : "设备详情"}
          <ChevronDown
            className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      )}

      {expanded && <MobileDetailGrid device={d} />}
    </div>
  );
}

/** 监控中心里的手机设备总览 */
export function MobileDevicesPanel() {
  // 监控中心是管理员视图,看全部用户的手机
  // 展开详情的设备 id(同一时间只展开一台,卡片网格里不会参差太大)
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // 正在补全机型的设备 id;弹窗打开期间强制轮询,扫码上报后弹窗里立即显示结果
  const [reportingId, setReportingId] = useState<string | null>(null);
  const { data: devices, isError } = useMobileDevices(true, "admin", reportingId !== null);
  const actions = useMobileDeviceActions("admin");
  const [createOpen, setCreateOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");

  const { data: subs = [] } = useQuery({
    queryKey: ["mobile-subs-meta"],
    queryFn: async () => {
      const res = await api.get<{ subscriptions?: SubMetaEntry[] }>("/api/subscriptions");
      return res.data?.subscriptions ?? [];
    },
    staleTime: 60_000,
    retry: false,
  });
  const subName = (fid: number) => subs.find((s) => s.id === fid)?.name ?? `订阅 #${fid}`;

  // 设备管理接口仅管理员可用,普通用户拿到 403 时整块不展示
  if (isError) return null;
  const list = devices ?? [];
  const visibleList = list.filter((d) => d.status !== "pending");

  const copyLink = async (d: MobileDeviceRecord) => {
    if (!d.token) return;
    try {
      await navigator.clipboard.writeText(`${mobileDeviceURL(d.token)}#${encodeURIComponent(subName(d.fid))}`);
      toast.success(`已复制「${d.label || "手机"}」的专属订阅链接`);
    } catch {
      toast.error("复制失败，请手动复制");
    }
  };

  return (
    <section className="mt-3.5 rounded-2xl border border-border bg-card p-3.5 shadow-xs sm:mt-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Smartphone className="size-4" />
          </span>
          <div>
            <h3 className="text-[15px] font-semibold tracking-tight text-foreground">
              手机订阅 ({visibleList.length})
            </h3>
            <p className="text-xs text-muted-foreground">
              每台手机独立链接 · 扫码自动登记机型 · 可单台吊销
            </p>
          </div>
        </div>
        <Button size="sm" className="h-8 gap-1.5 rounded-lg px-3 text-xs" onClick={() => setCreateOpen(true)}>
          <Plus className="size-3.5" />
          添加手机
        </Button>
      </div>

      {visibleList.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-border bg-muted/25 px-4 py-3.5 text-xs text-muted-foreground">
          还没有手机。点击「添加手机」生成二维码，手机扫码后会自动登记机型并引导导入客户端。
        </div>
      ) : (
        <div className="mt-4 grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
          {visibleList.map((d) => {
            return (
              <div key={d.id} className="flex flex-col gap-1.5 rounded-xl border border-border bg-muted/25 p-3">
                {editingId === d.id ? (
                  <form
                    className="flex items-center gap-1.5"
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (await actions.rename(d.id, aliasDraft.trim())) setEditingId(null);
                    }}
                  >
                    <input
                      autoFocus
                      maxLength={40}
                      value={aliasDraft}
                      onChange={(e) => setAliasDraft(e.target.value)}
                      className="h-7 flex-1 rounded-md border border-primary bg-background px-2 text-xs outline-none"
                    />
                    <button type="submit" className="inline-flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
                      <Check className="size-3.5" />
                    </button>
                    <button type="button" onClick={() => setEditingId(null)} className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground">
                      <X className="size-3.5" />
                    </button>
                  </form>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
                      <span
                        className={`size-2 shrink-0 rounded-full ${
                          d.status === "pending" ? "bg-amber-400" : d.vpnOnline ? "bg-emerald-500" : "bg-muted-foreground/40"
                        }`}
                      />
                      <span className="truncate">{d.label || "待扫码设备"}</span>
                      {!d.verified && (
                        <span className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground" title="仅凭客户端 UA 识别，可能不准确">
                          未验证
                        </span>
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-0.5">
                      {d.verified && (
                        <button
                          type="button"
                          title="改名"
                          onClick={() => {
                            setEditingId(d.id);
                            setAliasDraft(d.label);
                          }}
                          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
                        >
                          <Pencil className="size-3.5" />
                        </button>
                      )}
                      {needsModelReport(d) && (
                        <button type="button" title="补全机型" onClick={() => setReportingId(d.id)} className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted">
                          <ScanLine className="size-3.5" />
                        </button>
                      )}
                      {d.token && (
                        <>
                          <button type="button" title="导出离线 JSON 配置" onClick={() => void downloadMobileOfflineConfig(d)} className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted">
                            <Download className="size-3.5" />
                          </button>
                          <button type="button" title="复制专属链接（国内直连）" onClick={() => void copyLink(d)} className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted">
                            <Copy className="size-3.5" />
                          </button>
                        </>
                      )}
                      <button type="button" title={d.verified ? "吊销" : "移除"} onClick={() => void actions.revoke(d)} className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
                        <Trash2 className="size-3.5" />
                      </button>
                    </span>
                  </div>
                )}
                <span className="text-xs text-muted-foreground">
                  {d.status === "pending" ? "等待扫码" : describeMobileDevice(d) || "已登记"}
                </span>
                {needsModelReport(d) && (
                  <button
                    type="button"
                    onClick={() => setReportingId(d.id)}
                    className="self-start text-left text-[11px] text-amber-600 hover:underline"
                  >
                    未上报机型：客户端拉订阅不带机型信息，点此用手机相机扫一次补全
                  </button>
                )}
                <span className="text-[11px] text-muted-foreground">
                  {subName(d.fid)} · 最近拉取 {fmtTime(d.lastSeen)} · 共 {d.pullCount} 次
                  {d.lastIp ? ` · ${describeMobileIP(d)}` : ""}
                </span>
                {d.status === "active" && (
                  <button
                    type="button"
                    onClick={() => setExpandedId(expandedId === d.id ? null : d.id)}
                    className="flex items-center gap-0.5 self-start text-[11px] text-primary hover:underline"
                  >
                    {expandedId === d.id ? "收起详情" : "详情"}
                    <ChevronDown className={`size-3 transition-transform ${expandedId === d.id ? "rotate-180" : ""}`} />
                  </button>
                )}
                {expandedId === d.id && <MobileDetailGrid device={d} />}
              </div>
            );
          })}
        </div>
      )}

      <AddPhoneDialog open={createOpen} onOpenChange={setCreateOpen} subs={subs} devices={list} />
      <ReportModelDialog
        device={list.find((d) => d.id === reportingId) ?? null}
        subName={(fid) => subName(fid)}
        onClose={() => setReportingId(null)}
      />
    </section>
  );
}

/**
 * 补全机型:展示该手机的专属链接二维码,让用户用手机相机/微信扫一次。
 * 浏览器打开的是登记页(按 UA 分流),页面通过 UA / UA-CH 上报机型后自动关窗提示;
 * 客户端里已导入的订阅地址不变,无需重新导入。
 * device 为 null 表示关闭;列表轮询到 model 后直接在弹窗里显示结果。
 */
export function ReportModelDialog({
  device,
  subName,
  onClose,
}: {
  device: MobileDeviceRecord | null;
  subName: (fid: number) => string;
  onClose: () => void;
}) {
  const url = device?.token
    ? `${mobileDeviceURL(device.token)}#${encodeURIComponent(subName(device.fid))}`
    : "";
  const reported = Boolean(device?.model);

  return (
    <Dialog open={device !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>补全机型：{device?.label || "手机"}</DialogTitle>
          <DialogDescription>
            v2rayNG 等客户端拉订阅时只带客户端名，拿不到机型。用这台手机的相机或微信扫下面的码，浏览器打开后会自动上报机型、系统版本和屏幕，已导入的订阅不用动。
          </DialogDescription>
        </DialogHeader>
        {device && reported ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/8 p-4 text-center">
            <Check className="size-6 text-emerald-600" />
            <strong className="text-sm">已补全：{device.details?.product || device.label}</strong>
            <span className="text-xs text-muted-foreground">{describeMobileDevice(device)}</span>
          </div>
        ) : url ? (
          <div className="flex flex-col items-center gap-2">
            <div className="rounded-xl bg-white p-2.5">
              <QRCodeCanvas value={url} size={196} level="M" />
            </div>
            <span className="text-center text-xs text-muted-foreground">
              请用<strong>这台手机</strong>扫码，别的手机扫会把它的机型记到这条记录上
            </span>
            <span className="text-[11px] text-amber-600">等待手机上报…</span>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** 添加手机:默认扫码配对(自动采集机型);也可手动登记后复制链接导入 */
export function AddPhoneDialog({
  open,
  onOpenChange,
  subs,
  devices,
  defaultFid,
  defaultMode = "pair",
  scope = "admin",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  subs: SubMetaEntry[];
  devices: MobileDeviceRecord[];
  defaultFid?: number;
  defaultMode?: "pair" | "manual";
  scope?: MobileDeviceScope;
}) {
  const actions = useMobileDeviceActions(scope);
  const [fid, setFid] = useState<number>(defaultFid ?? 0);
  const [mode, setMode] = useState<"pair" | "manual">(defaultMode);
  const [pairId, setPairId] = useState<string | null>(null);
  // 本次打开期间生成过的配对码(含重新生成的),关闭或切换时统一清理
  const createdIds = useRef(new Set<string>());
  const [label, setLabel] = useState("");
  const [platform, setPlatform] = useState<"android" | "ios" | "harmonyos">("android");

  useEffect(() => {
    if (open) {
      setFid(defaultFid ?? 0);
      setMode(defaultMode);
    }
  }, [open, defaultFid, defaultMode]);

  const effectiveFid = fid || defaultFid || subs[0]?.id || 0;
  const pairDevice = devices.find((d) => d.id === pairId) ?? null;

  // 打开对话框或切换订阅时生成新的配对码;如果关闭或切换时仍未扫码(pending),自动清理掉临时占位记录,避免列表堆积"待扫码设备"
  useEffect(() => {
    if (!open) {
      setPairId(null);
      return;
    }
    if (mode !== "pair" || !effectiveFid) return;
    let cancelled = false;
    void actions.createPair(effectiveFid).then((d) => {
      if (!d) return;
      if (cancelled) {
        void actions.cancelPending(d.id);
        return;
      }
      createdIds.current.add(d.id);
      setPairId(d.id);
    });
    return () => {
      cancelled = true;
      createdIds.current.forEach((id) => void actions.cancelPending(id));
      createdIds.current.clear();
    };
    // actions 每次渲染都是新对象,只在这些输入变化时重新生成
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, effectiveFid]);

  const subName = subs.find((s) => s.id === effectiveFid)?.name ?? "订阅";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>添加手机</DialogTitle>
          <DialogDescription>每台手机一个专属链接，吊销时互不影响。</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <div className="grid gap-1.5">
            <span className="text-sm font-medium">订阅</span>
            <Select
              value={effectiveFid ? String(effectiveFid) : undefined}
              onValueChange={(val) => setFid(Number(val))}
            >
              <SelectTrigger className="h-9 w-full rounded-md border-border bg-background px-3 text-sm">
                <SelectValue placeholder="选择订阅" />
              </SelectTrigger>
              <SelectContent className="z-[120]">
                {subs.map((s) => (
                  <SelectItem key={s.id} value={String(s.id)}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex gap-1.5">
            {(
              [
                ["pair", "扫码登记（推荐）"],
                ["manual", "手动登记"],
              ] as const
            ).map(([id, text]) => (
              <button
                key={id}
                type="button"
                onClick={() => setMode(id)}
                className={`flex-1 rounded-md border px-2 py-1.5 text-xs ${
                  mode === id ? "border-primary bg-primary/10 font-medium text-primary" : "border-border text-muted-foreground"
                }`}
              >
                {text}
              </button>
            ))}
          </div>
          {mode === "pair" ? (
            pairDevice ? (
              <MobilePairQR
                device={pairDevice}
                subName={subName}
                onRegenerate={() =>
                  void actions.createPair(effectiveFid).then((d) => {
                    if (!d) return;
                    createdIds.current.add(d.id);
                    setPairId(d.id);
                  })
                }
              />
            ) : (
              <p className="text-center text-xs text-muted-foreground">正在生成二维码…</p>
            )
          ) : (
            <form
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                const d = await actions.createManual({ fid: effectiveFid, label: label.trim(), platform });
                if (d?.token) {
                  await navigator.clipboard
                    .writeText(`${mobileDeviceURL(d.token)}#${encodeURIComponent(subName)}`)
                    .then(() => toast.success("已登记并复制专属链接，粘贴到手机客户端导入即可"))
                    .catch(() => toast.success("已登记，可在列表里复制专属链接"));
                  setLabel("");
                  onOpenChange(false);
                }
              }}
            >
              <input
                required
                maxLength={40}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="手机名称，例如：备用机"
                className="h-9 w-full rounded-md border border-border bg-background px-2"
              />
              <div className="flex gap-1.5">
                {(["android", "ios", "harmonyos"] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPlatform(p)}
                    className={`flex-1 rounded-md border px-2 py-1.5 text-xs ${
                      platform === p ? "border-primary bg-primary/10 font-medium text-primary" : "border-border text-muted-foreground"
                    }`}
                  >
                    {PLATFORM_LABELS[p]}
                  </button>
                ))}
              </div>
              <Button type="submit" className="w-full" disabled={!label.trim()}>
                登记并复制链接
              </Button>
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
