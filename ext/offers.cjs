// Promo codes (stored in the database), banners (data/banners.json) and the offer countdown bar (data/offer.json)
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data')
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')) } catch { return d } }
const write = (f, v) => { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(path.join(DIR, f), JSON.stringify(v)) }
const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex')
const clean = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').replace(/^-+/, '').slice(0, 24)
const names = (s) => String(s || '').toLowerCase().split(/[\s,]+/).filter(Boolean).slice(0, 500)
let store
const db = {
  async list(t) { const s = store(); return s.call ? (await s.call('rowList', { table: t })).rows : Object.values(read(t + '.json', {})) },
  async put(t, row) { const s = store(); if (s.call) return s.call('rowPut', { table: t, row }); const all = read(t + '.json', {}); all[row.id] = row; write(t + '.json', all) },
  async del(t, id) { const s = store(); if (s.call) return s.call('rowDel', { table: t, id }); const all = read(t + '.json', {}); delete all[id]; write(t + '.json', all) },
}
const fails = new Map(), locks = new Set(), blockedUntil = new Map(), waiting = new Map()
const BLOCK_MS = 15 * 60e3
let cached = null
const drop = () => { cached = null }
const no = (error, status = 400) => Object.assign(new Error(error), { status })
// One row per user and code, with counters. Writes are queued so two tries cannot overwrite each other.
const num = (v) => Number(v) || 0
let queue = Promise.resolve()
const editRow = (username, code, change) => {
  const job = queue.then(async () => {
    const id = `${username}|${code}`
    const row = (await db.list('PromoAttempts')).find((x) => x.id === id) || { id, username, code, result: '', tries: 0, right: 0, wrong: 0, used: 'no' }
    change(row)
    await db.put('PromoAttempts', { ...row, time: new Date().toISOString() })
  })
  queue = job.catch(() => {})
  return job
}
const log = (username, code, result) => editRow(username, code, (r) => {
  r.result = result
  r.tries = num(r.tries) + 1
  r[result === 'right' ? 'right' : 'wrong'] = num(r[result === 'right' ? 'right' : 'wrong']) + 1
})

/** Totals for the admin screen. Rows saved by the old version (one per try) are added up too. */
async function summary() {
  const used = new Set()
  for (const u of await db.list('PromoUses')) { const pay = await store().getPayment(u.paymentId); if (pay && pay.status !== 'rejected') used.add(`${u.username}|${u.code}`) }
  const out = new Map()
  for (const a of await db.list('PromoAttempts')) {
    const id = `${a.username}|${a.code}`, old = !num(a.tries)
    const r = out.get(id) || { id, username: a.username, code: a.code, tries: 0, right: 0, wrong: 0, time: '', used: used.has(id) ? 'yes' : 'no' }
    r.tries += old ? 1 : num(a.tries)
    r.right += old ? (a.result === 'right' ? 1 : 0) : num(a.right)
    r.wrong += old ? (a.result === 'right' ? 0 : 1) : num(a.wrong)
    if (String(a.time) > r.time) r.time = String(a.time)
    out.set(id, r)
  }
  return [...out.values()].sort((a, b) => b.time.localeCompare(a.time))
}

/** One check at a time per user, so that many requests sent together cannot all get past the wrong-code limit. */
function check(username, raw, countRight = true) {
  const job = (waiting.get(username) || Promise.resolve()).then(() => checkNow(username, raw, countRight))
  const tail = job.catch(() => {}).then(() => { if (waiting.get(username) === tail) waiting.delete(username) })
  waiting.set(username, tail)
  return job
}

/** Server-side check. The price always comes from the server, never from the browser. */
async function checkNow(username, raw, countRight = true) {
  const code = clean(raw), now = Date.now()
  const recent = (fails.get(username) || []).filter((t) => now - t < 15 * 60e3)
  if ((blockedUntil.get(username) || 0) > now) { await log(username, '(wrong code)', 'blocked'); throw no('Too many wrong codes. Try again in 15 minutes.', 429) }
  const p = (await db.list('Promos')).find((x) => x.code === code)
  let why = ''
  if (!p || String(p.active) !== 'yes') why = 'wrong code'
  else if (p.expires && Date.parse(p.expires) <= now) why = 'expired'
  else if (p.users && !names(p.users).includes(username)) why = 'not for this user'
  else {
    const uses = []
    for (const u of (await db.list('PromoUses')).filter((x) => x.code === code)) { const pay = await store().getPayment(u.paymentId); if (pay && pay.status !== 'rejected') uses.push(u) }
    if (uses.filter((u) => u.username === username).length >= (Number(p.perUser) || 1)) why = 'already used'
    else if (Number(p.maxUses) && uses.length >= Number(p.maxUses)) why = 'limit reached'
  }
  // unknown codes share one row per user, so random guesses do not fill the database
  if (why || countRight) await log(username, p ? code : '(wrong code)', why || 'right')
  if (why) { if (why !== 'already used') { const list = [...recent, Date.now()]
      // the 5th wrong code blocks the account's promo checks for 15 minutes
      if (list.length >= 5) { blockedUntil.set(username, Date.now() + BLOCK_MS); fails.delete(username) } else fails.set(username, list) }
    throw no({ 'already used': 'You have already used this promo code.', expired: 'This promo code has expired.', 'limit reached': 'This promo code has been fully used.' }[why] || 'This promo code is not valid.') }
  return { code, percent: Number(p.percent) }
}
const price = (full, pct) => Math.max(1, Math.round(full * (100 - pct) / 100))

/** Used by /billing/pay: locks the code, returns the new amount, records the use after the payment is saved. */
async function reserve(username, raw, full) {
  if (!raw) return null
  const key = clean(raw)
  if (locks.has(key)) throw no('Please try again in a moment.', 429)
  locks.add(key)
  const release = () => locks.delete(key)
  try {
    const p = await check(username, raw, false)
    return { ...p, amount: price(full, p.percent), release, commit: async (paymentId) => { await db.put('PromoUses', { id: uid(), code: p.code, username, paymentId }); await editRow(username, p.code, (r) => { r.used = 'yes' }) } }
  } catch (e) { release(); throw e }
}

function register(ctx) {
  const { app, requireAuth } = ctx
  store = ctx.store
  const admin = [requireAuth, (req, res, next) => (req.role === 'admin' ? next() : res.status(403).json({ ok: false, error: 'Admin only.' }))]
  const run = (fn) => async (req, res) => {
    try { res.json({ ok: true, ...(await fn(req)) }) } catch (e) { if (!e.status) ctx.log.error(e); res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Database error. If you use Sheet or D1, update the database script.' }) }
  }
  // phone notification for an offer, sent once, when the banner's start time arrives
  const announce = () => {
    if (!ctx.notify) return
    const all = read('banners.json', []), now = Date.now()
    const o = read('offer.json', {})
    if (o.pushed === false && o.enabled && o.showAccount !== false && (!o.start || now >= o.start) && (!o.end || now < o.end)) {
      write('offer.json', { ...o, pushed: true })
      ctx.notify(o.title || 'New offer', o.description || o.discount || 'Open the app to see the new offer.', undefined, o.host)
    }
    const due = all.filter((x) => x.pushed === false && x.active !== false && x.showAccount !== false && (!x.start || now >= x.start) && (!x.end || now <= x.end))
    if (!due.length) return
    for (const x of due) x.pushed = true
    write('banners.json', all)
    for (const x of due) ctx.notify('New offer', x.text || 'Open the app to see the new offer.', x.users.length ? x.users : undefined, x.host)
  }
  const safeAnnounce = () => { try { announce() } catch (e) { ctx.log.error(e) } }
  setInterval(safeAnnounce, 60e3).unref()

  app.post('/api/promo/check', requireAuth, run((req) => check(req.username, req.body.code)))
  app.get('/api/offers-admin/promos', admin, run(async () => ({ promos: await db.list('Promos'), attempts: await summary() })))
  app.post('/api/offers-admin/promos', admin, run(async (req) => {
    const b = req.body, code = clean(b.code), percent = Math.round(Number(b.percent))
    if (code.length < 4) throw no('Code needs at least 4 letters or numbers.')
    if (!(percent >= 1 && percent <= 95)) throw no('Discount must be 1 to 95 percent.')
    const row = { id: code, code, percent, maxUses: Math.max(0, Math.floor(Number(b.maxUses) || 0)), expires: Date.parse(b.expires) ? new Date(b.expires).toISOString() : '', users: names(b.users).join(','), perUser: Math.min(100, Math.max(1, Math.floor(Number(b.perUser) || 1))), active: b.active === 'no' ? 'no' : 'yes' }
    await db.put('Promos', row)
    drop()
    // an outdated database script silently drops newer columns: say so instead of showing "Saved"
    const saved = (await db.list('Promos')).find((x) => x.code === code)
    if (!saved || Number(saved.perUser) !== row.perUser) throw no('"Uses per user" was not saved: your Google Apps Script is out of date. Paste the new apps-script/Code.gs and deploy it as a New version.', 409)
  }))
  app.delete('/api/offers-admin/promos/:id', admin, run(async (req) => { await db.del('Promos', clean(req.params.id)); drop() }))

  // Each banner has two switches: showHome (public index page) and showAccount (after login).
  // Banners saved before these switches existed stay where they were: after login only.
  const places = (x) => ({ ...x, showHome: x.showHome === true, showAccount: x.showAccount !== false })
  const live = (x, now = Date.now()) => x.active !== false && (!x.start || now >= x.start) && (!x.end || now <= x.end)
  const link = (v) => {
    const s = String(v || '').trim().slice(0, 300)
    if (!s) return ''
    if (/^https:\/\/[^\s]+$/i.test(s) || /^\/(?![\/\\])[^\s\\]*$/.test(s)) return s
    throw no('Button link must start with https:// or with / (a page of this site).')
  }
  const HOME_ONLY_ALL = 'A banner for selected users cannot be shown on the home page: visitors there are not signed in.'
  const pub = (x) => ({ id: x.id, title: x.title || '', text: x.text || '', image: x.image ? `/api/public/banner-image/${encodeURIComponent(x.id)}` : '', buttonText: x.buttonText || '', buttonLink: x.buttonLink || '', end: x.end || 0 })

  app.get('/api/public/banner-image/:id', (req, res) => {
    const x = read('banners.json', []).map(places).find((b) => b.id === req.params.id && b.showHome && !b.users.length && live(b))
    const m = x && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(x.image || '')
    if (!m) return res.status(404).end()
    res.set({ 'Content-Type': m[1], 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' })
    res.end(Buffer.from(m[2], 'base64'))
  })
  app.get('/api/banners', requireAuth, run((req) => ({ banners: read('banners.json', []).map(places).filter((x) => x.showAccount && live(x) && (!x.users.length || x.users.includes(req.username))) })))
  app.get('/api/offers-admin/banners', admin, run(() => ({ banners: read('banners.json', []).map(places) })))
  app.post('/api/offers-admin/banners', admin, run((req) => {
    const text = String(req.body.text || '').trim().slice(0, 500), image = String(req.body.image || '')
    const title = String(req.body.title || '').trim().slice(0, 80)
    if (!text && !image && !title) throw no('Add text or an image.')
    if (image && (image.length > 900000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image))) throw no('Image is too big or not supported.')
    const start = Number(req.body.start) || 0, end = Number(req.body.end) || 0
    if (start && end && end <= start) throw no('End time must be after the start time.')
    const users = names(req.body.users), showHome = req.body.showHome === true, showAccount = req.body.showAccount !== false
    if (showHome && users.length) throw no(HOME_ONLY_ALL)
    const buttonLink = link(req.body.buttonLink), buttonText = buttonLink ? String(req.body.buttonText || '').trim().slice(0, 40) || 'Open' : ''
    write('banners.json', [{ id: uid(), start, end, active: true, title, text, image, buttonText, buttonLink, showHome, showAccount, users, pushed: false, host: req.hostname }, ...read('banners.json', [])].slice(0, 5))
    safeAnnounce()
  }))
  app.patch('/api/offers-admin/banners/:id', admin, run((req) => write('banners.json', read('banners.json', []).map((x) => {
    if (x.id !== req.params.id) return x
    const next = { ...x }
    for (const k of ['active', 'showHome', 'showAccount']) if (typeof req.body[k] === 'boolean') next[k] = req.body[k]
    if (next.showHome === true && next.users.length) throw no(HOME_ONLY_ALL)
    return next
  }))))
  app.delete('/api/offers-admin/banners/:id', admin, run((req) => write('banners.json', read('banners.json', []).filter((x) => x.id !== req.params.id))))

  // ---- promotional offer bar ----
  const THEMES = ['citron', 'forest', 'clay', 'plain']
  const NO_OFFER = {
    enabled: false, title: '', description: '', discount: '', start: 0, end: 0, theme: 'citron',
    showHome: true, showAccount: true, countdown: true,
    ctaOn: false, ctaText: '', ctaUrl: '', ctaNewTab: false,
    couponOn: false, code: '', couponText: '', external: false, stopCode: true, updated: 0,
  }
  const stored = () => {
    const o = read('offer.json', {})
    // offers saved by the previous version had "note" instead of "description" and showed any linked code
    if (o.note !== undefined && o.description === undefined) { o.description = o.note; o.couponOn = !!o.code }
    delete o.note
    return { ...NO_OFFER, ...o }
  }
  const running = (o, now) => o.enabled && (o.showHome || o.showAccount) && (!o.start || o.start <= now) && (!o.end || o.end > now)
  /** A code that can be shown to everyone: on, not expired, not limited to some users, uses left. */
  const publicPromo = async (code) => {
    const p = (await db.list('Promos')).find((x) => x.code === code)
    if (!p || String(p.active) !== 'yes' || p.users || (p.expires && Date.parse(p.expires) <= Date.now())) return null
    if (Number(p.maxUses)) {
      let used = 0
      for (const u of (await db.list('PromoUses')).filter((x) => x.code === code)) { const pay = await store().getPayment(u.paymentId); if (pay && pay.status !== 'rejected') used++ }
      if (used >= Number(p.maxUses)) return null
    }
    return p
  }
  async function view(o) {
    let percent = 0, code = o.couponOn ? o.code : ''
    if (code && !o.external) {
      const p = await publicPromo(code)
      // never advertise a code that checkout would refuse
      if (!p) return null
      percent = Number(p.percent)
    }
    const cta = o.ctaOn && o.ctaUrl ? { text: o.ctaText || 'See offer', url: o.ctaUrl, newTab: o.ctaNewTab } : null
    return {
      title: o.title || (percent ? `${percent}% off` : 'Limited time offer'), description: o.description, discount: o.discount || (percent ? `${percent}% off` : ''),
      percent, code, couponText: o.couponText, cta, theme: o.theme, countdown: o.countdown && !!o.end, end: o.end, showHome: o.showHome, showAccount: o.showAccount, updated: o.updated,
    }
  }
  // The database is asked at most once per 30 s, however many visitors there are (one shared promise).
  async function liveOffer() {
    const o = stored()
    if (!running(o, Date.now())) return null
    if (!cached || cached.until <= Date.now()) {
      const job = view(o)
      cached = { until: Date.now() + 30e3, job }
      job.catch(() => { if (cached && cached.job === job) drop() })
    }
    return cached.job
  }
  const safeOffer = () => liveOffer().catch((e) => { ctx.log.error(e); return null })
  /** When a scheduled offer will begin, so that open pages can ask again at that moment. */
  const startsAt = () => { const o = stored(); return o.enabled && o.start > Date.now() ? o.start : 0 }
  const offerReply = async () => ({ now: Date.now(), offer: await safeOffer(), next: startsAt() })

  app.get('/api/public/offer', run(offerReply))
  app.get('/api/public/home', run(async () => {
    const b = ctx.billingConfig ? ctx.billingConfig() : null, on = !!(b && b.enabled)
    return {
      ...(await offerReply()),
      banners: read('banners.json', []).map(places).filter((x) => x.showHome && !x.users.length && live(x)).map(pub),
      // prices are public only while billing is on; payment numbers are never sent here
      billing: on ? { currency: b.currency, trialDays: b.trialDays, plans: b.plans.map((p) => ({ id: p.id, name: p.name, days: p.days, price: p.price })) } : null,
    }
  }))
  app.get('/api/offers-admin/offer', admin, run(() => ({ offer: stored(), now: Date.now() })))
  app.post('/api/offers-admin/offer', admin, run(async (req) => {
    const b = req.body || {}, prev = stored()
    const str = (v, n) => String(v || '').trim().slice(0, n)
    const o = {
      enabled: b.enabled === true, title: str(b.title, 60), description: str(b.description, 140), discount: str(b.discount, 24),
      start: Math.max(0, Number(b.start) || 0), end: Math.max(0, Number(b.end) || 0), theme: THEMES.includes(b.theme) ? b.theme : 'citron',
      showHome: b.showHome !== false, showAccount: b.showAccount !== false, countdown: b.countdown !== false,
      ctaOn: b.ctaOn === true, ctaText: str(b.ctaText, 30), ctaUrl: link(b.ctaUrl), ctaNewTab: b.ctaNewTab === true,
      couponOn: b.couponOn === true, code: str(b.code, 24).toUpperCase().replace(/[^A-Z0-9_-]/g, ''), couponText: str(b.couponText, 40),
      external: b.external === true, stopCode: b.stopCode !== false, updated: Date.now(),
    }
    if (o.enabled) {
      if (o.countdown && !o.end) throw no('Choose an end time, or switch the countdown off.')
      if (o.end && o.end <= Date.now()) throw no('Choose an end time in the future.')
      if (o.end && o.start >= o.end) throw no('The end time must be after the start time.')
      if (o.ctaOn && !o.ctaUrl) throw no('Add the button link, or switch the button off.')
      if (o.couponOn && !o.code) throw no('Add the coupon code, or switch the coupon off.')
    }
    const promos = o.code || prev.code ? await db.list('Promos') : []
    const own = (x) => x.couponOn && !x.external && x.code
    if (o.enabled && own(o)) {
      const p = promos.find((x) => x.code === o.code)
      if (!p) throw no('This is not a Fluently promo code. Create it in Promo codes, or tick "code for another website".')
      if (String(p.active) !== 'yes') throw no('This promo code is turned off.')
      if (p.users) throw no('This promo code is only for selected users, so it cannot be advertised to everyone.')
    }
    // a linked code ends together with the offer; a code unlinked before that gets its old state back
    const setExpiry = async (code, expires) => { const p = promos.find((x) => x.code === code); if (p) await db.put('Promos', { ...p, expires }) }
    const locks = (x) => x.enabled && own(x) && x.stopCode && x.end
    if (locks(prev) && prev.end > Date.now() && (!locks(o) || prev.code !== o.code)) await setExpiry(prev.code, '')
    if (locks(o)) await setExpiry(o.code, new Date(o.end).toISOString())
    // notify phones when the offer is switched on or its wording changes, not on every save
    const changed = !prev.enabled || ['title', 'description', 'discount'].some((k) => o[k] !== prev[k])
    o.pushed = o.enabled && changed ? false : prev.pushed
    o.host = req.hostname
    write('offer.json', o)
    safeAnnounce()
    drop()
    return { offer: o }
  }))
}

module.exports = { register, reserve }
