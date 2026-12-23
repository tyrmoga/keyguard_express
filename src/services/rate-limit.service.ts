import * as crypto from "crypto"
import Redis from "ioredis"
import { RateLimitResult, IRateLimitBackend } from "../types"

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

export class RateLimitService implements IRateLimitBackend {
  private redis: Redis

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, {
      enableReadyCheck: true,
      maxRetriesPerRequest: 3,
    })
  }

  async isRateLimited(keyId: string, limit: number, windowSeconds = 60): Promise<RateLimitResult> {
    const now = Date.now() / 1000
    const redisKey = `ratelimit:${keyId}`
    const member = `${now}:${crypto.randomUUID()}`
    const result = await this.redis.eval(RATE_LIMIT_LUA, 1, redisKey, now, windowSeconds, limit, member) as [number, number] | null
    if (!result) return { limited: true, remaining: 0 }
    if (Number(result[0]) !== 1) return { limited: true, remaining: 0 }
    return { limited: false, remaining: Math.max(0, Number(result[1])) }
  }

  async isBlocked(identifier: string): Promise<boolean> {
    const val = await this.redis.get(`block:${identifier}`)
    return val !== null
  }

  async block(identifier: string, durationSeconds: number): Promise<void> {
    await this.redis.set(`block:${identifier}`, "1", "EX", durationSeconds)
  }

  async trackIpAbuse(ipAddress: string, threshold = 100): Promise<void> {
    const key = `abuse:${ipAddress}`
    const count = await this.redis.incr(key)
    if (count === 1) {
      await this.redis.expire(key, 3600)
    }
    if (count > threshold) {
      await this.block(ipAddress, 86400)
    }
  }

  async disconnect(): Promise<void> {
    await this.redis.quit()
  }
}
