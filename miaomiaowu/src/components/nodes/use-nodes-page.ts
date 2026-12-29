import { useBatchActions } from '@/components/nodes/use-batch-actions'
import { useBatchTcping } from '@/components/nodes/use-batch-tcping'
import { useClashConfig } from '@/components/nodes/use-clash-config'
import { useNodeEdit } from '@/components/nodes/use-node-edit'
import { useNodeFilters } from '@/components/nodes/use-node-filters'
import { useNodeImport } from '@/components/nodes/use-node-import'
import { useNodeOrder } from '@/components/nodes/use-node-order'
import { useNodeTools } from '@/components/nodes/use-node-tools'
import { useNodesData } from '@/components/nodes/use-nodes-data'
import { useNodesState } from '@/components/nodes/use-nodes-state'
import { useRegionEmoji } from '@/components/nodes/use-region-emoji'
import { useRelayAndTempSub } from '@/components/nodes/use-relay-and-temp-sub'

export function useNodesPage() {
  const state = useNodesState()
  const data = useNodesData(state)
  const edit = useNodeEdit({ ...state, ...data })
  const clashConfig = useClashConfig(edit)
  const tools = useNodeTools(edit)
  const batch = useBatchActions({ ...state, ...data, ...tools })
  const emoji = useRegionEmoji({ ...state, ...data })
  const relay = useRelayAndTempSub({ ...state, ...data })
  const importer = useNodeImport({
    ...state,
    ...data,
    ...edit,
    ...tools,
    ...batch,
  })
  const order = useNodeOrder({ ...state, ...data, ...tools })
  const filters = useNodeFilters({ ...state, ...data, ...tools, ...order })
  const batchTcping = useBatchTcping({ ...state, ...tools, ...filters })
  return {
    ...state,
    ...data,
    ...edit,
    ...clashConfig,
    ...tools,
    ...batch,
    ...emoji,
    ...relay,
    ...importer,
    ...order,
    ...filters,
    ...batchTcping,
  }
}
/** 页面各部分共用的数据和操作。 */
export type NodesPage = ReturnType<typeof useNodesPage>
