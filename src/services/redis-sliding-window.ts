import * as crypto from "crypto"
import Redis from "ioredis"
import { RateLimitResult } from "../types"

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

export async function redisSlidingWindowRateLimit(
  redis: Redis,
  keyId: string,
  limit: number,
  windowSeconds = 60,
): Promise<RateLimitResult> {
  const now = Date.now() / 1000
  const redisKey = `ratelimit:${keyId}`
  const member = `${now}:${crypto.randomUUID()}`
  const result = await redis.eval(RATE_LIMIT_LUA, 1, redisKey, now, windowSeconds, limit, member) as [number, number] | null
  if (!result) return { limited: true, remaining: 0 }
  if (Number(result[0]) !== 1) return { limited: true, remaining: 0 }
  return { limited: false, remaining: Math.max(0, Number(result[1])) }
}
