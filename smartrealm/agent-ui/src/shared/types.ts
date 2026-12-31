export type ThemePref = 'system' | 'glacier' | 'deeptide' | 'basalt';
export type ResolvedTheme = 'glacier' | 'deeptide' | 'basalt';

export type PanelTab =
  | 'overview'
  | 'nodes'
  | 'security'
  | 'remote'
  | 'mesh'
  | 'logs'
  | 'settings';

export interface RouteItem {
  name: string;
  provider?: string;
  delayMs: number;
  active: boolean;
  testing?: boolean;
}

export interface MeshSharedPort {
  port: number;
  label: string;
  proto: 'http' | 'tcp' | string;
}

export interface MeshLocalPortCandidate {
  port: number;
  label: string;
  proto: 'http' | 'tcp' | string;
  shared: boolean;
}

export interface MeshPortForwardInfo {
  id: string;
  peerIP: string;
  peerName: string;
  remotePort: number;
  localPort: number;
  label: string;
  proto: 'http' | 'tcp' | string;
  activeConns: number;
  startedAt: number;
}

export interface MeshFileTransferInfo {
  id: string;
  direction: 'in' | 'out' | string;
  peerIP: string;
  peerName: string;
  fileName: string;
  bytesDone: number;
  bytesTotal: number;
  speedBps: number;
  status: 'transferring' | 'done' | 'error' | 'canceled' | string;
  savedPath?: string;
  error?: string;
  updatedAt: number;
}

export interface MeshPeer {
  name: string;
  ip: string;
  os: string;
  online: boolean;
  self: boolean;
  linkType?: string;
  latencyMs?: number;
  osUser?: string;
  sshReady?: boolean;
  dropReady?: boolean;
  sharedPorts?: MeshSharedPort[];
  deviceId?: string;
  remoteRunning?: boolean;
  remoteUrl?: string;
}

export interface MeshState {
  awaitingApproval?: boolean;
  mode?: string;
  installed?: boolean;
  running?: boolean;
  connecting?: boolean;
  state?: string;
  account?: string;
  selfName?: string;
  selfIP?: string;
  onlineCount?: number;
  totalCount?: number;
  peers?: MeshPeer[];
  sharedPorts?: MeshSharedPort[];
  forwards?: MeshPortForwardInfo[];
  transfers?: MeshFileTransferInfo[];
  dropDir?: string;
  lastError?: string;
  terminalDisabled?: boolean;
  trustSelfHostedUser?: boolean;
}

export interface IPPureResult {
  ok: boolean;
  ip?: string;
  asn?: number;
  org?: string;
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  timezone?: string;
  fraudScore?: number;
  grade?: string;
  verdict?: string;
  isResidential?: boolean;
  isBroadcast?: boolean;
  latencyMs?: number;
  checkedAt?: number;
  fastNode?: string;
  fastDelayMs?: number;
  guardNode?: string;
  guardDelayMs?: number;
  error?: string;
}

export interface AppRouteRule {
  id: string;
  name: string;
  match: string;
  matchBy: 'path' | 'name' | string;
  policy: 'guard' | 'fast' | 'direct' | string;
  includeChildren?: boolean;
  networkLock?: boolean;
  builtIn?: boolean;
}

export interface DescendantProcessInfo {
  parentAppId: string;
  parentAppName: string;
  childPid: number;
  childName: string;
  childPath?: string;
  isClaude?: boolean;
  networkLock?: boolean;
}

export interface AppCandidate {
  id: string;
  name: string;
  match: string;
  matchBy: 'path' | 'name' | string;
  category: string;
  installed: boolean;
  running: boolean;
  suggestedPolicy: string;
}

export interface RoutingSplitConfig {
  mode: 'smart' | 'global' | string;
  customDomains: string[];
  /** 直连白名单，含子域名，优先于 customDomains。 */
  directDomains: string[];
  appRules: AppRouteRule[];
  localRules?: LocalRule[];
  /** 用户关闭的内置名单 ID。 */
  disabledGroups?: string[];
  /** customDomains 各域名的来源，只读；没有记录的是升级前的旧条目。 */
  customDomainOrigins?: Record<string, DomainOrigin>;
}

/** 用户自己写的一条分流规则，自上而下命中第一条。 */
export interface LocalRule {
  id?: string;
  kind: 'domain' | 'keyword' | 'ip' | 'app';
  value: string;
  target: 'guard' | 'fast' | 'direct' | 'reject';
  disabled?: boolean;
  note?: string;
}

/** 来自当前订阅原文，去向由上游指定。 */
export interface SubscriptionRule {
  id: string;
  kind: string;
  value: string;
  target: string;
  options?: string;
  group?: string;
  note?: string;
}

export interface DomainOrigin {
  source: 'user' | 'auto' | 'admin' | string;
  app?: string;
  at?: number;
}

export interface BuiltinDomainGroup {
  id: string;
  label: string;
  desc: string;
  domains: string[];
}

export interface LocalCheckupReport {
  ippure: IPPureResult;
  blacklists?: Array<{ provider: string; listed: boolean }>;
  listedCount: number;
  services: Array<{
    id: string;
    name: string;
    group: string;
    host: string;
    track: 'guard' | 'fast' | 'direct' | string;
    status: 'ok' | 'blocked' | 'timeout' | string;
    httpCode: number;
    latencyMs: number;
    note: string;
  }>;
  leaks: Array<{
    id: string;
    label: string;
    ok: boolean;
    status?: 'ok' | 'unknown' | 'fail' | string;
    detail: string;
  }>;
  splitMode: string;
  checkedAt: number;
}

export interface CompetingProxyProc {
  name: string;
  pid?: number;
  path?: string;
}

export interface ProxyConflictReport {
  hasConflict: boolean;
  severity: 'ok' | 'warn' | 'err' | string;
  summary: string;
  sysProxyHijacked?: boolean;
  sysProxyCurrent?: string;
  competingProcs?: CompetingProxyProc[];
  competingPorts?: number[];
  envVars?: string[];
  checkedAt?: number;
}

/** 分流数据（GeoSite/GeoIP）的状态。数据和内核分开更新：换数据只热重载，内核不重启。 */
export interface CoreDataStatus {
  /** 当前数据的版本：签名清单里 GeoSite 文件哈希的前 8 位（上游没有发布版本号）。 */
  version?: string;
  /** Country.mmdb 在签名清单中的独立版本。 */
  geoIPVersion?: string;
  /** 本机换上这份数据的时间（秒）。 */
  updatedAt?: number;
  /** 新数据已下载并校验好，等着换上。 */
  ready?: boolean;
  busy?: boolean;
  error?: string;
}

export interface CoreUpdateStatus {
  version?: string;
  available?: string;
  data?: CoreDataStatus;
  auto?: boolean;
  scheduled?: boolean;
  busy?: 'checking' | 'applying' | string;
  checkedAt?: number;
  blocked?: string;
  error?: string;
}

export interface CoreEngineStatus {
  /** 启动比平时久时，说明正在等什么 */
  waiting?: string;
  mode?: 'builtin' | 'external' | 'stopped' | string;
  coreInstalled?: boolean;
  coreRunning?: boolean;
  downloading?: boolean;
  systemProxy?: boolean;
  tunEnabled?: boolean;
  allowLan?: boolean;
  mixedPort?: number;
  lastError?: string;
  exitGuardBlocked?: boolean;
  exitGuardReason?: string;
  exitGuardLastIP?: string;
  exitGuardLastAt?: number;
  exitGuardProbeMs?: number;
  exitGuardProbePath?: string;
  exitGuardTarget?: string;
  expectedExit?: string;
  ssfpAvailable?: boolean;
  ssfpEnabled?: boolean;
  ssfpGroup?: string;
  activeExitNode?: string;
  ipv6Rejected?: boolean;
  meshBypassGuard?: boolean;
  splitMode?: 'smart' | 'global' | string;
  /** 国内网站自动直连：网络锁放过命中国内规则的 AI 子进程。旧版本没有此字段，视为开启。 */
  domesticDirect?: boolean;
  fastAvailable?: boolean;
  fastActiveNode?: string;
  customDomainCount?: number;
  appRuleCount?: number;
  ippure?: IPPureResult;
  conflicts?: ProxyConflictReport;
  update?: CoreUpdateStatus;
}

export interface RemoteAssistStatus {
  supported?: boolean;
  installed?: boolean;
  running?: boolean;
  starting?: boolean;
  stopping?: boolean;
  downloading?: boolean;
  url?: string;
  deviceId?: string;
  deviceCode?: string;
  tempCode?: string;
  tempRotatePolicy?: 'manual' | 'onstart' | 'hourly' | string;
  hasPermPassword?: boolean;
  permEnabled?: boolean;
  activeSessions?: number;
  sessionPeers?: string[];
  needsPerm?: boolean;
  needsScreenPerm?: boolean;
  needsAccessPerm?: boolean;
  permHint?: string;
  publicReady?: boolean;
  publicLastError?: string;
  lastError?: string;
}

export interface UpgradeState {
  active?: boolean;
  targetVersion?: string;
  stage?: '' | 'manifest' | 'downloading' | 'verifying' | 'testing' | 'ready' | 'restarting' | 'error' | string;
  message?: string;
  bytesDone?: number;
  bytesTotal?: number;
  speedBytesPerS?: number;
  percent?: number;
  error?: string;
  canCancel?: boolean;
  readyToInstall?: boolean;
  sourceOrigin?: string;
}

export interface TaskItem {
  id: string;
  action: string;
  label?: string;
  detail?: string;
  source?: string;
  status: 'running' | 'done' | 'error' | string;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface RemoteDeskSessionInfo {
  id: string;
  deviceId: string;
  ip: string;
  name: string;
  embedUrl: string;
  startedAt: number;
}

export interface NoticeItem {
  id: number;
  category: 'announcement' | 'security' | 'device' | 'update' | 'system' | string;
  level: 'info' | 'warn' | 'critical' | string;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
}

export interface SubscriptionProfile {
  id: string;
  name: string;
  kind: 'smartrealm' | 'custom' | string;
  url?: string;
  nodeCount?: number;
  updatedAt?: number;
  lastError?: string;
}

/** 外部订阅下用户自选的固定家宽出口（后端 LocalExitConfig）。 */
export interface LocalExitSetting {
  enabled: boolean;
  node?: string;
  /** 可选的前置中转节点：先连它，再由它连到家宽节点。 */
  via?: string;
  /** 留空表示还没确认，第一次探测成功后由客户端自动记下。 */
  expectedIp?: string;
}

/** 用户自己添加的节点，不含密码。 */
export interface LocalNodeView {
  name: string;
  type: string;
  server: string;
}

export interface ProfilesSnapshot {
  localNodes?: LocalNodeView[];
  /** 登记在用户自建的服务器上。 */
  selfHosted?: boolean;
  /** 固定出口由自建服务器指定，本机不能改。 */
  exitFromServer?: boolean;
  /** 本地模式：不登记账号，不上报设备。 */
  localOnly?: boolean;
  activeId: string;
  activeKind: 'smartrealm' | 'custom' | string;
  activeName: string;
  activeGroup?: string;
  availableGroups?: string[];
  smartRealmReady: boolean;
  smartRealmState: 'ready' | 'syncing' | 'missing' | 'error' | string;
  smartRealmError?: string;
  servicesAllowed: boolean;
  servicesBlockWhy?: string;
  /** 分流、应用锁定、出口熔断是否可用：官方订阅看灵域订阅，外部订阅看是否选了本机家宽出口。 */
  protectionAllowed?: boolean;
  protectionBlockWhy?: string;
  localExit?: LocalExitSetting;
  /** 当前外部订阅里可选作家宽出口的节点名。 */
  localExitNodes?: string[];
  remoteAllowed?: boolean;
  remoteUsingCustom?: boolean;
  customRemoteRelayUrl?: string;
  customRemoteHasKey?: boolean;
  customRemoteStun?: string;
  meshAllowed?: boolean;
  meshUsingCustom?: boolean;
  customMeshControlUrl?: string;
  customMeshHasAuthKey?: boolean;
  profiles: SubscriptionProfile[];
}

export interface ConsolePrompt {
  id: string;
  username: string;
  site: string;
  browser: string;
  number: string;
  needsPassword: boolean;
  needsCode: boolean;
  expiresAt: number;
}

export interface RemoteSecurity {
  globalShortcut?: boolean;
  mode: 'off' | 'assist' | 'trusted' | 'unattended';
  perms: { input: boolean; clipboard: boolean; files: boolean; system: boolean; audio: boolean };
  privacy: boolean;
  privacySupported: boolean;
  lock: boolean;
  trusted: { id: string; label: string; expires: number; perms: RemoteSecurity['perms'] }[];
  history: { at: number; peer: string; event: string; detail: string }[];
  pending?: { id: string; peer: string; method: string; canTrust: boolean; expires: number };
  active: number;
  hasPassword: boolean;
}

export interface AgentState {
  remoteSecurity?: RemoteSecurity;
  consolePrompt?: ConsolePrompt;
  needsEnroll?: boolean;
  defaultLoginAvailable?: boolean;
  webConsoleAvailable?: boolean;
  theme?: ThemePref | string;
  atmosphere?: { enabled: boolean };
  meshMode?: string;
  autoUpgrade?: boolean;
  /** 发布源与账号无关。旧版客户端没有此字段。 */
  updateSourceConfigured?: boolean;
  /** 本机主动开启的后台检查，不授权静默安装。 */
  localAutoCheck?: boolean;
  autoStart?: boolean;
  desktopNotify?: boolean;
  notices?: NoticeItem[];
  unreadNoticeCount?: number;
  online?: boolean;
  version?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  /** 最近一次成功向服务器核对客户端版本的时间（秒）；旧版客户端没有此字段。 */
  updateCheckedAt?: number;
  upgrade?: UpgradeState;
  node?: string;
  fixed?: string;
  fixedSource?: '' | 'manual' | 'smart';
  delayMs?: number;
  lossPct?: number;
  jitterMs?: number;
  downMbps?: number;
  exitIP?: string;
  serverURL?: string;
  upSpeed?: number;
  downSpeed?: number;
  trafficUp?: number;
  trafficDown?: number;
  routes?: RouteItem[];
  fastNode?: string;
  fastFixed?: string;
  fastRoutes?: RouteItem[];
  speedTests?: Record<string, { done: number; total: number }>;
  mesh?: MeshState;
  tasks?: TaskItem[];
  core?: CoreEngineStatus;
  remote?: RemoteAssistStatus;
  remoteSessions?: RemoteDeskSessionInfo[];
  profiles?: ProfilesSnapshot;
}

export interface LogEntryItem {
  date?: string;
  time?: string;
  level?: string;
  module?: string;
  tag?: string;
  title?: string;
  detail?: string;
  raw?: string;
  msg?: string;
  steps?: string[];
}

export interface SecurityEventItem {
  time: number;
  kind: 'ssfp' | 'guard' | 'rule' | 'conn' | string;
  level: 'ok' | 'info' | 'warn' | 'err' | string;
  title: string;
  detail?: string;
}

export interface MonitorDomainRecord {
  host: string;
  track: 'guard_ssfp' | 'guard' | 'fast' | 'direct' | 'reject' | string;
  hitCount: number;
  activeCount: number;
  upload: number;
  download: number;
  firstSeen: number;
  lastSeen: number;
  processes: string[];
  lastRule: string;
  rawRule?: string;
  lastChain?: string;
  claudeProtected?: boolean;
  claudeThirdParty?: boolean;
  claudeIntercepted?: number;
  descendantOf?: string;
}

export interface MonitorProcessHost {
  host: string;
  track: 'guard_ssfp' | 'guard' | 'fast' | 'direct' | 'reject' | string;
  hitCount: number;
  activeCount: number;
  upload: number;
  download: number;
  lastRule: string;
  lastSeen: number;
  claudeProtected?: boolean;
  claudeThirdParty?: boolean;
  claudeIntercepted?: number;
  descendantOf?: string;
}

export interface MonitorProcessStat {
  process: string;
  processPath?: string;
  guardHits: number;
  fastHits: number;
  directHits: number;
  rejectHits: number;
  activeCount: number;
  lastTrack: string;
  lastRule: string;
  recentHosts: string[];
  hosts?: MonitorProcessHost[];
  lastSeen: number;
  claudeProtected?: boolean;
  claudeIntercepted?: number;
  descendantOf?: string;
}

export interface SecuritySyncStatus {
  persisted: boolean;
  lastSavedAt: number;
  lastSyncedAt: number;
  lastSyncError?: string;
  cloudConfigured: boolean;
}

export interface CheckupStoreResponse {
  latest: LocalCheckupReport | null;
  history: LocalCheckupReport[];
  sync?: SecuritySyncStatus;
}

export interface TrafficMonitorSnapshot {
  enabled: boolean;
  startedAt: number;
  summary: {
    guard: number;
    fast: number;
    direct: number;
    reject: number;
    total: number;
  };
  domains: MonitorDomainRecord[];
  processes: MonitorProcessStat[];
  descendants?: DescendantProcessInfo[];
  sync?: SecuritySyncStatus;
}

export interface ProxyConnection {
  id?: string;
  upload?: number;
  download?: number;
  chains?: string[];
  rule?: string;
  rulePayload?: string;
  metadata?: {
    host?: string;
    destinationIP?: string;
    destinationPort?: string | number;
    process?: string;
    processPath?: string;
    type?: string;
    network?: string;
  };
}

export interface RemoteDisplayInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  origWidth?: number;
  origHeight?: number;
  refreshRate: number;
  isVirtual: boolean;
  modes: Array<[number, number, number]>;
}

export interface RemoteStreamStats {
  fps: number;
  mbps: number;
  rtt: number;
  frameMs: number;
  lossPct: number;
  width: number;
  height: number;
  codec?: string;
  netType?: string;
  audio?: boolean;
  audioNeedsGestureUnmute?: boolean;
}

export interface RemoteFileEntry {
  icon?: string;
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modTime: number;
}

export interface PendingRemotePeer {
  deviceId?: string;
  ip?: string;
  url?: string;
  name?: string;
}

export type ReleaseNoteType = 'feat' | 'security' | 'perf' | 'fix' | 'refactor' | string;

export interface ReleaseNoteItem {
  type: ReleaseNoteType;
  text: string;
}

export interface ReleaseNoteEntry {
  version: string;
  date: string;
  title: string;
  items: ReleaseNoteItem[];
}

export interface ReleaseNotesResponse {
  current?: string;
  latest?: string;
  updateAvailable?: boolean;
  source?: string;
  releases: ReleaseNoteEntry[];
}
