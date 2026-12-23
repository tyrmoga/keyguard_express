import * as crypto from "crypto"
import * as fs from "fs"
import * as path from "path"
import { KeyGuardConfigOptions, ApiKeyRow } from "./types"

const INSECURE_KEYS = new Set(["super-secret-admin-key-change-me", "change-me", ""])
const ENV_PATH = path.resolve(process.cwd(), ".env")

function writeEnvVar(key: string, value: string): void {
  const line = `${key}=${value}\n`
  try {
    if (fs.existsSync(ENV_PATH)) {
      let content = fs.readFileSync(ENV_PATH, "utf-8")
      const regex = new RegExp(`^${key}=.*`, "m")
      if (regex.test(content)) {
        content = content.replace(regex, `${key}=${value}`)
      } else {
        content += content.endsWith("\n") ? line : `\n${line}`
      }
      fs.writeFileSync(ENV_PATH, content, "utf-8")
    } else {
      fs.mkdirSync(path.dirname(ENV_PATH), { recursive: true })
      fs.writeFileSync(ENV_PATH, `# KeyGuard auto-generated keys — keep this file secure\n${line}`, "utf-8")
    }
  } catch {
    // best-effort; if .env can't be written, the key is still valid in-memory this session
  }
}

function resolveKey(
  optsValue: string | null | undefined,
  envName: string,
  label: string,
): string {
  let provided = optsValue ?? process.env[envName] ?? null
  // Fallback: read directly from .env file if process.env is empty
  if (!provided && fs.existsSync(ENV_PATH)) {
    const match = fs.readFileSync(ENV_PATH, "utf-8").match(new RegExp(`^${envName}=(.+)$`, "m"))
    if (match) provided = match[1].trim()
  }
  if (provided && !INSECURE_KEYS.has(provided) && provided.length >= 20) {
    return provided
  }
  const generated = crypto.randomBytes(32).toString("base64url")
  writeEnvVar(envName, generated)
  console.warn(
    `\n${"=".repeat(70)}` +
    `\n  ${envName} not set — auto-generated and saved to .env:\n` +
    `\n    ${generated}\n` +
    `\n  It will be loaded automatically on next start.` +
    `\n  To use your own:` +
    `\n    new KeyGuardConfig({ ${label}: 'your-key' })` +
    `\n${"=".repeat(70)}`
  )
  return generated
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
