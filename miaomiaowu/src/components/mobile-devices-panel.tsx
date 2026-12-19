import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { QRCodeCanvas } from "qrcode.react";
import { Check, Copy, Pencil, Plus, ScanLine, Smartphone, Trash2, X } from "lucide-react";
import { toast } from "sonner";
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
}

interface SubMetaEntry {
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

/** 设备专属订阅地址。不带 t 参数,由服务端按客户端 UA 自动选择格式。 */
export function mobileDeviceURL(token: string): string {
  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://localhost";
  return `${origin}/api/mobile/sub/${encodeURIComponent(token)}`;
}

const CLIENT_LABELS: Record<string, string> = {
  clash: "Clash Meta / FlClash",
  v2ray: "v2rayNG",
  v2rayng: "v2rayNG",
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
};

/** 把采集到的机型信息拼成一行说明,缺什么略过什么 */
export function describeMobileDevice(d: MobileDeviceRecord): string {
  const os = d.osVersion
    ? `${PLATFORM_LABELS[d.platform] ?? ""} ${d.osVersion}`.trim()
    : PLATFORM_LABELS[d.platform] ?? "";
  return [d.model, os, d.screen, CLIENT_LABELS[d.client] ?? d.client]
    .filter(Boolean)
    .join(" · ");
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
        : false,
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
      platform: "android" | "ios";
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
      const ok = window.confirm(
        d.verified
          ? `确认吊销「${d.label || "待扫码设备"}」？\n吊销后这台手机的专属链接立即返回 403，不影响你的电脑和其他手机。`
          : `确认移除自动发现的记录「${d.label}」？\n它没有独立凭证，不影响订阅使用，下次拉取会重新出现。`,
      );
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
  return d.status === "active" && !d.revoked && Boolean(d.token) && !d.model;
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
  const expired =
    device.status === "pending" && device.expiresAt > 0 && device.expiresAt < nowSec;
  const url = device.token ? `${mobileDeviceURL(device.token)}#${encodeURIComponent(subName)}` : "";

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
        二维码已过期（10 分钟内未扫码）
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
      <div className="rounded-xl bg-white p-2.5">
        <QRCodeCanvas value={url} size={size} level="M" />
      </div>
      <span className="text-center text-xs text-muted-foreground">
        用手机相机或微信扫码：自动识别机型并引导导入
        <br />
        也可在 v2rayNG / 小火箭里直接扫（只能记录客户端名称）
      </span>
      <span className="text-[11px] text-amber-600">
        等待扫码…（10 分钟内有效，仅限一台手机）
      </span>
    </div>
  );
}

/** 监控中心里的手机设备总览 */
export function MobileDevicesPanel({ nowSec }: { nowSec: number }) {
  // 监控中心是管理员视图,看全部用户的手机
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
              手机订阅 ({list.length})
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

      {list.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-border bg-muted/25 px-4 py-3.5 text-xs text-muted-foreground">
          还没有手机。点击「添加手机」生成二维码，手机扫码后会自动登记机型并引导导入客户端。
        </div>
      ) : (
        <div className="mt-4 grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
          {list.map((d) => {
            const isRecent = d.lastSeen > 0 && nowSec - d.lastSeen < 86400;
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
                          d.status === "pending" ? "bg-amber-400" : isRecent ? "bg-emerald-500" : "bg-muted-foreground/40"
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
                        <button type="button" title="复制专属链接" onClick={() => void copyLink(d)} className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted">
                          <Copy className="size-3.5" />
                        </button>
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
                  {d.lastIp ? ` · ${d.lastIp}` : ""}
                </span>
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
function ReportModelDialog({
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
            <strong className="text-sm">已补全：{device.label}</strong>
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
function AddPhoneDialog({
  open,
  onOpenChange,
  subs,
  devices,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  subs: SubMetaEntry[];
  devices: MobileDeviceRecord[];
}) {
  const actions = useMobileDeviceActions("admin");
  const [fid, setFid] = useState<number>(0);
  const [mode, setMode] = useState<"pair" | "manual">("pair");
  const [pairId, setPairId] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [platform, setPlatform] = useState<"android" | "ios">("android");
  const effectiveFid = fid || subs[0]?.id || 0;
  const pairDevice = devices.find((d) => d.id === pairId) ?? null;

  // 打开对话框或切换订阅时生成新的配对码;关闭时清空,下次重新生成,避免复用旧码
  useEffect(() => {
    if (!open) {
      setPairId(null);
      return;
    }
    if (mode !== "pair" || !effectiveFid) return;
    let cancelled = false;
    void actions.createPair(effectiveFid).then((d) => {
      if (!cancelled && d) setPairId(d.id);
    });
    return () => {
      cancelled = true;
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
          <label className="grid gap-1.5">
            订阅
            <select
              value={effectiveFid}
              onChange={(e) => setFid(Number(e.target.value))}
              className="h-9 rounded-md border border-border bg-background px-2"
            >
              {subs.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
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
                onRegenerate={() => void actions.createPair(effectiveFid).then((d) => d && setPairId(d.id))}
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
                {(["android", "ios"] as const).map((p) => (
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
