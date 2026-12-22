import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  FolderKanban,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import s from "./provider-group-matrix.module.css";

interface ExternalSub {
  id: number;
  name: string;
  url: string;
  node_count?: number;
}

interface AdminSubscribeFile {
  id: number;
  name: string;
  filename: string;
  selected_tags?: string[];
  selected_node_ids?: number[];
}

interface SavedNodeLite {
  id: number;
  tag?: string;
  tags?: string[];
}

export interface ProviderPresetGroup {
  id: string;
  name: string;
  providers: string[];
  builtin?: boolean;
}

const STORAGE_KEY = "sr_provider_preset_groups_v1";

const AVATAR_TONES = [
  { bg: "rgba(59,130,246,0.14)", border: "rgba(59,130,246,0.28)", fg: "#60a5fa" },
  { bg: "rgba(16,185,129,0.14)", border: "rgba(16,185,129,0.28)", fg: "#34d399" },
  { bg: "rgba(245,158,11,0.14)", border: "rgba(245,158,11,0.28)", fg: "#fbbf24" },
  { bg: "rgba(168,85,247,0.14)", border: "rgba(168,85,247,0.28)", fg: "#c084fc" },
  { bg: "rgba(236,72,153,0.14)", border: "rgba(236,72,153,0.28)", fg: "#f472b6" },
];

function avatarToneFor(name: string) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[h % AVATAR_TONES.length];
}

function isInternalExitTag(tag: string): boolean {
  return /^smartrealm/i.test(tag.trim());
}

function cleanSubName(name: string): string {
  return name.replace(/^SmartRealm\s*[·｜|]\s*/i, "").trim() || name;
}

function loadCustomGroups(): ProviderPresetGroup[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (g) =>
        g &&
        typeof g.id === "string" &&
        typeof g.name === "string" &&
        Array.isArray(g.providers),
    );
  } catch {
    return [];
  }
}

function saveCustomGroups(groups: ProviderPresetGroup[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(groups));
  } catch {
    // ignore storage quota errors
  }
}

function sameTagSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((x) => setA.has(x));
}

export function ProviderGroupMatrix() {
  const qc = useQueryClient();
  const [savingId, setSavingId] = useState<number | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [customGroups, setCustomGroups] = useState<ProviderPresetGroup[]>(() =>
    loadCustomGroups(),
  );
  const [creating, setCreating] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftProviders, setDraftProviders] = useState<string[]>([]);

  const [pickerFile, setPickerFile] = useState<AdminSubscribeFile | null>(null);
  const [pickerSelected, setPickerSelected] = useState<string[]>([]);
  const [pickerSearch, setPickerSearch] = useState("");
  const [pickerFilter, setPickerFilter] = useState<"all" | "ready" | "empty">(
    "all",
  );

  const extQuery = useQuery({
    queryKey: ["external-subscriptions"],
    queryFn: async () => {
      const res = await api.get("/api/user/external-subscriptions");
      return (res.data?.subscriptions ?? res.data ?? []) as ExternalSub[];
    },
    staleTime: 30_000,
  });

  const filesQuery = useQuery({
    queryKey: ["subscribe-files"],
    queryFn: async () => {
      const res = await api.get("/api/admin/subscribe-files");
      return res.data as { files: AdminSubscribeFile[] };
    },
    staleTime: 15_000,
  });

  const nodesQuery = useQuery({
    queryKey: ["nodes"],
    queryFn: async () => {
      const res = await api.get("/api/admin/nodes");
      return res.data as { nodes?: SavedNodeLite[] };
    },
    staleTime: 30_000,
  });

  const nodeCountByTag = useMemo(() => {
    const map = new Map<string, number>();
    const list = Array.isArray(nodesQuery.data?.nodes)
      ? nodesQuery.data.nodes
      : [];
    for (const node of list) {
      const seenOnNode = new Set<string>();
      if (node.tag && node.tag.trim()) seenOnNode.add(node.tag.trim());
      if (Array.isArray(node.tags)) {
        for (const t of node.tags) {
          if (t && t.trim()) seenOnNode.add(t.trim());
        }
      }
      for (const t of seenOnNode) {
        map.set(t, (map.get(t) ?? 0) + 1);
      }
    }
    return map;
  }, [nodesQuery.data]);

  const files = useMemo(() => {
    const raw = filesQuery.data;
    if (Array.isArray(raw)) return raw as AdminSubscribeFile[];
    return raw?.files ?? [];
  }, [filesQuery.data]);

  const internalExitOptions = useMemo(() => {
    const list = Array.isArray(extQuery.data) ? extQuery.data : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of list) {
      const name = (item.name || "").trim();
      if (!name || !isInternalExitTag(name) || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
    for (const f of files) {
      for (const t of f.selected_tags ?? []) {
        const name = (t || "").trim();
        if (!name || !isInternalExitTag(name) || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
      }
    }
    return out.sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [extQuery.data, files]);

  const externalProviders = useMemo(() => {
    const list = Array.isArray(extQuery.data) ? extQuery.data : [];
    const seen = new Set<string>();
    const out: Array<ExternalSub & { realNodeCount: number }> = [];
    const hasNodesLoaded = Boolean(nodesQuery.data);

    for (const item of list) {
      const name = (item.name || "").trim();
      if (!name || isInternalExitTag(name) || seen.has(name)) continue;
      seen.add(name);
      const realCount = hasNodesLoaded
        ? (nodeCountByTag.get(name) ?? 0)
        : (item.node_count ?? 0);
      out.push({ ...item, realNodeCount: realCount });
    }
    for (const f of files) {
      for (const t of f.selected_tags ?? []) {
        if (!t || isInternalExitTag(t) || seen.has(t)) continue;
        seen.add(t);
        out.push({
          id: -out.length - 1,
          name: t,
          url: "",
          node_count: 0,
          realNodeCount: nodeCountByTag.get(t) ?? 0,
        });
      }
    }
    return out.sort(
      (a, b) =>
        b.realNodeCount - a.realNodeCount ||
        a.name.localeCompare(b.name, "zh-CN"),
    );
  }, [extQuery.data, files, nodeCountByTag, nodesQuery.data]);

  const providerMap = useMemo(() => {
    const m = new Map<string, ExternalSub & { realNodeCount: number }>();
    for (const p of externalProviders) m.set(p.name, p);
    return m;
  }, [externalProviders]);

  const readyProviderNames = useMemo(
    () =>
      externalProviders.filter((p) => p.realNodeCount > 0).map((p) => p.name),
    [externalProviders],
  );
  const allProviderNames = useMemo(
    () => externalProviders.map((p) => p.name),
    [externalProviders],
  );
  const emptyProvidersCount = useMemo(
    () => externalProviders.filter((p) => p.realNodeCount === 0).length,
    [externalProviders],
  );

  const presetGroups = useMemo<ProviderPresetGroup[]>(() => {
    const validCustom = customGroups
      .map((g) => ({
        ...g,
        providers: g.providers.filter((p) => allProviderNames.includes(p)),
      }))
      .filter((g) => g.providers.length > 0);
    const builtins: ProviderPresetGroup[] = [];
    if (
      readyProviderNames.length > 0 &&
      !validCustom.some((g) => sameTagSet(g.providers, readyProviderNames))
    ) {
      builtins.push({
        id: "builtin-ready",
        name: emptyProvidersCount > 0 ? "全量可用池" : "全量池",
        providers: readyProviderNames,
        builtin: true,
      });
    }
    if (
      emptyProvidersCount > 0 &&
      allProviderNames.length > readyProviderNames.length &&
      !validCustom.some((g) => sameTagSet(g.providers, allProviderNames))
    ) {
      builtins.push({
        id: "builtin-all",
        name: "全部外部源",
        providers: allProviderNames,
        builtin: true,
      });
    }
    return [...builtins, ...validCustom];
  }, [
    readyProviderNames,
    allProviderNames,
    emptyProvidersCount,
    customGroups,
  ]);

  function countGroupNodes(providers: string[]): number {
    return providers.reduce(
      (sum, name) => sum + (providerMap.get(name)?.realNodeCount ?? 0),
      0,
    );
  }

  async function updateFileProviders(
    file: AdminSubscribeFile,
    nextProviders: string[],
  ) {
    if (savingId !== null) return;
    setSavingId(file.id);
    try {
      const existingTags = file.selected_tags ?? [];
      const exitTags = existingTags.filter(isInternalExitTag);
      const nextTags = [...nextProviders, ...exitTags];
      await api.put(`/api/admin/subscribe-files/${file.id}`, {
        selected_tags: nextTags,
        selected_node_ids: [],
      });
      toast.success(
        `已更新「${cleanSubName(file.name)}」授权机场（${nextProviders.length ? `${nextProviders.length} 个` : "未分配"}）`,
      );
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["subscribe-files"] }),
        qc.invalidateQueries({ queryKey: ["user-subscriptions"] }),
      ]);
    } catch (e: any) {
      toast.error(
        e?.response?.data?.error ||
          e?.response?.data?.detail ||
          e?.message ||
          "更新订阅分组失败",
      );
    } finally {
      setSavingId(null);
    }
  }

  async function updateFileFixedExit(
    file: AdminSubscribeFile,
    nextExit: string | null,
  ) {
    if (savingId !== null) return;
    setSavingId(file.id);
    try {
      const existingTags = file.selected_tags ?? [];
      const curProviders = existingTags.filter((t) => !isInternalExitTag(t));
      const nextTags = nextExit ? [...curProviders, nextExit] : curProviders;
      await api.put(`/api/admin/subscribe-files/${file.id}`, {
        selected_tags: nextTags,
        selected_node_ids: [],
      });
      toast.success(
        nextExit
          ? `已将「${cleanSubName(file.name)}」固定出口绑定为 ${nextExit}`
          : `已取消「${cleanSubName(file.name)}」固定出口绑定`,
      );
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["subscribe-files"] }),
        qc.invalidateQueries({ queryKey: ["user-subscriptions"] }),
      ]);
    } catch (e: any) {
      toast.error(
        e?.response?.data?.error ||
          e?.response?.data?.detail ||
          e?.message ||
          "更新固定出口失败",
      );
    } finally {
      setSavingId(null);
    }
  }

  function handleRemoveChip(file: AdminSubscribeFile, providerName: string) {
    const cur = (file.selected_tags ?? []).filter((t) => !isInternalExitTag(t));
    void updateFileProviders(
      file,
      cur.filter((p) => p !== providerName),
    );
  }

  function openPicker(file: AdminSubscribeFile) {
    const cur = (file.selected_tags ?? []).filter((t) => !isInternalExitTag(t));
    setPickerFile(file);
    setPickerSelected(cur);
    setPickerSearch("");
    setPickerFilter("all");
  }

  async function handleConfirmPicker() {
    if (!pickerFile) return;
    const target = pickerFile;
    const next = pickerSelected;
    setPickerFile(null);
    await updateFileProviders(target, next);
  }

  async function handleSyncAllExternal() {
    if (syncingAll) return;
    setSyncingAll(true);
    try {
      await api.post("/api/admin/sync-external-subscriptions");
      toast.success("已触发外部订阅同步");
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["external-subscriptions"] }),
        qc.invalidateQueries({ queryKey: ["nodes"] }),
      ]);
    } catch (e: any) {
      toast.error(e?.response?.data?.error || "同步外部订阅失败");
    } finally {
      setSyncingAll(false);
    }
  }

  function handleCreateGroup() {
    const name = draftName.trim();
    if (!name) {
      toast.error("请输入分组名称（例如：主力双线、高速组）");
      return;
    }
    if (draftProviders.length === 0) {
      toast.error("请至少选择 1 个外部机场");
      return;
    }
    if (editingGroupId) {
      const next: ProviderPresetGroup[] = customGroups.map((g) =>
        g.id === editingGroupId ? { ...g, name, providers: draftProviders } : g,
      );
      setCustomGroups(next);
      saveCustomGroups(next);
      setEditingGroupId(null);
      setDraftName("");
      setDraftProviders([]);
      setCreating(false);
      toast.success(`已更新分组模板「${name}」`);
      return;
    }
    const next: ProviderPresetGroup[] = [
      ...customGroups,
      {
        id: `grp-${Date.now()}`,
        name,
        providers: draftProviders,
      },
    ];
    setCustomGroups(next);
    saveCustomGroups(next);
    setDraftName("");
    setDraftProviders([]);
    setCreating(false);
    toast.success(`已创建分组模板「${name}」`);
  }

  function startEditGroup(g: ProviderPresetGroup) {
    // 内置分组点击编辑时，转为自定义命名分组（同机场集合自动替换内置名称）
    setEditingGroupId(g.builtin ? null : g.id);
    setDraftName(g.name);
    setDraftProviders([...g.providers]);
    setCreating(true);
  }

  function startNameCustomCombo(providers: string[]) {
    setEditingGroupId(null);
    setDraftName("");
    setDraftProviders([...providers]);
    setCreating(true);
  }

  function handleDeleteGroup(id: string) {
    const next = customGroups.filter((g) => g.id !== id);
    setCustomGroups(next);
    saveCustomGroups(next);
    toast.success("已删除分组模板");
  }

  const filteredPickerProviders = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    return externalProviders.filter((p) => {
      if (pickerFilter === "ready" && p.realNodeCount === 0) return false;
      if (pickerFilter === "empty" && p.realNodeCount > 0) return false;
      if (q && !p.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [externalProviders, pickerSearch, pickerFilter]);

  const loading = extQuery.isLoading || filesQuery.isLoading;

  return (
    <div className={s.wrap}>
      {/* 头部标题与操作 */}
      <div className={s.header}>
        <div className={s.titleGroup}>
          <div className={s.titleRow}>
            <FolderKanban className="h-4 w-4" />
            <span>外部订阅分组授权</span>
          </div>
          <p className={s.sub}>
            独立控制每个成员订阅可用的外部机场池，切换时自动保留各自的固定出口落地节点。
          </p>
        </div>

        <div className={s.actions}>
          {emptyProvidersCount > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 text-xs gap-1.5"
              disabled={syncingAll}
              onClick={() => void handleSyncAllExternal()}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${syncingAll ? "animate-spin" : ""}`}
              />
              同步待拉取源 ({emptyProvidersCount})
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 text-xs gap-1.5"
            onClick={() => {
              void extQuery.refetch();
              void filesQuery.refetch();
              void nodesQuery.refetch();
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 text-xs gap-1.5"
            onClick={() => {
              if (creating && !editingGroupId) {
                setCreating(false);
                return;
              }
              setEditingGroupId(null);
              setDraftName("");
              setDraftProviders(readyProviderNames.slice(0, 2));
              setCreating(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            新建分组模板
          </Button>
        </div>
      </div>

      {/* 单层极简元信息条（机场池 + 分组模板，无套娃边框） */}
      {(externalProviders.length > 0 || presetGroups.length > 0) && (
        <div className={s.metaStrip}>
          {externalProviders.length > 0 && (
            <div className={s.metaCluster}>
              <span className={s.metaLabel}>机场池</span>
              {externalProviders.map((p) => (
                <span
                  key={p.name}
                  className={s.sourcePill}
                  data-empty={p.realNodeCount === 0}
                  title={
                    p.realNodeCount === 0
                      ? `${p.name}：0 节点（待同步）`
                      : `${p.name}：${p.realNodeCount} 个节点`
                  }
                >
                  <span className={s.dot} data-empty={p.realNodeCount === 0} />
                  <span className={s.sourceName}>{p.name}</span>
                  <span className={s.sourceCount}>
                    {p.realNodeCount > 0 ? p.realNodeCount : "待同步"}
                  </span>
                </span>
              ))}
            </div>
          )}

          {presetGroups.length > 0 && (
            <div className={s.metaCluster}>
              <span className={s.metaLabel}>分组模板</span>
              {presetGroups.map((g) => (
                <span
                  key={g.id}
                  className={s.presetPill}
                  title={g.providers.join(" + ")}
                >
                  <strong>{g.name}</strong>
                  <span className={s.presetMeta}>
                    {g.providers.length}源/{countGroupNodes(g.providers)}节点
                  </span>
                  <button
                    type="button"
                    className={s.presetDel}
                    title={g.builtin ? "重命名或调整该分组" : "编辑分组模板"}
                    onClick={() => startEditGroup(g)}
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  {!g.builtin && (
                    <button
                      type="button"
                      className={s.presetDel}
                      title="删除分组模板"
                      onClick={() => handleDeleteGroup(g.id)}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 新建分组模板（内联极简条） */}
      {creating && (
        <div className={s.creatorBand}>
          <div className={s.creatorTop}>
            <Input
              className="h-8 text-xs max-w-[260px]"
              placeholder="输入分组名称，例如：主力双线 / 高速组"
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
            />
            <Button
              type="button"
              size="sm"
              className="h-8 text-xs gap-1"
              onClick={handleCreateGroup}
            >
              <Check className="h-3.5 w-3.5" />
              {editingGroupId ? `更新模板 (${draftProviders.length})` : `保存模板 (${draftProviders.length})`}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 text-xs"
              onClick={() => {
                setCreating(false);
                setEditingGroupId(null);
                setDraftName("");
              }}
            >
              取消
            </Button>
          </div>
          <div className={s.creatorGrid}>
            {externalProviders.map((p) => {
              const on = draftProviders.includes(p.name);
              return (
                <button
                  key={p.name}
                  type="button"
                  className={s.pickChip}
                  data-on={on}
                  title={p.name}
                  onClick={() =>
                    setDraftProviders((prev) =>
                      prev.includes(p.name)
                        ? prev.filter((x) => x !== p.name)
                        : [...prev, p.name],
                    )
                  }
                >
                  <span className={s.dot} data-empty={p.realNodeCount === 0} />
                  <span>{p.name}</span>
                  <span className="font-mono text-[10px] opacity-70 shrink-0">
                    {p.realNodeCount}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 极简分割线列表（无套娃卡片框，Radix Select 下拉） */}
      {loading ? (
        <div className={s.emptyState}>
          <Loader2 className="inline h-4 w-4 animate-spin mr-1.5" />
          正在加载订阅与实时节点统计…
        </div>
      ) : files.length === 0 ? (
        <div className={s.emptyState}>暂无可分配的成员订阅文件</div>
      ) : (
        <>
          <div className={s.listHead}>
            <span>成员与固定出口</span>
            <span>已授权外部机场</span>
            <span>快速套用分组</span>
          </div>
          <div className={s.memberList}>
            {files.map((file) => {
              const displayName = cleanSubName(file.name);
              const tone = avatarToneFor(displayName);
              const tags = file.selected_tags ?? [];
              const curProviders = tags.filter((t) => !isInternalExitTag(t));
              const exitTags = tags.filter(isInternalExitTag);
              const totalNodes = countGroupNodes(curProviders);
              const matchedPreset = presetGroups.find((g) =>
                sameTagSet(g.providers, curProviders),
              );
              const isSaving = savingId === file.id;

              return (
                <div key={file.id} className={s.memberRow}>
                  {/* 第 1 列：成员头像 + 名称 + 固定出口 */}
                  <div className={s.memberCell}>
                    <span
                      className={s.avatar}
                      style={{
                        background: tone.bg,
                        borderColor: tone.border,
                        color: tone.fg,
                      }}
                    >
                      {displayName.slice(0, 1).toUpperCase()}
                    </span>
                    <div className={s.memberMeta}>
                      <div className={s.memberNameRow}>
                        <strong title={file.name}>{displayName}</strong>
                        <span
                          className={s.nodeSummary}
                          data-empty={curProviders.length === 0}
                        >
                          {curProviders.length === 0
                            ? "未分配"
                            : `${totalNodes} 节点`}
                        </span>
                      </div>
                      <div className="mt-1">
                        <Select
                          disabled={isSaving}
                          value={exitTags[0] || "__none__"}
                          onValueChange={(val) => {
                            void updateFileFixedExit(
                              file,
                              val === "__none__" ? null : val,
                            );
                          }}
                        >
                          <SelectTrigger className="h-6 w-fit min-w-[148px] max-w-[200px] px-2 text-[11px] font-mono bg-background/50 border-border/70">
                            <span className="inline-flex items-center gap-1 truncate">
                              <ShieldCheck className="h-3 w-3 shrink-0 text-emerald-500" />
                              <SelectValue placeholder="未绑定固定出口" />
                            </span>
                          </SelectTrigger>
                          <SelectContent align="start">
                            {internalExitOptions.map((exitName) => (
                              <SelectItem
                                key={exitName}
                                value={exitName}
                                className="text-xs font-mono"
                              >
                                {exitName}
                              </SelectItem>
                            ))}
                            <SelectSeparator />
                            <SelectItem
                              value="__none__"
                              className="text-xs text-muted-foreground"
                            >
                              不绑定固定出口
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  </div>

                  {/* 第 2 列：已授权机场胶囊流 + 分配按钮 */}
                  <div className={s.chipsFlow}>
                    {curProviders.map((provName) => {
                      const cnt = providerMap.get(provName)?.realNodeCount ?? 0;
                      const isEmpty = cnt === 0;
                      return (
                        <span
                          key={provName}
                          className={s.assignedChip}
                          data-empty={isEmpty}
                          title={
                            isEmpty
                              ? `${provName}（0 节点，请先同步外部订阅）`
                              : `${provName}（${cnt} 节点）`
                          }
                        >
                          <span className={s.dot} data-empty={isEmpty} />
                          <span className={s.assignedName}>{provName}</span>
                          <span className={s.assignedCnt}>
                            {isEmpty ? "待同步" : cnt}
                          </span>
                          <button
                            type="button"
                            className={s.chipRemove}
                            disabled={isSaving}
                            title={`移除 ${provName}`}
                            onClick={() => handleRemoveChip(file, provName)}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      );
                    })}

                    <button
                      type="button"
                      className={s.addAirportBtn}
                      disabled={isSaving}
                      onClick={() => openPicker(file)}
                    >
                      {isSaving ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Plus className="h-3 w-3" />
                      )}
                      <span>
                        {curProviders.length > 0 ? "调整" : "分配机场"}
                      </span>
                    </button>
                  </div>

                  {/* 第 3 列：Radix UI 精致 Select（支持一键命名自定义组合） */}
                  <div className="flex items-center gap-1.5">
                    <Select
                      disabled={isSaving}
                      value={matchedPreset ? matchedPreset.id : undefined}
                      onValueChange={(val) => {
                        if (val === "__save_custom__") {
                          startNameCustomCombo(curProviders);
                          return;
                        }
                        if (val === "__clear__") {
                          void updateFileProviders(file, []);
                          return;
                        }
                        const target = presetGroups.find((g) => g.id === val);
                        if (target) {
                          void updateFileProviders(file, target.providers);
                        }
                      }}
                    >
                      <SelectTrigger className="h-8 flex-1 min-w-0 text-xs bg-background/60">
                        <SelectValue
                          placeholder={
                            curProviders.length > 0
                              ? `自定义 (${curProviders.length}源)`
                              : "套用分组…"
                          }
                        />
                      </SelectTrigger>
                      <SelectContent align="end">
                        {presetGroups.map((g) => (
                          <SelectItem
                            key={g.id}
                            value={g.id}
                            className="text-xs"
                          >
                            <span className="font-medium">{g.name}</span>
                            <span className="ml-2 text-muted-foreground font-mono text-[11px]">
                              {g.providers.length}源 · {countGroupNodes(g.providers)}节点
                            </span>
                          </SelectItem>
                        ))}
                        {curProviders.length > 0 && !matchedPreset && (
                          <>
                            <SelectSeparator />
                            <SelectItem
                              value="__save_custom__"
                              className="text-xs text-primary font-medium"
                            >
                              + 将当前 {curProviders.length} 源存为命名分组…
                            </SelectItem>
                          </>
                        )}
                        {curProviders.length > 0 && (
                          <>
                            <SelectSeparator />
                            <SelectItem
                              value="__clear__"
                              className="text-xs text-destructive focus:text-destructive"
                            >
                              清空外部机场
                            </SelectItem>
                          </>
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* 可搜索的多机场分配弹窗 */}
      <Dialog
        open={Boolean(pickerFile)}
        onOpenChange={(open) => {
          if (!open) setPickerFile(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              分配外部机场 · {pickerFile ? cleanSubName(pickerFile.name) : ""}
            </DialogTitle>
            <DialogDescription>
              勾选该成员订阅可使用的外部机场，保存后自动保留其固定出口落地节点。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            <div className={s.pickerSearch}>
              <div className="relative flex-1">
                <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
                <Input
                  value={pickerSearch}
                  onChange={(e) => setPickerSearch(e.target.value)}
                  placeholder="搜索外部机场名称…"
                  className="pl-8 h-8 text-xs"
                />
              </div>
              <div className={s.pickerFilterTabs} role="group">
                <button
                  type="button"
                  aria-pressed={pickerFilter === "all"}
                  onClick={() => setPickerFilter("all")}
                >
                  全部 ({externalProviders.length})
                </button>
                <button
                  type="button"
                  aria-pressed={pickerFilter === "ready"}
                  onClick={() => setPickerFilter("ready")}
                >
                  有节点 ({readyProviderNames.length})
                </button>
                {emptyProvidersCount > 0 && (
                  <button
                    type="button"
                    aria-pressed={pickerFilter === "empty"}
                    onClick={() => setPickerFilter("empty")}
                  >
                    待同步 ({emptyProvidersCount})
                  </button>
                )}
              </div>
            </div>

            <div className={s.pickerList}>
              {filteredPickerProviders.length === 0 ? (
                <div className={s.emptyState}>没有匹配的外部机场</div>
              ) : (
                filteredPickerProviders.map((p) => {
                  const checked = pickerSelected.includes(p.name);
                  return (
                    <button
                      key={p.name}
                      type="button"
                      className={s.pickerItem}
                      data-checked={checked}
                      onClick={() =>
                        setPickerSelected((prev) =>
                          prev.includes(p.name)
                            ? prev.filter((x) => x !== p.name)
                            : [...prev, p.name],
                        )
                      }
                    >
                      <div className={s.pickerItemLeft}>
                        <span className={s.pickerCheck}>
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                        <span
                          className={s.dot}
                          data-empty={p.realNodeCount === 0}
                        />
                        <span className={s.pickerName} title={p.name}>
                          {p.name}
                        </span>
                      </div>
                      <span
                        className={s.sourceCount}
                        style={
                          p.realNodeCount === 0
                            ? { color: "#f59e0b" }
                            : undefined
                        }
                      >
                        {p.realNodeCount > 0
                          ? `${p.realNodeCount} 节点`
                          : "0 节点 · 待同步"}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <DialogFooter className="flex items-center justify-between sm:justify-between gap-2">
            <span className="text-xs text-muted-foreground font-mono">
              已选 {pickerSelected.length} 机场 ·{" "}
              {countGroupNodes(pickerSelected)} 节点
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setPickerFile(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => void handleConfirmPicker()}
              >
                保存授权
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
