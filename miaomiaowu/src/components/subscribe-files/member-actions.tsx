import { ChevronUp, ChevronDown, Settings, Edit, Trash2 } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { type SubscribeFile } from '@/components/subscribe-files/model'
import { type FilesPage } from '@/components/subscribe-files/use-files-page'

/** 一行订阅的操作按钮 */
export function MemberActions({
  page,
  idx,
  file,
}: {
  page: FilesPage
  idx: number
  file: SubscribeFile
}) {
  const {
    handleMoveUp,
    reorderMutation,
    handleMoveDown,
    files,
    handleEditMetadata,
    updateMetadataMutation,
    handleEditConfig,
    deleteMutation,
    handleDelete,
  } = page
  return (
    <div className='flex items-center gap-1'>
      <Button
        variant='ghost'
        size='icon'
        className='h-7 w-7'
        onClick={() => handleMoveUp(idx)}
        disabled={idx === 0 || reorderMutation.isPending}
        title='上移'
      >
        <ChevronUp className='h-4 w-4' />
      </Button>
      <Button
        variant='ghost'
        size='icon'
        className='h-7 w-7'
        onClick={() => handleMoveDown(idx)}
        disabled={idx >= files.length - 1 || reorderMutation.isPending}
        title='下移'
      >
        <ChevronDown className='h-4 w-4' />
      </Button>
      <Button
        variant='ghost'
        size='icon'
        className='h-7 w-7'
        onClick={() => handleEditMetadata(file)}
        disabled={updateMetadataMutation.isPending}
      >
        <Settings className='h-4 w-4' />
      </Button>
      <Button
        variant='ghost'
        size='icon'
        className='h-7 w-7'
        onClick={() => handleEditConfig(file)}
      >
        <Edit className='h-4 w-4' />
      </Button>
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button
            variant='ghost'
            size='icon'
            className='text-destructive hover:text-destructive h-7 w-7'
            disabled={deleteMutation.isPending}
          >
            <Trash2 className='h-4 w-4' />
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除</AlertDialogTitle>
            <AlertDialogDescription>
              确定要删除订阅 "{file.name}"
              吗？此操作将同时删除对应的文件，不可撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => handleDelete(file.id)}>
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
