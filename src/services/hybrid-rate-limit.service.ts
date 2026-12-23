import * as crypto from "crypto"
import Redis from "ioredis"
import { RateLimitResult, IRateLimitBackend } from "../types"
import { MemoryRateLimitService } from "./memory-rate-limit.service"

const RATE_LIMIT_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call("ZREMRANGEBYSCORE", key, 0, now - window)
local count = redis.call("ZCARD", key)
if count >= limit then
  return {0, 0}
end
redis.call("ZADD", key, now, member)
redis.call("EXPIRE", key, math.floor(window) + 1)
return {1, limit - count - 1}
`

export class HybridRateLimitService implements IRateLimitBackend {
  private memory: MemoryRateLimitService
  private redis: Redis

  constructor(redisUrl: string) {
    this.memory = new MemoryRateLimitService()
    this.redis = new Redis(redisUrl, {
      enableReadyCheck: true,
      maxRetriesPerRequest: 3,
    })
  }

  async isRateLimited(keyId: string, limit: number, windowSeconds = 60): Promise<RateLimitResult> {
    try {
      const now = Date.now() / 1000
      const redisKey = `ratelimit:${keyId}`
      const member = `${now}:${crypto.randomUUID()}`
      const result = await this.redis.eval(RATE_LIMIT_LUA, 1, redisKey, now, windowSeconds, limit, member) as [number, number] | null
      if (!result) return this.memory.isRateLimited(keyId, limit, windowSeconds)
      if (Number(result[0]) !== 1) return { limited: true, remaining: 0 }
      return { limited: false, remaining: Math.max(0, Number(result[1])) }
    } catch {
      return this.memory.isRateLimited(keyId, limit, windowSeconds)
    }
  }

  async isBlocked(identifier: string): Promise<boolean> {
    try {
      const redisBlocked = await this.redis.get(`block:${identifier}`)
      if (redisBlocked !== null) return true
    } catch {}
    return this.memory.isBlocked(identifier)
  }

  async block(identifier: string, durationSeconds: number): Promise<void> {
    try { await this.redis.set(`block:${identifier}`, "1", "EX", durationSeconds) } catch {}
    await this.memory.block(identifier, durationSeconds)
  }

  async trackIpAbuse(ipAddress: string, threshold = 100): Promise<void> {
    await this.memory.trackIpAbuse(ipAddress, threshold)
    try {
      const count = await this.redis.incr(`abuse:${ipAddress}`)
      if (count === 1) await this.redis.expire(`abuse:${ipAddress}`, 3600)
      if (count > threshold) await this.block(ipAddress, 86400)
    } catch {}
  }

  async disconnect(): Promise<void> {
    this.memory.stopCleanup()
    await this.redis.quit()
  }
}
