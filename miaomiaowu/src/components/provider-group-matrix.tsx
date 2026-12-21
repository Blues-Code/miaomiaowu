import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  FolderKanban,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import s from "./provider-group-matrix.module.css";

type ExternalSub = {
  id: number;
  name: string;
  url: string;
  node_count?: number;
};

type AdminSubscribeFile = {
  id: number;
  name: string;
  filename: string;
  selected_tags?: string[];
  selected_node_ids?: number[];
};

type ProviderPresetGroup = {
  id: string;
  name: string;
  providers: string[];
  builtin?: boolean;
};

const STORAGE_KEY = "sr:provider-groups:v1";

function isInternalExitTag(tag: string) {
  return /^smartrealm/i.test(tag.trim());
}

function cleanSubName(name: string) {
  return name.replace(/^SmartRealm\s*[·｜|_-]\s*/i, "").trim() || name;
}

function loadCustomGroups(): ProviderPresetGroup[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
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
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(groups));
  } catch {
    // ignore storage quota errors
  }
}

function sameSet(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((x) => setA.has(x));
}

export function ProviderGroupMatrix() {
  const qc = useQueryClient();
  const [savingId, setSavingId] = useState<number | null>(null);
  const [customGroups, setCustomGroups] = useState<ProviderPresetGroup[]>(() =>
    loadCustomGroups(),
  );
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftProviders, setDraftProviders] = useState<string[]>([]);

  const extQuery = useQuery({
    queryKey: ["external-subscriptions"],
    queryFn: async () => {
      const res = await api.get("/api/user/external-subscriptions");
      return (res.data?.subscriptions ?? res.data ?? []) as ExternalSub[];
    },
    staleTime: 30_000,
  });

  const filesQuery = useQuery({
    queryKey: ["admin-subscribe-files-matrix"],
    queryFn: async () => {
      const res = await api.get("/api/admin/subscribe-files");
      return (res.data?.files ?? []) as AdminSubscribeFile[];
    },
    staleTime: 15_000,
  });

  const externalProviders = useMemo(() => {
    const list = extQuery.data ?? [];
    const seen = new Set<string>();
    const out: ExternalSub[] = [];
    for (const item of list) {
      const name = (item.name || "").trim();
      if (!name || isInternalExitTag(name) || seen.has(name)) continue;
      seen.add(name);
      out.push(item);
    }
    // Also surface any non-internal tag already assigned on subscribe_files
    for (const f of filesQuery.data ?? []) {
      for (const t of f.selected_tags ?? []) {
        if (!t || isInternalExitTag(t) || seen.has(t)) continue;
        seen.add(t);
        out.push({ id: -out.length - 1, name: t, url: "", node_count: 0 });
      }
    }
    return out;
  }, [extQuery.data, filesQuery.data]);

  const providerNames = useMemo(
    () => externalProviders.map((p) => p.name),
    [externalProviders],
  );

  const allGroups = useMemo<ProviderPresetGroup[]>(() => {
    const builtins: ProviderPresetGroup[] = [];
    if (providerNames.length > 1) {
      builtins.push({
        id: "builtin-all",
        name: "全量池",
        providers: providerNames,
        builtin: true,
      });
    }
    for (const p of providerNames) {
      builtins.push({
        id: `builtin-only-${p}`,
        name: `仅 ${p}`,
        providers: [p],
        builtin: true,
      });
    }
    const validCustom = customGroups.map((g) => ({
      ...g,
      providers: g.providers.filter((p) => providerNames.includes(p)),
    }));
    return [...builtins, ...validCustom];
  }, [providerNames, customGroups]);

  const files = filesQuery.data ?? [];

  async function updateFileProviders(
    file: AdminSubscribeFile,
    nextProviders: string[],
  ) {
    if (savingId !== null) return;
    setSavingId(file.id);
    try {
      const existingTags = file.selected_tags ?? [];
      // Always preserve internal fixed-exit tags (e.g., SmartRealm, SmartRealm-lei)
      const exitTags = existingTags.filter(isInternalExitTag);
      const nextTags = [...nextProviders, ...exitTags];
      await api.put(`/api/admin/subscribe-files/${file.id}`, {
        selected_tags: nextTags,
        // Ensure tag-based dynamic generation takes effect
        selected_node_ids: [],
      });
      toast.success(
        `已更新「${cleanSubName(file.name)}」可用外部订阅（${nextProviders.length ? nextProviders.join(" + ") : "未分配"}），客户端刷新订阅即生效`,
      );
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["admin-subscribe-files-matrix"] }),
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

  function handleToggleCell(file: AdminSubscribeFile, providerName: string) {
    const curProviders = (file.selected_tags ?? []).filter(
      (t) => !isInternalExitTag(t),
    );
    const has = curProviders.includes(providerName);
    const next = has
      ? curProviders.filter((p) => p !== providerName)
      : [...curProviders, providerName];
    void updateFileProviders(file, next);
  }

  function handleCreateGroup() {
    const name = draftName.trim();
    if (!name) {
      toast.error("请输入分组名称（例如：主力双线、高速组）");
      return;
    }
    if (draftProviders.length === 0) {
      toast.error("请至少选择 1 个外部订阅");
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
    toast.success(`已创建分组「${name}」`);
  }

  function handleDeleteGroup(id: string) {
    const next = customGroups.filter((g) => g.id !== id);
    setCustomGroups(next);
    saveCustomGroups(next);
  }

  if (extQuery.isLoading || filesQuery.isLoading) {
    return (
      <div className={s.loading}>
        <Loader2 size={15} className="animate-spin" />
        正在加载外部订阅与成员授权矩阵…
      </div>
    );
  }

  return (
    <div className={s.wrap}>
      {/* Top Toolbar: Preset Groups & New Group Creator */}
      <div className={s.topBar}>
        <div className={s.topInfo}>
          <span className={s.topBadge}>
            <FolderKanban size={13} />
            外部订阅分组授权
          </span>
          <p className={s.topDesc}>
            每个成员订阅独立控制可用的外部机场池（如 A+B+C、仅 A、仅 B+C），切换后自动保留各自固定出口落地节点，客户端刷新订阅即生效。
          </p>
        </div>
        <div className={s.topActions}>
          <button
            type="button"
            className={s.ghostBtn}
            onClick={() => {
              void extQuery.refetch();
              void filesQuery.refetch();
            }}
          >
            <RefreshCw size={12.5} />
            刷新
          </button>
          <button
            type="button"
            className={s.primaryBtn}
            onClick={() => {
              setCreating((v) => !v);
              if (!creating) setDraftProviders(providerNames);
            }}
          >
            {creating ? <X size={13} /> : <Plus size={13} />}
            {creating ? "取消新建" : "新建分组模板"}
          </button>
        </div>
      </div>

      {/* Inline Custom Group Builder */}
      {creating && (
        <div className={s.creatorBox}>
          <div className={s.creatorRow}>
            <input
              type="text"
              className={s.creatorInput}
              placeholder="分组名称，如：主力双线 / 高速 VIP / 仅备用…"
              value={draftName}
              maxLength={24}
              onChange={(e) => setDraftName(e.target.value)}
            />
            <div className={s.creatorChecks}>
              {providerNames.map((p) => {
                const checked = draftProviders.includes(p);
                return (
                  <button
                    key={p}
                    type="button"
                    className={s.pickChip}
                    data-active={checked ? "true" : undefined}
                    onClick={() =>
                      setDraftProviders((prev) =>
                        prev.includes(p)
                          ? prev.filter((x) => x !== p)
                          : [...prev, p],
                      )
                    }
                  >
                    {checked && <Check size={11} />}
                    {p}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className={s.saveGroupBtn}
              onClick={handleCreateGroup}
            >
              保存分组
            </button>
          </div>
        </div>
      )}

      {/* Active Preset Groups Strip */}
      <div className={s.groupStrip}>
        <span className={s.groupStripLabel}>
          <Sparkles size={12} />
          分组模板：
        </span>
        {allGroups.map((g) => (
          <span key={g.id} className={s.groupChip}>
            <strong>{g.name}</strong>
            <em>{g.providers.join(" + ")}</em>
            {!g.builtin && (
              <button
                type="button"
                className={s.groupDel}
                title={`删除分组「${g.name}」`}
                onClick={() => handleDeleteGroup(g.id)}
              >
                <Trash2 size={10.5} />
              </button>
            )}
          </span>
        ))}
      </div>

      {/* Access Control Matrix Table */}
      {externalProviders.length === 0 ? (
        <div className={s.empty}>
          暂无外部订阅源，请先在「订阅管理 / 节点管理」中导入外部订阅（机场）。
        </div>
      ) : (
        <div className={s.tableScroll}>
          <table className={s.matrix}>
            <thead>
              <tr>
                <th className={s.memberCol}>成员订阅与固定出口</th>
                <th className={s.groupCol}>快速套用分组</th>
                {externalProviders.map((p) => (
                  <th key={p.name} className={s.provCol}>
                    <div className={s.provHead}>
                      <span>{p.name}</span>
                      {typeof p.node_count === "number" && p.node_count > 0 && (
                        <em>{p.node_count} 节点</em>
                      )}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {files.map((file) => {
                const tags = file.selected_tags ?? [];
                const exitTags = tags.filter(isInternalExitTag);
                const curProviders = tags.filter((t) => !isInternalExitTag(t));
                const matchedGroup = allGroups.find((g) =>
                  sameSet(g.providers, curProviders),
                );
                const isSaving = savingId === file.id;

                return (
                  <tr key={file.id} data-saving={isSaving ? "true" : undefined}>
                    <td className={s.memberCell}>
                      <div className={s.memberNameRow}>
                        <strong>{cleanSubName(file.name)}</strong>
                        {matchedGroup ? (
                          <span className={s.matchedTag}>
                            <Layers size={10.5} />
                            {matchedGroup.name}
                          </span>
                        ) : curProviders.length > 0 ? (
                          <span className={s.customTag}>自定义组合</span>
                        ) : (
                          <span className={s.warnTag}>未分配机场</span>
                        )}
                      </div>
                      <div className={s.memberSub}>
                        {exitTags.length > 0 ? (
                          <span className={s.exitTag}>
                            <ShieldCheck size={11} />
                            固定出口：{exitTags.join(", ")}
                          </span>
                        ) : (
                          <span className={s.noExitTag}>未绑定固定出口标签</span>
                        )}
                      </div>
                    </td>

                    <td className={s.groupCell}>
                      <div className={s.quickGroups}>
                        {allGroups.map((g) => {
                          const isCur = sameSet(g.providers, curProviders);
                          return (
                            <button
                              key={g.id}
                              type="button"
                              disabled={isSaving || isCur}
                              className={s.quickBtn}
                              data-active={isCur ? "true" : undefined}
                              onClick={() =>
                                void updateFileProviders(file, g.providers)
                              }
                              title={`将 ${cleanSubName(file.name)} 切换为：${g.providers.join(" + ")}`}
                            >
                              {g.name}
                            </button>
                          );
                        })}
                      </div>
                    </td>

                    {externalProviders.map((p) => {
                      const enabled = curProviders.includes(p.name);
                      return (
                        <td key={p.name} className={s.toggleCell}>
                          <button
                            type="button"
                            disabled={isSaving}
                            className={s.togglePill}
                            data-on={enabled ? "true" : "false"}
                            onClick={() => handleToggleCell(file, p.name)}
                            title={
                              enabled
                                ? `点击取消 ${cleanSubName(file.name)} 使用 ${p.name}`
                                : `点击授权 ${cleanSubName(file.name)} 使用 ${p.name}`
                            }
                          >
                            {isSaving ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : enabled ? (
                              <>
                                <Check size={12} />
                                已授权
                              </>
                            ) : (
                              "未启用"
                            )}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
