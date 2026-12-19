// 代理节点类型定义。
// 节点 URI / Surge 行解析已统一交后端共享模块 proxyparser 处理,
// 这里只保留前端仍需引用的结构类型。

export interface ProxyNode {
  name: string
  type: string
  server: string
  port: number
  password?: string
  uuid?: string
  method?: string
  cipher?: string
  // 传输层（tcp/ws/grpc/xhttp 等），节点列表会把它当文本直接渲染，因此单独声明为 string
  network?: string
  // xhttp 传输的模式（auto/packet-up/stream-up 等），仅 network === 'xhttp' 时有意义
  mode?: string
  [key: string]: unknown
  'spider-x'?: string
}

// Clash 节点格式
export interface ClashProxy {
  name: string
  type: string
  server: string
  port: number
  [key: string]: unknown
}
