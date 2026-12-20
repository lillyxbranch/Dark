import { readdirSync, readFileSync } from "node:fs"

/**
 * The heap watchdog for a part host.
 *
 * It runs in Dark, never inside the host it watches: a part stuck in an
 * allocating loop cannot starve the check that kills it. The supervisor polls
 * the sandboxed process tree's resident memory from `/proc` and, once it
 * crosses the limit, hands control back so the host can be killed by process
 * group and the running part quarantined.
 */

export interface HeapWatchdog {
  /** The largest resident footprint seen so far, in bytes. */
  readonly peak: () => number
  readonly stop: () => void
}

export interface HeapWatchdogOptions {
  /** The host's pid: the root of the tree whose memory is watched. */
  readonly rootPid: number
  readonly limitBytes: number
  readonly intervalMs?: number
  /** Called once, after the watchdog has stopped itself, when the limit is crossed. */
  readonly onExceeded: (rss: number, peak: number) => void
}

const RSS_PATTERN = /VmRSS:\s+(\d+)\s+kB/

/** One live process's parent and resident memory, read from /proc; null when it is gone. */
const readProcess = (pid: number): { readonly ppid: number; readonly rss: number } | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    // The command name may hold spaces or parentheses: fields start after the last ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    const ppid = Number(fields[1])
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    const rssKb = Number(status.match(RSS_PATTERN)?.[1] ?? 0)
    return { ppid: Number.isFinite(ppid) ? ppid : 0, rss: Number.isFinite(rssKb) ? rssKb * 1024 : 0 }
  } catch {
    return null
  }
}

/**
 * Summed resident memory of a process and every descendant, in bytes.
 *
 * The sandbox wraps the real host in `prlimit` and `bwrap`, so the pid Dark
 * spawns is not the process that runs part code; the whole tree is measured.
 * An unreadable process contributes nothing - it is gone, and its memory with it.
 */
export const processTreeRss = (rootPid: number): number => {
  let pids: string[]
  try {
    pids = readdirSync("/proc")
  } catch {
    return 0
  }

  const processes = new Map<number, { readonly ppid: number; readonly rss: number }>()
  for (const entry of pids) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    const info = readProcess(pid)
    if (info !== null) processes.set(pid, info)
  }

  const children = new Map<number, number[]>()
  for (const [pid, info] of processes) {
    const siblings = children.get(info.ppid)
    if (siblings === undefined) children.set(info.ppid, [pid])
    else siblings.push(pid)
  }

  let total = 0
  const pending = [rootPid]
  const seen = new Set<number>()
  while (pending.length > 0) {
    const pid = pending.pop()!
    if (seen.has(pid)) continue
    seen.add(pid)
    total += processes.get(pid)?.rss ?? 0
    pending.push(...(children.get(pid) ?? []))
  }
  return total
}

export const startHeapWatchdog = (options: HeapWatchdogOptions): HeapWatchdog => {
  const intervalMs = options.intervalMs ?? 250
  let peak = 0
  let stopped = false

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
  }

  const timer = setInterval(() => {
    if (stopped) return
    const rss = processTreeRss(options.rootPid)
    if (rss > peak) peak = rss
    if (rss <= options.limitBytes) return
    stop()
    options.onExceeded(rss, peak)
  }, intervalMs)
  timer.unref?.()

  return { peak: () => peak, stop }
}
