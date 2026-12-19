import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { QRCodeCanvas } from "qrcode.react";
import { Base64 } from "js-base64";
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  Pencil,
  Plus,
  QrCode,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface MobileDeviceRecord {
  id: string;
  fid: string;
  owner: string;
  label: string;
  platform: "android" | "ios";
  clientHint: string;
  client: string;
  userAgent?: string;
  lastIp?: string;
  region?: string;
  isp?: string;
  createdAt: number;
  lastSeen: number;
  pullCount: number;
}

interface SubMetaEntry {
  id: number;
  name: string;
  filename: string;
  file_short_code?: string;
  custom_short_code?: string;
}

const CLIENT_LABELS: Record<string, string> = {
  clash: "FlClash / Clash Meta",
  v2ray: "v2rayNG",
  v2rayng: "v2rayNG (Xray 两跳)",
  shadowrocket: "Shadowrocket",
  "clash-to-shadowrocket": "Shadowrocket",
  stash: "Stash",
  surge: "Surge",
  loon: "Loon",
  "sing-box": "sing-box",
  surfboard: "Surfboard",
  qx: "QuantumultX",
  auto: "万能自适应",
};

const FORMAT_OPTS_BY_PLAT = {
  android: [
    { id: "v2rayng", label: "v2rayNG（Xray 两跳固定出口 + 自动切线）" },
    { id: "clash", label: "FlClash / Clash Meta（两跳固定出口）" },
    { id: "auto", label: "万能自适应（按客户端自动识别）" },
    { id: "sing-box", label: "sing-box (SFA)" },
  ],
  ios: [
    { id: "stash", label: "Stash（推荐 · 固定出口）" },
    { id: "clash-to-shadowrocket", label: "Shadowrocket（小火箭）" },
    { id: "auto", label: "万能自适应（按客户端自动识别）" },
    { id: "surge", label: "Surge" },
    { id: "loon", label: "Loon" },
  ],
} as const;

function fmtRelTime(ts: number): string {
  if (!ts) return "等待首次导入";
  const d = new Date(ts * 1000);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function buildMobileUrl(
  sub: SubMetaEntry | undefined,
  userShortCode: string,
  userToken: string,
  dev: Pick<MobileDeviceRecord, "id" | "label" | "clientHint">,
): { rawUrl: string; copyUrl: string; launchUrl: string | null } {
  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://localhost";
  const tParam = dev.clientHint || "auto";
  let urlObj: URL;
  const fCode = sub?.custom_short_code || sub?.file_short_code;
  if (fCode && userShortCode) {
    urlObj = new URL(`/${fCode}${userShortCode}`, origin);
    urlObj.searchParams.set("t", tParam);
  } else {
    urlObj = new URL("/api/clash/subscribe", origin);
    if (sub?.filename) urlObj.searchParams.set("filename", sub.filename);
    urlObj.searchParams.set("t", tParam);
    if (userToken) urlObj.searchParams.set("token", userToken);
  }
  urlObj.searchParams.set("sr_m", dev.id);
  const rawUrl = urlObj.toString();
  const remark = sub?.name || dev.label || "SmartRealm";
  const copyUrl = `${rawUrl}#${encodeURIComponent(remark)}`;

  let launchUrl: string | null = null;
  const encUrl = encodeURIComponent(rawUrl);
  const encName = encodeURIComponent(remark);
  if (tParam === "clash" || tParam === "stash") {
    launchUrl = `clash://install-config?url=${encUrl}&name=${encName}`;
  } else if (tParam === "clash-to-shadowrocket" || tParam === "shadowrocket") {
    launchUrl = `shadowrocket://add/sub://${Base64.encode(rawUrl)}?remark=${encName}`;
  } else if (tParam === "v2ray" || tParam === "v2rayng") {
    launchUrl = `v2rayng://install-sub?url=${encUrl}#${encName}`;
  } else if (tParam === "surge") {
    launchUrl = `surge:///install-config?url=${encUrl}`;
  } else if (tParam === "loon") {
    launchUrl = `loon://import?sub=${encUrl}&name=${encName}`;
  }
  return { rawUrl, copyUrl, launchUrl };
}

export function MobileDevicesPanel({
  devices,
  nowSec,
}: {
  devices: MobileDeviceRecord[];
  nowSec: number;
}) {
  const qc = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [inspectDev, setInspectDev] = useState<MobileDeviceRecord | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [newFid, setNewFid] = useState("");
  const [newPlatform, setNewPlatform] = useState<"android" | "ios">("android");
  const [newLabel, setNewLabel] = useState("");
  const [newClient, setNewClient] = useState("v2rayng");
  const [createTab, setCreateTab] = useState<"auto_pair" | "manual">("auto_pair");
  const [pairCode, setPairCode] = useState<string>("");
  const [pairLoading, setPairLoading] = useState(false);

  const { data: subsResp } = useQuery({
    queryKey: ["sr-mobile-subs-meta"],
    queryFn: async () => {
      const [sRes, tRes] = await Promise.all([
        api.get<{ subscriptions?: SubMetaEntry[]; user_short_code?: string }>(
          "/api/subscriptions",
        ),
        api.get<{ token?: string }>("/api/user/token").catch(() => ({ data: {} as { token?: string } })),
      ]);
      return {
        subs: sRes.data?.subscriptions ?? [],
        userShortCode: sRes.data?.user_short_code ?? "",
        userToken: tRes.data?.token ?? "",
      };
    },
    staleTime: 60_000,
    retry: false,
  });

  const subs = subsResp?.subs ?? [];
  const subById = useMemo(() => {
    const m = new Map<string, SubMetaEntry>();
    for (const s of subs) m.set(String(s.id), s);
    return m;
  }, [subs]);

  const effectiveFid = newFid || (subs[0] ? String(subs[0].id) : "");

  const mintPairCode = async (fidStr: string) => {
    if (!fidStr) return;
    setPairLoading(true);
    try {
      const res = await api.post<{
        ok: boolean;
        data?: { code: string; expiresAt: number };
        detail?: string;
      }>("/api/smartrealm/overview", {
        action: "mobile_pair_create",
        fid: Number(fidStr),
        clientHint: "auto",
      });
      if (res.data?.ok && res.data.data?.code) {
        setPairCode(res.data.data.code);
      } else {
        toast.error(res.data?.detail || "生成手机配对码失败");
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || "生成手机配对码失败");
    } finally {
      setPairLoading(false);
    }
  };

  useEffect(() => {
    if (createOpen && createTab === "auto_pair" && effectiveFid) {
      void mintPairCode(effectiveFid);
    }
  }, [createOpen, createTab, effectiveFid]);

  const pairUrl =
    pairCode && typeof window !== "undefined"
      ? `${window.location.origin}/api/smartrealm/mobile-enroll?code=${encodeURIComponent(pairCode)}`
      : "";

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveFid || !newLabel.trim()) {
      toast.error("请填写手机名称并选择订阅");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.post<{
        ok: boolean;
        data?: MobileDeviceRecord;
        detail?: string;
      }>("/api/smartrealm/overview", {
        action: "mobile_create",
        fid: Number(effectiveFid),
        label: newLabel.trim(),
        platform: newPlatform,
        clientHint: newClient,
      });
      if (!res.data?.ok || !res.data.data) {
        toast.error(res.data?.detail || "创建手机设备失败");
        return;
      }
      toast.success(`已为「${newLabel.trim()}」签发独立手机订阅凭证`);
      setCreateOpen(false);
      setNewLabel("");
      setInspectDev(res.data.data);
      await qc.invalidateQueries({ queryKey: ["sr-overview"] });
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || "创建手机设备失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRename = async (id: string) => {
    if (!aliasDraft.trim()) return;
    setSubmitting(true);
    try {
      const res = await api.post("/api/smartrealm/overview", {
        action: "mobile_rename",
        id,
        label: aliasDraft.trim(),
      });
      if (res.data?.ok) {
        toast.success("已更新手机名称");
        setEditingId(null);
        await qc.invalidateQueries({ queryKey: ["sr-overview"] });
      } else {
        toast.error(res.data?.detail || "修改名称失败");
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || "修改名称失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevoke = async (dev: MobileDeviceRecord) => {
    const isAuto = dev.id.startsWith("auto-");
    if (
      !window.confirm(
        isAuto
          ? `确认移除自动发现的手机记录「${dev.label}」？（不会影响订阅正常使用，下次刷新会重新记录）`
          : `确认吊销手机「${dev.label}」？\n吊销后仅该手机的专属订阅链接立即返回 403 失效，不影响你的电脑或其他设备。`,
      )
    ) {
      return;
    }
    try {
      const res = await api.post("/api/smartrealm/overview", {
        action: "mobile_revoke",
        id: dev.id,
      });
      if (res.data?.ok) {
        toast.success(`已吊销手机「${dev.label}」的独立订阅凭证`);
        await qc.invalidateQueries({ queryKey: ["sr-overview"] });
      } else {
        toast.error(res.data?.detail || "吊销失败");
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || "吊销失败");
    }
  };

  const copyLink = async (id: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      toast.success(`已复制「${label}」独立手机订阅链接`);
      setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 1800);
    } catch {
      toast.error("复制失败，请手动复制");
    }
  };

  const inspectBundle = inspectDev
    ? buildMobileUrl(
        subById.get(inspectDev.fid),
        subsResp?.userShortCode ?? "",
        subsResp?.userToken ?? "",
        inspectDev,
      )
    : null;
  const isV2rayNG =
    inspectDev?.clientHint === "v2ray" || inspectDev?.clientHint === "v2rayng";
  const qrPayload = isV2rayNG
    ? inspectBundle?.copyUrl || ""
    : inspectBundle?.launchUrl || inspectBundle?.copyUrl || "";

  return (
    <section className="mt-4 rounded-2xl border border-border bg-card p-5 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Smartphone className="size-4" />
          </span>
          <div>
            <h3 className="text-[15px] font-semibold tracking-tight text-foreground">
              手机与移动端终端 ({devices.length})
            </h3>
            <p className="text-xs text-muted-foreground">
              无需安装 Agent · 每台手机独立签发专属订阅，支持活跃追踪与单台独立吊销
            </p>
          </div>
        </div>
        <Button
          size="sm"
          className="h-8 gap-1.5 rounded-lg px-3 text-xs"
          onClick={() => setCreateOpen(true)}
        >
          <Plus className="size-3.5" />
          接入新手机
        </Button>
      </div>

      {devices.length === 0 ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border bg-muted/25 px-4 py-3.5 text-xs text-muted-foreground">
          <span>
            尚未登记独立手机设备。点击右上角「接入新手机」为你的 Android / iPhone 签发专属订阅链接，导入后将在此显示活跃状态与客户端信息。
          </span>
        </div>
      ) : (
        <div className="mt-4 grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
          {devices.map((dev) => {
            const sub = subById.get(dev.fid);
            const isRecent = dev.lastSeen > 0 && nowSec - dev.lastSeen < 86400;
            const isPending = dev.pullCount === 0;
            const clientDisplay =
              CLIENT_LABELS[dev.client] ||
              dev.client ||
              CLIENT_LABELS[dev.clientHint] ||
              dev.clientHint;
            const urlInfo = buildMobileUrl(
              sub,
              subsResp?.userShortCode ?? "",
              subsResp?.userToken ?? "",
              dev,
            );
            const isEditing = editingId === dev.id;

            return (
              <div
                key={dev.id}
                className="flex flex-col gap-2 rounded-xl border border-border bg-muted/25 p-3 transition-colors hover:border-primary/35"
              >
                {isEditing ? (
                  <form
                    className="flex items-center gap-1.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleRename(dev.id);
                    }}
                  >
                    <input
                      autoFocus
                      maxLength={36}
                      value={aliasDraft}
                      onChange={(e) => setAliasDraft(e.target.value)}
                      className="h-7 flex-1 rounded-md border border-primary bg-background px-2 text-xs outline-none"
                    />
                    <button
                      type="submit"
                      disabled={submitting}
                      className="inline-flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground"
                    >
                      <Check className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  </form>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`size-2 shrink-0 rounded-full ${
                          isPending
                            ? "bg-amber-400"
                            : isRecent
                              ? "bg-emerald-500"
                              : "bg-slate-400"
                        }`}
                      />
                      <strong className="truncate text-[13px] font-semibold text-foreground">
                        {dev.label}
                      </strong>
                      <span className="shrink-0 rounded bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground border border-border/70">
                        {dev.platform === "ios" ? "iOS" : "Android"}
                      </span>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                        isPending
                          ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                          : isRecent
                            ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                            : "bg-muted text-muted-foreground"
                      }`}
                    >
                      {isPending
                        ? "待导入"
                        : isRecent
                          ? "近期活跃"
                          : "已接入"}
                    </span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                  {sub && (
                    <span className="rounded bg-background px-1.5 py-0.5 border border-border/60">
                      {sub.name.replace(/^SmartRealm\s*[·｜|_-]\s*/i, "")}
                    </span>
                  )}
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
                    {clientDisplay}
                  </span>
                  {dev.id.startsWith("auto-") && (
                    <span className="rounded bg-sky-500/12 px-1.5 py-0.5 text-[10px] text-sky-700 dark:text-sky-300">
                      自动发现
                    </span>
                  )}
                  <span className="font-mono">
                    {dev.pullCount > 0 ? `同步 ${dev.pullCount} 次` : "未拉取"}
                  </span>
                  <span className="ml-auto font-mono">
                    {fmtRelTime(dev.lastSeen)}
                  </span>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-border pt-2">
                  {dev.lastIp ? (
                    <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-muted-foreground">
                      <Globe className="size-3 text-primary" />
                      {dev.lastIp}
                      {dev.region ? ` · ${dev.region}` : ""}
                      {dev.isp ? ` · ${dev.isp}` : ""}
                    </span>
                  ) : (
                    <span className="font-mono text-[10.5px] text-muted-foreground">
                      ID: {dev.id}
                    </span>
                  )}
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        void copyLink(dev.id, urlInfo.copyUrl, dev.label)
                      }
                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 text-[11px] text-foreground hover:border-primary/50"
                      title="复制该手机专属链接"
                    >
                      {copiedId === dev.id ? (
                        <Check className="size-3 text-emerald-500" />
                      ) : (
                        <Copy className="size-3" />
                      )}
                      链接
                    </button>
                    <button
                      type="button"
                      onClick={() => setInspectDev(dev)}
                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 text-[11px] text-foreground hover:border-primary/50"
                      title="查看二维码与导入说明"
                    >
                      <QrCode className="size-3" />
                      导入
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(dev.id);
                        setAliasDraft(dev.label);
                      }}
                      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:text-foreground"
                      title="修改备注"
                    >
                      <Pencil className="size-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRevoke(dev)}
                      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:border-rose-500/40 hover:text-rose-600"
                      title="吊销该手机专属链接"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create Mobile Device Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[15.5px]">
              <Smartphone className="size-4 text-primary" />
              接入新手机（免装 Agent）
            </DialogTitle>
            <DialogDescription className="text-xs">
              支持手机扫码自动识别真机型号并签发独立链接，也可免操作直接拉取通用订阅自动发现。
            </DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-muted/50 p-1">
            <button
              type="button"
              onClick={() => setCreateTab("auto_pair")}
              className={`h-8 cursor-pointer rounded-lg text-xs font-medium transition-colors ${
                createTab === "auto_pair"
                  ? "bg-background text-primary shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              扫码自动识别型号（免打字）
            </button>
            <button
              type="button"
              onClick={() => setCreateTab("manual")}
              className={`h-8 cursor-pointer rounded-lg text-xs font-medium transition-colors ${
                createTab === "manual"
                  ? "bg-background text-primary shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              手动命名签发
            </button>
          </div>

          {createTab === "auto_pair" ? (
            <div className="space-y-3">
              {subs.length > 1 && (
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    归属订阅
                  </label>
                  <select
                    value={effectiveFid}
                    onChange={(e) => setNewFid(e.target.value)}
                    className="h-9 w-full rounded-lg border border-border bg-background px-3 text-xs outline-none focus:border-primary"
                  >
                    {subs.map((s) => (
                      <option key={s.id} value={String(s.id)}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="flex flex-col items-center gap-2.5 rounded-xl border border-dashed border-border bg-muted/25 p-4">
                {pairLoading || !pairUrl ? (
                  <div className="flex h-[196px] items-center justify-center text-xs text-muted-foreground">
                    正在生成一次性配对二维码…
                  </div>
                ) : (
                  <div className="rounded-xl bg-white p-2.5 shadow-xs">
                    <QRCodeCanvas
                      value={pairUrl}
                      size={192}
                      level="M"
                      includeMargin={false}
                    />
                  </div>
                )}
                <p className="text-center text-[11.5px] leading-relaxed text-muted-foreground">
                  用 <strong className="text-foreground">手机自带相机 / 微信扫一扫 / 手机浏览器</strong> 扫描此码：
                  自动读取真实手机型号与系统版本上报监控中心，并在手机上直接一键复制专属链接导入 v2rayNG / FlClash / Stash（10 分钟内有效，单次使用）。
                </p>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-[11px]"
                    disabled={pairLoading}
                    onClick={() => void mintPairCode(effectiveFid)}
                  >
                    刷新配对码
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 text-[11px]"
                    onClick={async () => {
                      await qc.invalidateQueries({ queryKey: ["sr-overview"] });
                      setCreateOpen(false);
                    }}
                  >
                    扫完刷新列表
                  </Button>
                </div>
              </div>
            </div>
          ) : (
          <form onSubmit={(e) => void handleCreate(e)} className="space-y-3.5">
            {subs.length > 1 && (
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">
                  归属订阅
                </label>
                <select
                  value={effectiveFid}
                  onChange={(e) => setNewFid(e.target.value)}
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 text-xs outline-none focus:border-primary"
                >
                  {subs.map((s) => (
                    <option key={s.id} value={String(s.id)}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                手机系统
              </label>
              <div className="grid grid-cols-2 gap-2">
                {(["android", "ios"] as const).map((plat) => (
                  <button
                    key={plat}
                    type="button"
                    onClick={() => {
                      setNewPlatform(plat);
                      setNewClient(plat === "android" ? "v2rayng" : "stash");
                    }}
                    className={`h-9 cursor-pointer rounded-lg border text-xs font-medium transition-colors ${
                      newPlatform === plat
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {plat === "android" ? "Android 手机" : "iOS (iPhone / iPad)"}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                设备名称
              </label>
              <input
                required
                maxLength={36}
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                placeholder={
                  newPlatform === "android"
                    ? "例如：Wei 的小米 / 华为手机"
                    : "例如：Wei 的 iPhone 16 Pro"
                }
                className="h-9 w-full rounded-lg border border-border bg-background px-3 text-xs outline-none focus:border-primary"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                手机端 VPN 客户端
              </label>
              <select
                value={newClient}
                onChange={(e) => setNewClient(e.target.value)}
                className="h-9 w-full rounded-lg border border-border bg-background px-3 text-xs outline-none focus:border-primary"
              >
                {FORMAT_OPTS_BY_PLAT[newPlatform].map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setCreateOpen(false)}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={submitting}>
                {submitting ? "正在签发…" : "签发专属订阅链接"}
              </Button>
            </div>
          </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Inspect / QR / Copy Dedicated Mobile Link Dialog */}
      <Dialog
        open={Boolean(inspectDev)}
        onOpenChange={(o) => !o && setInspectDev(null)}
      >
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[15.5px]">
              <Smartphone className="size-4 text-primary" />
              {inspectDev?.label} · 独立订阅凭证
            </DialogTitle>
            <DialogDescription className="text-xs">
              此链接专属于该手机（ID: {inspectDev?.id}），导入并刷新一次后即自动出现在监控中心，且可随时单独吊销。
            </DialogDescription>
          </DialogHeader>
          {inspectDev && inspectBundle && (
            <div className="space-y-3.5">
              <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-muted/30 p-4">
                <div className="rounded-xl bg-white p-2.5 shadow-xs">
                  <QRCodeCanvas
                    value={qrPayload}
                    size={196}
                    level="M"
                    includeMargin={false}
                  />
                </div>
                <span className="text-center text-[11px] leading-relaxed text-muted-foreground">
                  {isV2rayNG
                    ? "直接打开 v2rayNG「右上角 + → 扫描二维码」扫此纯 https:// 专属码即可自动导入并命名（若曾添加过完全同链接会提示失败，新手机专属码可直接扫入）"
                    : "打开手机客户端扫码导入（支持 v2rayNG / FlClash / Clash Meta / Stash / 小火箭 / Surge / Loon）"}
                </span>
              </div>

              <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 font-mono text-[11px] break-all text-foreground">
                {inspectBundle.copyUrl}
              </div>

              <div className="flex gap-2">
                <Button
                  className="flex-1 gap-1.5 text-xs"
                  onClick={() =>
                    void copyLink(
                      inspectDev.id,
                      inspectBundle.copyUrl,
                      inspectDev.label,
                    )
                  }
                >
                  {copiedId === inspectDev.id ? (
                    <>
                      <Check className="size-3.5" /> 已复制专属链接
                    </>
                  ) : (
                    <>
                      <Copy className="size-3.5" /> 复制手机专属链接
                    </>
                  )}
                </Button>
                {inspectBundle.launchUrl && (
                  <Button variant="outline" className="gap-1.5 text-xs" asChild>
                    <a href={inspectBundle.launchUrl}>
                      <ExternalLink className="size-3.5" /> 一键拉起
                    </a>
                  </Button>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
