/**
 * dclilt — the DeepSeek Harness adapter for the shared browser panel.
 *
 * This file is deliberately thin: it registers one `settings.section` page and
 * mounts `<svs-panel>` from `web/svs-panel.js` with `api-base="/svs/api"`, the
 * route registered by the host half. The editor and the synth settings live in
 * that framework-free component, so another base can serve the same file.
 *
 * @module dclilt/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-dclilt',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')

    const inject = ['slots']
    const PANEL_URL = '/svs/web/svs-panel.js'

    /** One module load per page, even if the section remounts. */
    let loaded
    function loadPanel() {
      if (loaded === undefined) {
        loaded = import(PANEL_URL).catch((error) => {
          loaded = undefined
          throw error
        })
      }
      return loaded
    }

    function Panel() {
      const host = React.useRef(null)
      const [error, setError] = React.useState('')

      React.useEffect(() => {
        let live = true
        const node = document.createElement('svs-panel')
        node.setAttribute('api-base', '/svs/api')
        node.setAttribute('aria-label', '歌声合成')
        node.style.display = 'block'
        node.style.flex = '1 1 auto'
        node.style.minHeight = '0'
        host.current?.append(node)
        loadPanel().catch((cause) => {
          node.remove()
          if (live) setError(cause instanceof Error ? cause.message : String(cause))
        })
        return () => {
          live = false
          node.remove()
        }
      }, [])

      return React.createElement('div', {
        style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, height: '100%', boxSizing: 'border-box' },
      },
        error === ''
          ? null
          : React.createElement('div', { role: 'alert', style: { color: '#e5484d', fontSize: 12 } },
            `面板加载失败：${error}`),
        React.createElement('div', {
          ref: host,
          style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 },
        }),
      )
    }

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('settings.section', () => slots.register(
        { name: 'settings.section', id: 'svs', order: 30, label: '歌声合成' },
        () => React.createElement(Panel, null),
      ))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
