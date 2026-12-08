/**
 * Session delete — the Host half.
 *
 * DSH ships no delete operation (`dsh-session-persistence-jsonl` known
 * limitation: "no session files are deleted … the seam has no delete
 * interface"), so this plugin owns everything a permanently deleted session
 * leaves behind:
 *
 * 1. the session log directory `<sessionRoot>/<project>/<session-id>/`, whose
 *    path comes from the persistence snapshot's `location` — or, for a log
 *    whose header cannot be decoded, from the on-disk layout, since exactly
 *    those sessions are the ones that cannot be opened at all;
 * 2. its entries in the Workspace registry's archived and pinned sets (the
 *    Session Controller then reports the cold session as `not-found`, so the
 *    row disappears);
 * 3. the derived projection save `<dsh home>/storages/session_projcache/sessions/<id>.json`.
 *
 * One deletion routine serves every entry point: the sidebar session menu
 * (`client.js` asks the Host to plan, then to delete), the
 * `/delete-session <id>` slash command (a Host-side command: it never writes
 * into the deleted session's own log, which a command registered for that
 * session would), and the `session_delete` agent tool.
 *
 * The two browser routes are registered on `webServer`, not on the shell's
 * authenticated fetch surface: `/plugins/<package>/api/...` is served without
 * the page's session authorization, so the delete route rejects any caller that
 * does not present this plugin's own marker header.
 *
 * @module dsh-session-delete
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

/** Cordis plugin name. */
export const name = 'session-delete'

/** Peers required before activation. */
export const inject = ['sessions', 'sessionPersistence', 'workspaceRegistry', 'commands', 'tools', 'webServer']

/** Route prefix of this plugin's JSON endpoints, served by the shell's web server. */
const ROUTE = '/plugins/dsh-session-delete/api'

/** Marker header the browser half sends; a cross-origin page cannot set it. */
const MARKER_HEADER = 'x-dsh-session-delete'

/** Derived projection save of the shipped json storage backend. */
const PROJECTION_CACHE_FILE = ['storages', 'session_projcache', 'sessions']

/** Accept every id shape DSH writes: `session-<uuid>` and bare `<uuid>`. */
const SESSION_ID = /^(?:session-[A-Za-z0-9-]+|[A-Za-z0-9-]{8,})$/u

/**
 * Is `target` the same directory as `parent` or one below it?
 * @param parent - absolute ancestor directory.
 * @param target - absolute candidate.
 */
function isInside(parent, target) {
  const fold = process.platform === 'win32' ? value => value.toLowerCase() : value => value
  const rel = relative(fold(parent), fold(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * The session root implied by one artifact path
 * (`<root>/<project>/<session-id>/<file>`).
 * @param path - the snapshot's artifact path.
 */
function sessionRootOf(path) {
  return dirname(dirname(dirname(path))) || undefined
}

/**
 * Validate an id supplied by a person or the agent.
 * @param sessionId - untrusted id.
 */
function requireId(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!SESSION_ID.test(id)) throw new Error(`不是有效的会话 id：${String(sessionId)}`)
  return id
}

/**
 * Drop the derived projection save for one session; never throws. The file is
 * derived state, so removing only the exact document keeps the delete working
 * even when the cache is already gone.
 * @param ctx - plugin context, for logging.
 * @param id - deleted session id.
 */
async function dropProjectionCache(ctx, id) {
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    await rm(join(home, ...PROJECTION_CACHE_FILE, `${id}.json`), { force: true })
  } catch (error) {
    ctx.logger.warn('session delete: projection cache cleanup failed for %s: %s', id, error)
  }
}

/**
 * Find a stored session's log directory.
 * `list()` is preferred because it skips artifacts whose header cannot be
 * decoded, so one broken log cannot hide every other session; `stat()` then
 * covers a session the scan missed, and an unreadable header is reported so the
 * caller can fall back to the directory layout on disk.
 * @param persistence - the session persistence service.
 * @param id - session id.
 * @returns its log directory, or undefined when no artifact exists.
 */
async function findSessionDirectory(persistence, id) {
  const pathOf = (snapshot) => {
    const path = snapshot?.location?.path
    return typeof path === 'string' ? dirname(path) : undefined
  }
  let scanError
  try {
    const snapshot = (await persistence.list()).find(candidate => candidate.header?.id === id)
    const found = pathOf(snapshot)
    if (found !== undefined) return found
  } catch (error) {
    scanError = error
  }
  try {
    return pathOf(await persistence.stat(id))
  } catch (error) {
    if (error?.name === 'SessionPersistenceNotFoundError' && scanError === undefined) return undefined
    throw scanError ?? error
  }
}

/**
 * A session root learned from any readable snapshot; used when the session
 * being deleted is itself unreadable and contributes no path of its own.
 * @param persistence - the session persistence service.
 */
async function anySessionRoot(persistence) {
  try {
    for (const snapshot of await persistence.list()) {
      const path = snapshot?.location?.path
      if (typeof path === 'string') {
        const root = sessionRootOf(path)
        if (root !== undefined) return root
      }
    }
  } catch {
    // An unreadable corpus has no anchor; the caller reports that instead.
  }
  return undefined
}

/**
 * Locate the directory of a session whose header cannot be decoded: exactly one
 * `<root>/<project>/<id>` directory. Ambiguity is refused rather than guessed.
 * @param sessionRoot - directory holding every project directory.
 * @param id - session id.
 */
async function locateUnreadableSession(sessionRoot, id) {
  let projects
  try {
    projects = await readdir(sessionRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  const matches = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = join(sessionRoot, project.name, id)
    try {
      if ((await stat(candidate)).isDirectory()) matches.push(candidate)
    } catch {
      // Not in this project directory.
    }
  }
  if (matches.length > 1) throw new Error(`会话 ${id} 在多个项目目录中都存在，已取消删除。`)
  return matches[0]
}

/**
 * Permanently delete one stored session.
 * @param ctx - plugin context.
 * @param sessionId - the session to delete.
 * @returns `{ deleted: true, sessionId }` once its storage is gone.
 */
async function deleteSession(ctx, sessionId) {
  const plan = await planDeletion(ctx, sessionId)
  const id = plan.sessionId
  // A live session would keep writing into a directory that is about to
  // disappear, so it is stopped and archived first: the archive write is
  // durable before the session goes quiet, and the sidebar already hides it.
  if (plan.live) {
    try {
      await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
    } catch (error) {
      ctx.logger.warn('session delete: stop of %s failed: %s', id, error)
    }
  }
  // References first: a missing log with a live reference would leave a ghost
  // row, while a missing reference with a live log self-heals on next read.
  await ctx.workspaceRegistry.unarchiveSession(id)
  await ctx.workspaceRegistry.unpinSession(id)
  for (const directory of plan.directories) {
    await rm(directory, { recursive: true, force: true })
  }
  await dropProjectionCache(ctx, id)
  announceRemoval(ctx, id)
  ctx.logger.info('session delete: removed session %s', id)
  return { deleted: true, sessionId: id }
}

/**
 * Tell every open page the session is gone.
 *
 * The shipped controller already emits `api-session/removed` when a session is
 * disposed, and the browser half drops the row on that event. A file deletion
 * never disposes the session, so without this the row survives until the next
 * page reload even though its log is already gone. The browser additionally
 * refreshes its list after a purge; this event is what makes the sidebar drop
 * the row without either of those.
 * @param ctx - plugin context.
 * @param id - the deleted session id.
 */
function announceRemoval(ctx, id) {
  try {
    ctx.emit('api-session/removed', id)
  } catch (error) {
    ctx.logger.warn('session delete: removal announcement failed: %s', error)
  }
}

/**
 * Everything one deletion would remove, resolved without touching the disk.
 * Both entry points call this: the browser shows it before the irreversible
 * step, and {@link deleteSession} deletes exactly what it names.
 * @param ctx - plugin context.
 * @param sessionId - untrusted session id.
 */
async function planDeletion(ctx, sessionId) {
  const id = requireId(sessionId)
  const live = ctx.get('sessions')?.get(id) !== undefined
  let directory
  try {
    directory = await findSessionDirectory(ctx.sessionPersistence, id)
  } catch {
    directory = undefined
  }
  if (directory === undefined) {
    const sessionRoot = await anySessionRoot(ctx.sessionPersistence)
    if (sessionRoot === undefined) throw new Error('无法定位会话存储目录，已取消删除。')
    directory = await locateUnreadableSession(sessionRoot, id)
    if (directory === undefined) throw new Error(`会话 ${id} 不存在（可能已被删除）。`)
  }
  const root = sessionRootOf(join(directory, 'artifact'))
  if (root === undefined || directory !== join(root, relative(root, directory)) || !isInside(root, directory)) {
    throw new Error(`会话 ${id} 的日志不在会话目录中，已取消删除。`)
  }
  return { sessionId: id, live, directories: [directory], bytes: await directoryBytes(directory) }
}

/**
 * Total size of one directory, missing paths counting as zero.
 * @param directory - absolute directory.
 */
async function directoryBytes(directory) {
  let total = 0
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const child = join(directory, entry.name)
    if (entry.isDirectory()) total += await directoryBytes(child)
    else if (entry.isFile()) {
      try {
        total += (await stat(child)).size
      } catch {
        // A file that vanished mid-walk contributes nothing.
      }
    }
  }
  return total
}

/**
 * Answer one JSON response.
 * @param res - the web server's response object.
 * @param status - HTTP status.
 * @param value - serializable body.
 */
function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Read a whole request body as JSON. Every body this plugin accepts is tiny, so
 * anything larger is treated as an attack rather than streamed further.
 * @param req - incoming request.
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text === '' ? {} : JSON.parse(text)
}

/**
 * Refuse a request that did not come from this plugin's own page.
 *
 * `/plugins` routes bypass the shell's session authorization, so without this
 * check any local page could POST a deletion. The marker header forces a
 * preflight for a cross-origin caller and the server does not answer one; the
 * origin comparison covers a same-shape request from another origin.
 * @param req - incoming request.
 */
function requireOwnPage(req) {
  if (req.headers?.[MARKER_HEADER] !== '1') throw new Error('缺少插件请求标记')
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return
  let originHost
  try {
    originHost = new URL(origin).host
  } catch {
    throw new Error('请求来源不合法')
  }
  const host = req.headers.host
  if (typeof host === 'string' && host !== '' && originHost !== host) throw new Error('已拒绝跨站请求')
}

/**
 * Register the slash command and the agent tool.
 * @param ctx - plugin context.
 */
export function apply(ctx) {
  if (typeof ctx.commands?.register === 'function') {
    ctx.commands.register({
      name: 'delete-session',
      description: '永久删除一个会话及其保存的日志（不可撤销）',
      input: { hint: '<会话 ID>' },
      handler: ({ rawInput }) => {
        const id = String(rawInput ?? '').trim()
        if (id === '') return { kind: 'error', text: '用法：/delete-session <会话 ID>' }
        return deleteSession(ctx, id).then(
          () => ({ kind: 'success', text: `已永久删除会话 ${id}` }),
          error => ({ kind: 'error', text: `删除失败：${error instanceof Error ? error.message : String(error)}` }),
        )
      },
    })
  }

  if (typeof ctx.tools?.register === 'function') {
    ctx.tools.register({
      name: 'session_delete',
      description: 'Permanently delete one DSH session and its saved log. Irreversible: confirm with the user before calling.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Exact session id, as shown by the sidebar "Copy session ID" action.',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            deleted: { type: 'boolean' },
            sessionId: { type: 'string' },
            error: { type: 'string' },
          },
          required: ['deleted'],
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.deleted === true
            ? `已永久删除会话 ${value.sessionId ?? ''}`.trim()
            : `删除失败：${value.error ?? '未知错误'}`,
        }],
      },
      async execute(args) {
        const sessionId = String(args?.sessionId ?? '')
        try {
          await deleteSession(ctx, sessionId)
          return { deleted: true, sessionId }
        } catch (error) {
          return { deleted: false, sessionId, error: error instanceof Error ? error.message : String(error) }
        }
      },
    })
  }

  const server = ctx.webServer
  const wrap = handler => (req, res) => {
    void (async () => {
      try {
        await handler(req, res)
      } catch (error) {
        if (!res.headersSent) sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
        else res.end()
      }
    })()
  }

  if (typeof server?.register === 'function') {
    ctx.effect(() => server.register({
      kind: 'exact',
      path: `${ROUTE}/health`,
      handler: wrap((req, res) => {
        sendJson(res, 200, { ok: true, plugin: name })
      }),
    }), 'session delete: health route')

    // Read-only: the browser shows exactly this plan before anything is removed.
    ctx.effect(() => server.register({
      kind: 'exact',
      path: `${ROUTE}/plan`,
      handler: wrap(async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: '只接受 POST' })
          return
        }
        requireOwnPage(req)
        const body = await readJsonBody(req)
        const plan = await planDeletion(ctx, body?.sessionId)
        sendJson(res, 200, { ok: true, ...plan })
      }),
    }), 'session delete: plan route')

    // Irreversible: `confirm: true` is required, and the plan is re-derived so
    // nothing the page holds can widen what is removed.
    ctx.effect(() => server.register({
      kind: 'exact',
      path: `${ROUTE}/purge`,
      handler: wrap(async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: '只接受 POST' })
          return
        }
        requireOwnPage(req)
        const body = await readJsonBody(req)
        if (body?.confirm !== true) throw new Error('缺少删除确认')
        const result = await deleteSession(ctx, body?.sessionId)
        sendJson(res, 200, { ok: true, ...result })
      }),
    }), 'session delete: purge route')
  }
}
