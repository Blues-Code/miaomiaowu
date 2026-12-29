import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 一键新建成员订阅 */
export function QuickMemberDialog({ page }: { page: FilesPage }) {
  const {
    quickMemberOpen,
    setQuickMemberOpen,
    quickMemberName,
    setQuickMemberName,
    quickMemberAirports,
    realAirports,
    setQuickMemberAirports,
    internalExits,
    quickMemberExit,
    setQuickMemberExit,
    quickCreateMemberMutation,
  } = page
  return (
    <Dialog open={quickMemberOpen} onOpenChange={setQuickMemberOpen}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>一键新建成员订阅</DialogTitle>
          <DialogDescription>
            填名字、选机场池与固定出口即可直接生成可用订阅，无需配置模板。
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-1'>
          <div className='space-y-1.5'>
            <Label htmlFor='quick-member-name'>成员名称 *</Label>
            <Input
              id='quick-member-name'
              value={quickMemberName}
              onChange={(e) => setQuickMemberName(e.target.value)}
              placeholder='例如：zhang / chen / 备用'
              autoFocus
            />
          </div>

          <div className='space-y-1.5'>
            <Label>授权外部机场（{quickMemberAirports.length} 个）</Label>
            <div className='border-border bg-muted/25 flex flex-wrap gap-1.5 rounded-lg border p-2.5'>
              {realAirports.length === 0 ? (
                <span className='text-muted-foreground text-xs'>
                  暂无外部机场源，请先导入外部机场
                </span>
              ) : (
                realAirports.map((a) => {
                  const checked = quickMemberAirports.includes(a.name)
                  return (
                    <button
                      key={a.id}
                      type='button'
                      onClick={() =>
                        setQuickMemberAirports((prev) =>
                          checked
                            ? prev.filter((x) => x !== a.name)
                            : [...prev, a.name]
                        )
                      }
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                        checked
                          ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <span>{checked ? '✓' : '+'}</span>
                      <span>{a.name}</span>
                    </button>
                  )
                })
              )}
            </div>
          </div>

          {internalExits.length > 0 && (
            <div className='space-y-1.5'>
              <Label>固定落地出口</Label>
              <Select
                value={quickMemberExit}
                onValueChange={setQuickMemberExit}
              >
                <SelectTrigger>
                  <SelectValue placeholder='选择固定出口源' />
                </SelectTrigger>
                <SelectContent>
                  {internalExits.map((ex) => (
                    <SelectItem key={ex.id} value={ex.name}>
                      {ex.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button
            type='button'
            variant='outline'
            onClick={() => setQuickMemberOpen(false)}
            disabled={quickCreateMemberMutation.isPending}
          >
            取消
          </Button>
          <Button
            type='button'
            onClick={() => quickCreateMemberMutation.mutate()}
            disabled={
              quickCreateMemberMutation.isPending ||
              !quickMemberName.trim() ||
              quickMemberAirports.length === 0
            }
          >
            {quickCreateMemberMutation.isPending
              ? '创建中…'
              : '立即生成成员订阅'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
