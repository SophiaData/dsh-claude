/** Remote-only native CLI attachment. It owns no Chat/Agent loop and has no shell runner. */
import { randomUUID } from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import { Remote, bindTypertRemote } from '@deepseek-ai/dsh-typert-protocol'
import { NativeManagementPrototype } from './native-management-proto.ts'

// Wire envelopes are validated at the authenticated gateway; data stays opaque
// UTF-8 on the terminal stream, outside the model-visible Session surface.
type AgentLike = { id: string; session: { header: { cwd?: unknown } } }
type ManagementConfig = NonNullable<ConstructorParameters<typeof NativeManagementPrototype>[1]>
type ManagementAdapter = ConstructorParameters<typeof NativeManagementPrototype>[0]

/** Attach at most one native terminal to an existing live host Session.
 *  The managing PTY is separate from the Agent: closing the terminal never
 *  disposes the Session or deposits terminal keystrokes into a model prompt. */
export class NativeTerminalService extends Service {
  static inject = ['agents', 'typert']
  readonly typertRemote: ReturnType<typeof bindTypertRemote<this>>
  readonly terminals: NativeManagementPrototype
  // Ownership is instance-bound. A disposed/replaced Agent does not regain
  // access to a process merely because a new Agent has the same persistent ID.
  // Cordis calls services through its tracing Proxy. Native #fields reject
  // that receiver; TypeScript-private fields remain method-visible through it.
  private readonly owners = new Map<string, { id: string; agent: AgentLike }>()
  private readonly connected = new Set<string>()
  private readonly claims = new Set<string>()

  constructor(ctx: any, config: ManagementConfig & { backend?: ManagementAdapter } = {}) {
    super(ctx, 'nativeTerminals')
    const { backend, releaseExited, ...limits } = config
    const unavailable: ManagementAdapter = {
      spawn() { throw new Error('原生终端缺少部署的原生适配器') },
      async terminate() { throw new Error('原生终端缺少部署的原生适配器') },
    }
    this.terminals = new NativeManagementPrototype(backend ?? unavailable, { ...limits, releaseExited })
    ctx.effect(() => () => {
      for (const id of this.connected) this.terminals.subscribe(id, () => {})()
      this.connected.clear()
    })
    // The gateway requires a visible binding backed by this Service instance.
    // Its SRC JSON wire is not a client-reflectable JSON schema.
    this.typertRemote = bindTypertRemote(this, 'nativeTerminals', { namespace: 'nativeTerminals' })
    ctx.effect(() => () => this.terminals.dispose(), 'native terminal process cleanup')
    ctx.on('agent/disposed', ({ agent }: { agent: AgentLike }) => {
      const owned = this.owners.get(agent.id)
      if (!owned || owned.agent !== agent) return
      if (ctx.agents.get(agent.id) !== undefined) return
      // No calls are accepted for this disposed instance. Keep its record
      // while cleanup is in flight or uncertain; release only on confirmed close.
      const stop = async () => {
        // The manager routes an observed exit or failed teardown to
        // verification only, never to a second termination.
        await this.terminals.closeSession(owned.id)
        if (this.owners.get(agent.id) === owned && !this.terminals.getSession(owned.id)) {
          this.owners.delete(agent.id)
          this.connected.delete(owned.id)
        }
      }
      void stop().catch(error => console.error('原生终端在会话退出后未能确认回收，保留记录', error))
    })
  }

  private liveOwner(request: { sessionId: string; id: string }): { agent: AgentLike; pid: string } {
    if (typeof request.sessionId !== 'string' || typeof request.id !== 'string') throw new Error('终端会话标识无效')
    const owned = this.owners.get(request.sessionId)
    if (!owned || owned.id !== request.id) throw new Error('终端不属于当前会话')
    if ((this.ctx as any).agents.get(request.sessionId) !== owned.agent) throw new Error('终端不属于当前实时会话')
    return { agent: owned.agent, pid: request.sessionId }
  }

  @Remote('list')
  list(request: { sessionId?: string }) {
    // SRC descriptors require a plain, default-free parameter; callers may
    // still omit the request object in-process.
    request ??= {}
    if (request.sessionId !== undefined && typeof request.sessionId !== 'string') throw new Error('会话标识无效')
    if (request?.sessionId !== undefined) {
      const agent: AgentLike | undefined = (this.ctx as any).agents.get(request.sessionId)
      if (!agent) throw new Error('当前会话不存在')
      const owned = this.owners.get(agent.id)
      if (owned && owned.agent !== agent) throw new Error('旧终端仍关联此会话标识；请在原真实会话中完成回收')
      const id = owned?.id
      const row = id ? this.terminals.getSession(id) : undefined
      return row ? [{ ...row, terminalId: row.id, sessionId: agent.id }] : []
    }
    // Gateway access policy runs before this unscoped branch: an owner is
    // admitted implicitly; a non-owner only when deployment policy allows
    // the global action. Do not claim this method independently enforces
    // owner-only access. No arbitrary session or executable selection is
    // accepted: these are already-created terminal rows.
    // Expose the existing owner relation, never infer it from a path or PID.
    // Keep the original session identity even while a disposed Agent waits
    // for confirmed cleanup, so an unconfirmed terminal does not vanish.
    const ownerByTerminal = new Map<string, string>()
    for (const [sessionId, owned] of this.owners) ownerByTerminal.set(owned.id, sessionId)
    return this.terminals.listSessions().flatMap(row => {
      const sessionId = ownerByTerminal.get(row.id)
      return sessionId === undefined ? [] : [{ ...row, terminalId: row.id, sessionId }]
    })
  }

  @Remote('launch')
  async launch(request: { sessionId: string; preset: 'claude' | 'codex' | 'agy'; cols: number; rows: number }) {
    const agent: AgentLike | undefined = (this.ctx as any).agents.get(request.sessionId)
    if (!agent) throw new Error('原生终端必须关联当前存在的真实 Host 会话')
    const existing = this.owners.get(agent.id)
    if (existing) throw new Error(existing.agent === agent ? '此会话已关联一个原生终端，请先关闭原终端' : '旧会话的终端尚需确认回收')
    const cwd = agent.session?.['header']?.cwd
    if (typeof cwd !== 'string') throw new Error('会话尚未指定项目目录，不能启动CLI')
    // This is deliberately a terminal attachment, not an Agent preset route:
    // Claude/Codex/Agy own their loops and tools.
    if (request.preset !== 'claude' && request.preset !== 'codex' && request.preset !== 'agy') throw new Error('请选择 Claude / Codex / Agy')
    if (!Number.isInteger(request.cols) || !Number.isInteger(request.rows) || request.cols < 1 || request.rows < 1 || request.cols > 4096 || request.rows > 4096) throw new Error('终端尺寸无效')
    if (this.claims.has(agent.id)) throw new Error('该会话的终端正在启动，请等待当前请求结果')
    this.claims.add(agent.id)
    try {
      let row
      try {
        row = await this.terminals.createSession({ preset: request.preset, cwd, cols: request.cols, rows: request.rows })
      } catch (error) {
        const failure = error as { code?: unknown; terminalId?: unknown }
        const failedId = failure?.code === 'TERMINAL_CLEANUP_UNCONFIRMED' && typeof failure.terminalId === 'string' ? failure.terminalId : undefined
        const failed = failedId ? this.terminals.getSession(failedId) : undefined
        if (!failedId || !failed || this.owners.has(agent.id)) throw error
        // Only this launch's failed attempt owns that id. Keep it addressable
        // so the caller can inspect and confirm cleanup instead of starting a
        // second terminal for the same Session.
        this.owners.set(agent.id, { id: failedId, agent })
        throw error
      }
      if (!row) throw new Error('宿主没有返回原生终端记录')
      const owned = { id: row.id, agent }
      this.owners.set(agent.id, owned)
      // A launcher can create an already-dead process. Never let a client
      // interpret a newly created shell as a healthy running CLI.
      const state = this.terminals.getSession(row.id)
      if (!state) throw new Error('终端已创建但无法读取进程状态，保留记录等待确认')
      if (state.status !== 'running') throw new Error('原生终端已退出或正在等待清理确认，暂不能输入')
      // Keep a native observer while the service is mounted, even if the user
      // later connects from a browser. It is not evidence that teardown occurred.
      this.terminals.subscribe(row.id, () => {})
      this.connected.add(row.id)
      return { sessionId: agent.id, terminal: { ...state, terminalId: state.id, sessionId: agent.id } }
    } finally {
      this.claims.delete(agent.id)
    }
  }

  @Remote('input')
  input(request: { sessionId: string; id: string; text: string }) {
    // SRC JSON cannot carry Uint8Array. Use explicit Unicode text at the
    // browser boundary; another codec for raw bytes requires its own adapter.
    if (typeof request.text !== 'string') throw new Error('终端输入无效')
    this.liveOwner(request)
    this.terminals.write(request.id, Buffer.from(request.text, 'utf8'))
  }

  @Remote('resize')
  resize(request: { sessionId: string; id: string; cols: number; rows: number }) {
    if (!Number.isInteger(request.cols) || !Number.isInteger(request.rows) || request.cols < 2 || request.cols > 1000 || request.rows < 1 || request.rows > 500) throw new Error('终端尺寸无效')
    this.liveOwner(request)
    this.terminals.resize(request.id, request.cols, request.rows)
  }

  @Remote({ name: 'stream', mode: 'stream' })
  async *stream(request: { sessionId: string; id: string }) {
    // Gateway reads the cancellation signal from ctx.invocation, not the
    // business argument list. An optional parameter would still be reflected
    // as a required SRC JSON argument by the real gateway.
    const signal: AbortSignal | undefined = (this.ctx as any).invocation?.signal
    const id = request.id
    this.liveOwner(request)
    // Opening confirms subscription is installed before returning any gap.
    type TerminalItem = { type: 'ready'; id: string; snapshotBytes: number }
      | { type: 'chunk'; id: string; b64: string }
      | { type: 'exit'; id: string; exitCode: number | null }
      | { type: 'closed'; id: string; exitCode: number | null }
      | { type: 'unconfirmed'; id: string; message: string }
    let queue: Array<{ item: TerminalItem; bytes: number }> = []
    let queuedBytes = 0
    let overflow = false
    let terminalQueued = false
    let wake: (() => void) | undefined
    let onAbort: (() => void) | undefined
    let closed = false
    let detach: (() => void) | undefined
    const budget = Math.max(262144, this.terminals.config.ringBytes ?? 262144) + 65536
    const terminal = (item: TerminalItem) => item.type === 'exit' || item.type === 'closed' || item.type === 'unconfirmed'
    const send = (item: TerminalItem, bytes = 0) => {
      if (closed || overflow || terminalQueued) return
      if (queuedBytes + bytes > budget) {
        overflow = true
        const abort = wake; wake = undefined; abort?.()
        return
      }
      queue.push({ item, bytes }); queuedBytes += bytes
      if (terminal(item)) terminalQueued = true
      const resume = wake; wake = undefined; resume?.()
    }
    try {
      // The bounded ring snapshot is {sequence, bytes}, not the byte array
      // itself. Keep its exact bytes for the opening frame.
      const history = this.terminals.replay(id).bytes
      const opening = this.terminals.getSession(id)
      if (!opening) throw new Error('当前原生终端不存在')
      queue.push({ item: { type: 'ready', id, snapshotBytes: history.length }, bytes: 0 })
      if (history.length) send({ type: 'chunk', id, b64: Buffer.from(history).toString('base64') }, history.length)
      if (opening.status === 'exited') {
        // An exit already observed before this subscriber arrived remains an
        // exit fact. It must not wait for another event that cannot occur.
        send({ type: 'exit', id, exitCode: opening.exitCode })
      } else if (opening.status === 'cleaning') {
        throw new Error('终端正在清理，不能订阅新的终端事件')
      } else {
        detach = this.terminals.subscribe(id, event => {
          if (event.type === 'output') send({ type: 'chunk', id, b64: Buffer.from(event.bytes).toString('base64') }, event.bytes.byteLength)
          else if (event.type === 'exit') send({ type: 'exit', id, exitCode: event.exitCode })
          else if (event.type === 'closed') send({ type: 'closed', id, exitCode: event.exitCode })
          else send({ type: 'unconfirmed', id, message: event.message })
        })
      }
      for (;;) {
        if (closed || signal?.aborted) return
        if (overflow) throw new Error('原生终端输出积压超出上限，请重新打开终端观察')
        while (queue.length) {
          if (overflow) throw new Error('原生终端输出积压超出上限，请重新打开终端观察')
          if (closed || signal?.aborted) return
          const { item, bytes } = queue.shift()!
          queuedBytes -= bytes
          yield item
          if (closed || signal?.aborted) return
          if (overflow) throw new Error('原生终端输出积压超出上限，请重新打开终端观察')
          if (terminal(item)) return
        }
        if (overflow) throw new Error('原生终端输出积压超出上限，请重新打开终端观察')
        if (terminalQueued) return
        if (closed || signal?.aborted) return
        await new Promise<void>(resolve => {
          let settled = false
          const finish = () => { if (!settled) { settled = true; resolve() } }
          wake = () => { wake = undefined; finish() }
          onAbort = () => { wake = undefined; finish() }
          signal?.addEventListener('abort', onAbort, { once: true })
          if (signal?.aborted) onAbort()
        }).finally(() => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          wake = undefined; onAbort = undefined
        })
      }
    } finally {
      closed = true
      detach?.()
      wake?.()
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      queue = []; queuedBytes = 0
    }
  }

  @Remote('close')
  async close(request: { sessionId: string; id: string }) {
    this.liveOwner(request)
    const owner = this.owners.get(request.sessionId)
    if (!owner || !this.terminals.getSession(request.id)) throw new Error('当前原生终端不存在')
    // Retain ownership on a rejected confirmation. Expose the error instead of
    // detaching the shell and silently losing the outstanding cleanup record.
    // The manager chooses verification-only if an exit was observed or a
    // terminate attempt already happened, and shares any in-flight cleanup.
    const exitCode = await this.terminals.closeSession(request.id)
    if (this.terminals.getSession(request.id)) throw new Error('宿主尚未确认终端回收')
    if (this.owners.get(request.sessionId) === owner) this.owners.delete(request.sessionId)
    this.connected.delete(request.id)
    return { exitCode }
  }
}


// Export only the explicitly listed methods to the real DSH Gateway. The
// invoking owner or a restricted call policy is checked before these methods;
// `id` must then match a native process already owned by a live Session.
