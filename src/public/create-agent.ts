import { randomUUID } from 'node:crypto'
import * as os from 'node:os'
import * as path from 'node:path'
import { query as claudeQuery } from '@anthropic-ai/claude-agent-sdk'
import type { McpServerConfig as SdkMcpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { AcpStreamAdapter } from '../adapters/index.js'
import type { AcpStreamMessage } from '../acp/index.js'
import { InvalidConfigError, ResourceError } from '../internal/errors.js'
import {
  createHookLocalState,
  InMemoryClientToolStore,
  InMemoryPermissionStore,
  type ClientToolResultStore,
  CloudBaseClientToolStore,
  CloudBaseDbClientToolDriver,
  CloudBaseDbPermissionDriver,
  CloudBasePermissionStore,
  type PreToolUseHookLocalState,
  type SeededClientToolResult,
} from '../permissions/index.js'
import { buildClaudeQueryOptions } from '../runtime/agent-builder.js'
import { buildPromptAsync } from '../runtime/prompt-builder.js'
import { createCloudBaseMcpServer, type CloudBaseUserCredentials } from '../sandbox/cloudbase-mcp.js'
import { createCloudBaseMcpServerInProcess } from '../sandbox/cloudbase-mcp-inprocess.js'
import { AgsStatefulSandbox } from '../sandbox/ags-stateful-sandbox.js'
import { LocalRuntimeSandbox } from '../sandbox/local-runtime-sandbox.js'
import type { SandboxInstance, SandboxRuntime } from '../sandbox/types.js'
import type { WorkspaceSnapshotEngine } from '../sandbox/workspace-snapshot/index.js'
import { CloudBaseDbDriver, CloudBaseSessionStore } from '../session-store/index.js'
import { CloudBaseStorage } from '../storage/cloudbase-storage.js'
import type { StorageProvider } from '../storage/types.js'
import type {
  Agent,
  AgentConfig,
  ApprovalDecision,
  CloudBaseStorageConfig,
  MessagePart,
  MessageRecord,
  PendingApproval,
  PermissionStore,
  _SandboxConfig,
  SandboxUserCredentials,
  Session,
  SessionInput,
  SessionStartOptions,
  SessionSummary,
} from './types.js'

type ResolvedPlatformCredentials = NonNullable<AgentConfig['credentials']> & { envId: string }

/**
 * 创建 CloudBase Open Agent 实例。
 *
 * MVP 形态：服务端 kernel SDK，跟用户业务代码同进程。
 * 内部底层引擎为 Claude Agent SDK（@anthropic-ai/claude-agent-sdk），完全屏蔽。
 *
 * 当前版本跟随 package.json（见 src/version.ts）。
 * 已支持：
 *   - startSession / resumeSession / session.send（PR #4）
 *   - 多模态输入（PR #4.5）
 *   - MCP 接入（PR #5）
 *   - Sandbox + CloudBase MCP（PR #6 / #6.5）
 *   - HITL 工具审批（PR #7.0）：requireApproval / respondApproval / 流终止+resume 范式
 */
export function createAgent(config: AgentConfig): Agent {
  if (!config.envId || typeof config.envId !== 'string') {
    throw new InvalidConfigError('AgentConfig.envId is required and must be a non-empty string')
  }
  if (!config.model) {
    throw new InvalidConfigError('AgentConfig.model is required')
  }

  if (config.tools) {
    for (const tool of config.tools) {
      if (typeof tool.execute !== 'function') {
        throw new InvalidConfigError(
          `Custom tool "${tool.name}" is missing 'execute'. ` +
            `Client-side custom tools (events-based) will be supported in a later version.`,
        )
      }
    }
  }

  config = normalizeAgentConfig(config)

  const agentId = randomUUID()
  const sessionsManagement = createSessionsManagement(config)

  const agent: Agent = {
    id: agentId,
    name: config.name,

    async startSession(opts: SessionStartOptions): Promise<Session> {
      if (!opts.userId) {
        throw new InvalidConfigError('SessionStartOptions.userId is required')
      }
      const conversationId = opts.conversationId ?? randomUUID()
      return createSession({
        config,
        conversationId,
        userId: opts.userId,
        resumeFromExisting: false,
      })
    },

    async resumeSession(stateJsonOrConversationId: string): Promise<Session> {
      if (!config.session?.store) {
        throw new ResourceError(
          'agent.resumeSession requires AgentConfig.session.store. ' +
            'Provide a CloudBaseSessionStore (or compatible) when creating the agent.',
        )
      }
      const conversationId = stateJsonOrConversationId
      return createSession({
        config,
        conversationId,
        userId: 'resumed',
        resumeFromExisting: true,
      })
    },

    sessions: sessionsManagement,
  }

  return agent
}

function normalizeAgentConfig(config: AgentConfig): AgentConfig {
  const credentials = resolvePlatformCredentials(config)
  const cwd = resolveDefaultCwd(config)
  const configWithCwd: AgentConfig = {
    ...config,
    ...(credentials ? { credentials } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  }
  const normalizedConfig: AgentConfig = {
    ...configWithCwd,
    sandbox: resolveSandboxConfig(configWithCwd) as AgentConfig['sandbox'],
    storage: resolveStorageConfig(configWithCwd),
  }

  return {
    ...normalizedConfig,
    permissions: resolvePermissionConfig(normalizedConfig),
    session: resolveSessionConfig(normalizedConfig),
  }
}

/** local sandbox 未显式传 cwd / workspaceRoot 时的默认工作区。 */
const DEFAULT_LOCAL_SANDBOX_CWD = path.join(os.tmpdir(), 'oak-local-sandbox')

/**
 * 解析默认 cwd：
 * - 显式 `cwd` 优先
 * - 仅有 `sandbox.workspaceRoot` 时与之对齐（local 要求二者一致）
 * - 默认启用的 local sandbox：落到 `os.tmpdir()/oak-local-sandbox`
 * - 关闭 sandbox / 自定义 runtime / 非 local provider：不注入默认 cwd
 */
function resolveDefaultCwd(config: AgentConfig): string | undefined {
  if (config.cwd) return config.cwd
  if (config.sandbox?.enabled === false) return undefined
  if (config.sandbox?.runtime) return undefined
  if (config.sandbox?.workspaceRoot) return config.sandbox.workspaceRoot

  const provider = (config.sandbox?.provider as string | undefined) ?? 'local'
  if (provider !== 'local') return undefined
  return DEFAULT_LOCAL_SANDBOX_CWD
}

function resolvePlatformCredentials(config: AgentConfig): ResolvedPlatformCredentials | undefined {
  const credentials = config.credentials
  if (!credentials) return undefined

  return {
    ...credentials,
    envId: credentials.envId ?? config.envId,
  }
}

function resolveSandboxConfig(config: AgentConfig): _SandboxConfig | undefined {
  // 未传 sandbox / 传空对象：默认启用 local。仅显式 enabled: false 关闭。
  if (config.sandbox?.enabled === false) return undefined
  // 公开 SandboxConfig 是 _SandboxConfig 子集；内部按完整 _SandboxConfig 解析。
  const sandbox = (config.sandbox ?? { enabled: true }) as _SandboxConfig

  if (sandbox.runtime) {
    // 推荐注入路径 runtime: new AgsStatefulSandbox(...) 时，补齐与旧
    // provider='ags-stateful' 路径一致的默认 scope='shared'，避免
    // workspaceSnapshot='auto' 因 scope 默认 session 直接抛 ConfigError。
    const backend = (sandbox.runtime as { backend?: string }).backend
    if (backend === 'ags-stateful' && sandbox.scope === undefined) {
      return { ...sandbox, scope: 'shared' }
    }
    return sandbox
  }

  // 默认 'local':serverless runtime(SCF/CloudRun) 开箱即有本地 FS + SDK 内置工具。
  const provider = (sandbox.provider as string | undefined) ?? 'local'
  if (provider === 'local') {
    // local provider:无远程控制面,宿主进程本地 FS + SDK 内置工具。
    // cwd 跨请求持久化由 kernel 自动驱动(see agent-builder.ts cwdPersistEngine)。
    return {
      ...sandbox,
      enabled: true,
      provider: 'local',
      runtime: new LocalRuntimeSandbox({
        ...(sandbox.workspaceRoot ? { workspaceRoot: sandbox.workspaceRoot } : {}),
        ...(config.cwd ? { cwd: config.cwd } : {}),
      }),
    }
  }

  if (provider !== 'ags-stateful') {
    throw new InvalidConfigError(
      `AgentConfig.sandbox.provider="${provider}" is not supported yet. ` +
        'The built-in sandbox currently supports provider="local" (default). ' +
        'Pass a custom SandboxRuntime via AgentConfig.sandbox.runtime (e.g. AgsStatefulSandbox) for advanced scenarios.',
    )
  }

  const apiKey = sandbox.apiKey ?? process.env.CLOUDBASE_APIKEY ?? process.env.OAK_SANDBOX_API_KEY
  if (!apiKey) {
    throw new InvalidConfigError(
      'AgentConfig.sandbox with provider="ags-stateful" requires sandbox.apiKey, CLOUDBASE_APIKEY, or OAK_SANDBOX_API_KEY ' +
        'for the AgsStatefulSandbox runtime. ' +
        'Prefer sandbox.runtime = new AgsStatefulSandbox({ apiKey }). ' +
        'If you do not need remote sandbox, omit sandbox (default is "local") or set sandbox.enabled=false.',
    )
  }

  return {
    ...sandbox,
    enabled: true,
    runtime: new AgsStatefulSandbox({ apiKey }),
    scope: sandbox.scope ?? 'shared',
  }
}

function isStorageProvider(value: unknown): value is StorageProvider {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { resolveAttachment?: unknown }).resolveAttachment === 'function'
  )
}

function resolveStorageConfig(config: AgentConfig): StorageProvider | undefined {
  const storage = config.storage
  const credentials = resolvePlatformCredentials(config)

  if (storage === undefined) {
    return credentials ? new CloudBaseStorage({ credentials }) : undefined
  }

  if (isStorageProvider(storage)) {
    return storage
  }

  if (typeof storage !== 'object' || storage === null) {
    throw new InvalidConfigError(
      'AgentConfig.storage must be a CloudBase storage config object or StorageProvider instance.',
    )
  }

  const storageConfig = storage as CloudBaseStorageConfig

  if (storageConfig.enabled === false) {
    return undefined
  }

  const provider = storageConfig.provider ?? 'cloudbase'
  if (provider !== 'cloudbase') {
    throw new InvalidConfigError(
      `AgentConfig.storage.provider="${provider}" is not supported yet. ` +
        'The built-in storage currently supports provider="cloudbase". ' +
        'Pass a custom StorageProvider instance for advanced scenarios.',
    )
  }

  if (!credentials) {
    throw new InvalidConfigError(
      'AgentConfig.storage provider="cloudbase" requires AgentConfig.credentials for the default CloudBase Storage.',
    )
  }

  return new CloudBaseStorage({
    credentials,
    pathPrefix: storageConfig.pathPrefix,
    urlExpiresIn: storageConfig.urlExpiresIn,
  })
}

function resolveSessionConfig(config: AgentConfig): AgentConfig['session'] {
  const session = config.session
  if (session?.enabled === false) return undefined

  if (session?.store) {
    return session
  }

  const shouldEnable = session?.enabled === true || config.credentials !== undefined
  if (!shouldEnable) return session

  const provider = session?.provider ?? 'cloudbase'
  if (provider !== 'cloudbase') {
    throw new InvalidConfigError(
      `AgentConfig.session.provider="${provider}" is not supported yet. ` +
        'The built-in session store currently supports CloudBase resources only. ' +
        'Pass a custom SessionStore via AgentConfig.session.store for advanced scenarios.',
    )
  }
  const database = session?.database ?? 'flexdb'
  if (database !== 'flexdb') {
    throw new InvalidConfigError(
      `AgentConfig.session.database="${database}" is reserved for future CloudBase support. ` +
        'The built-in session store currently supports database="flexdb".',
    )
  }
  const credentials = resolvePlatformCredentials(config)
  if (!credentials) {
    throw new InvalidConfigError(
      'AgentConfig.session.enabled=true requires AgentConfig.credentials for the default CloudBase FlexDB session store.',
    )
  }

  const projectKey = session?.projectKey ?? config.envId
  const store = new CloudBaseSessionStore({
    driver: new CloudBaseDbDriver({
      credentials,
      collectionPrefix: session?.tablePrefix,
    }),
    projectKey,
  })

  return {
    ...session,
    provider,
    database,
    projectKey,
    store,
  }
}

function resolvePermissionConfig(config: AgentConfig): AgentConfig['permissions'] {
  const permissions = config.permissions
  if (!permissions || permissions.requireApproval === undefined || permissions.store) return permissions

  const credentials = resolvePlatformCredentials(config)
  if (!credentials) return permissions

  return {
    ...permissions,
    store: new CloudBasePermissionStore({
      projectKey: config.envId,
      driver: new CloudBaseDbPermissionDriver({
        credentials,
        collectionPrefix: permissions.tablePrefix,
      }),
    }),
  }
}

/**
 * 解析 ClientToolResultStore:
 *   - 用户显式传 config.toolStore → 原样尊重
 *   - 有 credentials → 自动 CloudBase 化(支持多实例部署,askUser/clientTool 跨节点可恢复)
 *   - 否则 → InMemoryClientToolStore(单进程兜底)
 *
 * store 始终启用:AskUserQuestion 是内置原生工具,即使 config.tools 为空也可能被模型调用。
 */
function resolveClientToolStoreConfig(config: AgentConfig): ClientToolResultStore {
  const userStore = config.toolStore as ClientToolResultStore | undefined
  if (userStore) return userStore

  const credentials = resolvePlatformCredentials(config)
  if (credentials) {
    return new CloudBaseClientToolStore({
      projectKey: config.envId,
      driver: new CloudBaseDbClientToolDriver({ credentials }),
    })
  }
  return new InMemoryClientToolStore()
}

// ============================================================
// 内部：Session 实现
// ============================================================

interface SessionDeps {
  config: AgentConfig
  conversationId: string
  userId: string
  resumeFromExisting: boolean
}

function createSession(deps: SessionDeps): Session {
  const { config, conversationId, userId, resumeFromExisting } = deps
  let abortController: AbortController | undefined
  let hasStarted = resumeFromExisting

  const sandboxRuntime = extractSandboxRuntime(config)
  let sandboxInstance: SandboxInstance | undefined
  let sandboxAcquirePromise: Promise<SandboxInstance> | undefined
  let sandboxReleasePromise: Promise<void> | undefined

  const cloudbaseToolsEnabled = isCloudbaseToolsEnabled(config)
  let cloudbaseMcpServer: SdkMcpServerConfig | undefined
  let cloudbaseMcpPromise: Promise<SdkMcpServerConfig | undefined> | undefined
  // HITL approval 直调：cloudbase bundle 暴露的 invoke(toolName, input)。
  // approve 一个 mcp__cloudbase__* 工具后，kernel 直接调它拿结果 patch 进 transcript。
  let cloudbaseInvoke:
    | ((toolName: string, input: Record<string, unknown>) => Promise<{ output: string; isError: boolean } | null>)
    | undefined

  // Spec B(Task 8):workspace snapshot engine 由 buildClaudeQueryOptions 在
  // 第一次 send 时构造并通过本闭包变量记录。bootstrap 仅执行一次(首次 acquire 之后)。
  // 注意:engine 本身是无状态构造,跨 send 持有同一个实例没有副作用。
  let sessionSnapshotEngine: WorkspaceSnapshotEngine | undefined
  let snapshotBootstrapped = false
  let snapshotBootstrapPromise: Promise<void> | undefined

  // PR #7.0/7.1：审批 store 已在 normalizeAgentConfig 中按 credentials 默认 CloudBase 化；
  // 未提供 credentials 时仍回落到进程内单例。
  // 仅在用户配了 requireApproval 时启用；不配则 hook 整体不注入。
  const permissionStore: PermissionStore | undefined =
    config.permissions?.requireApproval !== undefined
      ? (config.permissions.store ?? createDefaultPermissionStore())
      : undefined

  // PR #7.1: client-side tools store + name set. The set lets the
  // PreToolUse hook recognise mcp__custom__* tools (custom = user-declared,
  // execute() in the wrapped MCP server is a stub). The store carries
  // host-supplied tool results between SDK turns (turn-1 emits
  // tool_use_required; respondToolUse() stashes; turn-2 reads).
  //
  // **也承载 AskUserQuestion 流程**:原生工具始终可能被模型调用,所以
  // store 必须始终启用(即使 config.tools 为空)。未提供 credentials 时回落到
  // 进程内 InMemoryClientToolStore(单进程可用,多实例部署会失效——生产环境
  // 应配 credentials 让 kernel 自动 CloudBase 化,见 resolveClientToolStoreConfig)。
  const clientToolNames: Set<string> = new Set((config.tools ?? []).map((t) => t.name))
  const clientToolStore: ClientToolResultStore = resolveClientToolStoreConfig(config)

  async function ensureSandbox(): Promise<SandboxInstance | undefined> {
    if (!sandboxRuntime) return undefined
    if (sandboxInstance) return sandboxInstance
    if (!sandboxAcquirePromise) {
      sandboxAcquirePromise = sandboxRuntime.acquire({
        envId: config.envId,
        credentials: config.credentials,
        conversationId,
        userId,
        scope: (config.sandbox as _SandboxConfig | undefined)?.scope ?? 'session',
        onProgress: (msg) => {
          if (process.env.OAK_DEBUG === '1') {
            // eslint-disable-next-line no-console
            console.error(`[oak][sandbox] ${msg.phase}: ${msg.message}`)
          }
        },
      })
    }
    const acquiring = sandboxAcquirePromise
    const instance = await acquiring
    if (sandboxAcquirePromise === acquiring) sandboxInstance = instance
    return instance
  }

  async function ensureCloudbaseMcp(sandbox: SandboxInstance): Promise<SdkMcpServerConfig | undefined> {
    if (!cloudbaseToolsEnabled) return undefined
    if (cloudbaseMcpServer) return cloudbaseMcpServer
    if (!cloudbaseMcpPromise) {
      cloudbaseMcpPromise = (async (): Promise<SdkMcpServerConfig | undefined> => {
        try {
          const isLocal = sandbox.backend === 'local'
          const bundle = isLocal
            ? await createCloudBaseMcpServerInProcess({
                getCredentials: () => resolveUserCredentials(config),
                workspaceFolderPaths:
                  sandbox.workspaceRoot ?? config.cwd ?? process.cwd(),
              })
            : await createCloudBaseMcpServer({
                sandbox,
                getCredentials: () => resolveUserCredentials(config),
              })
          if (process.env.OAK_DEBUG === '1') {
            // eslint-disable-next-line no-console
            console.error(
              `[oak][cloudbase-mcp] toolCount=${bundle.toolCount}` +
                (bundle.degradedReason ? ` reason=${bundle.degradedReason}` : ''),
            )
          }
          cloudbaseInvoke = bundle.invoke
          return bundle.server as SdkMcpServerConfig
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn(
            '[oak] cloudbase MCP setup failed, agent will continue without cloudbase tools:',
            (err as Error).message,
          )
          return undefined
        }
      })()
    }
    cloudbaseMcpServer = await cloudbaseMcpPromise
    return cloudbaseMcpServer
  }

  /**
   * Spec B(Task 8):workspace snapshot 首次 bootstrap。
   *
   * - 仅当 buildClaudeQueryOptions 返回了 snapshotEngine(spec resolves to enabled)时执行
   * - 仅在首次 send 触发(snapshotBootstrapped flag),后续 send 跳过
   * - 凭证形态对齐 cloudbase-mcp.ts 的 PUT /api/workspace/env(Spec B 镜像端把这份 env
   *   持久化为 .workspace-env.json,init body 的 env 必须跟它语义一致)
   *
   * 失败处理:bootstrap 抛出(SandboxRestoreFailed / 网络错误)时让异常向上冒,
   * 由 runClaudeQuery 的 catch 块翻译为 ACP log + agent_phase idle。
   * 这是 spec §6.2"restore failed → 视为致命"行为。
   */
  async function ensureSnapshotBootstrap(engine: WorkspaceSnapshotEngine, sandbox: SandboxInstance): Promise<void> {
    if (snapshotBootstrapped) return
    if (!snapshotBootstrapPromise) {
      snapshotBootstrapPromise = (async () => {
        const creds = await resolveUserCredentials(config)
        const envBag: Record<string, string> = {
          CLOUDBASE_ENV_ID: creds.envId,
          ...(creds.accessKey
            ? { CLOUDBASE_APIKEY: creds.accessKey }
            : {
                TENCENTCLOUD_SECRETID: creds.secretId ?? '',
                TENCENTCLOUD_SECRETKEY: creds.secretKey ?? '',
                TENCENTCLOUD_SESSIONTOKEN: creds.sessionToken ?? '',
              }),
        }
        await engine.bootstrap(sandbox, { credentials: envBag })
        snapshotBootstrapped = true
      })()
    }
    try {
      await snapshotBootstrapPromise
    } catch (err) {
      // 失败一次后清理 promise,允许下次 send 重试(graceful)
      snapshotBootstrapPromise = undefined
      throw err
    }
  }

  function onSnapshotEngine(engine: WorkspaceSnapshotEngine | undefined): void {
    if (engine && !sessionSnapshotEngine) {
      sessionSnapshotEngine = engine
    }
  }

  const session: Session = {
    id: conversationId,
    userId,

    send(input: string | SessionInput): AsyncIterable<AcpStreamMessage> {
      abortController = new AbortController()
      return runClaudeQuery({
        config,
        input,
        abortController,
        sessionId: conversationId,
        conversationId,
        userId,
        get isContinuation() { return hasStarted },
        onQueryStarted: () => { hasStarted = true },
        ensureSandbox,
        ensureCloudbaseMcp,
        ensureSnapshotBootstrap,
        onSnapshotEngine,
        permissionStore,
        ...(clientToolNames.size > 0 ? { clientToolNames } : {}),
        clientToolStore,
      })
    },

    /**
     * PR #7.0：注入审批决策并 resume agent 运行。
     *
     * "流终止 + 重新进入"范式（不阻塞 send 的 generator，跨进程友好）：
     *   1. 把 decision 写回 PermissionStore
     *   2. 起一轮"空 prompt"的 SDK query（resume=conversationId） → 模型从 transcript 重新发起
     *      之前那个工具调用 → PreToolUse hook 这次从 store 读到决策 → 放行/拒绝
     *
     * 调用方不需要持有"那次 send 的 generator"——业务可在任意进程 / 节点（store 共享前提下）调本方法。
     */
    respondApproval(opts: { toolUseId: string; decision: ApprovalDecision }): AsyncIterable<AcpStreamMessage> {
      abortController = new AbortController()
      return runApprovalResume({
        config,
        conversationId,
        userId,
        toolUseId: opts.toolUseId,
        decision: opts.decision,
        abortController,
        ensureSandbox,
        ensureCloudbaseMcp,
        ensureSnapshotBootstrap,
        onSnapshotEngine,
        permissionStore,
        ...(clientToolNames.size > 0 ? { clientToolNames } : {}),
        clientToolStore,
        // approve 后用于直调被批准的 cloudbase 工具（getter 读最新值，
        // 因为 cloudbaseInvoke 在 ensureCloudbaseMcp 完成后才赋值）
        getDirectInvoker: () => cloudbaseInvoke,
      })
    },

    /**
     * PR #7.1: respond to a client-side tool_confirm pause.
     *
     * Wire flow:
     *   1. Stash the host-supplied result in the clientToolStore.
     *   2. Best-effort patch the sentinel tool_result in the transcript.
     *   3. Resume. AskUserQuestion: hook injects `updatedInput.answers` so the
     *      native tool executes with questions+answers. mcp__custom__* stubs
     *      still read the store on re-call.
     */
    respondToolUse(opts: { toolUseId: string; output: unknown; isError?: boolean }): AsyncIterable<AcpStreamMessage> {
      abortController = new AbortController()
      return runClientToolResume({
        config,
        conversationId,
        userId,
        toolUseId: opts.toolUseId,
        output: opts.output,
        isError: opts.isError ?? false,
        abortController,
        ensureSandbox,
        ensureCloudbaseMcp,
        ensureSnapshotBootstrap,
        onSnapshotEngine,
        permissionStore,
        clientToolNames,
        clientToolStore,
      })
    },

    async getHistory(opts): Promise<MessageRecord[]> {
      const store = config.session?.store
      if (!store) return []

      const driver = (
        store as { getDriver?: () => { querySessionMessages: Function; loadEntriesByMessageIds: Function } }
      ).getDriver?.()
      if (!driver) return []

      const projectKey = config.session?.projectKey ?? config.envId

      // 1. 查询 session_messages 元数据（已分页）
      const metas = await driver.querySessionMessages(projectKey, conversationId, {
        limit: opts?.limit,
        before: opts?.before,
      })
      if (metas.length === 0) return []

      // 2. 只加载匹配的 entries（分页优化：不再全量扫描）
      const messageIds = metas.map((m: { messageId: string }) => m.messageId)
      const entries = await driver.loadEntriesByMessageIds({ projectKey, sessionId: conversationId }, messageIds)
      if (!entries || entries.length === 0) return []

      // 3. 构建 messageId → entry 映射
      const entryMap = new Map<string, Record<string, unknown>>()
      for (const entry of entries) {
        const sdkMsg = entry as Record<string, unknown>
        if (!sdkMsg || typeof sdkMsg !== 'object') continue
        const messageId = (sdkMsg.message as { id?: string })?.id || (entry as { uuid?: string }).uuid
        if (messageId) {
          entryMap.set(messageId, sdkMsg)
        }
      }

      // 4. 用元数据顺序组装 MessageRecord
      const result: MessageRecord[] = []
      for (const meta of metas) {
        const sdkMsg = entryMap.get(meta.messageId)
        if (!sdkMsg) continue

        const parts = extractMessageParts(sdkMsg)
        if (parts.length === 0) continue

        result.push({
          id: meta.messageId,
          conversationId,
          role: meta.role,
          parts,
          status: meta.status,
          createdAt: meta.createdAt,
        })
      }

      // metas 是 desc 排序，返回给用户改为 asc（时间正序）
      result.reverse()

      return aggregateHistory(result)
    },

    async clearHistory(): Promise<void> {
      const store = config.session?.store
      if (!store) return

      const driver = (store as { getDriver?: () => { deleteSessionMessages: Function } }).getDriver?.()
      if (!driver) return

      const projectKey = config.session?.projectKey ?? config.envId
      await driver.deleteSessionMessages({ projectKey, sessionId: conversationId })
    },

    async getState(): Promise<string> {
      return JSON.stringify({ conversationId, schema: 'oak/v1/sessionRef' })
    },

    async abort(): Promise<void> {
      const acquiring = sandboxAcquirePromise
      if (acquiring) {
        sandboxInstance = undefined
        sandboxAcquirePromise = undefined
        const release = acquiring.then((instance) => instance.release()).catch(() => {
          // 获取或释放失败不影响 abort
        })
        sandboxReleasePromise = Promise.all([sandboxReleasePromise, release]).then(() => {})
      }
      const releasing = sandboxReleasePromise
      abortController?.abort()
      await releasing
      if (sandboxReleasePromise === releasing) sandboxReleasePromise = undefined
    },

    /**
     * Spec B 新增。手动触发一次 workspace snapshot。
     *
     * - workspaceSnapshot 未启用 / 沙箱尚未 acquire → 返回 { ms: 0, skipped: true }
     * - 启用且沙箱已就绪 → 转发到 WorkspaceSnapshotEngine.snapshot(inst)
     *
     * 失败一律向上抛(业务方主动调用,理应感知错误);自动 send-end snapshot 失败
     * 则在 generator 内 yield warning(见 runClaudeQuery finally 块)。
     */
    async snapshotWorkspace(): Promise<{ ms: number; skipped?: boolean }> {
      if (!sessionSnapshotEngine || !sandboxInstance) {
        return { ms: 0, skipped: true }
      }
      return sessionSnapshotEngine.snapshot(sandboxInstance)
    },

    /**
     * Spec B 新增。查询本 session 启动时的 restore 状态。
     *
     * **调用时机**：必须在 send() 之后调用（sandbox / snapshotEngine 为懒初始化）。
     * send() 前调用始终返回 null。
     *
     * - sandbox 未就绪 / snapshotEngine 未创建 → null
     * - /health 暂不可用或 restoreStatus 字段为空 → null(graceful)
     */
    async getRestoreStatus(): Promise<'full' | 'fresh' | 'partial' | 'failed' | null> {
      if (!sessionSnapshotEngine) {
        if (process.env.OAK_DEBUG === '1') {
          // eslint-disable-next-line no-console
          console.error(
            '[oak][getRestoreStatus] NULL PATH ①: sessionSnapshotEngine not yet created — call send() first',
          )
        }
        return null
      }
      if (!sandboxInstance) {
        if (process.env.OAK_DEBUG === '1') {
          // eslint-disable-next-line no-console
          console.error('[oak][getRestoreStatus] NULL PATH ①: sandboxInstance not yet acquired — call send() first')
        }
        return null
      }
      const status = await sessionSnapshotEngine.getRestoreStatus(sandboxInstance)
      if (process.env.OAK_DEBUG === '1') {
        // eslint-disable-next-line no-console
        console.error(`[oak][getRestoreStatus] result=${status}`)
      }
      return status
    },
  }

  // 持久化 session 元数据（userId）到 store
  if (config.session?.store && !resumeFromExisting) {
    const storeWithRegister = config.session.store as {
      registerSession?: (args: {
        projectKey: string
        sessionId: string
        userId: string
        title?: string
        metadata?: Record<string, unknown>
      }) => Promise<void>
    }
    if (typeof storeWithRegister.registerSession === 'function') {
      const projectKey = config.session?.projectKey ?? config.envId
      storeWithRegister
        .registerSession({
          projectKey,
          sessionId: conversationId,
          userId,
        })
        .catch((err) => {
          // Registration failure is non-fatal for session creation,
          // but always log it (not just in OAK_DEBUG mode) so operators
          // can detect lost writes in SCF/cloudrun environments.
          // eslint-disable-next-line no-console
          console.error('[oak] registerSession failed:', err)
        })
    }
  }

  return session
}

/**
 * 进程内单例的默认 PermissionStore（懒创建）。
 *
 * 同进程多个 createAgent 实例共享一个 InMemoryStore（按 conversationId+toolUseId 隔离），
 * 这样 send / respondApproval 跨调用能找到 pending entry。
 *
 * 多实例 / 跨进程部署场景下，业务应显式传 PermissionStore（PR #7.1 提供 CloudBaseDb 实现）。
 */
let _defaultPermissionStore: InMemoryPermissionStore | undefined
function createDefaultPermissionStore(): InMemoryPermissionStore {
  if (!_defaultPermissionStore) {
    _defaultPermissionStore = new InMemoryPermissionStore()
  }
  return _defaultPermissionStore
}

/**
 * 从 SDKMessage 提取 MessagePart[]（PR #4.6：getHistory 内部使用）。
 *
 * 处理两种消息类型：
 *   - assistant: text block → { type: 'text' }, tool_use block → { type: 'tool_call' }, thinking block → { type: 'thinking' }
 *   - user: text block → { type: 'text' }, tool_result block → { type: 'tool_result' }
 */
function extractMessageParts(sdkMsg: Record<string, unknown>): MessagePart[] {
  const parts: MessagePart[] = []
  const content = (sdkMsg.message as { content?: unknown[] | string })?.content

  // 处理 content 是字符串的情况（user 消息）
  if (typeof content === 'string' && content.length > 0) {
    parts.push({ type: 'text', text: content })
    return parts
  }

  if (!Array.isArray(content)) return parts

  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as {
      type?: string
      text?: string
      id?: string
      name?: string
      input?: unknown
      tool_use_id?: string
      content?: unknown
      is_error?: boolean
    }

    switch (b.type) {
      case 'text':
        if (typeof b.text === 'string' && b.text.length > 0) {
          parts.push({ type: 'text', text: b.text })
        }
        break
      case 'thinking':
        if (typeof b.text === 'string' && b.text.length > 0) {
          parts.push({ type: 'thinking', text: b.text })
        }
        break
      case 'tool_use':
        if (b.id && b.name) {
          parts.push({
            type: 'tool_call',
            toolUseId: b.id as string,
            toolName: b.name as string,
            input: b.input ?? {},
          })
        }
        break
      case 'tool_result':
        if (b.tool_use_id) {
          parts.push({
            type: 'tool_result',
            toolUseId: b.tool_use_id as string,
            output: b.content ?? null,
            isError: Boolean(b.is_error),
          })
        }
        break
    }
  }

  return parts
}

/**
 * 聚合 getHistory 结果：把 tool_result 合并到对应的 assistant tool_call 中，
 * 过滤掉 SDK 内部协议产物（sentinel、resume prompt）。
 *
 * 规则：
 *   1. User 消息中只含 tool_result → 按 toolUseId 合并到 assistant 的 tool_call 后面 → 排除该 user 消息
 *   2. User 消息含 __OAK_INTERRUPT__ sentinel → 排除（标记对应 tool_call 为 awaiting_approval）
 *   3. User 消息文本以 [系统通知] 开头 → 排除（HITL resume prompt）
 *   4. 正常 user 文本消息 → 保留
 *   5. Assistant 消息 → 保留，附带聚合后的 tool_result
 */
function aggregateHistory(records: MessageRecord[]): MessageRecord[] {
  // Pass 1: 收集 tool_results + 识别内部产物
  const toolResultMap = new Map<string, MessagePart>()
  const interruptedToolUseIds = new Set<string>()
  const excludeIds = new Set<string>()

  for (const msg of records) {
    if (msg.role !== 'user') continue

    // 检测内部 sentinel（HITL approval / client-tool / askUser）
    const isSentinel = msg.parts.some(
      (p) =>
        p.type === 'tool_result' &&
        typeof p.output === 'string' &&
        ((p.output as string).includes('__OAK_INTERRUPT__') ||
          (p.output as string).includes('__OAK_CLIENT_TOOL__') ||
          (p.output as string).includes('__OAK_ASK_USER__')),
    )
    if (isSentinel) {
      for (const p of msg.parts) {
        if (p.type === 'tool_result') interruptedToolUseIds.add(p.toolUseId)
      }
      excludeIds.add(msg.id)
      continue
    }

    // 检测 resume prompt
    const isResumePrompt = msg.parts.some((p) => p.type === 'text' && p.text.startsWith('[系统通知]'))
    if (isResumePrompt) {
      excludeIds.add(msg.id)
      continue
    }

    // 纯 tool_result 消息 → 收集等待合并
    const isAllToolResults = msg.parts.length > 0 && msg.parts.every((p) => p.type === 'tool_result')
    if (isAllToolResults) {
      for (const part of msg.parts) {
        if (part.type === 'tool_result') {
          // 跳过内部拦截产物（同轮多审批保护）
          const outputStr = typeof part.output === 'string' ? part.output : JSON.stringify(part.output)
          if (outputStr.includes('oak_pending_approval_in_turn')) {
            interruptedToolUseIds.add(part.toolUseId)
            continue
          }
          toolResultMap.set(part.toolUseId, part)
        }
      }
      excludeIds.add(msg.id)
    }
  }

  // Pass 2: 重建记录，附加 tool_result 到 assistant，过滤被放弃的 awaiting_approval
  const result: MessageRecord[] = []
  for (const msg of records) {
    if (excludeIds.has(msg.id)) continue

    if (msg.role === 'assistant') {
      const augmentedParts: MessagePart[] = []
      for (const part of msg.parts) {
        if (part.type === 'tool_call') {
          if (interruptedToolUseIds.has(part.toolUseId)) {
            // 被中断且无后续 result → 直接跳过（不展示给用户）
            // 这类 tool_call 是模型自发调用被 HITL 拦截后从未被 respond 的，属于噪音
            continue
          }
          augmentedParts.push(part)
          // 把配对的 tool_result 附在 tool_call 后面
          const matched = toolResultMap.get(part.toolUseId)
          if (matched) {
            augmentedParts.push(matched)
            toolResultMap.delete(part.toolUseId)
          }
        } else {
          augmentedParts.push(part)
        }
      }
      // 如果过滤后 parts 为空，排除整条消息
      if (augmentedParts.length > 0) {
        result.push({ ...msg, parts: augmentedParts })
      }
    } else {
      result.push(msg)
    }
  }

  // Pass 3: 合并连续 assistant 消息为一个 "turn"
  // 行业标准：两个 user 消息之间的所有 assistant 内容属于同一个响应轮次
  const merged: MessageRecord[] = []
  for (const msg of result) {
    if (msg.role === 'assistant' && merged.length > 0 && merged[merged.length - 1].role === 'assistant') {
      // 合并到前一个 assistant 消息
      const prev = merged[merged.length - 1]
      merged[merged.length - 1] = {
        ...prev,
        parts: [...prev.parts, ...msg.parts],
      }
    } else {
      merged.push(msg)
    }
  }

  return merged
}

// ============================================================
// 内部：跑一次 Claude SDK query 并翻译事件流
// ============================================================

interface RunClaudeQueryArgs {
  config: AgentConfig
  input: string | SessionInput
  abortController: AbortController
  sessionId: string
  conversationId: string
  userId: string
  isContinuation: boolean
  onQueryStarted?: () => void
  ensureSandbox: () => Promise<SandboxInstance | undefined>
  ensureCloudbaseMcp: (sandbox: SandboxInstance) => Promise<SdkMcpServerConfig | undefined>
  /** Spec B(Task 8):首次 send 时执行 snapshot bootstrap(restore)*/
  ensureSnapshotBootstrap: (engine: WorkspaceSnapshotEngine, sandbox: SandboxInstance) => Promise<void>
  /** Spec B(Task 8):把 buildClaudeQueryOptions 拿到的 engine 上抛给 session 闭包 */
  onSnapshotEngine: (engine: WorkspaceSnapshotEngine | undefined) => void
  permissionStore?: PermissionStore
  /** PR #7.1: names of user-defined client-side tools (config.tools[].name set). */
  clientToolNames?: ReadonlySet<string>
  /** PR #7.1: store for client-supplied tool results AND AskUserQuestion pending entries. */
  clientToolStore?: ClientToolResultStore
  /** respondToolUse 种入:AskUserQuestion 重调时 hook 注入 answers,不必 scanRecent。 */
  seededClientToolResult?: SeededClientToolResult
}

async function* runClaudeQuery(args: RunClaudeQueryArgs): AsyncGenerator<AcpStreamMessage, void, unknown> {
  const {
    config,
    input,
    abortController,
    sessionId,
    conversationId,
    userId,
    ensureSandbox,
    ensureCloudbaseMcp,
    ensureSnapshotBootstrap,
    onSnapshotEngine,
    permissionStore,
    clientToolNames,
    clientToolStore,
    seededClientToolResult,
  } = args

  let q: ReturnType<typeof claudeQuery> | undefined
  let syncEngine: ReturnType<typeof buildClaudeQueryOptions>['syncEngine']
  let snapshotEngine: ReturnType<typeof buildClaudeQueryOptions>['snapshotEngine']
  let sandbox: SandboxInstance | undefined
  let debugFilePath: string | undefined
  let cwdPersistEngine: ReturnType<typeof buildClaudeQueryOptions>['cwdPersistEngine']
  // Spec B(Task 8):仅当 snapshot bootstrap 成功完成(或无需 bootstrap)时才置 true。
  // 若 bootstrap 抛错(SandboxRestoreFailed / 网络),finally 必须跳过 send-end snapshot,
  // 否则会在 broken state 上再花 30s timeout 做 snapshot,可能把不完整状态推上 COS。
  let bootstrapOk = false
  const debug = process.env.OAK_DEBUG === '1'
  try {
    sandbox = await ensureSandbox()
    if (abortController.signal.aborted) {
      yield { sessionUpdate: 'agent_phase', phase: 'idle', timestamp: Date.now() }
      return
    }
    const cloudbaseMcp = sandbox ? await ensureCloudbaseMcp(sandbox) : undefined

    // PR #7.0：构造一轮的 hook 本地状态（同 query 内闭包共享）
    const hookLocalState: PreToolUseHookLocalState = createHookLocalState(seededClientToolResult)
    // PR #7.0：合并真正生效的 permissions（注入实际的 store——可能是 default in-memory，
    // 也可能是用户传入的；hook factory 需要它来读决策）。
    const effectivePermissions = config.permissions ? { ...config.permissions, store: permissionStore } : undefined
    const effectiveConfig = effectivePermissions ? { ...config, permissions: effectivePermissions } : config

    const built = buildClaudeQueryOptions(effectiveConfig, {
      sandboxInstance: sandbox,
      // sandboxMode hint:local provider 走 'local',有 remote sandboxInstance 走 'remote',
      // 否则 'none'。决定内置工具默认开关 + cwdPersistEngine 是否互斥。
      sandboxMode: effectiveConfig.sandbox?.provider === 'local' ? 'local' : sandbox ? 'remote' : 'none',
      extraMcpServers: cloudbaseMcp ? { cloudbase: cloudbaseMcp } : undefined,
      conversationId,
      hookLocalState,
      ...(clientToolNames ? { clientToolNames } : {}),
      ...(clientToolStore ? { clientToolStore } : {}),
      userId,
      // cwd 持久化用 conversationId 作 per-session key(同 session 跨请求复用)
      sessionId: conversationId,
    })
    const options = built.options
    syncEngine = built.syncEngine
    snapshotEngine = built.snapshotEngine
    debugFilePath = built.debugFilePath
    cwdPersistEngine = built.cwdPersistEngine
    onSnapshotEngine(snapshotEngine)

    // ── Spec B(Task 8):workspace snapshot bootstrap(首次 send + 启用时)───
    // 必须在 claudeQuery() 之前执行,否则模型可能在 restore 完成前就读到空 cwd。
    // 失败(SandboxRestoreFailed / 网络错误)向上冒,被外层 catch 翻成 error 事件;
    // bootstrapOk 保持 false,finally 跳过 send-end snapshot。
    if (snapshotEngine && sandbox) {
      await ensureSnapshotBootstrap(snapshotEngine, sandbox)
      bootstrapOk = true
    } else {
      // 没有 engine 或没有 sandbox = 没有 bootstrap 要做,后续 finally 的
      // snapshot 分支条件本身也会被跳过,这里置 true 仅为语义自洽。
      bootstrapOk = true
    }

    // ── userMemory: send-start pull(失败不抛,记 warning)───
    if (syncEngine) {
      try {
        await syncEngine.pullOnSendStart()
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[oak/userMemory] pullOnSendStart failed:', (err as Error)?.message)
      }
    }

    // ── workspacePersist: send-start pull cwd(失败不抛,记 warning)───
    if (cwdPersistEngine) {
      try {
        await cwdPersistEngine.pullOnSendStart()
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[oak/workspacePersist] pullOnSendStart failed:', (err as Error)?.message)
      }
    }

    const storage = extractStorageProvider(config)
    const promptStream = buildPromptAsync({
      input,
      storage,
      envId: config.envId,
      sessionId,
    })

    const sdkOptions = {
      ...options,
      abortController,
      ...(args.isContinuation ? { resume: sessionId } : { sessionId }),
      // ── 诊断:捕获 claude CLI 子进程的 stderr ──────────────────────
      // 这是定位"收不到 stream event"的头号信号。默认 SDK 把子进程 stderr 设为
      // "ignore",CLI 若在启动阶段崩溃(HOME 不可写 / root+bypassPermissions 被拒 /
      // 找不到 executable),错误全被吞掉,上层只看到一个空的消息流。
      // 注入 stderr 回调后,CLI 的崩溃原文会被打到 server 日志(非 SSE,不泄露给前端)。
      // 注意:子进程 --debug 的详细输出被 SDK 重定向到 debugFile(由 agent-builder 指定),
      // 不进 stderr;stderr 只承载真正写到 stderr 的内容(spawn 失败、native crash 等)。
      // debugFile 内容在 query 结束后由下方逻辑读取打日志。
      ...(debug
        ? {
            stderr: (data: string) => {
              // eslint-disable-next-line no-console
              console.error('[oak][claude-cli stderr]', data.trimEnd())
            },
          }
        : {}),
    }

    q = claudeQuery({ prompt: promptStream as never, options: sdkOptions })
    args.onQueryStarted?.()
    const adapter = config.streamAdapter ?? new AcpStreamAdapter()
    yield* adapter.adapt(q, {
      conversationId,
      sessionId,
      userId,
      turnId: randomUUID(),
    })
  } catch (err) {
    if (process.env.OAK_DEBUG === '1') {
      // eslint-disable-next-line no-console
      console.error('[oak] query threw during message loop:', err instanceof Error ? err.stack : err)
      await dumpClaudeDebugFile(debugFilePath)
    }
    yield* createErrorUpdates('Agent run failed')
  } finally {
    // ── userMemory: send-end push(abort/异常都触发,失败不抛)───
    if (syncEngine) {
      try {
        await syncEngine.pushOnSendEnd()
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[oak/userMemory] pushOnSendEnd failed:', (err as Error)?.message)
      }
    }

    // ── workspacePersist: send-end push cwd(abort/异常都触发,失败不抛)───
    if (cwdPersistEngine) {
      try {
        await cwdPersistEngine.pushOnSendEnd()
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[oak/workspacePersist] pushOnSendEnd failed:', (err as Error)?.message)
      }
    }

    // ── Spec B(Task 8):send-end workspace snapshot(失败 yield warning,不抹答案)──
    // Spec §6.1 提到 oak_workspace_snapshot_duration_ms metric;OAK 当前还没 metrics
    // 框架,留 TODO 等专门 PR 接入(写到 console.error 用于诊断)。
    // bootstrapOk 守门:若 bootstrap 抛了错,沙箱状态可能不完整,继续 snapshot 会把
    // 残缺状态推上 COS,且白白花 30s 网络 timeout。
    if (snapshotEngine && sandbox && bootstrapOk) {
      try {
        const result = await snapshotEngine.snapshot(sandbox)
        if (process.env.OAK_DEBUG === '1') {
          // eslint-disable-next-line no-console
          console.error(`[oak][workspace-snapshot] ms=${result.ms}`)
        }
        // TODO(metrics):emit oak_workspace_snapshot_duration_ms histogram(spec §6.1)
      } catch (err) {
        void err
        yield {
          sessionUpdate: 'log',
          level: 'error',
          message: 'Workspace snapshot failed',
          timestamp: Date.now(),
        }
      }
    }
  }
}

function* createErrorUpdates(message: string): Generator<AcpStreamMessage, void, unknown> {
  yield {
    sessionUpdate: 'log',
    level: 'error',
    message,
    timestamp: Date.now(),
  }
  yield {
    sessionUpdate: 'agent_phase',
    phase: 'idle',
    timestamp: Date.now(),
  }
}

// ============================================================
// 内部：resume 通用 helper（approval / client-tool 共用）
// ============================================================

/**
 * resume 阶段共用的上下文。approval 和 client-tool 两条 resume 路径
 * 都把这些字段从各自的 args 里解构出来,再传给 resumeQuery。
 */
interface ResumeContext {
  config: AgentConfig
  conversationId: string
  userId: string
  abortController: AbortController
  ensureSandbox: () => Promise<SandboxInstance | undefined>
  ensureCloudbaseMcp: (sandbox: SandboxInstance) => Promise<SdkMcpServerConfig | undefined>
  ensureSnapshotBootstrap: (engine: WorkspaceSnapshotEngine, sandbox: SandboxInstance) => Promise<void>
  onSnapshotEngine: (engine: WorkspaceSnapshotEngine | undefined) => void
  permissionStore?: PermissionStore
  clientToolNames?: ReadonlySet<string>
  clientToolStore?: ClientToolResultStore
  seededClientToolResult?: SeededClientToolResult
}

/**
 * 以 isContinuation=true 调一轮 runClaudeQuery。approval 直调 / client-tool
 * resume / approval prompt-resume 三处共用,消除 ~15 行重复的 runClaudeQuery({...}) 块。
 */
async function* resumeQuery(ctx: ResumeContext, input: string): AsyncGenerator<AcpStreamMessage, void, unknown> {
  yield* runClaudeQuery({
    config: ctx.config,
    input,
    abortController: ctx.abortController,
    sessionId: ctx.conversationId,
    conversationId: ctx.conversationId,
    userId: ctx.userId,
    isContinuation: true,
    ensureSandbox: ctx.ensureSandbox,
    ensureCloudbaseMcp: ctx.ensureCloudbaseMcp,
    ensureSnapshotBootstrap: ctx.ensureSnapshotBootstrap,
    onSnapshotEngine: ctx.onSnapshotEngine,
    permissionStore: ctx.permissionStore,
    ...(ctx.clientToolNames ? { clientToolNames: ctx.clientToolNames } : {}),
    ...(ctx.clientToolStore ? { clientToolStore: ctx.clientToolStore } : {}),
    ...(ctx.seededClientToolResult ? { seededClientToolResult: ctx.seededClientToolResult } : {}),
  })
}

/**
 * approve 后尝试直调 cloudbase 工具,patch sentinel tool_result。
 * 仅对 kernel 能直接执行的工具(mcp__cloudbase__*)有效;内置工具(Bash/Write
 * 等)无 direct invoker,返回 false 让调用方走 prompt 重发。
 *
 * @returns true = 直调+patch 成功(调用方用最小 prompt resume)
 */
async function tryDirectInvokeApproval(
  ctx: ResumeContext,
  existing: PendingApproval,
  toolUseId: string,
  decision: ApprovalDecision,
  getDirectInvoker?: () =>
    | ((toolName: string, input: Record<string, unknown>) => Promise<{ output: string; isError: boolean } | null>)
    | undefined,
): Promise<boolean> {
  if (decision.kind !== 'allow') return false
  const invoker = getDirectInvoker?.()
  if (!invoker) return false

  const bareToolName = existing.toolName.startsWith('mcp__cloudbase__')
    ? existing.toolName.replace('mcp__cloudbase__', '')
    : existing.toolName
  try {
    const effectiveInput =
      (decision.updatedInput as Record<string, unknown> | undefined) ??
      (existing.toolInput as Record<string, unknown> | undefined)
    const result = await invoker(bareToolName, effectiveInput ?? {})
    if (!result) return false
    return patchSentinelToolResult(ctx.config, ctx.conversationId, toolUseId, result.output, result.isError)
  } catch (err) {
    if (process.env.OAK_DEBUG === '1') {
      // eslint-disable-next-line no-console
      console.error('[oak][approval] direct invoke failed, fallback to prompt resume:', err)
    }
    return false
  }
}

// ============================================================
// 内部：注入审批决策并 resume agent 运行（PR #7.0）
// ============================================================

interface RunApprovalResumeArgs {
  config: AgentConfig
  conversationId: string
  userId: string
  toolUseId: string
  decision: ApprovalDecision
  abortController: AbortController
  ensureSandbox: () => Promise<SandboxInstance | undefined>
  ensureCloudbaseMcp: (sandbox: SandboxInstance) => Promise<SdkMcpServerConfig | undefined>
  ensureSnapshotBootstrap: (engine: WorkspaceSnapshotEngine, sandbox: SandboxInstance) => Promise<void>
  onSnapshotEngine: (engine: WorkspaceSnapshotEngine | undefined) => void
  permissionStore?: PermissionStore
  clientToolNames?: ReadonlySet<string>
  clientToolStore?: ClientToolResultStore
  /**
   * 返回 cloudbase 工具的直调函数（approve 后直接执行拿结果 patch transcript）。
   * 用 getter 而非直接传值：cloudbaseInvoke 在 ensureCloudbaseMcp 完成后才有值。
   */
  getDirectInvoker?: () =>
    | ((toolName: string, input: Record<string, unknown>) => Promise<{ output: string; isError: boolean } | null>)
    | undefined
}

async function* runApprovalResume(args: RunApprovalResumeArgs): AsyncGenerator<AcpStreamMessage, void, unknown> {
  const {
    config,
    conversationId,
    userId,
    toolUseId,
    decision,
    abortController,
    ensureSandbox,
    ensureCloudbaseMcp,
    ensureSnapshotBootstrap,
    onSnapshotEngine,
    permissionStore,
    clientToolNames,
    clientToolStore,
    getDirectInvoker,
  } = args

  if (!permissionStore) {
    yield* createErrorUpdates('Approval resume is not configured')
    return
  }

  const existing = await permissionStore.get({ conversationId, toolUseId })
  if (!existing) {
    yield* createErrorUpdates('No pending approval found')
    return
  }
  if (existing.decision) {
    yield* createErrorUpdates('Approval has already been resolved')
    return
  }

  await permissionStore.put({ ...existing, decision })

  const ctx: ResumeContext = {
    config,
    conversationId,
    userId,
    abortController,
    ensureSandbox,
    ensureCloudbaseMcp,
    ensureSnapshotBootstrap,
    onSnapshotEngine,
    permissionStore,
    clientToolNames,
    clientToolStore,
  }

  // ── approve 直调（cloudbase 工具）──
  // approve 后 kernel 直接调工具拿结果 patch 进 transcript,模型看到正常结果
  // 继续,不重发。内置工具(Bash/Write 等)无 direct invoker → 走下方 prompt 重发。
  if (await tryDirectInvokeApproval(ctx, existing, toolUseId, decision, getDirectInvoker)) {
    yield* resumeQuery(ctx, '[系统通知] 请继续。')
    return
  }

  // ── prompt 重发（内置工具，或直调失败的 fallback）──
  // 确定性 prompt + 注入原始 toolInput，强制模型用相同参数重发，避免改写命令/重复调用。
  // resume 后 PreToolUse hook 按 toolName 命中 store 里的 decision → 放行真实执行。
  yield* resumeQuery(ctx, buildResumePrompt(existing.toolName, decision, existing.toolInput))
}

// ============================================================
// 内部：注入客户端工具结果并 resume agent 运行（PR #7.1）
// ============================================================

/**
 * 把 transcript 里指定 toolUseId 的 sentinel tool_result（is_error=true）
 * patch 成真实结果。client-tool 和 approval 直调共用。
 *
 * 原理：hook deny 工具时 SDK 记了一条 tool_result(is_error, sentinel content)。
 * resume 时 SDK 重放 transcript，模型看到 error 会重试（新 toolUseId，导致 mismatch）。
 * patch 成正常结果后，模型看到干净结果，自然继续，不重发。
 *
 * @returns 是否成功 patch
 */
async function patchSentinelToolResult(
  config: AgentConfig,
  conversationId: string,
  toolUseId: string,
  output: unknown,
  isError: boolean,
): Promise<boolean> {
  const resultText = typeof output === 'string' ? output : JSON.stringify(output)
  const store = config.session?.store as
    | {
        loadRecent?: (key: { projectKey: string; sessionId: string }, limit: number) => Promise<unknown[] | null>
        load?: (key: { projectKey: string; sessionId: string }) => Promise<unknown[] | null>
        append?: (key: { projectKey: string; sessionId: string }, entries: unknown[]) => Promise<void>
      }
    | undefined
  const projectKey = config.session?.projectKey ?? config.envId
  const sessionKey = { projectKey, sessionId: conversationId }

  if (!store?.append) return false
  // 优先用 loadRecent(只拉最近 N 条);store 不支持时退回全量 load。
  // sentinel 必然是最近写入的几条之一,一轮 tool_use+tool_result 通常 2 条,
  // 取 20 条足够覆盖,且避免长 session 全量 load 在轮询里被放大。
  const RECENT_LIMIT = 20
  const loadEntries = store.loadRecent
    ? () => store.loadRecent!(sessionKey, RECENT_LIMIT)
    : store.load
      ? () => store.load!(sessionKey)
      : null
  if (!loadEntries) return false

  try {
    // 轮询等待 sentinel entry 落盘。
    //
    // SDK 的 sentinel tool_result append() 是在 generator 返回「之后」通过
    // setTimeout 调度的 deferred 写入(不是 generator 内的 await，已验证：
    // generator 结束 ≠ sentinel 落盘，需要 ~50-150ms）。本函数在「下一个 HTTP
    // 请求」里跑，所以要轮询直到 sentinel 出现。命中通常 1-3 次(50-150ms)；
    // 上限 1s。每次只拉最近 RECENT_LIMIT 条(loadRecent)，避免长 session 全量拉取。
    //
    // 这是「优化路径」的等待窗口，不是正确性保证：若超时返回 false，上游
    // runClientToolResume 会回退到 retry prompt，hook 的 scanRecent 仍能从
    // clientToolStore 确定性地注入结果(见 runClientToolResume 的 fallback 分支)。
    // 命中则省掉一次模型重发 tool_call 的往返。
    let entries: Array<Record<string, unknown>> | null = null
    for (let attempt = 0; attempt < 20; attempt++) {
      entries = (await loadEntries()) as Array<Record<string, unknown>> | null
      if (entries) {
        const found = entries.some((e) => {
          const msg = e.message as { content?: unknown[] } | undefined
          if (!Array.isArray(msg?.content)) return false
          return msg.content.some(
            (b) =>
              typeof b === 'object' &&
              b !== null &&
              (b as { type?: string }).type === 'tool_result' &&
              (b as { tool_use_id?: string }).tool_use_id === toolUseId &&
              (b as { is_error?: boolean }).is_error,
          )
        })
        if (found) break
      }
      await new Promise((r) => setTimeout(r, 50))
    }

    if (!entries) return false
    for (const entry of entries) {
      const msg = entry.message as
        | { content?: Array<{ type: string; tool_use_id?: string; is_error?: boolean; content?: unknown }> }
        | undefined
      const blocks = msg?.content
      if (!Array.isArray(blocks)) continue

      let patched = false
      for (const block of blocks) {
        if (block.type === 'tool_result' && block.tool_use_id === toolUseId && block.is_error) {
          // SDK 正常 tool_result 的 content 是纯字符串（已验证）
          block.content = resultText
          block.is_error = isError
          // 同步 entry 级 toolUseResult（SDK 据此判断工具执行状态）
          ;(entry as Record<string, unknown>).toolUseResult = {
            stdout: resultText,
            stderr: '',
            interrupted: false,
            isImage: false,
            noOutputExpected: false,
          }
          patched = true
        }
      }
      if (patched) {
        await store.append(sessionKey, [entry]) // upsert by uuid
        await new Promise((r) => setTimeout(r, 200)) // FlexDB 最终一致，等传播
        return true
      }
    }
    return false
  } catch (err) {
    if (process.env.OAK_DEBUG === '1') {
      // eslint-disable-next-line no-console
      console.error('[oak][patchSentinelToolResult] failed:', err)
    }
    return false
  }
}

interface RunClientToolResumeArgs {
  config: AgentConfig
  conversationId: string
  userId: string
  toolUseId: string
  output: unknown
  isError: boolean
  abortController: AbortController
  ensureSandbox: () => Promise<SandboxInstance | undefined>
  ensureCloudbaseMcp: (sandbox: SandboxInstance) => Promise<SdkMcpServerConfig | undefined>
  ensureSnapshotBootstrap: (engine: WorkspaceSnapshotEngine, sandbox: SandboxInstance) => Promise<void>
  onSnapshotEngine: (engine: WorkspaceSnapshotEngine | undefined) => void
  permissionStore?: PermissionStore
  clientToolNames: ReadonlySet<string>
  clientToolStore?: ClientToolResultStore
}

async function* runClientToolResume(args: RunClientToolResumeArgs): AsyncGenerator<AcpStreamMessage, void, unknown> {
  const {
    config,
    conversationId,
    userId,
    toolUseId,
    output,
    isError,
    abortController,
    ensureSandbox,
    ensureCloudbaseMcp,
    ensureSnapshotBootstrap,
    onSnapshotEngine,
    permissionStore,
    clientToolNames,
    clientToolStore,
  } = args

  if (!clientToolStore) {
    yield* createErrorUpdates('Client tool resume is not configured')
    return
  }

  const existing = await clientToolStore.get({ conversationId, toolUseId })
  if (!existing) {
    yield* createErrorUpdates('No pending client tool found')
    return
  }
  if (existing.result) {
    yield* createErrorUpdates('Client tool result has already been resolved')
    return
  }

  await clientToolStore.put({ ...existing, result: { output, isError } })

  // Patch the sentinel tool_result so the model sees a clean result on resume
  // (no retry, no toolUseId mismatch). Best-effort — falls back to retry prompt.
  const patched = await patchSentinelToolResult(config, conversationId, toolUseId, output, isError)

  const seed: SeededClientToolResult = {
    toolName: existing.toolName,
    originalToolUseId: toolUseId,
    result: { output, isError },
    toolInput: existing.toolInput,
  }

  // patch 成功则模型通常不重调。删掉 store,避免后续 AskUserQuestion 被 scanRecent 脏数据命中。
  // 同请求仍可能误重调,seed 覆盖那一小段。patch 失败则保留 store 给 custom stub / hook 兜底。
  if (patched) {
    await clientToolStore.delete({ conversationId, toolUseId })
  }

  // patch 成功 → 最小 prompt(模型看到干净结果,自然继续)
  // patch 失败 → 回退到"请重新调用"prompt(AskUserQuestion hook 注入 answers;custom stub 读 store)
  const resumePrompt = patched
    ? `[系统通知] 请继续。`
    : isError
      ? `[系统通知] 用户为刚才的工具调用 \`${existing.toolName}\` 提供了执行错误结果。请重新调用该工具以获取结果（hook 会注入），然后基于错误结果继续。`
      : `[系统通知] 用户为刚才的工具调用 \`${existing.toolName}\` 提供了实际执行结果。请重新调用该工具以获取该结果（hook 会自动注入），然后基于结果继续。`

  const ctx: ResumeContext = {
    config,
    conversationId,
    userId,
    abortController,
    ensureSandbox,
    ensureCloudbaseMcp,
    ensureSnapshotBootstrap,
    onSnapshotEngine,
    permissionStore,
    clientToolNames,
    clientToolStore,
    seededClientToolResult: seed,
  }
  yield* resumeQuery(ctx, resumePrompt)
}

// ============================================================
// 内部：askUser resume 已合并到 runClientToolResume
// ============================================================
// askUser 现在用统一的 respondToolUse API:
//   host 收到 client/AskUserQuestion → 收集 answers →
//   调 respondToolUse({ toolUseId, output: { answers }, isError: false })。
// 不再有独立的 runAskUserResume / respondAskUser API。

/**
 * 构造 resume 阶段给模型的引导 prompt。
 *
 * - allow：让模型重新发起被审批的工具调用（hook 这次会放行）
 * - deny：告诉模型用户拒绝了，不要再重试
 */
function buildResumePrompt(toolName: string, decision: ApprovalDecision, toolInput?: unknown): string {
  if (decision.kind === 'allow') {
    // 优先使用用户修改后的参数；否则注入原始参数，强制模型用相同参数重发，
    // 避免模型自由发挥改写命令（这是 approve 后重复/变更 tool_call 的根因）。
    const effectiveInput = decision.updatedInput ?? toolInput
    const inputHint =
      effectiveInput !== undefined
        ? `请使用以下完全相同的参数调用，不要改动：\n${JSON.stringify(effectiveInput)}`
        : '请使用与刚才完全相同的参数调用。'
    return (
      `[系统通知] 用户已批准刚才的工具调用 \`${toolName}\`。` +
      `请立即重新调用该工具完成原任务，不要再询问用户，也不要改写参数。${inputHint}`
    )
  }
  // deny
  const reason = decision.reason ?? '未给出原因'
  return (
    `[系统通知] 用户已拒绝刚才的工具调用 \`${toolName}\`，原因：${reason}。` +
    '请不要重试该工具，向用户说明并询问替代方案。'
  )
}

// ============================================================
// 内部：辅助函数
// ============================================================

function extractStorageProvider(config: AgentConfig): StorageProvider | undefined {
  const raw = config.storage
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object') {
    throw new InvalidConfigError('AgentConfig.storage must be an object implementing StorageProvider')
  }
  const candidate = raw as Record<string, unknown>
  if (typeof candidate.resolveAttachment !== 'function') {
    throw new InvalidConfigError(
      'AgentConfig.storage does not implement StorageProvider (resolveAttachment missing). ' +
        'Use InMemoryStorage or CloudBaseStorage from @cloudbase/open-agent-kernel.',
    )
  }
  return raw as StorageProvider
}

function extractSandboxRuntime(config: AgentConfig): SandboxRuntime | undefined {
  const raw = config.sandbox?.runtime
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object') {
    throw new InvalidConfigError('AgentConfig.sandbox.runtime must be an object implementing SandboxRuntime')
  }
  const candidate = raw as Record<string, unknown>
  if (typeof candidate.acquire !== 'function') {
    throw new InvalidConfigError(
      'AgentConfig.sandbox.runtime does not implement SandboxRuntime (acquire missing). ' +
        'Use AgsStatefulSandbox from @cloudbase/open-agent-kernel.',
    )
  }
  return raw as SandboxRuntime
}

function isCloudbaseToolsEnabled(config: AgentConfig): boolean {
  if (!config.sandbox?.runtime) return false
  return config.sandbox.cloudbaseTools !== false
}

async function resolveUserCredentials(config: AgentConfig): Promise<CloudBaseUserCredentials> {
  const raw = config.sandbox?.userCredentials
  let creds: SandboxUserCredentials | undefined

  if (typeof raw === 'function') {
    creds = await (raw as () => Promise<SandboxUserCredentials>)()
  } else if (raw && typeof raw === 'object') {
    creds = raw as SandboxUserCredentials
  }

  if (creds) {
    return {
      envId: creds.envId ?? config.envId,
      ...(creds.accessKey ? { accessKey: creds.accessKey } : {}),
      ...(creds.secretId ? { secretId: creds.secretId } : {}),
      ...(creds.secretKey ? { secretKey: creds.secretKey } : {}),
      ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
    }
  }

  const platformCreds = config.credentials

  // 没有显式 credentials 时,fallback 到 CLOUDBASE_APIKEY env(node-sdk 自身也支持此 fallback,
  // 但 sandbox MCP 需要主动注入到容器 env,所以这里要显式读出来)
  if (!platformCreds?.accessKey && (!platformCreds?.secretId || !platformCreds.secretKey)) {
    const envApiKey = process.env.CLOUDBASE_APIKEY
    if (typeof envApiKey === 'string' && envApiKey.length > 0) {
      return {
        envId: config.envId,
        accessKey: envApiKey,
      }
    }
    throw new InvalidConfigError(
      'CloudBase MCP tools require user credentials. ' +
        'Either set AgentConfig.sandbox.userCredentials, ' +
        'pass AgentConfig.credentials (accessKey or secretId/secretKey), ' +
        'or set process.env.CLOUDBASE_APIKEY. ' +
        'To disable cloudbase tools entirely, pass `sandbox: { cloudbaseTools: false }`.',
    )
  }

  return {
    envId: platformCreds.envId || config.envId,
    ...(platformCreds.accessKey ? { accessKey: platformCreds.accessKey } : {}),
    ...(platformCreds.secretId ? { secretId: platformCreds.secretId } : {}),
    ...(platformCreds.secretKey ? { secretKey: platformCreds.secretKey } : {}),
    ...(platformCreds.sessionToken ? { sessionToken: platformCreds.sessionToken } : {}),
  }
}

function createSessionsManagement(config: AgentConfig): Agent['sessions'] {
  return {
    async list(opts): Promise<SessionSummary[]> {
      const store = config.session?.store as
        | {
            listSessions?: (k: string) => Promise<Array<{ sessionId: string; mtime: number; userId?: string }>>
          }
        | undefined
      if (!store?.listSessions) return []
      const projectKey = config.session?.projectKey ?? config.envId
      const sessions = await store.listSessions(projectKey)
      void opts
      return sessions.map((s) => ({
        conversationId: s.sessionId,
        userId: s.userId ?? '',
        status: 'idle' as const,
        createdAt: s.mtime,
        updatedAt: s.mtime,
      }))
    },
    async get(conversationId): Promise<SessionSummary | null> {
      const store = config.session?.store as
        | {
            getSession?: (
              k: string,
              sid: string,
            ) => Promise<{ sessionId: string; mtime: number; userId?: string } | null>
          }
        | undefined
      if (!store?.getSession) return null
      const projectKey = config.session?.projectKey ?? config.envId
      const hit = await store.getSession(projectKey, conversationId)
      if (!hit) return null
      return {
        conversationId: hit.sessionId,
        userId: hit.userId ?? '',
        status: 'idle' as const,
        createdAt: hit.mtime,
        updatedAt: hit.mtime,
      }
    },
    async delete(conversationId): Promise<void> {
      const store = config.session?.store as
        | { delete?: (key: { projectKey: string; sessionId: string }) => Promise<void> }
        | undefined
      if (!store?.delete) return
      const projectKey = config.session?.projectKey ?? config.envId
      await store.delete({ projectKey, sessionId: conversationId })
    },
  }
}

function mapSummary(raw: unknown): SessionSummary {
  const r = (raw ?? {}) as Record<string, unknown>
  return {
    conversationId: typeof r.sessionId === 'string' ? r.sessionId : '',
    userId: '',
    status: 'idle',
    createdAt: typeof r.mtime === 'number' ? r.mtime : 0,
    updatedAt: typeof r.mtime === 'number' ? r.mtime : 0,
    metadata: typeof r.data === 'object' && r.data !== null ? (r.data as Record<string, unknown>) : {},
  }
}

/**
 * 读取 claude CLI 的 debug-file 并打到 console.error(OAK_DEBUG 诊断用)。
 *
 * SDK 把子进程 --debug 的详细输出写到 debug-file(不进 stderr),这是定位
 * "子进程 exit code 0 却 0 条消息"这类静默失败的唯一窗口:文件里通常含
 * spawn 命令行、模型 API 请求/响应、写文件失败、stdin 协议握手等真因。
 *
 * 只读尾部(最多 ~16KB),避免日志爆量;读不到文件不报错(graceful)。
 */
async function dumpClaudeDebugFile(debugFilePath: string | undefined): Promise<void> {
  if (!debugFilePath) return
  try {
    const { readFile, stat } = await import('node:fs/promises')
    const st = await stat(debugFilePath).catch(() => undefined)
    if (!st || st.size === 0) {
      // eslint-disable-next-line no-console
      console.error(
        `[oak][claude-debug] debug-file empty or missing at ${debugFilePath} ` +
          `(size=${st?.size ?? 'n/a'}). 子进程可能在写 debug-file 之前就退出,或该路径不可写。`,
      )
      return
    }
    const MAX = 16 * 1024
    const buf = await readFile(debugFilePath)
    const tail = buf.length > MAX ? buf.subarray(buf.length - MAX).toString('utf8') : buf.toString('utf8')
    // eslint-disable-next-line no-console
    console.error(
      `[oak][claude-debug] ${debugFilePath} (size=${buf.length}B, showing last ${Math.min(buf.length, MAX)}B):\n${tail}`,
    )
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[oak][claude-debug] failed to read debug-file:', (err as Error)?.message)
  }
}
