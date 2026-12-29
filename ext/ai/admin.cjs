'use strict'
// Admin-only API for the single "AI" screen: overview, one universal key list, task preferences, recent activity.
// Secret values are never returned (only a masked form) and never logged.
const { TASKS } = require('./registry.cjs')

function register(ctx, router, monitor) {
  const { app } = ctx
  const reg = router.registry
  const adminOnly = (req, res, next) => (req.role === 'admin' ? next() : res.status(403).json({ ok: false, error: 'Admin only.' }))
  const fail = (res, e, code = 400) => res.status(code).json({ ok: false, error: (e && e.message) || 'Something went wrong.' })
  const labelOf = (id) => { const e = reg.get(id); return e ? e.label : id }
  const taskName = (id) => (TASKS[id] ? TASKS[id].label : id)
  const REASON = { rate_limited: 'limit reached', auth: 'key rejected', unavailable: 'not responding', timeout: 'timed out', model_not_found: 'model not found', plan_required: 'plan required', forbidden: 'access denied', config: 'configuration problem', not_configured: 'no key' }

  /** Plain sentences for the admin. No raw errors, no secrets. */
  function activity() {
    const s = reg.state.data
    const rows = []
    for (const a of s.activity) {
      const base = { t: a.t, task: a.task ? taskName(a.task) : '', provider: a.provider ? labelOf(a.provider) : a.entry ? labelOf(a.entry) : '' }
      switch (a.type) {
        case 'key_added': rows.push({ ...base, status: 'info', event: `API key added${a.label ? ` (${a.label})` : ''}` }); break
        case 'key_removed': rows.push({ ...base, status: 'info', event: `API key deleted${a.label ? ` (${a.label})` : ''}` }); break
        case 'key_enabled': rows.push({ ...base, status: 'info', event: `API key enabled${a.label ? ` (${a.label})` : ''}` }); break
        case 'key_disabled': rows.push({ ...base, status: 'info', event: `API key disabled${a.label ? ` (${a.label})` : ''}` }); break
        case 'key_tested': rows.push({ ...base, status: a.result === 'valid' ? 'ok' : a.result === 'invalid' ? 'bad' : 'warn', event: `API key tested${a.label ? ` (${a.label})` : ''}: ${a.text || a.result}` }); break
        case 'preference_changed': rows.push({ ...base, status: 'info', event: 'Priority order changed' }); break
        case 'selected': rows.push({ ...base, provider: labelOf(a.provider), status: 'warn', event: `Backup provider activated (${labelOf(a.primary)} was not ready)` }); break
        case 'failover': rows.push({ ...base, provider: labelOf(a.to), status: 'warn', event: `Backup provider activated: ${labelOf(a.from)} could not answer (${REASON[a.reason] || 'failed'})` }); break
        case 'cooldown': rows.push({ ...base, status: 'bad', event: a.kind === 'auth' ? 'Provider connection failed: key rejected' : `Provider connection failed: ${REASON[a.kind] || a.kind}, paused for ${Math.round(a.seconds)}s` }); break
        case 'recovered': rows.push({ ...base, status: 'ok', event: 'Preferred provider recovered' }); break
        case 'failed': rows.push({ ...base, status: 'bad', event: 'Task could not be completed: no provider could answer' }); break
        default: break // probes and internal trials are not shown
      }
    }
    for (const r of s.recent.slice(-10)) rows.push({ t: r.t, task: taskName(r.task), provider: labelOf(r.provider), status: 'ok', event: r.backup ? 'Task completed successfully (on a backup provider)' : 'Task completed successfully' })
    return rows.sort((a, b) => b.t - a.t).slice(0, 40)
  }

  const view = () => { const sum = monitor ? monitor.summary() : null; return {
    ok: true, overview: router.overview(), keys: router.keyList().map((k) => ({ ...k, category: sum ? sum.categories[k.id] : undefined })), tasks: router.taskList(), activity: activity(), providers: reg.list().map((e) => ({ id: e.id, label: e.label })),
    monitor: sum ? { total: sum.total, providers: sum.providers, lastSuccessAt: sum.lastSuccessAt, lastFailureAt: sum.lastFailureAt, checking: sum.checking, config: monitor.config() } : null } }

  app.get('/api/ai-admin', adminOnly, (_req, res) => res.json(view()))

  app.post('/api/ai-admin/keys', adminOnly, (req, res) => {
    try { const b = req.body || {}; reg.addKey({ provider: b.provider, label: b.label, key: b.key, accountId: b.accountId }); res.json(view()) } catch (e) { fail(res, e) }
  })
  app.patch('/api/ai-admin/keys/:id', adminOnly, (req, res) => {
    try { if (typeof (req.body || {}).enabled !== 'boolean') throw new Error('Nothing to change.'); reg.setKeyEnabled(req.params.id, req.body.enabled); res.json(view()) } catch (e) { fail(res, e) }
  })
  app.delete('/api/ai-admin/keys/:id', adminOnly, (req, res) => {
    try { reg.removeKey(req.params.id); res.json(view()) } catch (e) { fail(res, e) }
  })
  app.post('/api/ai-admin/keys/:id/test', adminOnly, async (req, res) => {
    try { const test = monitor ? await monitor.checkKey(req.params.id, true) : await router.testKey(req.params.id); res.json({ ...view(), test }) } catch (e) { fail(res, e) }
  })
  // Test all enabled keys (disabled keys are skipped). Only one run at a time; a second click just reports that one is running.
  app.post('/api/ai-admin/test-all', adminOnly, async (_req, res) => {
    try { if (!monitor) throw new Error('Monitoring is not available.'); const run = await monitor.checkMany('all'); res.json({ ...view(), run }) } catch (e) { fail(res, e) }
  })
  // Refresh status: re-check only keys that need it (never checked, failed, or no recent success; cooldown keys are skipped), then return the saved results.
  app.post('/api/ai-admin/refresh', adminOnly, async (_req, res) => {
    try { const run = monitor ? await monitor.checkMany('due') : null; res.json({ ...view(), run }) } catch (e) { fail(res, e) }
  })
  app.get('/api/ai-admin/monitor', adminOnly, (_req, res) => res.json({ ok: true, config: monitor ? monitor.config() : null }))
  app.patch('/api/ai-admin/monitor', adminOnly, (req, res) => {
    try { if (!monitor) throw new Error('Monitoring is not available.'); const b = req.body || {}; monitor.setConfig({ enabled: b.enabled, intervalMin: b.intervalMin }); res.json(view()) } catch (e) { fail(res, e) }
  })
  app.post('/api/ai-admin/tasks/:task', adminOnly, (req, res) => {
    try { const b = req.body || {}; reg.setTask(req.params.task, Array.isArray(b.order) ? b.order : b.primary); res.json(view()) } catch (e) { fail(res, e) }
  })
}

module.exports = { register }
