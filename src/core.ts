import { Request } from "express"
import { KeyGuardConfig } from "./config"
import { AuthService } from "./services/auth.service"
import { MemoryRateLimitService } from "./services/memory-rate-limit.service"
import { TokenBucketRateLimitService } from "./services/token-bucket.service"
import { HybridRateLimitService } from "./services/hybrid-rate-limit.service"
import { createDb, IDatabaseBackend } from "./db"
import { IRateLimitBackend } from "./types"
import { clientIp, secondsUntilTime } from "./utils"

export class KeyGuard {
  readonly config: KeyGuardConfig
  readonly auth: AuthService
  readonly db: IDatabaseBackend
  readonly rateLimiting: IRateLimitBackend
  private _backend: { disconnect?(): Promise<void>; stopCleanup?(): void }
  private _retentionTimer?: ReturnType<typeof setInterval>

  constructor(config: KeyGuardConfig) {
    this.config = config
    this.auth = new AuthService(config.secretKey)
    this.db = createDb(config.databaseUrl)

    if (config.isRedisEnabled) {
      this.rateLimiting = new HybridRateLimitService(config.redisUrl!)
    } else if (config.rateLimitBackend === "token-bucket") {
      this.rateLimiting = new TokenBucketRateLimitService()
    } else {
      this.rateLimiting = new MemoryRateLimitService()
    }
    this._backend = this.rateLimiting as any
  }

  async initDb(): Promise<void> {
    await this.db.init()
    const days = this.config.usageRetentionDays
    if (days > 0) {
      await this.db.pruneUsageLogs(days).catch((err) => console.error("usage log retention error:", err))
      if (this._retentionTimer) clearInterval(this._retentionTimer)
      this._retentionTimer = setInterval(() => {
        this.db.pruneUsageLogs(days).catch((err) => console.error("usage log retention error:", err))
      }, 3600_000)
      this._retentionTimer.unref()
    }
  }

  blockRequest(request: Request, duration: number | string, scope: "path" | "global" = "path"): Promise<void> {
    const ip = clientIp(request)
    const dSeconds = typeof duration === "number" ? duration : secondsUntilTime(duration)
    const identifier = scope === "global" ? ip : `ip_limit:${ip}:${request.path}`
    return this.rateLimiting.block(identifier, dSeconds)
  }

  async shutdown(): Promise<void> {
    if (this._retentionTimer) clearInterval(this._retentionTimer)
    await this.db.close()
    this._backend.stopCleanup?.()
    await this._backend.disconnect?.()
  }
}
