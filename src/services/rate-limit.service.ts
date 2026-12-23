import Redis from "ioredis"
import { RateLimitResult, IRateLimitBackend } from "../types"
import { redisSlidingWindowRateLimit } from "./redis-sliding-window"

export class RateLimitService implements IRateLimitBackend {
  private redis: Redis

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, {
      enableReadyCheck: true,
      maxRetriesPerRequest: 3,
    })
  }

  async isRateLimited(keyId: string, limit: number, windowSeconds = 60): Promise<RateLimitResult> {
    return redisSlidingWindowRateLimit(this.redis, keyId, limit, windowSeconds)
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
