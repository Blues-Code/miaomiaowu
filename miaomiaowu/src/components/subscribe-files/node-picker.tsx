import { Checkbox } from '@/components/ui/checkbox'

// NodePickerByTag:按节点 tag 分组列出全部节点;点 tag 标题 = 切换该 tag 下所有节点的勾选(用户原话"点击标签快速选中标签下所有节点")
// 存储模型:selected_node_ids(精确节点 ID);后端按 ID 过滤,不再依赖 tag。
export function NodePickerByTag({
  allNodes,
  selectedIds,
  onChange,
}: {
  allNodes: Array<{
    id: number
    node_name: string
    tag?: string
    protocol?: string
  }>
  selectedIds: number[]
  onChange: (ids: number[]) => void
}) {
  const selected = new Set(selectedIds)
  // 按 tag 分组(无 tag 落到"未分类")
  const groups = new Map<
    string,
    Array<{ id: number; node_name: string; protocol?: string }>
  >()
  for (const n of allNodes) {
    const key = (n.tag || '').trim() || '未分类'
    const arr = groups.get(key) || []
    arr.push({ id: n.id, node_name: n.node_name, protocol: n.protocol })
    groups.set(key, arr)
  }
  const setIds = (next: number[]) => onChange(next)
  const toggleNode = (id: number) => {
    const s = new Set(selected)
    if (s.has(id)) s.delete(id)
    else s.add(id)
    setIds(Array.from(s))
  }
  const toggleGroupAll = (members: Array<{ id: number }>) => {
    const s = new Set(selected)
    const allIn = members.every((n) => s.has(n.id))
    if (allIn) members.forEach((n) => s.delete(n.id))
    else members.forEach((n) => s.add(n.id))
    setIds(Array.from(s))
  }

  if (allNodes.length === 0) {
    return (
      <div className='text-muted-foreground rounded-md border p-3 text-center text-xs'>
        暂无节点
      </div>
    )
  }

  return (
    <div className='space-y-1'>
      <div className='text-muted-foreground flex items-center justify-between text-xs'>
        <span>共 {allNodes.length} 个节点</span>
        <span className='tabular-nums'>已选 {selected.size}</span>
      </div>
      <div className='max-h-64 divide-y overflow-y-auto rounded-md border'>
        {Array.from(groups.entries()).map(([tag, members]) => {
          const allIn = members.every((n) => selected.has(n.id))
          return (
            <div key={tag} className='space-y-1 p-2'>
              <div className='flex items-center justify-between'>
                <button
                  type='button'
                  className='hover:text-primary flex items-center gap-1.5 text-sm font-medium'
                  onClick={() => toggleGroupAll(members)}
                  title='点击切换该标签下所有节点'
                >
                  <Checkbox checked={allIn} />
                  {tag}
                </button>
                <span className='text-muted-foreground text-[10px] tabular-nums'>
                  {members.filter((n) => selected.has(n.id)).length}/
                  {members.length}
                </span>
              </div>
              <div className='grid grid-cols-1 gap-y-1 pl-5 sm:grid-cols-2'>
                {members.map((n) => (
                  <label
                    key={n.id}
                    className='flex cursor-pointer items-center gap-1.5 text-xs'
                  >
                    <Checkbox
                      checked={selected.has(n.id)}
                      onCheckedChange={() => toggleNode(n.id)}
                    />
                    <span className='truncate' title={n.node_name}>
                      {n.node_name}
                    </span>
                    {n.protocol && (
                      <span className='text-muted-foreground shrink-0 text-[9px] uppercase'>
                        {n.protocol}
                      </span>
                    )}
                  </label>
                ))}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
