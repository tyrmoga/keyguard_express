import * as assert from "assert"
import * as crypto from "crypto"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { execFile } from "child_process"
import { promisify } from "util"
import express from "express"
import { secondsUntilTime, clientIp, ipInCidr, checkIpAllowlist, isValidIpAllowlistJson, runDeferred } from "../utils"
import { AuthService } from "../services/auth.service"
import { MemoryRateLimitService } from "../services/memory-rate-limit.service"
import { redisSlidingWindowRateLimit } from "../services/redis-sliding-window"
import { requireHmac } from "../guards/hmac"
import { keyGuardMiddleware } from "../middleware"
import { createAdminRouter } from "../api/admin.router"

// ── secondsUntilTime ──

function testSecondsUntilTime(input: string, expH: number, expM: number) {
  const s = secondsUntilTime(input)
  const base = Date.now()
  const target = new Date(base + s * 1000 + 999)
  assert.strictEqual(target.getHours(), expH, `${input}: hours`)
  assert.strictEqual(target.getMinutes(), expM, `${input}: minutes`)
}
testSecondsUntilTime("11:59 PM", 23, 59)
testSecondsUntilTime("9:00 AM", 9, 0)
testSecondsUntilTime("1:30 AM", 1, 30)
testSecondsUntilTime("12:00 AM", 0, 0)
testSecondsUntilTime("12:00 PM", 12, 0)
testSecondsUntilTime("23:59", 23, 59)
testSecondsUntilTime("10:15 PM", 22, 15)
testSecondsUntilTime("2:45 PM", 14, 45)
console.log("PASS secondsUntilTime — all formats✓")

// Invalid input falls back to 3600s
const fallback = secondsUntilTime("not-a-time")
assert.ok(fallback >= 1 && fallback <= 86400, "fallback returns sane value")
console.log("PASS secondsUntilTime — fallback on invalid✓")

// ── clientIp ──

function mockReq(ip: string | undefined, forwarded: string | undefined, remote: string, trustProxy = false): any {
  return {
    ip,
    app: { get: () => trustProxy },
    headers: forwarded ? { "x-forwarded-for": forwarded } : {},
    socket: { remoteAddress: remote },
  }
}
assert.strictEqual(clientIp(mockReq("1.2.3.4", undefined, "5.6.7.8")), "1.2.3.4", "req.ip (no trust proxy)")
assert.strictEqual(clientIp(mockReq("9.10.11.12", "1.1.1.1", "5.6.7.8", true)), "9.10.11.12", "req.ip wins over forged x-forwarded-for")
assert.strictEqual(clientIp(mockReq(undefined, "9.10.11.12", "5.6.7.8", true)), "5.6.7.8", "xff ignored without resolved req.ip")
assert.strictEqual(clientIp(mockReq(undefined, undefined, "5.6.7.8")), "5.6.7.8", "socket fallback")
assert.strictEqual(clientIp(mockReq(undefined, undefined, "")), "unknown", "unknown fallback")
console.log("PASS clientIp✓")

// ── IP allowlist ──
assert.strictEqual(ipInCidr("1.2.3.4", "bad/0"), false, "malformed CIDR rejected")
assert.strictEqual(ipInCidr("10.1.2.3", "10.0.0.0/8"), true, "IPv4 CIDR match")
assert.strictEqual(ipInCidr("1.2.3.4", "10.0.0.0/8"), false, "IPv4 CIDR miss")
assert.strictEqual(ipInCidr("::ffff:127.0.0.1", "127.0.0.1"), true, "IPv4-mapped address matches IPv4")
assert.strictEqual(ipInCidr("2001:db8::1", "2001:db8::/32"), true, "IPv6 CIDR match")
assert.strictEqual(ipInCidr("2001:db9::1", "2001:db8::/32"), false, "IPv6 CIDR miss")
assert.strictEqual(checkIpAllowlist("1.2.3.4", "[]"), false, "empty allowlist fails closed")
assert.strictEqual(checkIpAllowlist("1.2.3.4", "{}"), false, "non-array allowlist fails closed")
assert.strictEqual(checkIpAllowlist("1.2.3.4", '["garbage/0"]'), false, "malformed allowlist entry fails closed")
assert.strictEqual(checkIpAllowlist("10.0.0.1", '["10.0.0.0/8"]'), true, "allowed IP accepted")
assert.strictEqual(checkIpAllowlist("1.2.3.4", '["10.0.0.0/8"]'), false, "blocked IP rejected")
assert.strictEqual(isValidIpAllowlistJson("[]"), false, "empty JSON array rejected")
assert.strictEqual(isValidIpAllowlistJson('["10.0.0.0/8"]'), true, "valid allowlist JSON accepted")
console.log("PASS IP allowlist✓")

// ── HMAC ──
function hmacRequest(body: any, nonce: string, signature?: string) {
  const ts = Math.floor(Date.now() / 1000)
  const secret = "hmac-test-secret"
  const payload = `${ts}.${nonce}.POST./webhook.${JSON.stringify(body)}`
  const sig = signature ?? crypto.createHmac("sha256", secret).update(payload).digest("hex")
  const state = { statusCode: 200, body: undefined as any, nextCalled: false }
  const req: any = {
    headers: { "x-signature": sig, "x-timestamp": String(ts), "x-nonce": nonce },
    method: "POST",
    path: "/webhook",
    body,
  }
  const res: any = {
    status(code: number) { state.statusCode = code; return res },
    json(data: any) { state.body = data; return res },
  }
  requireHmac({ secret })(req, res, () => { state.nextCalled = true })
  return state
}
assert.strictEqual(hmacRequest({ a: 1 }, "hmac-bad-then-good", "0".repeat(64)).nextCalled, false, "bad signature rejected")
assert.strictEqual(hmacRequest({ a: 1 }, "hmac-bad-then-good").nextCalled, true, "invalid request does not burn nonce")
assert.strictEqual(hmacRequest({ a: 1 }, "hmac-bad-then-good").nextCalled, false, "replayed nonce rejected")
console.log("PASS HMAC✓")

// ── AuthService ──

const auth = new AuthService("test-pepper")
const [rawKey, keyHash, keySalt, stretchedHash] = auth.generateApiKey("kg_test_")
assert.ok(rawKey.startsWith("kg_test_"), "key prefix")
assert.strictEqual(keyHash, auth.hashKey(rawKey), "SHA-256 hash matches")
assert.ok(keySalt.length > 0, "salt generated")
assert.ok(stretchedHash.length > 0, "stretched hash generated")
assert.strictEqual(stretchedHash, auth.stretchKey(rawKey, keySalt), "stretched hash deterministic")
assert.notStrictEqual(stretchedHash, keyHash, "stretched != SHA-256")
console.log("PASS AuthService — generateApiKey✓")

// Determinism
const h1 = auth.hashKey("same-key")
const h2 = auth.hashKey("same-key")
assert.strictEqual(h1, h2, "hashKey deterministic")
console.log("PASS AuthService — hashKey deterministic✓")

// ── MemoryRateLimitService ──

async function testMemoryRateLimit() {
  const limiter = new MemoryRateLimitService()

  // First request should be allowed
  const r1 = await limiter.isRateLimited("test-key", 3, 60)
  assert.strictEqual(r1.limited, false)
  assert.strictEqual(r1.remaining, 2)

  // Second
  const r2 = await limiter.isRateLimited("test-key", 3, 60)
  assert.strictEqual(r2.limited, false)
  assert.strictEqual(r2.remaining, 1)

  // Third
  const r3 = await limiter.isRateLimited("test-key", 3, 60)
  assert.strictEqual(r3.limited, false)
  assert.strictEqual(r3.remaining, 0)

  // Fourth — should be limited
  const r4 = await limiter.isRateLimited("test-key", 3, 60)
  assert.strictEqual(r4.limited, true)
  assert.strictEqual(r4.remaining, 0)

  // Different key not affected
  const r5 = await limiter.isRateLimited("other-key", 3, 60)
  assert.strictEqual(r5.limited, false)
  assert.strictEqual(r5.remaining, 2)

  // Block / unblock
  assert.strictEqual(await limiter.isBlocked("some-ip"), false)
  await limiter.block("some-ip", 1)
  assert.strictEqual(await limiter.isBlocked("some-ip"), true)

  // Abuse tracking
  assert.strictEqual(await limiter.isBlocked("abuser"), false)
  for (let i = 0; i < 105; i++) {
    await limiter.trackIpAbuse("abuser", 100)
  }
  assert.strictEqual(await limiter.isBlocked("abuser"), true)

  // Cleanup must keep timestamps that are still inside a long window
  const longLimiter = new MemoryRateLimitService()
  const realNow = Date.now
  await longLimiter.isRateLimited("long-window", 1, 3600)
  Date.now = () => realNow() + 200_000
  longLimiter.cleanup()
  Date.now = realNow
  assert.strictEqual((await longLimiter.isRateLimited("long-window", 1, 3600)).limited, true, "cleanup keeps timestamps within long window")
  longLimiter.stopCleanup()

  // Redis limiter performs one atomic script evaluation per request
  let evalCalls = 0
  const fakeRedis: any = {
    eval: async (...args: any[]) => { evalCalls++; assert.strictEqual(args[1], 1, "one Redis key"); return [1, 4] },
  }
  const redisResult = await redisSlidingWindowRateLimit(fakeRedis, "key", 5, 60)
  assert.deepStrictEqual(redisResult, { limited: false, remaining: 4 })
  assert.strictEqual(evalCalls, 1, "single EVAL call")

  limiter.stopCleanup()
  console.log("PASS MemoryRateLimitService✓")
}

function mockRes() {
  const state: any = { statusCode: 200, headers: {}, body: undefined }
  const res: any = {
    status(code: number) { state.statusCode = code; return res },
    json(body: any) { state.body = body; return res },
    send(body: any) { state.body = body; return res },
    set(key: string, value: string) { state.headers[key] = value; return res },
  }
  return { res, state }
}

function makeMiddlewareKg(overrides: any = {}) {
  const calls: any = { logUsage: [], updateUsageLog: [], updateLastUsed: 0, expiring: 0, abuse: 0 }
  const key = {
    id: "key-1", org_id: "org-1", label: "test", prefix: "kg_", key_hash: "h",
    is_active: true, scopes: '["read"]', rate_limit_per_minute: 60, monthly_limit: null,
    created_at: null, expires_at: null, last_used_at: null, rotates_to_id: null,
    key_salt: null, key_hash_stretched: null, allowed_ips: null,
    ...(overrides.key ?? {}),
  }
  const db: any = {
    findApiKeyByHash: async () => key,
    getOrganization: async () => ({ id: "org-1", name: "Org", status: "active", created_at: null }),
    getRouteLimit: async () => undefined,
    getMonthlyUsage: async () => overrides.monthlyUsage ?? 0,
    logUsage: async (...args: any[]) => { calls.logUsage.push(args); return "placeholder-1" },
    updateUsageLog: async (...args: any[]) => { calls.updateUsageLog.push(args) },
    updateLastUsed: async () => { calls.updateLastUsed++ },
  }
  const rateLimiting: any = {
    isBlocked: overrides.isBlocked ?? (async () => false),
    trackIpAbuse: async () => { calls.abuse++ },
    isRateLimited: overrides.isRateLimited ?? (async () => ({ limited: false, remaining: 59 })),
    block: async () => {},
  }
  const config: any = {
    ipBlockThreshold: 100,
    onAbuseThreshold: overrides.onAbuseThreshold,
    onKeyExpiringSoon: overrides.onKeyExpiringSoon,
  }
  const kg: any = {
    db, rateLimiting, config,
    auth: { hashKey: () => "h", stretchKey: () => "s" },
  }
  return { kg, calls, key }
}

function middlewareReq(p: string, ip = "1.2.3.4") {
  return {
    path: p, method: "GET", ip,
    headers: { "x-api-key": "raw-key" },
    socket: { remoteAddress: ip },
  } as any
}

async function testMiddleware() {
  const delay = () => new Promise((r) => setTimeout(r, 15))

  // Expiry alert fires once per key per day
  {
    const { kg, calls } = makeMiddlewareKg({
      key: { id: "expiring-1", expires_at: new Date(Date.now() + 5 * 86400000).toISOString() },
      onKeyExpiringSoon: () => { calls.expiring++ },
    })
    const mw = keyGuardMiddleware(kg, "/api")
    for (let i = 0; i < 2; i++) {
      const { res } = mockRes()
      await new Promise<void>((resolve) => mw(middlewareReq("/api/expiring"), res, () => resolve()))
    }
    await delay()
    assert.strictEqual(calls.expiring, 1, "expiry alert throttled")
  }

  // Rate-limited request updates the monthly placeholder instead of inserting another row
  {
    const { kg, calls } = makeMiddlewareKg({
      key: { id: "monthly-1", monthly_limit: 100 },
      monthlyUsage: 1,
      isRateLimited: async () => ({ limited: true, remaining: 0 }),
    })
    const mw = keyGuardMiddleware(kg, "/api")
    const { res, state } = mockRes()
    await new Promise<void>((resolve) => { mw(middlewareReq("/api/monthly"), res, () => resolve()); setTimeout(resolve, 30) })
    await delay()
    assert.strictEqual(state.statusCode, 429, "rate-limited monthly request returns 429")
    assert.strictEqual(calls.logUsage.length, 1, "no duplicate usage row")
    assert.strictEqual(calls.updateUsageLog.length, 1, "placeholder updated")
    assert.deepStrictEqual(calls.updateUsageLog[0].slice(0, 2), ["placeholder-1", 429])
  }

  // Path-scoped block is enforced before authentication
  {
    const { kg } = makeMiddlewareKg({
      isBlocked: async (id: string) => id === "ip_limit:1.2.3.4:/api/blocked",
    })
    const mw = keyGuardMiddleware(kg, "/api")
    const { res, state } = mockRes()
    let nextCalled = false
    mw(middlewareReq("/api/blocked"), res, () => { nextCalled = true })
    await delay()
    assert.strictEqual(state.statusCode, 403, "path block returns 403")
    assert.strictEqual(nextCalled, false, "path block stops request")
  }

  console.log("PASS middleware✓")
}

async function testDeferredErrors() {
  const original = console.error
  let errors = 0
  console.error = () => { errors++ }
  try {
    runDeferred(() => { throw new Error("sync failure") })
    runDeferred(() => Promise.reject(new Error("async failure")))
    await new Promise((r) => setTimeout(r, 20))
  } finally {
    console.error = original
  }
  assert.strictEqual(errors, 2, "deferred sync and async errors are contained")
  console.log("PASS deferred errors✓")
}

async function testAdminRouter() {
  const adminKey = "test-admin-key-1234567890"
  const orgToken = "org-admin-token-1234567890"
  const tokenHash = crypto.createHash("sha256").update(orgToken).digest("hex")
  const oldAId = "11111111-1111-4111-8111-111111111111"
  const targetBId = "22222222-2222-4222-8222-222222222222"
  const keys: Record<string, any> = {
    [oldAId]: { id: oldAId, org_id: "orgA", label: "alpha", rotates_to_id: null },
    [targetBId]: { id: targetBId, org_id: "orgB", label: "beta-SECRET" },
  }
  const rotations: any[] = []
  const db: any = {
    findAdminTokenByHash: async (h: string) => h === tokenHash
      ? { id: "tok-1", label: "org", token_hash: h, role: "org_admin", org_id: "orgA", is_active: true, created_at: null, last_used_at: null }
      : undefined,
    getApiKey: async (id: string) => keys[id],
    setRotation: async (...args: any[]) => { rotations.push(args) },
    logAdminAction: async () => {},
    updateAdminTokenLastUsed: async () => {},
    findOrganizationByName: async () => { throw new Error("database unavailable") },
  }
  const kg: any = { config: { adminKey }, db }
  const app = express()
  app.use(express.json())
  app.use("/admin", createAdminRouter(kg))
  await new Promise<void>((resolve) => {
    const server = app.listen(0, "127.0.0.1", async () => {
      const port = (server.address() as any).port
      try {
        const rotate = await fetch(`http://127.0.0.1:${port}/admin/keys/${oldAId}/rotate`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-key": orgToken },
          body: JSON.stringify({ target_key_id: targetBId }),
        })
        assert.strictEqual(rotate.status, 404, "cross-org rotation rejected")
        assert.strictEqual(rotations.length, 0, "cross-org rotation not stored")

        const originalError = console.error
        console.error = () => {}
        try {
          const failed = await fetch(`http://127.0.0.1:${port}/admin/keys`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-admin-key": adminKey },
            body: JSON.stringify({ org_name: "Org", label: "key" }),
          })
          assert.strictEqual(failed.status, 500, "async admin error returns 500")
          assert.deepStrictEqual(await failed.json(), { detail: "Internal server error." })
        } finally {
          console.error = originalError
        }
      } finally {
        server.close()
      }
      resolve()
    })
  })
  console.log("PASS admin router✓")
}

async function testConfigPersistence() {
  const execFileAsync = promisify(execFile)
  const tsx = path.resolve("node_modules/.bin/tsx")
  const configPath = path.resolve("src/config.ts")
  const script = `import { KeyGuardConfig } from ${JSON.stringify(configPath)}; const c = new KeyGuardConfig(); console.log(JSON.stringify({ secret: c.secretKey, admin: c.adminKey }));`
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.KG_SECRET_KEY
  delete env.KG_ADMIN_KEY
  const parseOut = (stdout: string) => JSON.parse(stdout.trim().split("\n").pop()!)

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kg-config-"))
  try {
    const envPath = path.join(tmp, ".env")
    fs.writeFileSync(envPath, 'KG_SECRET_KEY="quoted-secret-value-with-enough-length-123"\n', { mode: 0o600 })
    fs.chmodSync(envPath, 0o644)
    const { stdout } = await execFileAsync(tsx, ["-e", script], { cwd: tmp, env, encoding: "utf8" })
    const out = parseOut(stdout)
    assert.strictEqual(out.secret, "quoted-secret-value-with-enough-length-123", "quoted .env value parsed consistently")
    assert.ok(out.admin.length >= 20, "missing admin key generated")
    assert.strictEqual(fs.statSync(envPath).mode & 0o777, 0o600, ".env permissions tightened")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "kg-config-race-"))
  try {
    const run = () => execFileAsync(tsx, ["-e", script], { cwd: tmp2, env, encoding: "utf8" })
    const [a, b] = await Promise.all([run(), run()])
    assert.deepStrictEqual(parseOut(a.stdout), parseOut(b.stdout), "concurrent first starts resolve one key set")
    assert.strictEqual(fs.statSync(path.join(tmp2, ".env")).mode & 0o777, 0o600, "generated .env is 0600")
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true })
  }
  console.log("PASS config persistence✓")
}

testMemoryRateLimit()
  .then(testDeferredErrors)
  .then(testMiddleware)
  .then(testAdminRouter)
  .then(testConfigPersistence)
  .then(() => {
    console.log("\nAll tests passed.")
    process.exit(0)
  }).catch((err) => {
    console.error("TEST FAILED:", err)
    process.exit(1)
  })
