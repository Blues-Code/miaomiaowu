// 与 agent 端 isReservedAgentPort 保持一致：1024 以下只允许显式共享 SSH / HTTP / HTTPS。
const SHAREABLE_LOW_PORTS = [22, 80, 443];

export function isShareablePort(port: number): boolean {
  if (!Number.isInteger(port) || port > 65535) return false;
  return port >= 1024 || SHAREABLE_LOW_PORTS.includes(port);
}
