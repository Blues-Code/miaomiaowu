import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil, LockKeyhole } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { SR_TARGET_IP } from "@/lib/smartrealm-config";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { personalUsage } from "./personal-usage";

type Card = { id: number; filename: string; name: string };
type FileInfo = Card & {
  description?: string;
  traffic_limit?: number;
  expire_at?: string;
  selected_tags?: string[];
  selected_node_ids?: number[];
};
const isInternalExitTag = (tag: string) => /^smartrealm/i.test(tag.trim());
const caption = "Mihomo · 固定出口 ";
function fields(f: FileInfo, providers: string[]) {
  const usage = personalUsage(f.description);
  const note = usage?.note ?? f.description ?? "";
  const match =
    note.startsWith(caption) &&
    note.match(
      /^Mihomo · 固定出口 [\d.]+ · 动态全量择快 · (\d+) 秒探测 \/ (\d+) 秒超时(?: · 容差 (\d+) ms)?(?:\n([\s\S]*))?$/,
    );
  const tags = f.selected_tags ?? [];
  const exits = tags.filter(isInternalExitTag);
  const managed = !!(
    !f.selected_node_ids?.length &&
    (exits.length >= 1 || providers.length > 0)
  );
  return { note, usage, managed, match: match || null, tags, exits };
}
function localTime(iso?: string) {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}
async function read(card: Card) {
  const { data } = await api.get("/api/admin/subscribe-files");
  const file = data.files.find(
    (f: FileInfo) => f.id === card.id && f.filename === card.filename,
  ) as FileInfo | undefined;
  if (!file) throw Error("订阅已变更，请刷新页面");
  return file;
}
export function EditSubscription({
  file,
  compact = false,
}: {
  file: Card;
  compact?: boolean;
}) {
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [initial, setInitial] = useState<FileInfo>();
  const [providers, setProviders] = useState<string[]>(["JMS", "WgetCloud"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { managed, match, note, tags, exits } = fields(initial ?? file, providers);
  async function change(value: boolean) {
    if (busy) return;
    setOpen(value);
    if (!value) return;
    setInitial(undefined);
    setError("");
    setBusy(true);
    try {
      const [fileData, extRes] = await Promise.all([
        read(file),
        api.get("/api/user/external-subscriptions").catch(() => null),
      ]);
      const extNames: string[] = [];
      for (const s of extRes?.data?.subscriptions ?? extRes?.data ?? []) {
        const n = String(s?.name || "").trim();
        if (n && !isInternalExitTag(n) && !extNames.includes(n)) extNames.push(n);
      }
      for (const t of fileData.selected_tags ?? []) {
        if (t && !isInternalExitTag(t) && !extNames.includes(t)) extNames.push(t);
      }
      if (extNames.length) setProviders(extNames);
      setInitial(fileData);
    } catch {
      setError("读取失败，请检查管理员权限后重新打开。");
    } finally {
      setBusy(false);
    }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!initial || busy) return;
    const form = new FormData(event.currentTarget);
    const get = (key: string) => String(form.get(key) ?? "").trim();
    if (!get("name")) return setError("请填写订阅名称");
    const pool = providers.filter((p) => form.has(p));
    if (managed && !pool.length) return setError("至少保留一个中转供应商");
    setBusy(true);
    setError("");
    try {
      const latest = await read(file);
      const snapshot = (f: FileInfo) =>
        JSON.stringify([
          f.name,
          fields(f, providers).note,
          f.traffic_limit,
          f.expire_at,
          f.selected_tags,
          f.selected_node_ids,
        ]);
      if (snapshot(initial) !== snapshot(latest))
        return setError("订阅已被修改，请重新打开后再编辑。");
      const patch: Partial<FileInfo> = {};
      if (get("name") !== initial.name) patch.name = get("name");
      if (get("expires") !== localTime(initial.expire_at))
        patch.expire_at = get("expires")
          ? new Date(get("expires")).toISOString()
          : "";
      if (Number(get("quota")) !== (initial.traffic_limit ?? 0))
        patch.traffic_limit = Number(get("quota"));
      let next = get("note");
      if (managed) {
        if (providers.some((p) => tags.includes(p) !== pool.includes(p)))
          patch.selected_tags = [...pool, ...exits];
      }
      if (match) {
        const prefix = note.slice(0, note.indexOf(" · 动态全量择快 · ") + " · 动态全量择快 · ".length);
        const seconds = Number(get("interval")),
          timeout = Number(get("timeout")),
          tolerance = Number(get("tolerance"));
        next =
          prefix +
          seconds +
          " 秒探测 / " +
          timeout +
          " 秒超时" +
          (tolerance ? " · 容差 " + tolerance + " ms" : "") +
          (next ? "\n" + next : "");
      }
      if (next !== note) {
        const desc = latest.description ?? "";
        patch.description =
          (fields(latest, providers).usage
            ? desc.slice(0, desc.length - note.length)
            : "") + next || " ";
      }
      if (Object.keys(patch).length) {
        await api.put("/api/admin/subscribe-files/" + file.id, patch);
        for (const key of [
          "user-subscriptions",
          "subscribe-files",
          "sr-overview",
        ])
          void cache.invalidateQueries({ queryKey: [key] });
        toast.success("订阅已保存");
      }
      setOpen(false);
    } catch (e: any) {
      setError(
        e.response?.status === 409
          ? "订阅名称已存在"
          : "保存失败，请检查权限和网络后重试。",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild>
        {compact ? (
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            title={"编辑 " + file.name}
            aria-label={"编辑 " + file.name}
          >
            <Pencil className="size-3.5" />
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            className="shrink-0 self-start"
            aria-label={"编辑 " + file.name}
          >
            <Pencil />
            编辑
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>编辑订阅</DialogTitle>
          <DialogDescription>
            原订阅地址不变，已导入的客户端无需重新添加。
          </DialogDescription>
        </DialogHeader>
        {!initial && !error && <p role="status">正在读取订阅…</p>}
        {initial && (
          <form onSubmit={save} className="space-y-5 text-sm">
            <fieldset disabled={busy} className="min-w-0 space-y-4">
              <label className="grid gap-2">
                订阅名称
                <Input
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={initial.name}
                />
              </label>
              <label className="grid gap-2">
                备注
                <Textarea
                  rows={2}
                  name="note"
                  maxLength={500}
                  placeholder="可选，对订阅用户可见"
                  defaultValue={match ? (match[4] ?? "") : note}
                />
              </label>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="grid gap-2">
                  展示额度（GiB）
                  <Input
                    name="quota"
                    type="number"
                    min={0}
                    step="any"
                    placeholder="不限额"
                    defaultValue={initial.traffic_limit || ""}
                  />
                </label>
                <label className="grid min-w-0 gap-2">
                  到期时间（本地）
                  <Input
                    name="expires"
                    type="datetime-local"
                    defaultValue={localTime(initial.expire_at)}
                  />
                </label>
              </div>
              {managed && (
                <div className="space-y-4 border-t pt-4">
                  <div className="flex flex-wrap items-center gap-4">
                    <strong>可用外部订阅（中转池）</strong>
                    {providers.map((p) => (
                      <label key={p} className="flex items-center gap-2">
                        <input
                          className="size-4"
                          type="checkbox"
                          name={p}
                          defaultChecked={tags.includes(p)}
                        />
                        {p}
                      </label>
                    ))}
                  </div>
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <LockKeyhole className="size-4" />
                    固定出口 · {SR_TARGET_IP}
                    {exits.length > 0 ? ` (${exits.join(", ")})` : ""}
                  </div>
                  {match && (
                    <div className="grid grid-cols-3 gap-3">
                      <label className="grid gap-2">
                        探测间隔 (s)
                        <Input
                          required
                          name="interval"
                          type="number"
                          min={30}
                          max={3600}
                          defaultValue={match[1]}
                        />
                      </label>
                      <label className="grid gap-2">
                        超时 (s)
                        <Input
                          required
                          name="timeout"
                          type="number"
                          min={1}
                          max={20}
                          defaultValue={match[2]}
                        />
                      </label>
                      <label className="grid gap-2">
                        切换容差 (ms)
                        <Input
                          required
                          name="tolerance"
                          type="number"
                          min={0}
                          max={1000}
                          defaultValue={match[3] ?? 0}
                        />
                      </label>
                    </div>
                  )}
                  <p className="text-muted-foreground">
                    修改可用外部订阅或探测参数后，客户端刷新订阅立即生效。
                  </p>
                </div>
              )}
            </fieldset>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => change(false)}
              >
                取消
              </Button>
              <Button disabled={busy}>{busy ? "保存中…" : "保存修改"}</Button>
            </DialogFooter>
          </form>
        )}
        {!initial && error && <p role="alert">{error}</p>}
      </DialogContent>
    </Dialog>
  );
}
