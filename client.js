/**
 * Session delete — the browser half.
 *
 * A hand-written `window.__ModuleLoader__` bundle with no build step: running
 * the file only registers a factory, and the factory's body runs when the shell
 * materializes the module.
 *
 * Two slot entries:
 *
 *  - `sidebar.workspaces.session.menu.item` — the "永久删除会话…" row appended to
 *    each sidebar session's "⋯" menu (`order` keeps it below the shipped rows).
 *  - `shell.overlay` — the confirmation dialog. It is a `list` seat at root
 *    scope, which is where the shipped app-level dialogs also mount, so it is
 *    not boxed inside the sidebar.
 *
 * The dialog decides nothing on its own: it asks the Host to re-derive the
 * deletion plan (`session-delete/plan`) and displays exactly those paths before
 * offering the irreversible button.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory: (require) => {
    const React = require('react')
    const {
      Button,
      Checkbox,
      IconTrashOutlineRegular,
      IconWarningOutlineRegular,
      MenuItemButton,
      Modal,
    } = require('@deepseek-ai/dsh-client-ui-primitives')

    const NS = 'sessionDelete'
    const API = '/plugins/dsh-session-delete/api'

    const ZH = {
      'menu.delete': '永久删除会话…',
      'dialog.title': '永久删除会话',
      'dialog.subtitle': '「{title}」',
      'dialog.planning': '正在读取该会话的存储位置…',
      'dialog.planFailed': '无法生成删除计划：{reason}',
      'dialog.target': '将删除的目标',
      'dialog.record': '会话日志目录',
      'dialog.none': '未找到该会话的日志目录（可能已被删除）。',
      'dialog.extra': '同时会移除归档标记、置顶标记与投影缓存。',
      'dialog.kept':
        '不会删除：共享附件对象、你在工作目录里写出的文件、从该会话分叉出的其他会话。',
      'dialog.live': '该会话当前处于打开状态，删除前会先停止它。',
      'dialog.danger': '此操作不可恢复。若只是想把它从列表中收起，请使用「归档会话」。',
      'dialog.ack': '我已知晓：删除后无法恢复',
      'dialog.cancel': '取消',
      'dialog.confirm': '永久删除',
      'dialog.deleting': '正在删除…',
      'dialog.failed': '删除失败：{reason}',
      'dialog.done': '已永久删除',
      'dialog.gone': '会话日志、归档标记与缓存均已清除，列表已刷新。',
      'dialog.close': '关闭',
    }

    const EN = {
      'menu.delete': 'Delete session permanently…',
      'dialog.title': 'Delete session permanently',
      'dialog.subtitle': '"{title}"',
      'dialog.planning': 'Reading this session\u2019s storage location…',
      'dialog.planFailed': 'Could not build the deletion plan: {reason}',
      'dialog.target': 'What will be removed',
      'dialog.record': 'Session log directory',
      'dialog.none': 'No log directory was found for this session (it may already be gone).',
      'dialog.extra': 'Its archive mark, pin mark and projection cache are removed as well.',
      'dialog.kept':
        'Not removed: shared attachment objects, files you wrote into the working directory, and sessions forked from this one.',
      'dialog.live': 'This session is currently open; it is stopped before its files are removed.',
      'dialog.danger': 'This cannot be undone. To merely hide it from the list, use "Archive session".',
      'dialog.ack': 'I understand this cannot be undone',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Delete permanently',
      'dialog.deleting': 'Deleting…',
      'dialog.failed': 'Deletion failed: {reason}',
      'dialog.done': 'Deleted permanently',
      'dialog.gone': 'The session log, its archive mark and its cache are gone, and the list has been refreshed.',
      'dialog.close': 'Close',
    }

    /** One tiny module-local store: which session the dialog is open for. */
    function createStore() {
      let value = null
      const listeners = new Set()
      const emit = () => {
        for (const listener of [...listeners]) listener()
      }
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        open(request) {
          value = request
          emit()
        },
        close() {
          value = null
          emit()
        },
      }
    }

    function format(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) => (
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
      ))
    }

    function formatBytes(bytes) {
      const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
      if (value < 1024) return `${String(value)} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let size = value / 1024
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit += 1
      }
      return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`
    }

    async function callHost(path, body) {
      const response = await fetch(`${API}${path}`, {
        method: 'POST',
        // The marker header is the Host route's proof that the call came from
        // this plugin's own page: `/plugins` routes answer without the shell's
        // session authorization, and a cross-origin caller cannot set this
        // header without a preflight the server does not answer.
        headers: { 'content-type': 'application/json', 'x-dsh-session-delete': '1' },
        body: JSON.stringify(body),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok || payload === null || payload.ok !== true) {
        const reason = payload?.error ?? `${response.status} ${response.statusText}`
        throw new Error(String(reason))
      }
      return payload
    }

    function mutedLine(key, text, color) {
      return React.createElement('p', {
        key,
        style: {
          margin: '6px 0',
          fontSize: 12,
          lineHeight: 1.6,
          color: color ?? 'var(--dsw-alias-label-tertiary)',
        },
      }, text)
    }

    function pathBox(key, paths) {
      return React.createElement('div', {
        key,
        style: {
          maxHeight: 140,
          overflowY: 'auto',
          margin: '6px 0',
          padding: '6px 8px',
          borderRadius: 6,
          border: '1px solid currentColor',
          opacity: 0.85,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          fontSize: 11,
          lineHeight: 1.6,
          wordBreak: 'break-all',
        },
      }, paths.map((path, index) => React.createElement('div', { key: `${index}:${path}` }, path)))
    }

    /**
     * The session-menu row. It publishes itself below the shipped menu entries
     * and then closes the menu before the overlay appears.
     */
    function DeleteMenuItem({ sessionId, displayTitle, useMenuOpenState, deleteStore, t }) {
      // The owner supplies this hook for every entry of the session menu. The
      // guard is stable for the whole mount, so the conditional call is legal;
      // without the hook the menu simply stays open behind the dialog.
      const openState = typeof useMenuOpenState === 'function' ? useMenuOpenState() : null
      const setMenuOpen = Array.isArray(openState) ? openState[1] : null
      return React.createElement(MenuItemButton, {
        danger: true,
        icon: React.createElement(IconTrashOutlineRegular, { size: 14 }),
        onSelect: () => {
          if (typeof setMenuOpen === 'function') setMenuOpen(false)
          deleteStore.open({ sessionId, displayTitle, nonce: Date.now() })
        },
      }, t('menu.delete'))
    }

    /** Overlay entry: one dialog per request, so its state dies with it. */
    function DeleteDialog({ deleteStore, refreshList, t }) {
      const request = React.useSyncExternalStore(deleteStore.subscribe, deleteStore.getSnapshot)
      if (request === null) return null
      return React.createElement(DeleteBoundary, { t },
        React.createElement(DeleteForm, {
          key: `${request.sessionId}:${String(request.nonce)}`,
          request,
          deleteStore,
          refreshList,
          t,
        }))
    }

    /**
     * Containment for this dialog's own failures. The dialog renders through a
     * body portal, so an uncaught render error would take the application root
     * with it instead of only this modal.
     */
    class DeleteBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error) {
        console.error('session delete: dialog failed', error)
      }

      render() {
        if (this.state.error === null) return this.props.children
        return React.createElement(Modal, {
          open: true,
          onClose: () => {},
          title: this.props.t('dialog.title'),
          closeLabel: this.props.t('dialog.close'),
        }, React.createElement('p', {
          role: 'alert',
          style: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
        }, String(this.state.error?.message ?? this.state.error)))
      }
    }

    /** The confirmation form: plan, acknowledge, delete. */
    function DeleteForm({ request, deleteStore, refreshList, t }) {
      const [plan, setPlan] = React.useState(null)
      const [planError, setPlanError] = React.useState(null)
      const [acknowledged, setAcknowledged] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const [done, setDone] = React.useState(false)

      React.useEffect(() => {
        let cancelled = false
        callHost('/plan', { sessionId: request.sessionId })
          .then((payload) => {
            if (!cancelled) setPlan(payload)
          })
          .catch((error) => {
            if (!cancelled) setPlanError(error instanceof Error ? error.message : String(error))
          })
        return () => {
          cancelled = true
        }
      }, [request.sessionId])

      const close = () => {
        if (busy) return
        deleteStore.close()
      }

      const confirm = () => {
        setBusy(true)
        setFailure(null)
        callHost('/purge', { sessionId: request.sessionId, confirm: true })
          .then(() => {
            setDone(true)
            // The Host drops the log and then announces `api-session/removed`,
            // which already removes the row. This refresh is the belt to that
            // brace: it re-pulls the authoritative list, so the row is gone even
            // if the event never reached this page.
            refreshList()
          })
          .catch((error) => {
            setFailure(error instanceof Error ? error.message : String(error))
          })
          .finally(() => {
            setBusy(false)
          })
      }

      const title = request.displayTitle === undefined || request.displayTitle === ''
        ? request.sessionId
        : request.displayTitle

      const body = []
      if (done) {
        body.push(React.createElement('h3', { key: 'done', style: { margin: '0 0 6px', fontSize: 14 } }, t('dialog.done')))
        body.push(mutedLine('done-title', title))
        body.push(mutedLine('done-gone', t('dialog.gone')))
      } else if (planError !== null) {
        body.push(mutedLine('plan-error',
          format(t('dialog.planFailed'), { reason: planError }),
          'var(--dsw-alias-state-error-primary)'))
      } else if (plan === null) {
        body.push(mutedLine('planning', t('dialog.planning')))
      } else {
        const directories = plan.directories ?? []
        body.push(React.createElement('h3', {
          key: 'target',
          style: { margin: '10px 0 2px', fontSize: 13 },
        }, t('dialog.target')))

        body.push(mutedLine('record-label', t('dialog.record')))
        if (directories.length === 0) body.push(mutedLine('record-none', t('dialog.none')))
        else {
          body.push(mutedLine('record-summary', `${directories.length} · ${formatBytes(plan.bytes ?? 0)}`))
          body.push(pathBox('record-paths', directories.slice(0, 20)))
        }

        body.push(mutedLine('extra', t('dialog.extra')))
        body.push(mutedLine('kept', t('dialog.kept'), 'var(--dsw-alias-label-primary)'))

        if (plan.live === true) {
          body.push(React.createElement('p', {
            key: 'live',
            style: {
              display: 'flex',
              gap: 6,
              alignItems: 'center',
              margin: '8px 0',
              fontSize: 12,
              color: 'var(--dsw-alias-state-warn-primary)',
            },
          }, [
            React.createElement(IconWarningOutlineRegular, { key: 'icon', size: 14 }),
            React.createElement('span', { key: 'text' }, t('dialog.live')),
          ]))
        }

        body.push(mutedLine('danger', t('dialog.danger'), 'var(--dsw-alias-state-error-primary)'))

        body.push(React.createElement('div', { key: 'ack', style: { marginTop: 10 } },
          React.createElement(Checkbox, {
            checked: acknowledged,
            onChange: setAcknowledged,
            label: t('dialog.ack'),
          })))

        if (failure !== null) {
          body.push(React.createElement('p', {
            key: 'failure',
            role: 'alert',
            style: { margin: '8px 0 0', fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
          }, format(t('dialog.failed'), { reason: failure })))
        }
      }

      const footer = done
        ? [
          React.createElement(Button, {
            key: 'close',
            variant: 'outline',
            onClick: close,
          }, t('dialog.close')),
        ]
        : [
          React.createElement(Button, {
            key: 'cancel',
            variant: 'outline',
            disabled: busy,
            onClick: close,
          }, t('dialog.cancel')),
          React.createElement(Button, {
            key: 'confirm',
            disabled: busy || acknowledged !== true || plan === null || planError !== null,
            style: {
              background: 'var(--dsw-alias-state-error-primary)',
              color: 'var(--dsw-alias-label-primary-inverted)',
              borderColor: 'transparent',
            },
            onClick: confirm,
          }, busy ? t('dialog.deleting') : t('dialog.confirm')),
        ]

      return React.createElement(Modal, {
        open: true,
        onClose: close,
        title: t('dialog.title'),
        closeLabel: t('dialog.close'),
        description: format(t('dialog.subtitle'), { title }),
        footer: React.createElement(React.Fragment, null, footer),
      }, React.createElement('div', null, body))
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), `${NS}: dictionaries`)
      const deleteStore = createStore()

      /** Re-pull the authoritative session list; a stale row is cosmetic, so failures stay silent. */
      const refreshList = () => {
        try {
          const pending = ctx.sessions.refresh()
          if (pending && typeof pending.catch === 'function') pending.catch(() => {})
        } catch {
          // The next list refresh clears it.
        }
      }

      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'delete-session',
        // The shipped rows reach 600 (Archive) with "Copy session ID" at 450;
        // 650 puts this row directly below them without shadowing any of them.
        order: 650,
        locale: NS,
        inject: () => ({ deleteStore }),
      }, DeleteMenuItem))

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-delete-dialog',
        locale: NS,
        inject: () => ({ deleteStore, refreshList }),
      }, DeleteDialog))
    }

    return { name: NS, inject: ['slots', 'locale', 'sessions'], apply }
  },
})
