'use strict'
// Mira's WhatsApp companion bridge (Baileys, WhatsApp multi-device).
// - Links a spare WhatsApp account as a *companion device* (one-time 8-digit pairing code).
// - Scope: the ONE community named in ~/.secrets/whatsapp_group — its parent group plus every group
//   linked to it — PLUS a private 1:1 DM with the owner's own number. All other groups/DMs are ignored.
//   In the owner's DM every message goes to Mira (no "mira" needed); only the owner's DM is answered.
// - Anyone in the community may talk to Mira: a message with the word "mira", an @mention, or a reply to her.
//   After she engages, that person's next messages count as follow-ups for a few minutes (no "mira" needed).
//   Mira herself decides who is trusted (owner = full agent, everyone else = chat only) and whether a bare
//   "mira" in a message was really addressed to her. Replies post into the SAME community group they came from.
// - Everything binds to localhost; a shared token guards the HTTP endpoints.
// Config: ~/.secrets/whatsapp        = "<owner_number> <spare_number> <token>" (digits, intl, no +)
//         ~/.secrets/whatsapp_group  = exact community name, e.g. My Startup Community
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path')
const P = require('pino')({ level: 'silent' })
const {
  default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion, downloadMediaMessage
} = require('@whiskeysockets/baileys')

const HOME = os.homedir()
const AUTH_DIR = path.join(HOME, '.wa-auth')
const SECRET = path.join(HOME, '.secrets', 'whatsapp')
const GROUP_FILE = path.join(HOME, '.secrets', 'whatsapp_group')
const PAIR_FILE = path.join(AUTH_DIR, 'pairing-code.txt')
// Extra plain groups OUTSIDE the community, each with its own persona, one per line: "Group name | persona"
// e.g. "Friends FC | football". Mira answers there in that persona only (chat only, no tools).
const EXTRA_FILE = path.join(HOME, '.secrets', 'whatsapp_extra_groups')
const LISTEN_PORT = 8788
const MIRA_IN = 'http://127.0.0.1:8789/in'

const digits = s => (s || '').replace(/\D/g, '')
function cfg () {
  let p = []; try { p = fs.readFileSync(SECRET, 'utf8').trim().split(/\s+/) } catch {}
  let g = ''; try { g = fs.readFileSync(GROUP_FILE, 'utf8').trim() } catch {}
  return { owner: p[0] || '', self: p[1] || '', token: p[2] || '', community: g }
}
// a sub-group points at its community parent; field name has varied across versions
const parentOf = g => g.linkedParent || g.parentGroup || (g.community && g.community.parent) || null

let sock = null, connected = false
let targetSet = new Set()   // every group jid in the community (parent + linked)
let lastGroup = null        // the group the owner last spoke in (where group replies go)
let ownerDm = null          // the owner's private 1:1 chat jid (learned from their first DM)
let seen = []               // {subject, id, parent} for diagnostics
let debugLeft = 40          // log the first raw message keys (to verify owner / LID detection)
const active = new Map()    // 'group|sender' -> expiry ms; Mira opens this (/active) when she engages
const ACTIVE_MS = 90000     // after she engages, briefly accept follow-ups (still checked: is it still for her?)

// --- who's who + what was said, so Mira understands the group instead of guessing ---
const names = new Map()      // user digits (phone number or LID) -> display name (WhatsApp pushName)
const jidByName = new Map()  // lowercased name / first name -> participant jid (lets Mira tag "@Rahul")
const groupLog = new Map()   // group jid -> last 25 lines {who, text} (in memory only)
const lastPing = new Map()   // 'group|sender' -> when Mira last answered a bare "Mira" ping from them
const PING_COOLDOWN_MS = 60000
// the same message sent to her again and again: answer once (per person 10 min, anyone in the group 2 min)
const lastAsk = new Map()      // 'group|sender|text' or 'group|*|text' -> when it was relayed
const SAME_ASK_MS = 600000, SAME_ASK_ANYONE_MS = 120000
const askKey = t => String(t || '').toLowerCase().replace(/@?\bmira\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
function repeated (group, sender, text) {
  const k = askKey(text)
  if (!k) return false
  const now = Date.now(), mine = group + '|' + sender + '|' + k, any = group + '|*|' + k
  if (now - (lastAsk.get(mine) || 0) < SAME_ASK_MS || now - (lastAsk.get(any) || 0) < SAME_ASK_ANYONE_MS) return true
  lastAsk.set(mine, now); lastAsk.set(any, now)
  if (lastAsk.size > 600) for (const [key, t] of lastAsk) if (now - t > SAME_ASK_MS) lastAsk.delete(key)
  return false
}
const personaOf = new Map()    // extra group jid -> persona name
let extraNote = ''
const normName = s => (s || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()   // "FriendsFC" = "Friends FC ⚽"
function extraGroups () {
  let lines = []; try { lines = fs.readFileSync(EXTRA_FILE, 'utf8').split('\n') } catch {}
  return lines.map(l => l.split('|').map(s => s.trim())).filter(p => p[0] && !p[0].startsWith('#'))
    .map(p => ({ name: p[0], persona: (p[1] || '').toLowerCase() }))
}
function applyExtras (groups) {   // add the extra groups to the allowed set, remember each one's persona
  personaOf.clear()
  const found = []
  for (const x of extraGroups()) {
    // a chat group of that name (also one inside a community); never the community's own parent/announcement group
    for (const g of (groups || []).filter(g => normName(g.subject) === normName(x.name) && !g.isCommunity && !g.isCommunityAnnounce)) {
      targetSet.add(g.id); personaOf.set(g.id, x.persona); found.push(g.subject + '=' + x.persona)
    }
  }
  const note = JSON.stringify(found)
  if (note !== extraNote) { extraNote = note; console.log('extra groups: ' + note) }
}
let allGroups = []
// a message from a group we don't know yet (Mira was JUST added): check its name right away, not a minute later
const checkedGroups = new Map()   // group jid -> when its name was last looked up
async function isExtra (jid) {
  if (personaOf.has(jid)) return true
  const now = Date.now()
  if (now - (checkedGroups.get(jid) || 0) < 600000) return false
  checkedGroups.set(jid, now)
  try {
    const md = await sock.groupMetadata(jid)
    const x = extraGroups().find(x => normName(x.name) === normName(md.subject))
    if (x && !md.isCommunity && !md.isCommunityAnnounce) {
      if (!allGroups.some(g => g.id === jid)) allGroups.push(md)   // so the next full refresh keeps it
      targetSet.add(jid); personaOf.set(jid, x.persona); console.log('extra group picked up: ' + md.subject + '=' + x.persona)
      return true
    }
  } catch (e) { console.log('group lookup error: ' + e) }
  return false
}
const userOf = j => digits((j || '').split('@')[0].split(':')[0])
function meSet () {
  return new Set([sock && sock.user && sock.user.id, sock && sock.user && sock.user.lid].map(userOf).filter(Boolean))
}
function learnName (m) {
  const n = (m.pushName || '').trim()
  if (!n) return
  for (const j of [m.key.participant, m.key.participantAlt, m.key.participantPn]) {
    if (!j) continue
    names.set(userOf(j), n)
    jidByName.set(n.toLowerCase(), j); jidByName.set(n.split(/\s+/)[0].toLowerCase(), j)
  }
}
// "@123456789012345" -> "@Mira" (herself) or "@Rahul" (a known person), so the AI never has to guess numbers
function readable (text, me) {
  return String(text || '').replace(/@(\d{6,16})\b/g, (all, d) => me.has(d) ? '@Mira' : names.has(d) ? '@' + names.get(d) : all)
}
function logLine (group, who, text) {
  if (!text) return
  const l = groupLog.get(group) || []
  l.push({ who, text: String(text).slice(0, 300) })
  while (l.length > 25) l.shift()
  groupLog.set(group, l)
}

let resolving = false, lastResolve = 0, pending = null
function maybeResolve () {            // group events fire often (and our own lookups fire them): at most once a minute,
  if (!connected || pending) return    // but a skipped event is never lost: it runs when the minute is up
  const wait = Math.max(0, 60000 - (Date.now() - lastResolve))
  pending = setTimeout(() => { pending = null; if (connected && !resolving) resolveCommunity() }, wait)
}
setInterval(() => { if (connected && targetSet.size === 0) maybeResolve() }, 120000)   // not found yet: keep looking

async function resolveCommunity () {
  const want = (cfg().community || '').trim()
  if (!want) { console.log('no community name set (~/.secrets/whatsapp_group)'); return }
  if (resolving) return
  resolving = true; lastResolve = Date.now()
  try {
    const norm = s => (s || '').replace(/[^\p{L}\p{N} ]/gu, '').trim().toLowerCase()
    const same = s => (s || '').trim() === want || norm(s) === norm(want)
    const groups = Object.values(await sock.groupFetchAllParticipating())
    allGroups = groups
    let comms = []
    try { comms = Object.values(await sock.communityFetchAllParticipating()) } catch (e) { console.log('community list error: ' + e) }
    seen = groups.map(g => ({ subject: g.subject, id: g.id, parent: parentOf(g) }))
      .concat(comms.map(c => ({ subject: c.subject, id: c.id, community: true })))

    let communityJid = null
    const c = comms.find(x => same(x.subject))
    if (c) communityJid = c.id
    else {
      const g = groups.find(x => same(x.subject))
      if (g) communityJid = parentOf(g) || (groups.some(x => parentOf(x) === g.id) ? g.id : null)   // a parent the others point to
      if (g && !communityJid) { targetSet = new Set([g.id]); lastGroup = lastGroup && targetSet.has(lastGroup) ? lastGroup : g.id; console.log('matched a plain group (no community): ' + g.subject); return }
    }
    if (!communityJid) {
      targetSet = new Set()
      console.log('COMMUNITY NOT FOUND: "' + want + '" - groups: ' + JSON.stringify(groups.map(x => x.subject)) + ' communities: ' + JSON.stringify(comms.map(x => x.subject)))
      return
    }
    const set = new Set([communityJid]); const names = []
    try {
      const lg = await sock.communityFetchLinkedGroups(communityJid)
      for (const x of (lg.linkedGroups || [])) if (x.id) { set.add(x.id); names.push(x.subject) }
    } catch (e) { console.log('linked groups error: ' + e) }
    for (const g of groups) if (parentOf(g) === communityJid && !set.has(g.id)) { set.add(g.id); names.push(g.subject) }
    targetSet = set
    if (!lastGroup || !targetSet.has(lastGroup)) lastGroup = null
    console.log('community "' + want + '" ' + communityJid + ' -> ' + set.size + ' jid(s), groups: ' + JSON.stringify(names))
  } catch (e) { console.log('resolveCommunity error: ' + e) } finally { applyExtras(allGroups); resolving = false }
}

// The sender's phone number. Newer WhatsApp often identifies group members by LID (xxx@lid) instead of
// their number; Baileys gives the number in participantPn/participantAlt, or we map LID -> number.
async function pnOf (m) {
  const k = m.key
  const cand = k.participantPn || k.participantAlt || k.senderPn || k.participant || k.remoteJid || ''
  if (cand.endsWith('@s.whatsapp.net')) return digits(cand)
  const lid = k.participant || (k.remoteJid && k.remoteJid.endsWith('@lid') ? k.remoteJid : '')
  const map = sock.signalRepository && sock.signalRepository.lidMapping
  if (lid.endsWith('@lid') && map && map.getPNForLID) {
    try { const pn = await map.getPNForLID(lid); if (pn) return digits(pn) } catch {}
  }
  return digits(cand)   // a bare LID never equals the owner's number -> treated as untrusted (fails closed)
}

// Linking is on demand only: the bridge never asks WhatsApp for a pairing code by itself.
// To get a code: touch ~/.wa-auth/REQUEST_CODE  (the code appears in ~/.wa-auth/pairing-code.txt + the log).
const REQ_FILE = path.join(AUTH_DIR, 'REQUEST_CODE')
let waiting = false
function waitForRequest () {
  if (waiting) return
  waiting = true; connected = false
  console.log('not linked: idle, waiting for a pairing-code request (touch ~/.wa-auth/REQUEST_CODE)')
  const t = setInterval(() => {
    if (fs.existsSync(REQ_FILE)) { clearInterval(t); waiting = false; start('request').catch(e => console.log('start error: ' + e)) }
  }, 3000)
}

// mode: 'boot' (connect only if already linked), 'request' (connect + ask for one code), 'resume' (reconnect, no code)
async function start (mode) {
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  if (!state.creds.registered && mode === 'boot') return waitForRequest()
  let version; try { ({ version } = await fetchLatestBaileysVersion()) } catch {}
  sock = makeWASocket({ version, auth: state, logger: P, browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false })
  sock.ev.on('creds.update', saveCreds)

  if (!sock.authState.creds.registered && mode === 'request') {
    try { fs.unlinkSync(REQ_FILE) } catch {}
    const self = digits(cfg().self)
    if (!self) { console.log('no spare number set; cannot request a pairing code'); return }
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(self)
        const pretty = (code && code.match(/.{1,4}/g)) ? code.match(/.{1,4}/g).join('-') : code
        fs.writeFileSync(PAIR_FILE, pretty + '\n'); console.log('PAIRING_CODE ' + pretty)
      } catch (e) { console.log('pairing code error: ' + e) }
    }, 3000)
  }

  sock.ev.on('connection.update', async u => {
    const { connection, lastDisconnect } = u
    if (connection === 'open') {
      connected = true
      try { fs.existsSync(PAIR_FILE) && fs.unlinkSync(PAIR_FILE) } catch {}
      console.log('connected as ' + (sock.user && sock.user.id)); await resolveCommunity()
    } else if (connection === 'close') {
      connected = false
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode
      if (code === DisconnectReason.loggedOut) {
        console.log('logged out / link rejected: wiping link data, going idle')
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }) } catch {}
        return waitForRequest()
      }
      if (code === DisconnectReason.restartRequired || sock.authState.creds.registered) {
        console.log('connection closed (' + code + '), reconnecting'); return setTimeout(() => start('resume').catch(e => console.log(e)), 3000)
      }
      console.log('pairing not completed (' + code + ', code expired?): going idle, no new code until asked')
      try { fs.existsSync(PAIR_FILE) && fs.unlinkSync(PAIR_FILE) } catch {}
      return waitForRequest()
    }
  })
  sock.ev.on('groups.update', maybeResolve)
  sock.ev.on('group-participants.update', maybeResolve)
  sock.ev.on('groups.upsert', maybeResolve)

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    const c = cfg()
    const meJids = new Set([sock.user && sock.user.id, sock.user && sock.user.lid]
      .map(j => digits((j || '').split(':')[0])).filter(Boolean))
    for (const m of messages) {
      if (!m.message || m.key.fromMe) continue
      const group = m.key.remoteJid
      const em = m.message.extendedTextMessage
      const im = m.message.imageMessage
      const vm = m.message.videoMessage || m.message.ptvMessage      // a video / round video note
      let text = m.message.conversation || (em && em.text) || (im && im.caption) || (vm && vm.caption) || ''
      const ctx = (em && em.contextInfo) || (im && im.contextInfo) || (vm && vm.contextInfo)
      let inSet = targetSet.has(group)
      if (!inSet && group.endsWith('@g.us') && (text.trim() || im || vm)) inSet = await isExtra(group)
      if (debugLeft-- > 0) console.log('MSG in=' + inSet + ' grp=' + group + ' key=' + JSON.stringify(m.key) +
        ' text=' + JSON.stringify(text.slice(0, 40)) + ' mentions=' + JSON.stringify((ctx && ctx.mentionedJid) || []) +
        ' me=' + JSON.stringify([...meJids]))
      if (!text.trim() && !im && !vm) continue
      if (!group.endsWith('@g.us')) {                              // a direct message (1:1)
        const sender = await pnOf(m)
        if (sender !== digits(c.owner)) continue                   // only the owner's private chat is answered
        ownerDm = group
        const image = im ? await grabImage(m, im.mimetype) : null
        const video = vm ? await grabVideo(m, vm) : null
        if (vm && !video) { try { await sock.sendMessage(group, { text: 'That video is too big for me (max 20 MB) - send a shorter clip?' }) } catch {}; continue }
        console.log('-> DM from owner' + (image ? ' [image]' : '') + (video ? ' [video]' : '') + ': ' + JSON.stringify(text.slice(0, 50)))
        post(MIRA_IN, { from: group, sender, text, explicit: true, image, video }, c.token)
        continue
      }
      if (!inSet) continue                                         // groups: only this community's
      learnName(m)
      const context = (groupLog.get(group) || []).slice(-12).map(l => l.who + ': ' + l.text)   // what came BEFORE this
      logLine(group, (m.pushName || '').trim() || userOf(m.key.participant), readable(text, meJids) + (im ? ' [photo]' : '') + (vm ? ' [video]' : ''))
      const mentioned = !!(ctx && (ctx.mentionedJid || []).some(j => meJids.has(digits((j || '').split('@')[0].split(':')[0]))))
      const repliedToMe = !!(ctx && ctx.participant && meJids.has(digits(ctx.participant.split('@')[0].split(':')[0])))
      const byName = /\bmira\b/i.test(text)                         // the word "mira" anywhere in the message
      const trigger = mentioned || repliedToMe || byName
      if (!trigger && active.size === 0) continue                   // fast path: nobody is mid-conversation
      const sender = await pnOf(m)
      const inWindow = (active.get(group + '|' + sender) || 0) > Date.now()
      if (!trigger && !inWindow) continue                          // not addressed, and no active follow-up
      // talking to someone else (@mentions another person / replies to another person's message)?
      const toOthers = !!(ctx && ((ctx.mentionedJid || []).some(j => !meJids.has(digits((j || '').split('@')[0].split(':')[0])))
                                  || (ctx.participant && !repliedToMe)))
      if (!trigger && toOthers) {                                  // follow-up window, but aimed at someone else:
        active.delete(group + '|' + sender)                        // stay quiet and close the window
        console.log('-- quiet: ' + sender + ' is talking to someone else')
        continue
      }
      // talking TO Mira by name: "Mira ...", "hey mira ...", "... mira?" (vocative) -> certainly for her
      const named = readable(text, meJids)
      const direct = byName && (/^\s*(hey|hi|hello|oye|oi|arre|are|ok|okay|acha|achha|haan|ha|bhai|yo|sun|suno)?[\s,!]*@?mira\b/i.test(named) ||
                                /@?\bmira\s*[?!.]*\s*$/i.test(named))
      const explicit = mentioned || repliedToMe || (direct && !toOthers)   // certainly for Mira -> no "is this for me?" check
      const why = mentioned ? 'mention' : repliedToMe ? 'reply' : direct ? 'direct' : byName ? 'name' : 'window'
      // just "Mira" / "@Mira" again and again: answer once a minute per person, ignore the spam in between
      const bare = /^\s*(@?mira[\s,!?.]*)+$/i.test(named)
      const pingKey = group + '|' + sender
      if (bare && Date.now() - (lastPing.get(pingKey) || 0) < PING_COOLDOWN_MS) {
        console.log('-- ping cooldown: ' + sender); continue
      }
      if (bare) lastPing.set(pingKey, Date.now())
      if (trigger && !im && !vm && !bare && repeated(group, sender, named)) {   // same message again: already answered
        console.log('-- same message again, ignoring: ' + sender); continue
      }
      const clean = named.replace(/^\s*@?mira\b[\s,:!.-]*/i, '').trim() || named.trim()
      const image = im ? await grabImage(m, im.mimetype) : null
      const video = vm ? await grabVideo(m, vm) : null   // Mira decides who may (limits, members via OpenRouter)
      console.log('-> relay from ' + sender + ' (' + why + (image ? ',image' : '') + (video ? ',video' : '') + '): ' + JSON.stringify(clean.slice(0, 50)))
      lastGroup = group
      remember(m)                                                  // so Mira can quote-reply this exact message
      post(MIRA_IN, { from: group, sender, text: clean, raw: named, explicit, why, toOthers, image, video, context,
        senderName: (m.pushName || '').trim(), msgId: m.key.id, senderJid: m.key.participant || '',
        persona: personaOf.get(group) || '' }, c.token)
    }
  })
}

const recentMsgs = new Map()          // message id -> message (last 300 relayed), for quote-replies
function remember (m) {
  recentMsgs.set(m.key.id, m)
  while (recentMsgs.size > 300) recentMsgs.delete(recentMsgs.keys().next().value)
}

// Mira's reply -> Baileys content: optional @tag of the asker + any "@<number>" in the text become real mentions
function withMentions (text, tagJid) {
  const mentions = []
  if (tagJid) {
    const user = tagJid.split('@')[0].split(':')[0]
    tagJid = user + '@' + (tagJid.split('@')[1] || 's.whatsapp.net')   // drop any :device part
    if (!text.includes('@' + user)) text = '@' + user + ' ' + text
    mentions.push(tagJid)
  }
  // "@Rahul" (a name Mira learned from the group) -> a real tag of that person
  text = text.replace(/@([A-Za-zऀ-ॿ][\wऀ-ॿ]{1,30})/g, (all, nm) => {
    const j = jidByName.get(nm.toLowerCase())
    if (!j || nm.toLowerCase() === 'mira') return all
    const jid = userOf(j) + '@' + (j.split('@')[1] || 's.whatsapp.net')
    if (!mentions.includes(jid)) mentions.push(jid)
    return '@' + userOf(j)
  })
  for (const n of text.matchAll(/@(\d{10,15})\b/g)) {
    const jid = n[1] + (tagJid && tagJid.startsWith(n[1] + '@') ? tagJid.slice(n[1].length) : '@s.whatsapp.net')
    if (!mentions.includes(jid)) mentions.push(jid)
  }
  return { text, mentions }
}

const VIDEO_IN = path.join(HOME, 'ops', 'media', 'in')
const VIDEO_MAX = 20000000
async function grabVideo (m, vm) {     // download a received video -> file in ~/ops/media/in (Mira sends it to OpenRouter)
  try {
    if (Number(vm.fileLength || 0) > VIDEO_MAX) { console.log('video too big (' + vm.fileLength + ' bytes)'); return null }
    const ext = /webm/.test(vm.mimetype || '') ? 'webm' : /quicktime|mov/.test(vm.mimetype || '') ? 'mov' : 'mp4'
    fs.mkdirSync(VIDEO_IN, { recursive: true })
    const file = path.join(VIDEO_IN, String(m.key.id).replace(/[^A-Za-z0-9]/g, '') + '.' + ext)
    // stream straight to disk (a 20 MB video never sits in the bridge's memory)
    const src = await downloadMediaMessage(m, 'stream', {}, { logger: P, reuploadRequest: sock.updateMediaMessage })
    await require('stream/promises').pipeline(src, fs.createWriteStream(file))
    const size = fs.statSync(file).size
    if (!size || size > VIDEO_MAX) { console.log('video too big or empty (' + size + ')'); fs.rmSync(file, { force: true }); return null }
    return file
  } catch (e) { console.log('video download error: ' + e) }
  return null
}

async function grabImage (m, mime) {   // download a received image -> data: URL (capped), for Mira's vision model
  try {
    const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: P, reuploadRequest: sock.updateMediaMessage })
    if (buf && buf.length <= 8000000) return 'data:' + (mime || 'image/jpeg') + ';base64,' + buf.toString('base64')
    console.log('image too big or empty (' + (buf && buf.length) + ' bytes)')
  } catch (e) { console.log('image download error: ' + e) }
  return null
}

function post (url, body, token) {
  return new Promise(resolve => {
    const data = Buffer.from(JSON.stringify(body)); const u = new URL(url)
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'X-Token': token } },
      res => { res.on('data', () => {}); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', () => resolve(0)); req.write(data); req.end()
  })
}

// Mira -> bridge: /send {text}, /typing {state}, /status, /healthz
http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ connected, groups: targetSet.size })) }
  const c = cfg()
  if ((req.headers['x-token'] || '') !== c.token) { res.writeHead(403); return res.end('no') }
  if (req.method === 'GET' && req.url === '/status') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ connected, groups: [...targetSet], lastGroup, active: [...active.keys()], seen })) }
  let b = ''; req.on('data', d => { b += d }); req.on('end', async () => {
    let j = {}; try { j = JSON.parse(b || '{}') } catch {}
    try {
      if (req.url === '/leave') {                                   // owner tooling: Mira exits a group (never the community)
        const jid = String(j.group || '')
        if (!connected || !jid.endsWith('@g.us') || (targetSet.has(jid) && !personaOf.has(jid))) { res.writeHead(400); return res.end('not allowed') }
        await sock.groupLeave(jid)
        targetSet.delete(jid); personaOf.delete(jid); checkedGroups.set(jid, Date.now() + 1e12)
        console.log('left group ' + jid)
        res.writeHead(200); return res.end('left')
      }
      if (req.url === '/active') {                                  // Mira engaged: open/refresh this person's follow-up window
        if (j.group && j.sender) active.set(j.group + '|' + digits(j.sender), Date.now() + ACTIVE_MS)
        for (const [k, exp] of active) if (exp < Date.now()) active.delete(k)   // prune expired
        res.writeHead(200); return res.end('ok')
      }
      // 'owner' = the owner's PRIVATE chat (server alerts: never posted in the group)
      const ownerJid = ownerDm || (digits(c.owner) ? digits(c.owner) + '@s.whatsapp.net' : null)
      if (j.to === 'owner' && !ownerJid) { res.writeHead(503); return res.end('no owner chat') }
      const to = j.to === 'owner' ? ownerJid
        : (j.to && (targetSet.has(j.to) || j.to === ownerDm)) ? j.to : lastGroup   // community groups or the owner's DM only
      if (req.url === '/send' && j.text) {
        if (!connected || !to) { res.writeHead(503); return res.end('not ready') }
        const quoted = j.reply_to && recentMsgs.get(String(j.reply_to))
        const tag = to.endsWith('@g.us') && j.tag ? String(j.tag) : ''        // tags only make sense in groups
        const content = withMentions(String(j.text), tag)
        await sock.sendMessage(to, content, quoted ? { quoted } : {})
        if (to.endsWith('@g.us')) logLine(to, 'Mira', readable(content.text, meSet()))   // she sees her own lines in context
      } else if (req.url === '/send-image' && j.src) {
        if (!connected || !to) { res.writeHead(503); return res.end('not ready') }
        const quoted = j.reply_to && recentMsgs.get(String(j.reply_to))
        await sock.sendMessage(to, { image: { url: String(j.src) }, caption: j.caption ? String(j.caption) : undefined },
          quoted ? { quoted } : {})
      } else if (req.url === '/typing') {
        if (connected && to) await sock.sendPresenceUpdate(j.state === 'paused' ? 'paused' : 'composing', to)
      }
      res.writeHead(200); res.end('ok')
    } catch (e) { res.writeHead(500); res.end(String(e)) }
  })
}).listen(LISTEN_PORT, '127.0.0.1', () => console.log('bridge http on 127.0.0.1:' + LISTEN_PORT))

start('boot').catch(e => { console.log('start error: ' + e); process.exit(1) })
