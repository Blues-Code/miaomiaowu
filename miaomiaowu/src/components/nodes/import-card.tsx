import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { type NodesPage } from '@/components/nodes/use-nodes-page'

/** 导入节点 */
export function ImportCard({ page }: { page: NodesPage }) {
  const {
    isInputCardExpanded,
    setIsInputCardExpanded,
    importTab,
    setImportTab,
    input,
    setInput,
    allUniqueTags,
    manualTag,
    setManualTag,
    forceNodeSkipCert,
    setForceNodeSkipCert,
    handleParse,
    handleSave,
    tempNodes,
    batchCreateMutation,
    subscriptionUrlInputRef,
    subscriptionUrl,
    handleSubscriptionUrlChange,
    userAgent,
    handleUserAgentChange,
    customUserAgent,
    handleCustomUserAgentChange,
    subscriptionTag,
    setSubscriptionTag,
    fetchSkipCertVerify,
    setFetchSkipCertVerify,
    nodeNamePrefixTouchedRef,
    setNodeNamePrefix,
    nodeNamePrefix,
    subscriptionAutoUpdate,
    setSubscriptionAutoUpdate,
    subscriptionUpdateInterval,
    setSubscriptionUpdateInterval,
    handleFetchSubscription,
    fetchSubscriptionMutation,
  } = page
  return (
    <Collapsible
      open={isInputCardExpanded}
      onOpenChange={setIsInputCardExpanded}
    >
      <Card>
        <CollapsibleTrigger asChild>
          <CardHeader className='hover:bg-muted/50 cursor-pointer rounded-t-lg transition-colors'>
            <div className='flex items-center justify-between'>
              <CardTitle>导入节点</CardTitle>
              <div className='p-1.5 transition-all duration-200'>
                <ChevronDown
                  className={cn(
                    'h-5 w-5 transition-transform duration-200',
                    isInputCardExpanded ? 'rotate-180' : 'animate-bounce'
                  )}
                />
              </div>
            </div>
          </CardHeader>
        </CollapsibleTrigger>
        <CollapsibleContent className='CollapsibleContent'>
          <CardContent>
            <Tabs
              value={importTab}
              onValueChange={setImportTab}
              className='w-full'
            >
              <TabsList className='grid w-full grid-cols-2'>
                <TabsTrigger value='manual'>手动输入</TabsTrigger>
                <TabsTrigger value='subscription'>订阅导入</TabsTrigger>
              </TabsList>

              <TabsContent value='manual' className='mt-4 space-y-4'>
                <div className='relative'>
                  <Textarea
                    placeholder={`vmess://eyJwcyI6IuWPsOa5vualviIsImFkZCI6ImV4YW1wbGUuY29tIiwicG9ydCI6IjQ0MyIsImlkIjoidXVpZCIsImFpZCI6IjAiLCJzY3kiOiJhdXRvIiwibmV0Ijoid3MiLCJ0bHMiOiJ0bHMifQ==
vless://uuid@example.com:443?type=ws&security=tls&path=/websocket#VLESS节点

# 支持 Clash YAML 格式:
- name: 节点1
  type: vless
  ...
- name: 节点2
  type: vless
  ...`}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    className='min-h-[200px] font-mono text-sm'
                  />
                </div>
                <div className='space-y-2'>
                  <Label htmlFor='manual-tag' className='text-sm font-medium'>
                    节点标签
                  </Label>
                  {allUniqueTags.length > 0 && (
                    <div className='flex flex-wrap gap-1.5'>
                      {allUniqueTags.map((tag) => (
                        <Badge
                          key={tag}
                          variant={manualTag === tag ? 'default' : 'outline'}
                          className='hover:bg-primary hover:text-primary-foreground cursor-pointer text-xs transition-colors'
                          onClick={() => setManualTag(tag)}
                        >
                          {tag}
                        </Badge>
                      ))}
                    </div>
                  )}
                  <div className='flex items-center gap-4'>
                    <Input
                      id='manual-tag'
                      placeholder='手动输入'
                      value={manualTag}
                      onChange={(e) => setManualTag(e.target.value)}
                      className='flex-1 font-mono text-sm'
                    />
                    <div className='flex shrink-0 items-center gap-2'>
                      <Switch
                        id='skip-cert-verify-manual'
                        checked={forceNodeSkipCert}
                        onCheckedChange={setForceNodeSkipCert}
                      />
                      <Label
                        htmlFor='skip-cert-verify-manual'
                        className='cursor-pointer text-sm whitespace-nowrap'
                      >
                        强制节点跳过证书验证
                      </Label>
                    </div>
                  </div>
                  <p className='text-muted-foreground text-xs'>
                    为这些节点设置标签，用于节点管理中的分类和筛选
                  </p>
                </div>
                <div className='flex justify-end gap-2'>
                  <Button
                    onClick={() => void handleParse()}
                    disabled={!input.trim()}
                    variant='outline'
                  >
                    解析节点
                  </Button>
                  <Button
                    onClick={handleSave}
                    disabled={
                      tempNodes.length === 0 || batchCreateMutation.isPending
                    }
                  >
                    {batchCreateMutation.isPending ? '保存中...' : '保存节点'}
                  </Button>
                </div>
              </TabsContent>

              <TabsContent value='subscription' className='mt-4 space-y-4'>
                <div className='space-y-2'>
                  <div className='relative'>
                    <Input
                      ref={subscriptionUrlInputRef}
                      placeholder='https://example.com/api/clash/subscribe?token=xxx'
                      value={subscriptionUrl}
                      onChange={handleSubscriptionUrlChange}
                      className='font-mono text-sm'
                    />
                  </div>
                  <p className='text-muted-foreground text-xs'>
                    请输入 Clash 订阅链接，系统将自动获取并解析节点
                  </p>
                </div>
                <div className='flex items-center gap-2'>
                  <Label htmlFor='user-agent' className='whitespace-nowrap'>
                    User-Agent:
                  </Label>
                  <Select
                    value={userAgent}
                    onValueChange={handleUserAgentChange}
                  >
                    <SelectTrigger id='user-agent' className='w-[200px]'>
                      <SelectValue placeholder='选择 User-Agent' />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='clash.meta'>clash.meta</SelectItem>
                      <SelectItem value='clash-verge/v1.5.1'>
                        clash-verge/v1.5.1
                      </SelectItem>
                      <SelectItem value='Clash'>Clash</SelectItem>
                      <SelectItem value='v2ray'>v2ray</SelectItem>
                      <SelectItem value='手动输入'>手动输入</SelectItem>
                    </SelectContent>
                  </Select>
                  {userAgent === '手动输入' && (
                    <Input
                      placeholder='输入自定义 User-Agent'
                      value={customUserAgent}
                      onChange={handleCustomUserAgentChange}
                      className='flex-1 font-mono text-sm'
                    />
                  )}
                </div>
                <div className='space-y-2'>
                  <Label
                    htmlFor='subscription-tag'
                    className='text-sm font-medium'
                  >
                    节点标签
                  </Label>
                  {allUniqueTags.length > 0 && (
                    <div className='flex flex-wrap gap-1.5'>
                      {allUniqueTags.map((tag) => (
                        <Badge
                          key={tag}
                          variant={
                            subscriptionTag === tag ? 'default' : 'outline'
                          }
                          className='hover:bg-primary hover:text-primary-foreground cursor-pointer text-xs transition-colors'
                          onClick={() => setSubscriptionTag(tag)}
                        >
                          {tag}
                        </Badge>
                      ))}
                    </div>
                  )}
                  <div className='flex items-center gap-4'>
                    <Input
                      id='subscription-tag'
                      placeholder='默认使用服务器地址作为标签'
                      value={subscriptionTag}
                      onChange={(e) => setSubscriptionTag(e.target.value)}
                      className='flex-1 font-mono text-sm'
                    />
                    <div className='flex shrink-0 items-center gap-2'>
                      <Switch
                        id='skip-cert-verify'
                        checked={fetchSkipCertVerify}
                        onCheckedChange={setFetchSkipCertVerify}
                      />
                      <Label
                        htmlFor='skip-cert-verify'
                        className='cursor-pointer text-sm whitespace-nowrap'
                      >
                        拉取时跳过证书验证
                      </Label>
                    </div>
                  </div>
                  <p className='text-muted-foreground text-xs'>
                    为订阅导入的节点设置标签，留空将使用服务器地址作为标签
                  </p>
                </div>
                <div className='space-y-2'>
                  <div className='flex items-center justify-between gap-2'>
                    <Label
                      htmlFor='subscription-name-prefix'
                      className='text-sm font-medium'
                    >
                      节点名前缀
                    </Label>
                    <Button
                      type='button'
                      variant='ghost'
                      size='sm'
                      className='h-7 px-2 text-xs'
                      onClick={() => {
                        const tag = subscriptionTag.trim()
                        if (!tag) return
                        nodeNamePrefixTouchedRef.current = true
                        setNodeNamePrefix(`〖${tag}〗`)
                      }}
                    >
                      使用订阅名
                    </Button>
                  </div>
                  <Input
                    id='subscription-name-prefix'
                    placeholder='默认 〖订阅名〗，留空则不加前缀'
                    value={nodeNamePrefix}
                    onChange={(e) => {
                      nodeNamePrefixTouchedRef.current = true
                      setNodeNamePrefix(e.target.value)
                    }}
                    className='font-mono text-sm'
                  />
                  <p className='text-muted-foreground text-xs'>
                    给节点名加前缀，例如〖机场A〗香港。
                  </p>
                </div>
                <div className='space-y-2 rounded-md border p-3'>
                  <div className='flex items-center justify-between gap-3'>
                    <div className='space-y-1'>
                      <Label
                        htmlFor='subscription-auto-update'
                        className='cursor-pointer text-sm font-medium'
                      >
                        定时更新此订阅
                      </Label>
                      <p className='text-muted-foreground text-xs'>
                        开启后，服务端会按设定间隔自动拉取订阅并同步节点
                      </p>
                    </div>
                    <Switch
                      id='subscription-auto-update'
                      checked={subscriptionAutoUpdate}
                      onCheckedChange={setSubscriptionAutoUpdate}
                    />
                  </div>
                  {subscriptionAutoUpdate && (
                    <div className='flex flex-wrap items-center gap-2 pt-1'>
                      <Label
                        htmlFor='subscription-update-interval'
                        className='text-sm whitespace-nowrap'
                      >
                        更新间隔
                      </Label>
                      <Select
                        value={String(subscriptionUpdateInterval)}
                        onValueChange={(v) =>
                          setSubscriptionUpdateInterval(Number(v))
                        }
                      >
                        <SelectTrigger
                          id='subscription-update-interval'
                          className='w-[160px]'
                        >
                          <SelectValue placeholder='选择间隔' />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='30'>30 分钟</SelectItem>
                          <SelectItem value='60'>1 小时</SelectItem>
                          <SelectItem value='180'>3 小时</SelectItem>
                          <SelectItem value='360'>6 小时</SelectItem>
                          <SelectItem value='720'>12 小时</SelectItem>
                          <SelectItem value='1440'>24 小时</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>
                <div className='flex justify-end gap-2'>
                  <Button
                    onClick={handleFetchSubscription}
                    disabled={
                      !subscriptionUrl.trim() ||
                      fetchSubscriptionMutation.isPending
                    }
                    variant='outline'
                  >
                    {fetchSubscriptionMutation.isPending
                      ? '导入中...'
                      : '导入节点'}
                  </Button>
                  <Button
                    onClick={handleSave}
                    disabled={
                      tempNodes.length === 0 || batchCreateMutation.isPending
                    }
                  >
                    {batchCreateMutation.isPending ? '保存中...' : '保存节点'}
                  </Button>
                </div>
              </TabsContent>
            </Tabs>
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  )
}
