import { RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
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
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 批量创建代理集合 */
export function ProviderBatchDialog({ page }: { page: FilesPage }) {
  const {
    proxyProviderProDialogOpen,
    setProxyProviderProDialogOpen,
    proSelectedExternalSub,
    externalSubs,
    setProSelectedExternalSub,
    setProNamePrefix,
    setProCreationResults,
    proNamePrefix,
    enableGeoIPMatching,
    setEnableGeoIPMatching,
    proCreatingRegion,
    proCreatingProtocol,
    handleBatchCreateByRegion,
    handleBatchCreateByProtocol,
    proCreationResults,
  } = page
  return (
    <Dialog
      open={proxyProviderProDialogOpen}
      onOpenChange={setProxyProviderProDialogOpen}
    >
      <DialogContent className='max-w-md'>
        <DialogHeader>
          <DialogTitle>创建代理集合(初级)</DialogTitle>
          <DialogDescription>
            批量创建代理集合，支持按地域或协议分裂
          </DialogDescription>
        </DialogHeader>

        <div className='space-y-4'>
          {/* 选择外部订阅 */}
          <div className='space-y-2'>
            <Label>选择外部订阅</Label>
            <Select
              value={proSelectedExternalSub?.id?.toString() || ''}
              onValueChange={(v) => {
                const sub = externalSubs.find((s) => s.id === parseInt(v))
                setProSelectedExternalSub(sub || null)
                setProNamePrefix(sub?.name || '')
                setProCreationResults([])
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder='请选择外部订阅' />
              </SelectTrigger>
              <SelectContent>
                {externalSubs.map((sub) => (
                  <SelectItem key={sub.id} value={sub.id.toString()}>
                    {sub.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* 名称前缀输入框 */}
          <div className='space-y-2'>
            <Label>名称前缀</Label>
            <Input
              placeholder='输入名称前缀'
              value={proNamePrefix}
              onChange={(e) => setProNamePrefix(e.target.value)}
            />
            <p className='text-muted-foreground text-xs'>
              生成的代理集合名称格式: 前缀-地域/协议
            </p>
          </div>

          {/* 根据IP位置分组开关 */}
          <div className='flex items-center justify-between'>
            <div className='space-y-0.5'>
              <Label>根据IP位置分组</Label>
              <p className='text-muted-foreground text-xs'>
                开启后，节点名称匹配不到时会根据服务器IP位置匹配
              </p>
            </div>
            <Switch
              checked={enableGeoIPMatching}
              onCheckedChange={setEnableGeoIPMatching}
            />
          </div>

          {/* 分裂按钮 */}
          <div className='flex gap-2'>
            <Button
              className='flex-1'
              disabled={
                !proSelectedExternalSub ||
                !proNamePrefix.trim() ||
                proCreatingRegion ||
                proCreatingProtocol
              }
              onClick={handleBatchCreateByRegion}
            >
              {proCreatingRegion && (
                <RefreshCw className='mr-2 h-4 w-4 animate-spin' />
              )}
              按地域分裂
            </Button>
            <Button
              className='flex-1'
              variant='outline'
              disabled={
                !proSelectedExternalSub ||
                !proNamePrefix.trim() ||
                proCreatingRegion ||
                proCreatingProtocol
              }
              onClick={handleBatchCreateByProtocol}
            >
              {proCreatingProtocol && (
                <RefreshCw className='mr-2 h-4 w-4 animate-spin' />
              )}
              按代理协议分裂
            </Button>
          </div>

          {/* 创建结果 */}
          {proCreationResults.length > 0 && (
            <div className='space-y-2'>
              <Label>
                创建结果 ({proCreationResults.filter((r) => r.success).length}/
                {proCreationResults.length})
              </Label>
              <ScrollArea className='h-[200px] rounded-md border p-2'>
                {proCreationResults.map((result, idx) => (
                  <div
                    key={idx}
                    className='flex items-center gap-2 py-1 text-sm'
                  >
                    {result.success ? (
                      <Badge variant='default' className='bg-green-500'>
                        成功
                      </Badge>
                    ) : (
                      <Badge variant='destructive'>失败</Badge>
                    )}
                    <span className='flex-1 truncate'>{result.name}</span>
                    {result.error && (
                      <span className='text-destructive text-xs'>
                        ({result.error})
                      </span>
                    )}
                  </div>
                ))}
              </ScrollArea>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => setProxyProviderProDialogOpen(false)}
          >
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
