export interface TemplateSnapshot {
  id: string
  ts: number
  note: string
  lines: number
  bytes: number
  content: string
}

const KEY_PREFIX = 'sr_tpl_snaps_v1:'
const MAX_SNAPSHOTS = 10

export function listTemplateSnapshots(name: string): TemplateSnapshot[] {
  try {
    const raw = localStorage.getItem(KEY_PREFIX + name)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function saveTemplateSnapshot(
  name: string,
  content: string,
  note: string
): TemplateSnapshot[] {
  if (!name || !content) return listTemplateSnapshots(name)
  const existing = listTemplateSnapshots(name)
  if (existing.length > 0 && existing[0].content === content) {
    return existing
  }
  const snap: TemplateSnapshot = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    note,
    lines: content.split('\n').length,
    bytes: new Blob([content]).size,
    content,
  }
  const next = [snap, ...existing].slice(0, MAX_SNAPSHOTS)
  try {
    localStorage.setItem(KEY_PREFIX + name, JSON.stringify(next))
  } catch {
    // Trim older snapshots if storage quota is tight
    const trimmed = next.slice(0, 4)
    try {
      localStorage.setItem(KEY_PREFIX + name, JSON.stringify(trimmed))
    } catch {
      // Ignore quota failures silently
    }
    return trimmed
  }
  return next
}

export function deleteTemplateSnapshot(
  name: string,
  id: string
): TemplateSnapshot[] {
  const next = listTemplateSnapshots(name).filter((s) => s.id !== id)
  try {
    localStorage.setItem(KEY_PREFIX + name, JSON.stringify(next))
  } catch {
    // Ignore
  }
  return next
}

export interface DiffLine {
  type: 'same' | 'add' | 'del'
  text: string
}

export function computeLineDiff(oldText: string, newText: string): {
  added: number
  removed: number
  lines: DiffLine[]
} {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  const aSet = new Map<string, number>()
  const bSet = new Map<string, number>()
  for (const line of a) aSet.set(line, (aSet.get(line) ?? 0) + 1)
  for (const line of b) bSet.set(line, (bSet.get(line) ?? 0) + 1)

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  let added = 0
  let removed = 0

  // Fast greedy windowed diff suitable for config files up to several thousand lines
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ type: 'same', text: a[i] })
      i++
      j++
      continue
    }
    let foundInB = -1
    let foundInA = -1
    const lookahead = 24
    for (let k = 1; k <= lookahead; k++) {
      if (foundInB === -1 && i < a.length && j + k < b.length && a[i] === b[j + k]) {
        foundInB = k
      }
      if (foundInA === -1 && j < b.length && i + k < a.length && a[i + k] === b[j]) {
        foundInA = k
      }
      if (foundInA !== -1 || foundInB !== -1) break
    }
    if (foundInB !== -1 && (foundInA === -1 || foundInB <= foundInA)) {
      for (let k = 0; k < foundInB; k++) {
        lines.push({ type: 'add', text: b[j + k] })
        added++
      }
      j += foundInB
    } else if (foundInA !== -1) {
      for (let k = 0; k < foundInA; k++) {
        lines.push({ type: 'del', text: a[i + k] })
        removed++
      }
      i += foundInA
    } else {
      if (i < a.length) {
        lines.push({ type: 'del', text: a[i++] })
        removed++
      }
      if (j < b.length) {
        lines.push({ type: 'add', text: b[j++] })
        added++
      }
    }
  }
  return { added, removed, lines }
}
