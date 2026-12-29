import { useExternalSubs } from '@/components/subscribe-files/use-external-subs'
import { useFileActions } from '@/components/subscribe-files/use-file-actions'
import { useFileEditors } from '@/components/subscribe-files/use-file-editors'
import { useFileForms } from '@/components/subscribe-files/use-file-forms'
import { useFilesData } from '@/components/subscribe-files/use-files-data'
import { useFilesOptions } from '@/components/subscribe-files/use-files-options'
import { useFilesState } from '@/components/subscribe-files/use-files-state'
import { useNodeGroups } from '@/components/subscribe-files/use-node-groups'
import { useProviderBatch } from '@/components/subscribe-files/use-provider-batch'
import { useProxyProviders } from '@/components/subscribe-files/use-proxy-providers'
import { useQuickMember } from '@/components/subscribe-files/use-quick-member'
import { useVault } from '@/components/subscribe-files/use-vault'

export function useFilesPage() {
  const state = useFilesState()
  const data = useFilesData(state)
  const vault = useVault(state)
  const quickMember = useQuickMember({ ...state, ...data })
  const options = useFilesOptions(state)
  const fileActions = useFileActions({ ...state, ...data })
  const external = useExternalSubs(state)
  const providers = useProxyProviders({ ...state, ...options })
  const providerBatch = useProviderBatch({ ...state, ...options, ...providers })
  const editors = useFileEditors(state)
  const forms = useFileForms({ ...state, ...data, ...fileActions, ...editors })
  const groups = useNodeGroups({ ...state, ...options, ...editors })
  return {
    ...state,
    ...data,
    ...vault,
    ...quickMember,
    ...options,
    ...fileActions,
    ...external,
    ...providers,
    ...providerBatch,
    ...editors,
    ...forms,
    ...groups,
  }
}
/** 页面各部分共用的数据和操作。 */
export type FilesPage = ReturnType<typeof useFilesPage>
