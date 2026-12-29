// 高危操作前再确认一次身份。这里只负责把请求转给 <GlobalReauthDialog/>,
// 单独成文件是为了让 api.ts 和对话框不互相引用。

type Prompt = (resolve: (ticket: string | null) => void) => void

let show: Prompt | null = null

export function registerReauthPrompt(prompt: Prompt | null) {
  show = prompt
}

/** 弹出确认框,返回一次性凭证;用户取消时返回 null。 */
export function requestReauth(): Promise<string | null> {
  return new Promise((resolve) => {
    if (show) show(resolve)
    else resolve(null)
  })
}
