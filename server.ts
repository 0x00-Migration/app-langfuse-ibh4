/**
 * Langfuse 本地化迁移 —— Dopame/acde 应用后端
 *
 * 职责：
 *  1. 首次启动把随包的 linux/amd64 运行时解包到应用数据目录；
 *  2. 启动并接管 PostgreSQL、Redis、MinIO、ClickHouse、Langfuse web 与 worker；
 *  3. 执行 Prisma / ClickHouse 迁移（迁移只跑一次，数据目录持久化）；
 *  4. 同源反向代理 Langfuse Next.js 页面和 API（窗口始终留在同一个 document）；
 *  5. 启动页轮询进度，就绪后用 document.write 接管页面，不触发顶层导航；
 *  6. 注入“上报测试调用链 / 项目密钥”小工具，并注册 acde:actions。
 */

import { spawn, type ChildProcess } from "node:child_process"
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

// ---------- 常量 ----------

const LANGFUSE_VERSION = "4.92.0"
const HERE = ((import.meta as any).dir as string) || dirname((import.meta as any).filename || ".")
const CWD = process.cwd()

const DATA = process.env.ACDE_APP_DATA || join(homedir(), ".local/share/acde/apps/langfuse")
const ARCHIVE = process.env.LF_RUNTIME_ARCHIVE || findRuntimeArchive()
const RT = process.env.LF_RUNTIME_DIR || join(DATA, "runtime", "rootfs")

const PORTS = {
  pg: Number(process.env.LF_PG_PORT || 55432),
  redis: Number(process.env.LF_REDIS_PORT || 56379),
  minio: Number(process.env.LF_MINIO_PORT || 59000),
  minioConsole: Number(process.env.LF_MINIO_CONSOLE_PORT || 59001),
  chHttp: Number(process.env.LF_CH_HTTP_PORT || 58123),
  chNative: Number(process.env.LF_CH_NATIVE_PORT || 58124),
  chInterserver: Number(process.env.LF_CH_INTERSERVER_PORT || 59010),
  web: Number(process.env.LF_WEB_PORT || 3300),
}

const DIRS = {
  pg: join(DATA, "pg"),
  redis: join(DATA, "redis"),
  minio: join(DATA, "minio"),
  ch: join(DATA, "ch"),
  logs: join(DATA, "logs"),
  run: join(DATA, "run"),
  tmp: join(DATA, "tmp"),
  home: join(DATA, "home"),
}

const INIT_USER_EMAIL = "admin@langfuse.local"
const INIT_USER_PASSWORD = "Langfuse123!"
const INIT_USER_NAME = "Admin"
const PROJECT_NAME = "Demo"

type Phase = "starting" | "runtime" | "services" | "migrate" | "web" | "ready" | "error"

interface Secrets {
  nextAuthSecret: string
  salt: string
  encryptionKey: string
  pgPassword: string
  clickhousePassword: string
  minioPassword: string
  orgId: string
  projectId: string
  publicKey: string
  secretKey: string
}

const state = {
  phase: "starting" as Phase,
  message: "准备中",
  error: "",
  startedAt: Date.now(),
  readyAt: 0,
  timings: {} as Record<string, number>,
  logs: [] as string[],
}

const children = new Map<string, { child: ChildProcess; owned: boolean }>()
let secrets: Secrets
let starting: Promise<void> | null = null
let readyResolve: (() => void) | null = null
const readyPromise = new Promise<void>((resolve) => {
  readyResolve = resolve
})

// ---------- 日志与状态 ----------

function log(line: string) {
  const text = `[${new Date().toISOString()}] ${line}`
  state.logs.push(text)
  if (state.logs.length > 400) state.logs.splice(0, state.logs.length - 400)
  if (process.env.LF_VERBOSE === "1") console.log(text)
}

function timing(name: string, ms: number) {
  state.timings[name] = ms
}

function setPhase(phase: Phase, message: string) {
  state.phase = phase
  state.message = message
  log(`${phase}: ${message}`)
}

function statusPayload() {
  return {
    phase: state.phase,
    message: state.message,
    error: state.error,
    ready: state.phase === "ready",
    startedAt: state.startedAt,
    readyAt: state.readyAt,
    elapsedMs: (state.readyAt || Date.now()) - state.startedAt,
    timings: state.timings,
    logs: state.logs.slice(-40),
    version: LANGFUSE_VERSION,
    admin: { email: INIT_USER_EMAIL, password: INIT_USER_PASSWORD },
    project: { id: secrets?.projectId ?? "", name: PROJECT_NAME },
  }
}

// ---------- 路径工具 ----------

function firstExisting(paths: string[]): string {
  for (const p of paths) {
    try {
      if (existsSync(p)) return p
    } catch {
      // ignore
    }
  }
  return ""
}

function findRuntimeArchive(): string {
  return firstExisting([
    join(HERE, "web", "runtime", "rootfs.tar.gz"),
    join(HERE, "public", "runtime", "rootfs.tar.gz"),
    join(HERE, "..", "web", "runtime", "rootfs.tar.gz"),
    join(HERE, "..", "public", "runtime", "rootfs.tar.gz"),
    join(CWD, "public", "runtime", "rootfs.tar.gz"),
    join(CWD, "web", "runtime", "rootfs.tar.gz"),
    join(CWD, "runtime", "rootfs.tar.gz"),
  ])
}

function runtimeMissing(): string {
  if (!existsSync(join(RT, "node", "bin", "node"))) {
    return `运行时未就绪：找不到 ${join(RT, "node", "bin", "node")}。请在仓库执行 scripts/fetch-runtime.sh 后重新构建。`
  }
  return ""
}

// ---------- 通用执行 ----------

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if (await fn()) return
    } catch {
      // retry
    }
    await sleep(400)
  }
  throw new Error(`等待${label}超时（${Math.round(timeoutMs / 1000)} 秒）`)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function pidFile(name: string): string {
  return join(DIRS.run, `${name}.pid`)
}

function writePid(name: string, pid: number) {
  writeFileSync(pidFile(name), String(pid))
}

function readPid(name: string): number {
  try {
    const value = Number(readFileSync(pidFile(name), "utf8").trim())
    return Number.isFinite(value) ? value : 0
  } catch {
    return 0
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port })
    const done = (value: boolean) => {
      socket.destroy()
      resolve(value)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
    setTimeout(() => done(false), 600)
  })
}

function spawnService(
  name: string,
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string>; owned?: boolean } = {},
): ChildProcess {
  mkdirSync(DIRS.logs, { recursive: true })
  mkdirSync(DIRS.run, { recursive: true })
  const logPath = join(DIRS.logs, `${name}.log`)
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? (process.env as Record<string, string>),
    stdio: ["ignore", "pipe", "pipe"],
  })
  const write = (chunk: Buffer) => {
    const text = chunk.toString()
    appendFileSync(logPath, text)
    for (const line of text.split("\n")) {
      if (line.trim()) log(`[${name}] ${line}`)
    }
  }
  child.stdout?.on("data", write)
  child.stderr?.on("data", write)
  child.on("exit", (code, signal) => {
    log(`[${name}] 退出 code=${code} signal=${signal}`)
    if (state.phase === "ready" && name !== "web") {
      // 服务异常退出时把状态置为错误，启动页可重试
      state.phase = "error"
      state.error = `${name} 已退出（code=${code} signal=${signal}）`
    }
  })
  if (child.pid) writePid(name, child.pid)
  children.set(name, { child, owned: options.owned !== false })
  return child
}

async function runOnce(
  name: string,
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<string> {
  log(`执行 ${name}: ${command} ${args.join(" ")}`)
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? (process.env as Record<string, string>),
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    const onData = (chunk: Buffer) => {
      const text = chunk.toString()
      output += text
      for (const line of text.split("\n")) {
        if (line.trim()) log(`[${name}] ${line}`)
      }
    }
    child.stdout?.on("data", onData)
    child.stderr?.on("data", onData)
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`${name} 超时`))
    }, options.timeoutMs ?? 600000)
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(output)
      else reject(new Error(`${name} 失败（code=${code}）\n${output.slice(-1500)}`))
    })
  })
}

// ---------- 运行时 ----------

async function ensureRuntime() {
  const started = Date.now()
  if (process.env.LF_RUNTIME_DIR && existsSync(process.env.LF_RUNTIME_DIR)) {
    const missing = runtimeMissing()
    if (missing) throw new Error(missing)
    setPhase("runtime", "使用本地运行时目录")
    return
  }
  const missing = runtimeMissing()
  if (!missing) return
  if (!ARCHIVE) throw new Error(missing)
  setPhase("runtime", "首次启动：解包随包运行时（约 2 GB，需要 30–90 秒）")
  mkdirSync(join(DATA, "runtime"), { recursive: true })
  const tmp = join(DATA, "runtime", "rootfs.tmp")
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  await runOnce("tar", "tar", ["-xzf", ARCHIVE, "-C", tmp, "--no-same-owner"], { timeoutMs: 900000 })
  rmSync(RT, { recursive: true, force: true })
  renameSync(tmp, RT)
  const stillMissing = runtimeMissing()
  if (stillMissing) throw new Error(stillMissing)
  timing("runtime", Date.now() - started)
  log(`运行时解包完成：${Math.round((Date.now() - started) / 1000)} 秒`)
}

// ---------- 密码与密钥 ----------

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex")
}

function loadSecrets(): Secrets {
  mkdirSync(DATA, { recursive: true })
  const file = join(DATA, "secrets.json")
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Secrets>
    const merged: Secrets = {
      nextAuthSecret: parsed.nextAuthSecret || randomHex(32),
      salt: parsed.salt || randomHex(16),
      encryptionKey: parsed.encryptionKey || randomHex(32),
      pgPassword: parsed.pgPassword || randomHex(16),
      clickhousePassword: parsed.clickhousePassword || randomHex(16),
      minioPassword: parsed.minioPassword || randomHex(16),
      orgId: parsed.orgId || "org-langfuse-local",
      projectId: parsed.projectId || "proj-langfuse-local",
      publicKey: parsed.publicKey || `pk-lf-${randomUUID()}`,
      secretKey: parsed.secretKey || `sk-lf-${randomUUID()}`,
    }
    writeFileSync(file, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 })
    return merged
  }
  const created: Secrets = {
    nextAuthSecret: randomHex(32),
    salt: randomHex(16),
    encryptionKey: randomHex(32),
    pgPassword: randomHex(16),
    clickhousePassword: randomHex(16),
    minioPassword: randomHex(16),
    orgId: "org-langfuse-local",
    projectId: "proj-langfuse-local",
    publicKey: `pk-lf-${randomUUID()}`,
    secretKey: `sk-lf-${randomUUID()}`,
  }
  writeFileSync(file, JSON.stringify(created, null, 2) + "\n", { mode: 0o600 })
  return created
}

function baseEnv(): Record<string, string> {
  const s = secrets
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    TELEMETRY_ENABLED: "false",
    LANGFUSE_ENABLE_EXPERIMENTAL_FEATURES: "false",
    NEXTAUTH_URL: "http://acde.local",
    NEXTAUTH_SECRET: s.nextAuthSecret,
    SALT: s.salt,
    ENCRYPTION_KEY: s.encryptionKey,
    DATABASE_URL: `postgresql://langfuse:${s.pgPassword}@127.0.0.1:${PORTS.pg}/langfuse`,
    DIRECT_URL: `postgresql://langfuse:${s.pgPassword}@127.0.0.1:${PORTS.pg}/langfuse`,
    CLICKHOUSE_URL: `http://127.0.0.1:${PORTS.chHttp}`,
    CLICKHOUSE_MIGRATION_URL: `clickhouse://langfuse:${s.clickhousePassword}@127.0.0.1:${PORTS.chNative}`,
    CLICKHOUSE_USER: "langfuse",
    CLICKHOUSE_PASSWORD: s.clickhousePassword,
    CLICKHOUSE_DB: "default",
    CLICKHOUSE_CLUSTER_ENABLED: "false",
    REDIS_HOST: "127.0.0.1",
    REDIS_PORT: String(PORTS.redis),
    REDIS_AUTH: "",
    LANGFUSE_S3_EVENT_UPLOAD_BUCKET: "langfuse",
    LANGFUSE_S3_EVENT_UPLOAD_REGION: "auto",
    LANGFUSE_S3_EVENT_UPLOAD_ACCESS_KEY_ID: "langfuse",
    LANGFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY: s.minioPassword,
    LANGFUSE_S3_EVENT_UPLOAD_ENDPOINT: `http://127.0.0.1:${PORTS.minio}`,
    LANGFUSE_S3_EVENT_UPLOAD_FORCE_PATH_STYLE: "true",
    LANGFUSE_S3_EVENT_UPLOAD_PREFIX: "events/",
    LANGFUSE_S3_MEDIA_UPLOAD_BUCKET: "langfuse",
    LANGFUSE_S3_MEDIA_UPLOAD_REGION: "auto",
    LANGFUSE_S3_MEDIA_UPLOAD_ACCESS_KEY_ID: "langfuse",
    LANGFUSE_S3_MEDIA_UPLOAD_SECRET_ACCESS_KEY: s.minioPassword,
    LANGFUSE_S3_MEDIA_UPLOAD_ENDPOINT: `http://127.0.0.1:${PORTS.minio}`,
    LANGFUSE_S3_MEDIA_UPLOAD_INTERNAL_ENDPOINT: `http://127.0.0.1:${PORTS.minio}`,
    LANGFUSE_S3_MEDIA_UPLOAD_FORCE_PATH_STYLE: "true",
    LANGFUSE_S3_MEDIA_UPLOAD_PREFIX: "media/",
    LANGFUSE_INIT_ORG_ID: s.orgId,
    LANGFUSE_INIT_ORG_NAME: "Langfuse",
    LANGFUSE_INIT_PROJECT_ID: s.projectId,
    LANGFUSE_INIT_PROJECT_NAME: PROJECT_NAME,
    LANGFUSE_INIT_PROJECT_PUBLIC_KEY: s.publicKey,
    LANGFUSE_INIT_PROJECT_SECRET_KEY: s.secretKey,
    LANGFUSE_INIT_USER_EMAIL: INIT_USER_EMAIL,
    LANGFUSE_INIT_USER_NAME: INIT_USER_NAME,
    LANGFUSE_INIT_USER_PASSWORD: INIT_USER_PASSWORD,
    PORT: String(PORTS.web),
    HOSTNAME: "127.0.0.1",
    HOME: DIRS.home,
    TMPDIR: DIRS.tmp,
  }
  const engine = prismaEngine()
  if (engine) env.PRISMA_QUERY_ENGINE_LIBRARY = engine
  return env
}

let prismaEngineCache = ""
function prismaEngine(): string {
  if (!prismaEngineCache) prismaEngineCache = findFile(join(RT, "app"), "libquery_engine-debian-openssl-3.0.x.so.node")
  return prismaEngineCache
}

function findFile(root: string, name: string): string {
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, entry.name)
      if (entry.isDirectory()) {
        const found = findFile(full, name)
        if (found) return found
      } else if (entry.name === name) {
        return full
      }
    }
  } catch {
    // ignore
  }
  return ""
}

// ---------- 服务 ----------

function pgPrefix(): string[] {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    return ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups"]
  }
  return []
}

/**
 * acdev test / 开发时后端以 root 运行，数据目录位于 0700 的临时 HOME 下。
 * PostgreSQL 不能以 root 运行，需要让 uid 65534 能穿过这些目录。
 */
function makeTraversable(path: string) {
  let current = path
  while (current && current !== "/") {
    try {
      const mode = statSync(current).mode & 0o777
      if ((mode & 0o001) === 0) chmodSync(current, mode | 0o011)
    } catch {
      // ignore
    }
    current = dirname(current)
  }
}

async function ensurePostgres() {
  const bin = join(RT, "postgres", "bin")
  const pgEnv = { ...(process.env as Record<string, string>), LD_LIBRARY_PATH: join(RT, "postgres", "lib") }
  mkdirSync(DIRS.pg, { recursive: true })
  mkdirSync(DIRS.run, { recursive: true })
  mkdirSync(DIRS.tmp, { recursive: true })
  if (pgPrefix().length) {
    makeTraversable(DATA)
    await runOnce("chown", "chown", ["-R", "65534:65534", DIRS.pg], { timeoutMs: 60000 })
    chmodSync(DIRS.pg, 0o700)
    chmodSync(DIRS.run, 0o777)
    chmodSync(DIRS.tmp, 0o777)
  }
  if (!existsSync(join(DIRS.pg, "PG_VERSION"))) {
    setPhase("services", "初始化 PostgreSQL 数据目录")
    rmSync(DIRS.pg, { recursive: true, force: true })
    mkdirSync(DIRS.pg, { recursive: true })
    if (pgPrefix().length) {
      await runOnce("chown", "chown", ["-R", "65534:65534", DIRS.pg], { timeoutMs: 60000 })
      chmodSync(DIRS.pg, 0o700)
    }
    await runOnce("initdb", pgPrefix()[0] || join(bin, "initdb"), pgPrefix()[0]
      ? [...pgPrefix().slice(1), join(bin, "initdb"), "-D", DIRS.pg, "-U", "langfuse", "--auth=trust", "--no-locale", "-E", "UTF8"]
      : ["-D", DIRS.pg, "-U", "langfuse", "--auth=trust", "--no-locale", "-E", "UTF8"], { timeoutMs: 300000, env: pgEnv })
  }
  if (!(await portOpen(PORTS.pg))) {
    // 上次异常退出（例如宿主/VM 直接关机）会留下 postmaster.pid；
    // 端口没开且进程已不存在时清掉它，否则 PostgreSQL 会拒绝启动。
    const lock = join(DIRS.pg, "postmaster.pid")
    if (existsSync(lock)) {
      let alive = false
      try {
        const pid = Number(readFileSync(lock, "utf8").split("\n")[0]?.trim())
        if (pid > 0) {
          try {
            process.kill(pid, 0)
            alive = true
          } catch (error: any) {
            alive = error?.code === "EPERM"
          }
        }
      } catch {
        // 文件读不了，按陈旧锁处理
      }
      if (!alive) {
        log("清理上次异常退出留下的 postmaster.pid")
        rmSync(lock, { force: true })
      }
    }
    setPhase("services", "启动 PostgreSQL")
    const args = [
      "-D", DIRS.pg,
      "-p", String(PORTS.pg),
      "-k", DIRS.run,
      "-c", "listen_addresses=127.0.0.1",
      "-c", "shared_buffers=128MB",
      "-c", "max_connections=100",
    ]
    const prefix = pgPrefix()
    if (prefix.length) spawnService("postgres", prefix[0], [...prefix.slice(1), join(bin, "postgres"), ...args], { env: pgEnv })
    else spawnService("postgres", join(bin, "postgres"), args, { env: pgEnv })
  } else {
    log("PostgreSQL 已在运行，复用")
  }
  await waitUntil(async () => {
    try {
      await runOnce("psql", join(bin, "psql"), ["-h", "127.0.0.1", "-p", String(PORTS.pg), "-U", "langfuse", "-d", "postgres", "-tAc", "select 1"], { timeoutMs: 15000, env: pgEnv })
      return true
    } catch {
      return false
    }
  }, 60000, "PostgreSQL 就绪")
  const db = await runOnce("psql", join(bin, "psql"), ["-h", "127.0.0.1", "-p", String(PORTS.pg), "-U", "langfuse", "-d", "postgres", "-tAc", "select 1 from pg_database where datname='langfuse'"], { timeoutMs: 20000, env: pgEnv })
  if (!db.trim()) {
    await runOnce("createdb", join(bin, "createdb"), ["-h", "127.0.0.1", "-p", String(PORTS.pg), "-U", "langfuse", "langfuse"], { timeoutMs: 60000, env: pgEnv })
  }
}

async function ensureRedis() {
  mkdirSync(DIRS.redis, { recursive: true })
  if (await portOpen(PORTS.redis)) {
    log("Redis 已在运行，复用")
    return
  }
  setPhase("services", "启动 Redis")
  spawnService("redis", join(RT, "redis", "redis-server"), [
    "--port", String(PORTS.redis),
    "--bind", "127.0.0.1",
    "--save", "",
    "--appendonly", "no",
    "--dir", DIRS.redis,
  ])
  await waitUntil(() => portOpen(PORTS.redis), 20000, "Redis 就绪")
}

async function ensureMinio() {
  mkdirSync(DIRS.minio, { recursive: true })
  if (await portOpen(PORTS.minio)) {
    log("MinIO 已在运行，复用")
    return
  }
  setPhase("services", "启动 MinIO")
  const env = { ...(process.env as Record<string, string>), MINIO_ROOT_USER: "langfuse", MINIO_ROOT_PASSWORD: secrets.minioPassword }
  spawnService("minio", join(RT, "minio"), [
    "server",
    "--address", `127.0.0.1:${PORTS.minio}`,
    "--console-address", `127.0.0.1:${PORTS.minioConsole}`,
    DIRS.minio,
  ], { env })
  await waitUntil(() => portOpen(PORTS.minio), 30000, "MinIO 就绪")
  await ensureBucket()
}

async function clickhouseConfig() {
  mkdirSync(join(DIRS.ch, "data"), { recursive: true })
  mkdirSync(join(DIRS.ch, "logs"), { recursive: true })
  const passwordHash = createHash("sha256").update(secrets.clickhousePassword).digest("hex")
  writeFileSync(join(DIRS.ch, "config.xml"), `<clickhouse>
  <logger>
    <level>warning</level>
    <log>${join(DIRS.ch, "logs", "clickhouse-server.log")}</log>
    <errorlog>${join(DIRS.ch, "logs", "clickhouse-server.err.log")}</errorlog>
    <size>50M</size>
    <count>2</count>
  </logger>
  <http_port>${PORTS.chHttp}</http_port>
  <tcp_port>${PORTS.chNative}</tcp_port>
  <interserver_http_port>${PORTS.chInterserver}</interserver_http_port>
  <listen_host>127.0.0.1</listen_host>
  <path>${join(DIRS.ch, "data")}/</path>
  <tmp_path>${join(DIRS.ch, "data", "tmp")}/</tmp_path>
  <user_files_path>${join(DIRS.ch, "data", "user_files")}/</user_files_path>
  <format_schema_path>${join(DIRS.ch, "data", "format_schemas")}/</format_schema_path>
  <users_config>${join(DIRS.ch, "users.xml")}</users_config>
  <default_profile>default</default_profile>
  <default_database>default</default_database>
  <mlock_executable>false</mlock_executable>
  <mark_cache_size>268435456</mark_cache_size>
  <max_server_memory_usage>4294967296</max_server_memory_usage>
  <timezone>Asia/Shanghai</timezone>
</clickhouse>
`)
  writeFileSync(join(DIRS.ch, "users.xml"), `<clickhouse>
  <profiles><default><max_memory_usage>3221225472</max_memory_usage><max_threads>4</max_threads><load_balancing>random</load_balancing></default></profiles>
  <users>
    <langfuse>
      <password_sha256_hex>${passwordHash}</password_sha256_hex>
      <networks><ip>::/0</ip></networks>
      <profile>default</profile>
      <quota>default</quota>
      <access_management>1</access_management>
    </langfuse>
  </users>
  <quotas><default><interval><duration>3600</duration></interval></default></quotas>
</clickhouse>
`)
}

async function ensureClickhouse() {
  await clickhouseConfig()
  if (await portOpen(PORTS.chHttp)) {
    log("ClickHouse 已在运行，复用")
    return
  }
  setPhase("services", "启动 ClickHouse")
  spawnService("clickhouse", join(RT, "clickhouse"), ["server", "--config-file", join(DIRS.ch, "config.xml")])
  await waitUntil(() => portOpen(PORTS.chHttp), 60000, "ClickHouse 就绪")
}

async function ensureBucket() {
  const body = ""
  const payloadHash = createHash("sha256").update(body).digest("hex")
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "")
  const dateStamp = amzDate.slice(0, 8)
  const host = `127.0.0.1:${PORTS.minio}`
  const canonical = `PUT\n/langfuse\n\nhost:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n\nhost;x-amz-content-sha256;x-amz-date\n${payloadHash}`
  const scope = `${dateStamp}/us-east-1/s3/aws4_request`
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${createHash("sha256").update(canonical).digest("hex")}`
  const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest()
  const kDate = hmac(`AWS4${secrets.minioPassword}`, dateStamp)
  const kRegion = hmac(kDate, "us-east-1")
  const kService = hmac(kRegion, "s3")
  const kSigning = hmac(kService, "aws4_request")
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex")
  const authorization = `AWS4-HMAC-SHA256 Credential=langfuse/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`
  try {
    const res = await fetch(`http://${host}/langfuse`, {
      method: "PUT",
      headers: {
        host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        authorization,
      },
    })
    if (res.status !== 200 && res.status !== 409) log(`创建 MinIO bucket 返回 ${res.status}`)
  } catch (error) {
    log(`创建 MinIO bucket 失败：${String(error)}`)
  }
}

async function runMigrations() {
  const stamp = join(DIRS.run, `migrated-${LANGFUSE_VERSION}`)
  if (existsSync(stamp)) {
    log("迁移已完成，跳过")
    return
  }
  setPhase("migrate", "执行数据库迁移（首次约 20–60 秒）")
  const app = join(RT, "app")
  const env = baseEnv()
  // 只把 migrate 暴露到独立目录，避免镜像里的 sed/head 等工具遮蔽宿主机工具
  mkdirSync(join(DATA, "bin"), { recursive: true })
  const migrateSrc = firstExisting([join(RT, "usr", "bin", "migrate"), join(RT, "bin", "migrate")])
  if (migrateSrc) {
    const migrateDst = join(DATA, "bin", "migrate")
    rmSync(migrateDst, { force: true })
    copyFileSync(migrateSrc, migrateDst)
    chmodSync(migrateDst, 0o755)
  }
  env.PATH = `${join(RT, "node", "bin")}:${join(DATA, "bin")}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`
  const prisma = join(RT, "prisma", "build", "index.js")
  const schemaEngine = firstExisting([
    join(RT, "prisma", "node_modules", "@prisma", "engines", "schema-engine-debian-openssl-3.0.x"),
    join(RT, "prisma", "node_modules", "@prisma", "engines", "schema-engine-rhel-openssl-3.0.x"),
  ])
  if (schemaEngine) env.PRISMA_SCHEMA_ENGINE_BINARY = schemaEngine
  const queryEngine = findFile(join(RT, "prisma", "node_modules", "@prisma", "engines"), "libquery_engine-rhel-openssl-3.0.x.so.node")
    || findFile(join(RT, "prisma", "node_modules", "@prisma", "engines"), "libquery_engine-debian-openssl-3.0.x.so.node")
  if (queryEngine) env.PRISMA_QUERY_ENGINE_LIBRARY = queryEngine
  await runOnce("prisma-db-execute", join(RT, "node", "bin", "node"), [
    prisma, "db", "execute", "--url", env.DIRECT_URL, "--file", "./packages/shared/scripts/cleanup.sql",
  ], { cwd: app, env, timeoutMs: 300000 })
  await runOnce("prisma-migrate", join(RT, "node", "bin", "node"), [
    prisma, "migrate", "deploy", "--schema=./packages/shared/prisma/schema.prisma",
  ], { cwd: app, env, timeoutMs: 600000 })
  await runOnce("clickhouse-migrate", "sh", ["-c", "sh ./clickhouse/scripts/up.sh"], {
    cwd: join(app, "packages", "shared"),
    env,
    timeoutMs: 600000,
  })
  writeFileSync(stamp, new Date().toISOString() + "\n")
}

async function ensureWeb() {
  const health = `http://127.0.0.1:${PORTS.web}/api/public/health`
  try {
    const res = await fetch(health)
    if (res.ok) {
      log("Langfuse web 已在运行，复用")
      return
    }
  } catch {
    // start
  }
  setPhase("web", "启动 Langfuse Web 与 Worker")
  const app = join(RT, "app")
  const env = baseEnv()
  spawnService("web", join(RT, "node", "bin", "node"), [join(app, "web", "server.js")], { cwd: app, env })
  await waitUntil(async () => {
    try {
      const res = await fetch(health)
      return res.ok
    } catch {
      return false
    }
  }, 120000, "Langfuse Web 就绪")

  const workerPid = readPid("worker")
  if (workerPid && isAlive(workerPid)) {
    log("Langfuse worker 已在运行，复用")
  } else {
    spawnService("worker", join(RT, "node", "bin", "node"), [join(app, "worker", "dist", "index.js")], { cwd: app, env })
  }
}

async function startAll() {
  state.phase = "starting"
  state.message = "准备中"
  state.error = ""
  state.startedAt = Date.now()
  state.readyAt = 0
  state.timings = {}
  state.logs = []
  try {
    mkdirSync(DATA, { recursive: true })
    for (const dir of Object.values(DIRS)) mkdirSync(dir, { recursive: true })
    secrets = loadSecrets()
    await ensureRuntime()
    const t1 = Date.now()
    await ensurePostgres()
    await ensureRedis()
    await ensureMinio()
    await ensureClickhouse()
    timing("services", Date.now() - t1)
    const t2 = Date.now()
    await runMigrations()
    timing("migrate", Date.now() - t2)
    const t3 = Date.now()
    await ensureWeb()
    timing("web", Date.now() - t3)
    state.readyAt = Date.now()
    setPhase("ready", "Langfuse 已就绪")
    readyResolve?.()
  } catch (error) {
    state.phase = "error"
    state.error = error instanceof Error ? error.message : String(error)
    log(`启动失败：${state.error}`)
    throw error
  }
}

function ensureStarted(): Promise<void> {
  if (state.phase === "ready") return Promise.resolve()
  if (!starting) {
    starting = startAll().catch((error) => {
      starting = null
      throw error
    })
  }
  return starting
}

async function ensureReady(timeoutMs = 180000): Promise<void> {
  if (state.phase === "ready") return
  await Promise.race([
    (async () => {
      await ensureStarted()
      await readyPromise
    })(),
    waitUntil(() => state.phase === "ready", timeoutMs, "Langfuse 就绪"),
  ])
  if (state.phase !== "ready") throw new Error(state.error || "Langfuse 未就绪")
}

// ---------- 启动页 ----------

function startupHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Langfuse 正在启动</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: radial-gradient(circle at 20% 0%, #1e3a5f 0%, #0b1020 45%, #05070d 100%);
    color: #e8ecf6; font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif; }
  .card { width: min(720px, 92vw); padding: 36px 38px; border-radius: 20px;
    background: rgba(14, 20, 36, .82); border: 1px solid rgba(120, 170, 255, .18);
    box-shadow: 0 24px 80px rgba(0, 0, 0, .55); backdrop-filter: blur(14px); }
  h1 { margin: 0 0 6px; font-size: 26px; letter-spacing: .3px; }
  .sub { margin: 0 0 24px; color: #93a4c4; }
  .bar { height: 8px; border-radius: 999px; background: rgba(255,255,255,.08); overflow: hidden; }
  .bar > i { display: block; height: 100%; width: 6%; border-radius: 999px;
    background: linear-gradient(90deg, #4f8cff, #8b5cf6); transition: width .6s ease; }
  .row { display: flex; justify-content: space-between; margin: 12px 0 24px; color: #aab7d4; font-size: 13px; }
  .steps { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 22px; }
  .step { padding: 9px 6px; text-align: center; border-radius: 10px; font-size: 12px;
    color: #8797b8; background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.06); }
  .step.on { color: #dfe9ff; background: rgba(79,140,255,.18); border-color: rgba(79,140,255,.45); }
  .step.done { color: #9ee6c3; background: rgba(46, 204, 133, .1); border-color: rgba(46, 204, 133, .3); }
  pre { margin: 0; max-height: 180px; overflow: auto; padding: 12px 14px; border-radius: 12px;
    background: rgba(0,0,0,.35); color: #9fb0cf; font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; }
  .hint { margin-top: 18px; color: #93a4c4; font-size: 12px; }
  .hint code { color: #cfe0ff; }
  .error { margin: 14px 0 0; padding: 12px 14px; border-radius: 12px; display: none;
    background: rgba(255, 86, 86, .12); border: 1px solid rgba(255, 86, 86, .35); color: #ffb4b4; }
  .retry { margin-top: 12px; display: none; padding: 9px 16px; border-radius: 10px; border: 0; cursor: pointer;
    background: #4f8cff; color: white; font-weight: 600; }
</style>
</head>
<body>
<div class="card">
  <h1>Langfuse 正在启动</h1>
  <p class="sub">首次启动会解包运行时并初始化 PostgreSQL / ClickHouse / Redis / MinIO，请稍候。</p>
  <div class="bar"><i id="bar"></i></div>
  <div class="row"><span id="msg">准备中</span><span id="time">0 秒</span></div>
  <div class="steps">
    <div class="step" data-step="runtime">运行时</div>
    <div class="step" data-step="services">数据服务</div>
    <div class="step" data-step="migrate">数据库迁移</div>
    <div class="step" data-step="web">Web 与 Worker</div>
    <div class="step" data-step="ready">就绪</div>
  </div>
  <pre id="logs">等待日志…</pre>
  <div class="error" id="error"></div>
  <button class="retry" id="retry">重试启动</button>
  <p class="hint">就绪后默认管理员：<code>admin@langfuse.local</code> / <code>Langfuse123!</code>。也可以注册新账号。</p>
</div>
<script>
(function () {
  var order = ['runtime', 'services', 'migrate', 'web', 'ready'];
  var started = Date.now();
  function stepIndex(phase) { return Math.max(0, order.indexOf(phase)); }
  async function mount(html) {
    try { performance.mark('navigationStart', { startTime: 0 }); } catch (e) {}
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var base = doc.createElement('base');
    base.href = '/';
    if (doc.head) doc.head.insertBefore(base, doc.head.firstChild);
    for (var a = 0; a < doc.documentElement.attributes.length; a++) {
      var attr = doc.documentElement.attributes[a];
      document.documentElement.setAttribute(attr.name, attr.value);
    }
    document.documentElement.innerHTML = doc.documentElement.innerHTML;
    document.title = doc.title || 'Langfuse';
    for (var b = 0; b < doc.body.attributes.length; b++) {
      var bodyAttr = doc.body.attributes[b];
      document.body.setAttribute(bodyAttr.name, bodyAttr.value);
    }
    var scripts = Array.prototype.slice.call(document.querySelectorAll('script'));
    for (var i = 0; i < scripts.length; i++) {
      var old = scripts[i];
      var hasSrc = old.hasAttribute('src');
      if (hasSrc && old.hasAttribute('nomodule')) {
        old.remove();
        continue;
      }
      var s = document.createElement('script');
      for (var j = 0; j < old.attributes.length; j++) {
        var name = old.attributes[j].name;
        if (name === 'async' || name === 'defer') continue;
        s.setAttribute(name, old.attributes[j].value);
      }
      s.textContent = old.textContent;
      if (hasSrc) {
        s.async = false;
        var loaded = new Promise(function (resolve) {
          s.onload = resolve;
          s.onerror = resolve;
          setTimeout(resolve, 5000);
        });
        old.parentNode.replaceChild(s, old);
        await loaded;
      } else {
        old.parentNode.replaceChild(s, old);
      }
    }
  }
  async function tick() {
    try {
      var res = await fetch('/__lf/status', { cache: 'no-store' });
      var s = await res.json();
      document.getElementById('msg').textContent = s.message || s.phase;
      document.getElementById('time').textContent = Math.round((Date.now() - s.startedAt) / 1000) + ' 秒';
      var idx = stepIndex(s.phase);
      document.getElementById('bar').style.width = (s.phase === 'ready' ? 100 : Math.min(92, 8 + idx * 22)) + '%';
      var steps = document.querySelectorAll('.step');
      for (var i = 0; i < steps.length; i++) {
        var key = steps[i].getAttribute('data-step');
        var k = order.indexOf(key);
        steps[i].className = 'step' + (k < idx ? ' done' : '') + (k === idx ? ' on' : '');
      }
      document.getElementById('logs').textContent = (s.logs || []).join('\\n');
      if (s.error) {
        var box = document.getElementById('error');
        box.style.display = 'block';
        box.textContent = s.error;
        document.getElementById('retry').style.display = 'inline-block';
      }
      if (s.ready) {
        var page = await fetch('/__lf/app', { cache: 'no-store' });
        var html = await page.text();
        await mount(html);
        return;
      }
    } catch (e) {
      document.getElementById('msg').textContent = '正在连接本地服务…';
    }
    setTimeout(tick, 1200);
  }
  document.getElementById('retry').addEventListener('click', async function () {
    this.style.display = 'none';
    await fetch('/__lf/retry', { method: 'POST' });
    setTimeout(tick, 800);
  });
  tick();
})();
</script>`
}

// ---------- 页面工具条 ----------

const TOOLBAR = `
<div id="lf-dopame-tools" style="position:fixed;right:18px;bottom:18px;z-index:2147483647;font:13px/1.5 system-ui,-apple-system,'Segoe UI','Noto Sans SC',sans-serif;color:#e8ecf6">
  <div style="display:flex;gap:8px;align-items:center;justify-content:flex-end">
    <div id="lf-dopame-msg" style="max-width:320px;padding:6px 10px;border-radius:10px;background:rgba(10,16,30,.88);border:1px solid rgba(120,170,255,.25);display:none"></div>
    <button id="lf-dopame-keys" type="button" style="padding:8px 12px;border-radius:10px;border:1px solid rgba(120,170,255,.35);background:rgba(14,20,36,.9);color:#dfe9ff;cursor:pointer">项目密钥</button>
    <button id="lf-dopame-test" type="button" style="padding:8px 12px;border-radius:10px;border:0;background:linear-gradient(135deg,#4f8cff,#8b5cf6);color:white;font-weight:600;cursor:pointer">上报测试调用链</button>
  </div>
  <div id="lf-dopame-keys-panel" style="display:none;margin-top:8px;width:340px;padding:12px;border-radius:12px;background:rgba(10,16,30,.95);border:1px solid rgba(120,170,255,.3);box-shadow:0 18px 48px rgba(0,0,0,.45)">
    <div style="font-weight:700;margin-bottom:6px">项目 API 密钥</div>
    <div style="color:#9fb0cf;font-size:12px;margin-bottom:8px">在项目 Settings → API Keys 中也能看到。</div>
    <pre id="lf-dopame-keys-body" style="margin:0;white-space:pre-wrap;word-break:break-all;font:12px/1.6 ui-monospace,Menlo,monospace;color:#cfe0ff">加载中…</pre>
    <button id="lf-dopame-keys-close" type="button" style="margin-top:8px;padding:6px 10px;border-radius:8px;border:1px solid rgba(120,170,255,.3);background:transparent;color:#dfe9ff;cursor:pointer">关闭</button>
  </div>
<script>
(function () {
  if (window.__lfDopameTools) return;
  window.__lfDopameTools = true;
  window.__lfErrors = window.__lfErrors || [];
  window.addEventListener('error', function (e) {
    window.__lfErrors.push(String((e && e.message) || e));
    if (window.__lfErrors.length > 20) window.__lfErrors.shift();
  });
  window.addEventListener('unhandledrejection', function (e) {
    window.__lfErrors.push('REJECT ' + String((e && e.reason) || e));
    if (window.__lfErrors.length > 20) window.__lfErrors.shift();
  });
  function msg(text, ms) {
    var el = document.getElementById('lf-dopame-msg');
    if (!el) return;
    el.textContent = text;
    el.style.display = 'block';
    clearTimeout(window.__lfMsgTimer);
    window.__lfMsgTimer = setTimeout(function () { el.style.display = 'none'; }, ms || 6000);
  }
  var testBtn = document.getElementById('lf-dopame-test');
  if (testBtn) testBtn.addEventListener('click', async function () {
    testBtn.disabled = true;
    testBtn.textContent = '正在上报…';
    try {
      var res = await fetch('/__lf/test-trace', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Dopame 测试调用链' }) });
      var data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
      msg('已上报调用链「' + data.name + '」，ID ' + data.traceId.slice(0, 12) + '…；打开左侧 Tracing 查看。', 12000);
    } catch (e) {
      msg('上报失败：' + e.message, 12000);
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = '上报测试调用链';
    }
  });
  var keysBtn = document.getElementById('lf-dopame-keys');
  var panel = document.getElementById('lf-dopame-keys-panel');
  if (keysBtn && panel) keysBtn.addEventListener('click', async function () {
    panel.style.display = panel.style.display === 'block' ? 'none' : 'block';
    if (panel.style.display !== 'block') return;
    try {
      var res = await fetch('/__lf/keys');
      var data = await res.json();
      document.getElementById('lf-dopame-keys-body').textContent =
        'Public: ' + data.publicKey + '\\nSecret: ' + data.secretKey + '\\nProject: ' + data.projectName + ' (' + data.projectId + ')';
    } catch (e) {
      document.getElementById('lf-dopame-keys-body').textContent = '读取失败：' + e.message;
    }
  });
  var close = document.getElementById('lf-dopame-keys-close');
  if (close) close.addEventListener('click', function () { panel.style.display = 'none'; });
})();
</script>`

function injectToolbar(html: string): string {
  if (html.includes("lf-dopame-tools")) return html
  const index = html.lastIndexOf("</body>")
  if (index < 0) return html + TOOLBAR
  return html.slice(0, index) + TOOLBAR + html.slice(index)
}

// ---------- 反向代理 ----------

async function proxyRequest(request: Request, pathOverride?: string): Promise<Response> {
  const url = new URL(request.url)
  const targetPath = pathOverride ?? url.pathname
  const target = `http://127.0.0.1:${PORTS.web}${targetPath}${url.search}`
  const headers = new Headers(request.headers)
  headers.delete("host")
  headers.set("x-forwarded-host", url.host)
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""))
  const init: RequestInit & { duplex?: string } = {
    method: request.method,
    headers,
    redirect: "manual",
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body
    init.duplex = "half"
  }
  const response = await fetch(target, init)
  const out = new Headers(response.headers)
  const location = out.get("location")
  if (location) {
    out.set(
      "location",
      location
        .replace(`http://127.0.0.1:${PORTS.web}`, "")
        .replace(`http://acde.local`, ""),
    )
  }
  const type = out.get("content-type") || ""
  if (type.includes("text/html")) {
    const html = await response.text()
    out.delete("content-length")
    out.delete("content-encoding")
    return new Response(injectToolbar(html), { status: response.status, headers: out })
  }
  return new Response(response.body, { status: response.status, headers: out })
}

// ---------- Langfuse API 调用 ----------

function authHeader(): string {
  return "Basic " + Buffer.from(`${secrets.publicKey}:${secrets.secretKey}`).toString("base64")
}

async function langfuseApi(path: string, init: RequestInit = {}): Promise<any> {
  await ensureReady()
  const headers = new Headers(init.headers)
  headers.set("authorization", authHeader())
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json")
  const res = await fetch(`http://127.0.0.1:${PORTS.web}${path}`, { ...init, headers })
  const text = await res.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) throw new Error(`${path} 返回 ${res.status}: ${typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data).slice(0, 300)}`)
  return data
}

async function clickhouseQuery(query: string): Promise<any[]> {
  const auth = "Basic " + Buffer.from(`langfuse:${secrets.clickhousePassword}`).toString("base64")
  const res = await fetch(`http://127.0.0.1:${PORTS.chHttp}/?query=${encodeURIComponent(query + " FORMAT JSON")}`, {
    headers: { authorization: auth },
  })
  if (!res.ok) throw new Error(`ClickHouse 查询失败：${res.status} ${await res.text()}`)
  const data = (await res.json()) as { data?: any[] }
  return data.data ?? []
}

interface TestTraceInput {
  name?: string
  question?: string
  answer?: string
}

async function ingestTestTrace(input: TestTraceInput = {}) {
  await ensureReady()
  const name = (input.name || "Dopame 测试调用链").slice(0, 120)
  const question = input.question || "Langfuse 能否在本机离线运行？"
  const answer = input.answer || "可以：PostgreSQL、ClickHouse、Redis、MinIO、Web 与 Worker 都在本机。"
  const traceId = randomBytes(16).toString("hex")
  const spanId = randomBytes(8).toString("hex")
  const now = Date.now() * 1e6
  const attributes = [
    { key: "langfuse.observation.type", value: { stringValue: "span" } },
    { key: "langfuse.observation.input", value: { stringValue: JSON.stringify({ question }) } },
    { key: "langfuse.observation.output", value: { stringValue: JSON.stringify({ answer }) } },
    { key: "langfuse.trace.name", value: { stringValue: name } },
  ]
  const payload = {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "langfuse-dopame" } }] },
        scopeSpans: [
          {
            scope: { name: "dopame-test-page" },
            spans: [
              {
                traceId,
                spanId,
                name,
                kind: 1,
                startTimeUnixNano: String(now - 1_000_000_000),
                endTimeUnixNano: String(now),
                attributes,
              },
            ],
          },
        ],
      },
    ],
  }
  const res = await fetch(`http://127.0.0.1:${PORTS.web}/api/public/otel/v1/traces`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: authHeader() },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`上报失败：${res.status} ${(await res.text()).slice(0, 300)}`)
  let indexed = false
  for (let i = 0; i < 30; i++) {
    try {
      const rows = await clickhouseQuery(`SELECT count() AS c FROM events_core WHERE trace_id='${traceId}'`)
      if (Number(rows[0]?.c || 0) > 0) {
        indexed = true
        break
      }
    } catch {
      // retry
    }
    await sleep(500)
  }
  return { traceId, spanId, name, indexed, projectId: secrets.projectId, createdAt: new Date().toISOString() }
}

async function listTraces(limit: number) {
  const size = Math.max(1, Math.min(100, limit))
  const rows = await clickhouseQuery(
    `SELECT trace_id, trace_name, name, start_time, user_id, session_id FROM events_core WHERE is_app_root = true OR parent_span_id = '' ORDER BY start_time DESC LIMIT ${size}`,
  )
  if (rows.length) {
    return { items: rows.map((r) => ({ traceId: r.trace_id, name: r.trace_name || r.name, startTime: r.start_time, userId: r.user_id, sessionId: r.session_id })) }
  }
  const legacy = await clickhouseQuery(`SELECT id AS trace_id, name, timestamp AS start_time FROM traces ORDER BY timestamp DESC LIMIT ${size}`)
  return { items: legacy.map((r) => ({ traceId: r.trace_id, name: r.name, startTime: r.start_time })) }
}

async function searchTraces(query: string, limit: number) {
  const q = query.replace(/\\/g, "\\\\").replace(/'/g, "\\'").slice(0, 200)
  const size = Math.max(1, Math.min(100, limit))
  const rows = await clickhouseQuery(
    `SELECT trace_id, trace_name, name, start_time FROM events_core WHERE (is_app_root = true OR parent_span_id = '') AND (positionCaseInsensitive(trace_name, '${q}') > 0 OR positionCaseInsensitive(name, '${q}') > 0) ORDER BY start_time DESC LIMIT ${size}`,
  )
  if (rows.length) {
    return { items: rows.map((r) => ({ traceId: r.trace_id, name: r.trace_name || r.name, startTime: r.start_time })) }
  }
  const legacy = await clickhouseQuery(
    `SELECT id AS trace_id, name, timestamp AS start_time FROM traces WHERE positionCaseInsensitive(name, '${q}') > 0 ORDER BY timestamp DESC LIMIT ${size}`,
  )
  return { items: legacy.map((r) => ({ traceId: r.trace_id, name: r.name, startTime: r.start_time })) }
}

async function createPromptVersion(input: { name: string; prompt: string; labels?: string[] }) {
  const body = {
    name: input.name,
    type: "text",
    prompt: input.prompt,
    labels: input.labels ?? [],
    isActive: true,
    config: {},
  }
  return await langfuseApi("/api/public/prompts", { method: "POST", body: JSON.stringify(body) })
}

async function createDataset(input: { name: string; description?: string }) {
  return await langfuseApi("/api/public/datasets", {
    method: "POST",
    body: JSON.stringify({ name: input.name, description: input.description ?? "Dopame 本机数据集" }),
  })
}

async function createDatasetItem(input: { datasetName: string; input?: any; expectedOutput?: any }) {
  return await langfuseApi("/api/public/dataset-items", {
    method: "POST",
    body: JSON.stringify({
      datasetName: input.datasetName,
      input: input.input ?? { question: "示例问题" },
      expectedOutput: input.expectedOutput ?? { answer: "示例答案" },
    }),
  })
}

async function scoreTrace(input: { traceId: string; name: string; value: number; comment?: string }) {
  return await langfuseApi("/api/public/scores", {
    method: "POST",
    body: JSON.stringify({
      traceId: input.traceId,
      name: input.name,
      value: input.value,
      dataType: "NUMERIC",
      comment: input.comment ?? "",
    }),
  })
}

// ---------- 总管 actions（页面注册，后端执行） ----------

async function runAction(name: string, args: any): Promise<any> {
  const ok = (output: any) => ({ ok: true, output })
  const fail = (code: string, message: string) => ({ error: { code, message } })
  try {
    switch (name) {
      case "get_status": {
        if (state.phase !== "ready") {
          try {
            await ensureReady(120000)
          } catch {
            // 返回当前状态，让调用方看到失败原因
          }
        }
        return ok({
          ready: state.phase === "ready",
          phase: state.phase,
          message: state.message,
          elapsedMs: (state.readyAt || Date.now()) - state.startedAt,
          projectId: secrets?.projectId,
          projectName: PROJECT_NAME,
          version: LANGFUSE_VERSION,
        })
      }
      case "get_project_keys":
        await ensureReady()
        return ok({
          publicKey: secrets.publicKey,
          secretKey: secrets.secretKey,
          projectId: secrets.projectId,
          projectName: PROJECT_NAME,
          organizationId: secrets.orgId,
          note: "这些密钥只在本机使用；也可在项目 Settings → API Keys 查看。",
        })
      case "ingest_test_trace":
        return ok(await ingestTestTrace(args || {}))
      case "list_traces":
        return ok(await listTraces(Number(args?.limit || 20)))
      case "search_traces":
        if (!args || typeof args.query !== "string" || !args.query.trim()) {
          return fail("bad_args", "query 必填")
        }
        return ok(await searchTraces(args.query, Number(args.limit || 20)))
      case "create_prompt_version":
        if (!args || typeof args.name !== "string" || typeof args.prompt !== "string") {
          return fail("bad_args", "name 与 prompt 必填")
        }
        return ok(await createPromptVersion(args))
      case "create_dataset":
        if (!args || typeof args.name !== "string") return fail("bad_args", "name 必填")
        return ok(await createDataset(args))
      case "create_dataset_item":
        if (!args || typeof args.datasetName !== "string") return fail("bad_args", "datasetName 必填")
        return ok(await createDatasetItem(args))
      case "score_trace":
        if (!args || typeof args.traceId !== "string" || typeof args.name !== "string" || typeof args.value !== "number") {
          return fail("bad_args", "traceId、name、value（数字）必填")
        }
        return ok(await scoreTrace(args))
      default:
        return fail("unknown_action", `没有这个动作：${name}`)
    }
  } catch (error) {
    return fail("action_failed", error instanceof Error ? error.message : String(error))
  }
}

// ---------- HTTP 入口 ----------

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname

  if (path === "/__lf/status") {
    return Response.json(statusPayload(), { headers: { "cache-control": "no-store" } })
  }
  if (path === "/__lf/keys") {
    return Response.json(
      {
        publicKey: secrets?.publicKey ?? "",
        secretKey: secrets?.secretKey ?? "",
        projectId: secrets?.projectId ?? "",
        projectName: PROJECT_NAME,
      },
      { headers: { "cache-control": "no-store" } },
    )
  }
  if (path === "/__lf/retry" && request.method === "POST") {
    starting = null
    void ensureStarted().catch(() => undefined)
    return Response.json({ ok: true })
  }
  if (path === "/__lf/test-trace" && request.method === "POST") {
    try {
      const body = await request.json().catch(() => ({}))
      return Response.json(await ingestTestTrace(body as TestTraceInput))
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 })
    }
  }
  if (path === "/__lf/action" && request.method === "POST") {
    try {
      const body = (await request.json()) as { name?: string; args?: any }
      if (!body || typeof body.name !== "string") {
        return Response.json({ error: { code: "bad_args", message: "name 必填" } }, { status: 400 })
      }
      return Response.json(await runAction(body.name, body.args ?? {}))
    } catch (error) {
      return Response.json(
        { error: { code: "bad_request", message: error instanceof Error ? error.message : String(error) } },
        { status: 400 },
      )
    }
  }
  if (path === "/__lf/app") {
    return await proxyRequest(request, "/")
  }

  if (path === "/" && state.phase !== "ready") {
    return new Response(startupHtml(), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
  }

  try {
    return await proxyRequest(request)
  } catch (error) {
    log(`代理失败：${String(error)}`)
    return new Response(
      `<!doctype html><meta charset="utf-8"><body style="font:14px system-ui;padding:24px"><h2>Langfuse 暂时不可用</h2><p>${escapeHtml(String(error))}</p><p><a href="/">返回启动页</a></p></body>`,
      { status: 502, headers: { "content-type": "text/html; charset=utf-8" } },
    )
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string))
}

export default {
  fetch: handle,
}

// 启动时即开始拉起服务；窗口首屏会显示启动页
void ensureStarted().catch(() => undefined)

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)

function shutdown() {
  for (const [name, entry] of children) {
    if (entry.owned && !entry.child.killed) {
      try {
        entry.child.kill("SIGTERM")
      } catch {
        // ignore
      }
      try {
        rmSync(pidFile(name), { force: true })
      } catch {
        // ignore
      }
    }
  }
  setTimeout(() => process.exit(0), 300)
}
