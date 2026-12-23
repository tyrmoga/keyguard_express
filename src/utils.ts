import { Request } from "express"
import * as net from "net"

export function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown"
}

export function runDeferred(task: () => void | Promise<unknown>): void {
  setImmediate(() => {
    try {
      const result = task()
      if (result && typeof (result as any).then === "function") {
        Promise.resolve(result).catch((err) => console.error("keyguard deferred task error:", err))
      }
    } catch (err) {
      console.error("keyguard deferred task error:", err)
    }
  })
}

function normalizeIp(ip: string): string {
  if (ip.startsWith("::ffff:")) {
    const v4 = ip.slice(7)
    if (net.isIP(v4) === 4) return v4
  }
  return ip
}

export function isValidIpOrCidr(entry: string): boolean {
  if (typeof entry !== "string" || entry.length === 0) return false
  const parts = entry.split("/")
  if (parts.length > 2) return false
  const [addr, prefix] = parts
  const family = net.isIP(addr)
  if (!family) return false
  if (prefix === undefined) return true
  if (!/^\d+$/.test(prefix)) return false
  const bits = Number(prefix)
  return bits >= 0 && bits <= (family === 6 ? 128 : 32)
}

export function isValidIpAllowlistJson(value: string): boolean {
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) && parsed.length > 0 &&
      parsed.every((entry: unknown) => typeof entry === "string" && isValidIpOrCidr(entry))
  } catch {
    return false
  }
}

export function ipInCidr(ip: string, cidr: string): boolean {
  if (!isValidIpOrCidr(cidr)) return false
  const normalizedIp = normalizeIp(ip)
  if (!net.isIP(normalizedIp)) return false
  const [rawRange, prefix] = cidr.split("/")
  const range = normalizeIp(rawRange)
  const family = net.isIP(range)
  if (family === 0 || family !== net.isIP(normalizedIp)) return false
  if (prefix === undefined) return normalizedIp === range
  const bits = parseInt(prefix, 10)
  if (bits < 0 || bits > (family === 4 ? 32 : 128)) return false
  const list = new net.BlockList()
  if (family === 4) list.addSubnet(range, bits, "ipv4")
  else list.addSubnet(range, bits, "ipv6")
  return list.check(normalizedIp, family === 4 ? "ipv4" : "ipv6")
}

export function checkIpAllowlist(ip: string, allowlistJson: string | null | undefined): boolean {
  if (allowlistJson === null || allowlistJson === undefined) return true
  try {
    const parsed = JSON.parse(allowlistJson)
    if (!Array.isArray(parsed) || parsed.length === 0) return false
    if (!parsed.every((entry: unknown) => typeof entry === "string" && isValidIpOrCidr(entry))) return false
    return parsed.some((entry: string) => ipInCidr(ip, entry))
  } catch {
    return false
  }
}

export function secondsUntilTime(targetTimeStr: string): number {
  const now = new Date()
  const formats = [
    /^(\d{1,2}):(\d{2})$/,
    /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i,
    /^(\d{1,2})\s*(AM|PM)$/i,
  ]

  let hours = 0
  let minutes = 0
  let matched = false

  for (const fmt of formats) {
    const m = targetTimeStr.trim().match(fmt)
    if (!m) continue
    matched = true

    const ampm = (m[3] || m[2])?.toUpperCase?.()
    if (ampm === "PM" || ampm === "AM") {
      const h = parseInt(m[1])
      hours = ampm === "PM" ? (h === 12 ? 12 : h + 12) : (h === 12 ? 0 : h)
      minutes = parseInt(m[2]) || 0
    } else {
      hours = parseInt(m[1])
      minutes = parseInt(m[2])
    }

    break
  }

  if (!matched) {
    return 3600
  }

  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes, 0)
  if (target <= now) {
    target.setDate(target.getDate() + 1)
  }

  return Math.max(1, Math.floor((target.getTime() - now.getTime()) / 1000))
}
