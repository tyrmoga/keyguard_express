import * as crypto from "crypto"
import * as fs from "fs"
import * as path from "path"
import * as dotenv from "dotenv"
import { KeyGuardConfigOptions, ApiKeyRow } from "./types"

const INSECURE_KEYS = new Set(["super-secret-admin-key-change-me", "change-me", ""])
const ENV_PATH = path.resolve(process.cwd(), ".env")

function isUsableKey(value: string | null | undefined): value is string {
  return !!value && !INSECURE_KEYS.has(value) && value.length >= 20
}

function readEnvKeyFromFile(key: string): string | null {
  if (!fs.existsSync(ENV_PATH)) return null
  try {
    fs.chmodSync(ENV_PATH, 0o600)
    const parsed = dotenv.parse(fs.readFileSync(ENV_PATH, "utf-8"))
    const value = parsed[key]
    return typeof value === "string" ? value.trim() : null
  } catch {
    return null
  }
}

function withEnvLock<T>(fn: () => T): T {
  const lockDir = `${ENV_PATH}.lock`
  fs.mkdirSync(path.dirname(ENV_PATH), { recursive: true })
  const deadline = Date.now() + 2000
  while (true) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 })
      break
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > 10_000) {
          fs.rmSync(lockDir, { recursive: true, force: true })
          continue
        }
      } catch {}
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockDir}`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  try {
    return fn()
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true })
  }
}

function persistEnvKey(key: string, value: string): string {
  const line = `${key}=${value}\n`
  try {
    return withEnvLock(() => {
      try {
        fs.writeFileSync(
          ENV_PATH,
          `# KeyGuard auto-generated keys — keep this file secure\n${line}`,
          { encoding: "utf-8", mode: 0o600, flag: "wx" }
        )
        return value
      } catch (err: any) {
        if (err?.code !== "EEXIST") throw err
      }

      const existing = readEnvKeyFromFile(key)
      if (isUsableKey(existing)) {
        fs.chmodSync(ENV_PATH, 0o600)
        return existing
      }

      const content = fs.readFileSync(ENV_PATH, "utf-8")
      const regex = new RegExp(`^${key}=.*`, "m")
      if (regex.test(content)) {
        fs.writeFileSync(ENV_PATH, content.replace(regex, `${key}=${value}`), { encoding: "utf-8", mode: 0o600 })
        fs.chmodSync(ENV_PATH, 0o600)
        return value
      }

      fs.appendFileSync(ENV_PATH, line, { encoding: "utf-8", mode: 0o600 })
      fs.chmodSync(ENV_PATH, 0o600)
      return readEnvKeyFromFile(key) ?? value
    })
  } catch (err: any) {
    throw new Error(`KeyGuard could not persist generated ${key} to ${ENV_PATH}: ${err?.message ?? err}`)
  }
}

function resolveKey(
  optsValue: string | null | undefined,
  envName: string,
  label: string,
): string {
  let provided = optsValue ?? process.env[envName] ?? null
  // Fallback: read directly from .env file if process.env is empty
  if (!provided) {
    provided = readEnvKeyFromFile(envName)
  }
  if (isUsableKey(provided)) {
    return provided
  }
  const generated = crypto.randomBytes(32).toString("base64url")
  const persisted = persistEnvKey(envName, generated)
  console.warn(
    `\n${"=".repeat(70)}` +
    `\n  ${envName} not set — auto-generated and saved to .env:\n` +
    `\n    ${persisted}\n` +
    `\n  It will be loaded automatically on next start.` +
    `\n  To use your own:` +
    `\n    new KeyGuardConfig({ ${label}: 'your-key' })` +
    `\n${"=".repeat(70)}`
  )
  return persisted
}

export class KeyGuardConfig {
  readonly databaseUrl: string
  readonly redisUrl: string | null
  readonly secretKey: string
  readonly adminKey: string
  readonly defaultRateLimitPerMinute: number
  readonly rateLimitBackend: "sliding-window" | "token-bucket"
  readonly ipBlockThreshold: number
  readonly usageRetentionDays: number
  readonly isSqlite: boolean
  readonly isRedisEnabled: boolean
  readonly onAbuseThreshold?: (identifier: string, ipAddress: string) => void
  readonly onKeyExpiringSoon?: (key: ApiKeyRow, daysLeft: number) => void

  constructor(opts: KeyGuardConfigOptions = {}) {
    this.databaseUrl = opts.databaseUrl ?? "sqlite://keyguard.db"
    this.redisUrl = opts.redisUrl ?? null
    this.defaultRateLimitPerMinute = opts.defaultRateLimitPerMinute ?? 60
    this.ipBlockThreshold = opts.ipBlockThreshold ?? 100
    this.rateLimitBackend = opts.rateLimitBackend ?? "sliding-window"
    this.usageRetentionDays = opts.usageRetentionDays ?? 30
    this.onAbuseThreshold = opts.onAbuseThreshold
    this.onKeyExpiringSoon = opts.onKeyExpiringSoon

    this.secretKey = resolveKey(opts.secretKey, "KG_SECRET_KEY", "secretKey")
    this.adminKey = resolveKey(opts.adminKey, "KG_ADMIN_KEY", "adminKey")

    this.isSqlite = this.databaseUrl.startsWith("sqlite")
    this.isRedisEnabled = this.redisUrl !== null
  }
}
