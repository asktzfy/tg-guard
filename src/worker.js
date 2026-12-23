/**
 * TG-Guard：Telegram 群组管理机器人（Cloudflare Workers + D1 + Cron）
 *
 * 功能：
 * - 入群验证：新成员先禁言 → 群内点按钮答题 → 通过解除禁言；答错/超时踢出（5 分钟后可重进）
 *   管理员可在验证消息上直接点「放行 / 踢出」
 * - 审批验证：群开启「审批新成员」后，申请者在 bot 私聊答题，答对自动批准
 * - 全局封禁：/ban 在所有已启用的群同时封禁，并删除其消息；/unban 全部解除
 * - 黑名单 / 骗子库：被封禁或在骗子库的人，进群或发言即自动封禁
 * - 内容过滤：违禁词、链接自动删除
 * - 防刷屏：10 秒内超过 N 条消息自动禁言 10 分钟
 * - 清理进群/退群提示，欢迎语（自动删除）
 * - 统计 /stats、封禁列表 /banlist、群列表 /groups
 * - 只有 ADMIN_UID 本人拉 bot 进群才会生效，其他人拉进群 bot 自动退出
 *
 * 环境变量：
 *   BOT_TOKEN          (Secret) @BotFather 获取
 *   BOT_SECRET         (Secret) A-Z a-z 0-9 _ -，16 位以上
 *   ADMIN_UID          (Text)   你的数字 UID（超级管理员）
 *   VERIFY_TIMEOUT     (可选) 验证超时秒数，默认 180
 *   BLOCK_WORDS        (可选) 违禁词，逗号分隔，如：博彩,代开,USDT
 *   FILTER_LINKS       (可选) 是否过滤链接，默认 1，填 0 关闭
 *   FLOOD_LIMIT        (可选) 10 秒内最多消息数，默认 5，填 0 关闭
 *   DELETE_SERVICE_MSG (可选) 删除进群/退群提示，默认 1，填 0 关闭
 *   WELCOME_MSG        (可选) 验证通过后的欢迎语，{name} 会替换成用户名
 *   FRAUD_DB_URL       (可选) 骗子 UID 列表，每行一个
 * D1 绑定：变量名 DB
 * Cron：每分钟一次（处理超时验证、定时删除消息）
 */

const WEBHOOK = '/endpoint'
const ANON_ADMIN_BOT = '1087968824' // GroupAnonymousBot
let schemaReady = false

const PERM_KEYS = [
  'can_send_messages', 'can_send_audios', 'can_send_documents', 'can_send_photos', 'can_send_videos',
  'can_send_video_notes', 'can_send_voice_notes', 'can_send_polls', 'can_send_other_messages',
  'can_add_web_page_previews', 'can_change_info', 'can_invite_users', 'can_pin_messages', 'can_manage_topics',
]
const NO_PERMS = Object.fromEntries(PERM_KEYS.map((k) => [k, false]))
const DEFAULT_PERMS = Object.fromEntries(PERM_KEYS.map((k) => [k, !['can_change_info', 'can_pin_messages', 'can_manage_topics'].includes(k)]))

function conf(env) {
  return {
    timeout: (Number(env.VERIFY_TIMEOUT) || 180) * 1000,
    words: (env.BLOCK_WORDS || '').split(/[,，]/).map((s) => s.trim().toLowerCase()).filter(Boolean),
    links: env.FILTER_LINKS !== '0',
    flood: env.FLOOD_LIMIT === '0' ? 0 : Number(env.FLOOD_LIMIT) || 5,
    svc: env.DELETE_SERVICE_MSG !== '0',
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname === WEBHOOK) return handleWebhook(request, env, ctx)
    if (url.searchParams.get('secret') !== env.BOT_SECRET) return new Response('Hello')
    if (url.pathname === '/registerWebhook') {
      return json(await tg(env, 'setWebhook', {
        url: `${url.protocol}//${url.hostname}${WEBHOOK}`,
        secret_token: env.BOT_SECRET,
        allowed_updates: ['message', 'edited_message', 'callback_query', 'chat_join_request', 'my_chat_member'],
        drop_pending_updates: true,
      }))
    }
    if (url.pathname === '/unRegisterWebhook') return json(await tg(env, 'deleteWebhook', {}))
    if (url.pathname === '/webhookInfo') return json(await tg(env, 'getWebhookInfo', {}))
    if (url.pathname === '/runCron') { await cron(env); return new Response('cron ok') }
    return new Response('Not found', { status: 404 })
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(cron(env).catch((e) => console.log('cron error', e.stack || e)))
  },
}

/* ================= 工具 ================= */

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await r.json().catch(() => ({ ok: false, description: 'bad json' }))
  if (!data.ok) console.log(method, JSON.stringify(body).slice(0, 200), JSON.stringify(data))
  return data
}

const json = (o) => new Response(JSON.stringify(o, null, 2), { headers: { 'content-type': 'application/json' } })
const esc = (s = '') => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const nameOf = (u) => [u?.first_name, u?.last_name].filter(Boolean).join(' ') || String(u?.id || '用户')
const mention = (u) => `<a href="tg://user?id=${u.id}">${esc(nameOf(u))}</a>`
const nowSec = () => Math.floor(Date.now() / 1000)
const send = (env, chat_id, text, extra = {}) =>
  tg(env, 'sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra })
const del = (env, chat_id, message_id) => message_id && tg(env, 'deleteMessage', { chat_id, message_id })
const log = (env, text) => send(env, env.ADMIN_UID, text, { disable_notification: true })

async function queueDel(env, chat, msgId, ttlSec) {
  await env.DB.prepare('INSERT INTO del_queue (chat_id,msg_id,at) VALUES (?,?,?)')
    .bind(String(chat), msgId, Date.now() + ttlSec * 1000).run()
}

/** 群内提示，ttl 秒后由 Cron 自动删除（Cron 每分钟一次，实际可能晚几十秒） */
async function notice(env, chat, text, ttl = 60, extra = {}) {
  const r = await send(env, chat, text, { disable_notification: true, ...extra })
  if (r.ok) await queueDel(env, chat, r.result.message_id, ttl)
  return r
}

async function event(env, type, chat, uid) {
  await env.DB.prepare('INSERT INTO events (type,chat_id,user_id,at) VALUES (?,?,?,?)')
    .bind(type, String(chat || ''), String(uid || ''), Date.now()).run()
}

async function ensureSchema(env) {
  if (schemaReady) return
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS groups (chat_id TEXT PRIMARY KEY, title TEXT, added INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS bans (user_id TEXT PRIMARY KEY, name TEXT, reason TEXT, by_uid TEXT, created INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS pending (
      chat_id TEXT, user_id TEXT, kind TEXT, answer INTEGER, deadline INTEGER, msg_id INTEGER,
      PRIMARY KEY (chat_id, user_id))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS del_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, msg_id INTEGER, at INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, chat_id TEXT, user_id TEXT, at INTEGER)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_events_at ON events(at)`),
  ])
  schemaReady = true
}

const getGroup = (env, chat) => env.DB.prepare('SELECT * FROM groups WHERE chat_id=?').bind(String(chat)).first()
const getPending = (env, chat, uid) =>
  env.DB.prepare('SELECT * FROM pending WHERE chat_id=? AND user_id=?').bind(String(chat), String(uid)).first()
const delPending = (env, chat, uid) =>
  env.DB.prepare('DELETE FROM pending WHERE chat_id=? AND user_id=?').bind(String(chat), String(uid)).run()
const isBanned = async (env, uid) => !!(await env.DB.prepare('SELECT 1 FROM bans WHERE user_id=?').bind(String(uid)).first())

async function registerGroup(env, chat) {
  await env.DB.prepare('INSERT OR REPLACE INTO groups (chat_id,title,added) VALUES (?,?,?)')
    .bind(String(chat.id), chat.title || '', Date.now()).run()
}

/* 管理员缓存（5 分钟） */
const adminCache = new Map()
async function isAdmin(env, chat, uid) {
  uid = String(uid)
  if (uid === String(env.ADMIN_UID) || uid === ANON_ADMIN_BOT) return true
  let c = adminCache.get(String(chat))
  if (!c || Date.now() - c.at > 300e3) {
    const r = await tg(env, 'getChatAdministrators', { chat_id: chat })
    c = { at: Date.now(), ids: new Set(r.ok ? r.result.map((m) => String(m.user.id)) : []) }
    adminCache.set(String(chat), c)
  }
  return c.ids.has(uid)
}

/* 骗子库 */
let fraudCache = null
async function isFraud(env, uid) {
  if (!env.FRAUD_DB_URL) return false
  try {
    if (!fraudCache) {
      const t = await fetch(env.FRAUD_DB_URL).then((r) => r.text())
      fraudCache = new Set(t.split('\n').map((s) => s.trim()).filter(Boolean))
    }
    return fraudCache.has(String(uid))
  } catch {
    return false
  }
}

/* 防刷屏（内存计数，按 Worker 实例近似统计） */
const floodMap = new Map()
function isFlood(chat, uid, limit) {
  if (!limit) return false
  const k = chat + ':' + uid
  const now = Date.now()
  const arr = (floodMap.get(k) || []).filter((t) => now - t < 10000)
  arr.push(now)
  floodMap.set(k, arr)
  if (floodMap.size > 5000) floodMap.clear()
  return arr.length > limit
}

/* 成员操作 */
const restrict = (env, chat, uid, untilSec = 0) =>
  tg(env, 'restrictChatMember', {
    chat_id: chat, user_id: uid, permissions: NO_PERMS, use_independent_chat_permissions: true,
    ...(untilSec ? { until_date: untilSec } : {}),
  })

async function unrestrict(env, chat, uid) {
  const c = await tg(env, 'getChat', { chat_id: chat })
  const perms = c.ok && c.result.permissions ? c.result.permissions : DEFAULT_PERMS
  return tg(env, 'restrictChatMember', { chat_id: chat, user_id: uid, permissions: perms, use_independent_chat_permissions: true })
}

/** 踢出：临时封禁 banSec 秒（到期自动解封，可重新加入） */
const kick = (env, chat, uid, banSec = 300) =>
  tg(env, 'banChatMember', { chat_id: chat, user_id: uid, until_date: nowSec() + Math.max(banSec, 60) })

function challenge(prefix) {
  const a = 1 + Math.floor(Math.random() * 9)
  const b = 1 + Math.floor(Math.random() * 9)
  const ans = a + b
  const opts = new Set([ans])
  while (opts.size < 4) opts.add(2 + Math.floor(Math.random() * 17))
  const row = [...opts].sort(() => Math.random() - 0.5).map((n) => ({ text: String(n), callback_data: `${prefix}${n}` }))
  return { q: `${a} + ${b} = ?`, ans, row }
}

function violation(msg, C) {
  const text = (msg.text || msg.caption || '').toLowerCase()
  if (C.words.length && C.words.some((w) => text.includes(w))) return '违禁词'
  if (C.links) {
    const ents = [...(msg.entities || []), ...(msg.caption_entities || [])]
    if (ents.some((e) => e.type === 'url' || e.type === 'text_link') || /(t\.me|telegram\.me)\//i.test(text)) return '链接'
  }
  return null
}

/* ================= Webhook ================= */

async function handleWebhook(request, env, ctx) {
  if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.BOT_SECRET) {
    return new Response('Unauthorized', { status: 403 })
  }
  const update = await request.json()
  ctx.waitUntil((async () => {
    try {
      await ensureSchema(env)
      if (update.my_chat_member) await onMyChatMember(update.my_chat_member, env)
      else if (update.chat_join_request) await onJoinRequest(update.chat_join_request, env)
      else if (update.callback_query) await onCallback(update.callback_query, env)
      else {
        const msg = update.message || update.edited_message
        if (!msg) return
        if (msg.chat.type === 'private') await onPrivate(msg, env)
        else if (['group', 'supergroup'].includes(msg.chat.type)) await onGroupMessage(msg, env)
      }
    } catch (e) {
      console.log('error', e.stack || e)
    }
  })())
  return new Response('Ok')
}

/* ---------- bot 被拉进/踢出群 ---------- */

async function onMyChatMember(u, env) {
  const chat = u.chat
  if (!['group', 'supergroup'].includes(chat.type)) return
  const oldSt = u.old_chat_member.status
  const st = u.new_chat_member.status
  const byAdmin = String(u.from.id) === String(env.ADMIN_UID)

  if (['member', 'administrator'].includes(st)) {
    const newlyAdded = ['left', 'kicked'].includes(oldSt)
    if (newlyAdded && !byAdmin) {
      await tg(env, 'leaveChat', { chat_id: chat.id })
      return log(env, `⚠️ ${mention(u.from)} 尝试把 bot 拉进「${esc(chat.title)}」，已自动退出`)
    }
    if (byAdmin || (await getGroup(env, chat.id))) {
      await registerGroup(env, chat)
      adminCache.delete(String(chat.id))
      if (st === 'member') {
        return log(env, `⚠️ 已加入「${esc(chat.title)}」，但还不是管理员。\n请设为管理员并开启：删除消息、封禁用户、邀请用户（审批验证需要）`)
      }
      return log(env, `✅ 已启用管理：「${esc(chat.title)}」<code>${chat.id}</code>`)
    }
  } else if (['left', 'kicked'].includes(st)) {
    await env.DB.prepare('DELETE FROM groups WHERE chat_id=?').bind(String(chat.id)).run()
    return log(env, `👋 已离开「${esc(chat.title)}」`)
  }
}

/* ---------- 群消息 ---------- */

async function onGroupMessage(msg, env) {
  const C = conf(env)
  const chat = String(msg.chat.id)
  const fromId = String(msg.from?.id || '')
  const text = msg.text || msg.caption || ''
  const [cmdRaw, ...args] = text.startsWith('/') ? text.trim().split(/\s+/) : ['']
  const cmd = cmdRaw.split('@')[0].toLowerCase()

  // 普通群升级为超级群：ID 变化
  if (msg.migrate_to_chat_id) {
    await env.DB.prepare('UPDATE groups SET chat_id=? WHERE chat_id=?').bind(String(msg.migrate_to_chat_id), chat).run()
    return
  }

  const group = await getGroup(env, chat)
  if (!group) {
    if (cmd === '/reg' && fromId === String(env.ADMIN_UID)) {
      await registerGroup(env, msg.chat)
      await del(env, chat, msg.message_id)
      await notice(env, chat, '✅ 本群已启用管理', 30)
    }
    return
  }

  if (msg.new_chat_members) {
    if (C.svc) await del(env, chat, msg.message_id)
    for (const m of msg.new_chat_members) await onNewMember(env, msg.chat, m, msg.from, C)
    return
  }
  if (msg.left_chat_member) {
    if (C.svc) await del(env, chat, msg.message_id)
    const p = await getPending(env, chat, msg.left_chat_member.id)
    if (p) { await del(env, chat, p.msg_id); await delPending(env, chat, msg.left_chat_member.id) }
    return
  }
  if (msg.new_chat_title) {
    await env.DB.prepare('UPDATE groups SET title=? WHERE chat_id=?').bind(msg.new_chat_title, chat).run()
    return
  }

  // 以频道/匿名身份发言
  if (msg.sender_chat) {
    if (String(msg.sender_chat.id) === chat) { if (cmd) await onAdminCommand(env, msg, cmd, args); return } // 匿名管理员
    if (msg.is_automatic_forward) return // 关联频道自动转发
    if (violation(msg, C)) await del(env, chat, msg.message_id)
    return
  }
  if (!msg.from || msg.from.is_bot) return

  if (await isAdmin(env, chat, fromId)) {
    if (cmd) await onAdminCommand(env, msg, cmd, args)
    return
  }

  // ---- 普通成员 ----
  if ((await isBanned(env, fromId)) || (await isFraud(env, fromId))) {
    await tg(env, 'banChatMember', { chat_id: chat, user_id: fromId, revoke_messages: true })
    await event(env, 'autoban', chat, fromId)
    return
  }
  if (await getPending(env, chat, fromId)) { await del(env, chat, msg.message_id); return } // 未验证却能发言（限制失败时兜底）

  const v = violation(msg, C)
  if (v) {
    await del(env, chat, msg.message_id)
    await event(env, 'filter', chat, fromId)
    await notice(env, chat, `⚠️ ${mention(msg.from)} 消息含${v}，已删除`, 30)
    return
  }
  if (isFlood(chat, fromId, C.flood)) {
    await restrict(env, chat, fromId, nowSec() + 600)
    await event(env, 'flood', chat, fromId)
    await notice(env, chat, `🔇 ${mention(msg.from)} 发言过快，禁言 10 分钟`, 60)
  }
}

/* ---------- 新成员 ---------- */

async function onNewMember(env, chat, member, adder, C) {
  const chatId = String(chat.id)
  const uid = String(member.id)

  if (member.is_bot) {
    if (!(await isAdmin(env, chatId, adder?.id))) {
      await tg(env, 'banChatMember', { chat_id: chatId, user_id: uid })
      await notice(env, chatId, `🤖 非管理员拉入的机器人 ${esc(nameOf(member))} 已移除`, 30)
    }
    return
  }

  // 刚通过审批验证的，不重复验证
  const p = await getPending(env, chatId, uid)
  if (p && p.kind === 'ok') { await delPending(env, chatId, uid); await event(env, 'join', chatId, uid); return }

  if ((await isBanned(env, uid)) || (await isFraud(env, uid))) {
    await tg(env, 'banChatMember', { chat_id: chatId, user_id: uid, revoke_messages: true })
    await event(env, 'autoban', chatId, uid)
    return log(env, `🚫 黑名单用户 ${mention(member)} <code>${uid}</code> 进入「${esc(chat.title)}」，已自动封禁`)
  }

  await event(env, 'join', chatId, uid)
  const r = await restrict(env, chatId, uid)
  if (!r.ok) return log(env, `⚠️ 「${esc(chat.title)}」无法禁言新成员：${esc(r.description)}\n请检查 bot 是否有「封禁用户」权限，且群为超级群`)

  const c = challenge(`v:${uid}:`)
  const min = Math.round(C.timeout / 60000)
  const sent = await send(env, chatId,
    `👋 欢迎 ${mention(member)}！\n为防止广告机器人，请在 <b>${min} 分钟</b>内完成验证，否则将被移出：\n\n<b>${c.q}</b>`,
    { reply_markup: { inline_keyboard: [c.row, [
      { text: '✅ 放行（管理员）', callback_data: `a:${uid}:1` },
      { text: '❌ 踢出（管理员）', callback_data: `a:${uid}:0` },
    ]] } })
  await env.DB.prepare('INSERT OR REPLACE INTO pending (chat_id,user_id,kind,answer,deadline,msg_id) VALUES (?,?,?,?,?,?)')
    .bind(chatId, uid, 'group', c.ans, Date.now() + C.timeout, sent.ok ? sent.result.message_id : null).run()
}

async function passMember(env, chat, user) {
  const p = await getPending(env, chat, user.id)
  if (p) await del(env, chat, p.msg_id)
  await delPending(env, chat, user.id)
  await unrestrict(env, chat, user.id)
  await event(env, 'pass', chat, user.id)
  if (env.WELCOME_MSG) {
    await notice(env, chat, esc(env.WELCOME_MSG).replace(/\{name\}/g, mention(user)), 120)
  }
}

async function failMember(env, chat, uid, type) {
  const p = await getPending(env, chat, uid)
  if (p) await del(env, chat, p.msg_id)
  await delPending(env, chat, uid)
  await kick(env, chat, uid, 300)
  await event(env, type, chat, uid)
}

/* ---------- 加群申请（审批验证） ---------- */

async function onJoinRequest(req, env) {
  const chat = req.chat
  const chatId = String(chat.id)
  const uid = String(req.from.id)
  if (!(await getGroup(env, chatId))) return

  if ((await isBanned(env, uid)) || (await isFraud(env, uid))) {
    await tg(env, 'declineChatJoinRequest', { chat_id: chatId, user_id: uid })
    await event(env, 'autoban', chatId, uid)
    return log(env, `🚫 黑名单用户 ${mention(req.from)} <code>${uid}</code> 申请加入「${esc(chat.title)}」，已拒绝`)
  }

  const C = conf(env)
  const c = challenge(`r:${chatId}:`)
  const sent = await send(env, req.user_chat_id,
    `🤖 你正在申请加入「${esc(chat.title)}」\n请在 <b>${Math.round(C.timeout / 60000)} 分钟</b>内完成验证：\n\n<b>${c.q}</b>`,
    { reply_markup: { inline_keyboard: [c.row] } })
  if (!sent.ok) return log(env, `⚠️ 无法私聊申请者 ${mention(req.from)}：${esc(sent.description)}，请手动审批`)

  await env.DB.prepare('INSERT OR REPLACE INTO pending (chat_id,user_id,kind,answer,deadline,msg_id) VALUES (?,?,?,?,?,?)')
    .bind(chatId, uid, 'req', c.ans, Date.now() + C.timeout, sent.result.message_id).run()
  await event(env, 'req', chatId, uid)
}

/* ---------- 按钮回调 ---------- */

async function onCallback(cq, env) {
  const parts = (cq.data || '').split(':')
  const type = parts[0]
  const answer = (text, alert = false) => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert })
  const clicker = String(cq.from.id)

  // 群内验证
  if (type === 'v') {
    const chat = String(cq.message.chat.id)
    const uid = parts[1]
    if (clicker !== uid) return answer('这不是你的验证题', true)
    const p = await getPending(env, chat, uid)
    if (!p || p.kind !== 'group') return answer('验证已失效')
    if (Number(parts[2]) === p.answer) { await answer('✅ 验证通过'); return passMember(env, chat, cq.from) }
    await answer('❌ 答案错误，5 分钟后可重新加入', true)
    return failMember(env, chat, uid, 'fail')
  }

  // 管理员放行/踢出
  if (type === 'a') {
    const chat = String(cq.message.chat.id)
    const uid = parts[1]
    if (!(await isAdmin(env, chat, clicker))) return answer('仅管理员可操作', true)
    const p = await getPending(env, chat, uid)
    if (!p) return answer('验证已结束')
    if (parts[2] === '1') {
      await answer('已放行')
      const m = await tg(env, 'getChatMember', { chat_id: chat, user_id: uid })
      return passMember(env, chat, m.ok ? m.result.user : { id: uid })
    }
    await answer('已踢出')
    return failMember(env, chat, uid, 'fail')
  }

  // 私聊审批验证
  if (type === 'r') {
    const chat = parts[1]
    const p = await getPending(env, chat, clicker)
    if (!p || p.kind !== 'req') return answer('验证已失效，请重新申请')
    const ok = Number(parts[2]) === p.answer
    if (ok) {
      // 先标记为已通过，避免进群后再次验证
      await env.DB.prepare('UPDATE pending SET kind=?, deadline=? WHERE chat_id=? AND user_id=?')
        .bind('ok', Date.now() + 300e3, chat, clicker).run()
      const r = await tg(env, 'approveChatJoinRequest', { chat_id: chat, user_id: clicker })
      await answer(r.ok ? '✅ 验证通过' : '批准失败，请联系管理员')
      await event(env, 'pass', chat, clicker)
      return tg(env, 'editMessageText', { chat_id: clicker, message_id: p.msg_id, text: r.ok ? '✅ 验证通过，已批准加入！' : '⚠️ 验证通过，但批准失败，请联系管理员' })
    }
    await delPending(env, chat, clicker)
    await tg(env, 'declineChatJoinRequest', { chat_id: chat, user_id: clicker })
    await answer('❌ 答案错误')
    await event(env, 'fail', chat, clicker)
    return tg(env, 'editMessageText', { chat_id: clicker, message_id: p.msg_id, text: '❌ 验证失败，申请已拒绝，可稍后重新申请。' })
  }

  // 私聊中一键封禁
  if (type === 'b') {
    if (clicker !== String(env.ADMIN_UID)) return answer('无权限', true)
    await answer('处理中…')
    const res = await globalBan(env, { id: parts[1] }, '私聊封禁', clicker)
    return tg(env, 'editMessageText', { chat_id: clicker, message_id: cq.message.message_id, parse_mode: 'HTML', text: res })
  }
}

/* ---------- 全局封禁 ---------- */

async function globalBan(env, user, reason, byUid) {
  const uid = String(user.id)
  await env.DB.prepare('INSERT OR REPLACE INTO bans (user_id,name,reason,by_uid,created) VALUES (?,?,?,?,?)')
    .bind(uid, user.first_name ? nameOf(user) : '', reason, String(byUid), Date.now()).run()
  const { results: groups } = await env.DB.prepare('SELECT * FROM groups').all()
  let ok = 0
  for (const g of groups) {
    const r = await tg(env, 'banChatMember', { chat_id: g.chat_id, user_id: uid, revoke_messages: true })
    if (r.ok) ok++
    const p = await getPending(env, g.chat_id, uid)
    if (p) { if (p.kind === 'group') await del(env, g.chat_id, p.msg_id); await delPending(env, g.chat_id, uid) }
  }
  await event(env, 'ban', '', uid)
  const who = user.first_name ? mention(user) : `<a href="tg://user?id=${uid}">${uid}</a>`
  const text = `🚫 已全局封禁 ${who} <code>${uid}</code>\n理由：${esc(reason)}\n生效群：${ok}/${groups.length}`
  if (String(byUid) !== String(env.ADMIN_UID)) await log(env, text + `\n操作人：<code>${byUid}</code>`)
  return text
}

async function globalUnban(env, uid, byUid) {
  uid = String(uid)
  await env.DB.prepare('DELETE FROM bans WHERE user_id=?').bind(uid).run()
  const { results: groups } = await env.DB.prepare('SELECT * FROM groups').all()
  for (const g of groups) await tg(env, 'unbanChatMember', { chat_id: g.chat_id, user_id: uid, only_if_banned: true })
  await event(env, 'unban', '', uid)
  const text = `✅ 已全局解封 <code>${uid}</code>（共 ${groups.length} 个群）`
  if (String(byUid) !== String(env.ADMIN_UID)) await log(env, text + `\n操作人：<code>${byUid}</code>`)
  return text
}

/* ---------- 群内管理员命令 ---------- */

async function onAdminCommand(env, msg, cmd, args) {
  const chat = String(msg.chat.id)
  const reply = msg.reply_to_message
  const target = reply && !reply.sender_chat && reply.from && !reply.from.is_bot ? reply.from : null
  const by = String(msg.from?.id || '')
  const known = ['/ban', '/unban', '/kick', '/mute', '/unmute', '/stats', '/help', '/reg']
  if (!known.includes(cmd)) return
  await del(env, chat, msg.message_id)

  const needTarget = async () => { await notice(env, chat, '请<b>回复</b>目标用户的消息使用此命令', 20); return null }

  switch (cmd) {
    case '/ban': {
      if (!target) return needTarget()
      if (await isAdmin(env, chat, target.id)) return notice(env, chat, '不能封禁管理员', 20)
      const res = await globalBan(env, target, args.join(' ') || '违规', by)
      await del(env, chat, reply.message_id)
      return notice(env, chat, res, 60)
    }
    case '/unban': {
      const uid = args[0] && /^\d+$/.test(args[0]) ? args[0] : target?.id
      if (!uid) return notice(env, chat, '用法：/unban 用户ID，或回复其消息', 20)
      return notice(env, chat, await globalUnban(env, uid, by), 60)
    }
    case '/kick': {
      if (!target) return needTarget()
      if (await isAdmin(env, chat, target.id)) return notice(env, chat, '不能踢出管理员', 20)
      await kick(env, chat, target.id, 60)
      return notice(env, chat, `👢 已踢出 ${mention(target)}`, 60)
    }
    case '/mute': {
      if (!target) return needTarget()
      if (await isAdmin(env, chat, target.id)) return notice(env, chat, '不能禁言管理员', 20)
      const min = Math.max(1, parseInt(args[0]) || 60)
      await restrict(env, chat, target.id, nowSec() + min * 60)
      return notice(env, chat, `🔇 已禁言 ${mention(target)} ${min} 分钟`, 60)
    }
    case '/unmute': {
      if (!target) return needTarget()
      await unrestrict(env, chat, target.id)
      return notice(env, chat, `🔊 已解除禁言 ${mention(target)}`, 60)
    }
    case '/stats':
      return notice(env, chat, await statsText(env, chat), 60)
    case '/help':
      return notice(env, chat, HELP_GROUP, 60)
  }
}

const HELP_GROUP = `<b>群内命令</b>（管理员，回复目标消息）
/ban [理由] — 全局封禁并删除其消息
/unban [ID] — 全局解封
/kick — 踢出（可重新加入）
/mute [分钟] — 禁言，默认 60 分钟
/unmute — 解除禁言
/stats — 本群今日统计`

const HELP_PRIVATE = `<b>私聊命令</b>（仅超级管理员）
/ban 用户ID [理由] — 全局封禁
/unban 用户ID — 全局解封
/banlist — 最近 20 条封禁
/groups — 已启用的群
/stats — 今日全部统计
转发任意用户的消息给我 → 查看 UID 并一键封禁

<b>启用群</b>：把 bot 拉进群并设为管理员；已在群里的可在群内发 /reg`

/* ---------- 统计 ---------- */

async function statsText(env, chat) {
  const now = Date.now()
  const start = now - ((now + 8 * 3600e3) % 86400e3) // 北京时间今日 0 点
  const q = chat
    ? env.DB.prepare('SELECT type, COUNT(*) n FROM events WHERE at>=? AND (chat_id=? OR chat_id=\'\') GROUP BY type').bind(start, chat)
    : env.DB.prepare('SELECT type, COUNT(*) n FROM events WHERE at>=? GROUP BY type').bind(start)
  const { results } = await q.all()
  const m = Object.fromEntries(results.map((r) => [r.type, r.n]))
  const bans = await env.DB.prepare('SELECT COUNT(*) n FROM bans').first()
  const groups = await env.DB.prepare('SELECT COUNT(*) n FROM groups').first()
  return `📊 <b>今日统计</b>${chat ? '（本群）' : ''}
进群：${m.join || 0}　申请：${m.req || 0}
验证通过：${m.pass || 0}　失败：${m.fail || 0}　超时：${m.timeout || 0}
自动封禁：${m.autoban || 0}　手动封禁：${m.ban || 0}
内容过滤：${m.filter || 0}　刷屏禁言：${m.flood || 0}
—
黑名单总数：${bans.n}　管理群数：${groups.n}`
}

/* ---------- 私聊 ---------- */

async function onPrivate(msg, env) {
  const uid = String(msg.from.id)
  const text = (msg.text || '').trim()
  if (uid !== String(env.ADMIN_UID)) {
    if (text === '/start') return send(env, uid, '我是群管理机器人，加群验证会在这里进行。')
    return
  }

  // 转发消息 → 查 UID
  const origin = msg.forward_origin
  if (origin) {
    if (origin.type === 'user') {
      const u = origin.sender_user
      const banned = await isBanned(env, u.id)
      return send(env, uid, `👤 ${mention(u)}\nUID：<code>${u.id}</code>\n用户名：${u.username ? '@' + esc(u.username) : '无'}\n状态：${banned ? '🚫 已封禁' : '正常'}`,
        { reply_markup: banned ? undefined : { inline_keyboard: [[{ text: '🚫 全局封禁', callback_data: `b:${u.id}` }]] } })
    }
    return send(env, uid, '对方隐藏了转发来源，无法获取 UID。可在群里回复他的消息发 /ban')
  }

  const [cmdRaw, ...args] = text.split(/\s+/)
  const cmd = (cmdRaw || '').split('@')[0].toLowerCase()
  switch (cmd) {
    case '/start':
    case '/help':
      return send(env, uid, HELP_PRIVATE)
    case '/ban':
      if (!/^\d+$/.test(args[0] || '')) return send(env, uid, '用法：/ban 用户ID [理由]')
      return send(env, uid, await globalBan(env, { id: args[0] }, args.slice(1).join(' ') || '私聊封禁', uid))
    case '/unban':
      if (!/^\d+$/.test(args[0] || '')) return send(env, uid, '用法：/unban 用户ID')
      return send(env, uid, await globalUnban(env, args[0], uid))
    case '/banlist': {
      const { results } = await env.DB.prepare('SELECT * FROM bans ORDER BY created DESC LIMIT 20').all()
      if (!results.length) return send(env, uid, '黑名单为空')
      return send(env, uid, '<b>最近封禁</b>\n' + results.map((b) =>
        `<code>${b.user_id}</code> ${esc(b.name || '')} — ${esc(b.reason || '')}`).join('\n'))
    }
    case '/groups': {
      const { results } = await env.DB.prepare('SELECT * FROM groups').all()
      if (!results.length) return send(env, uid, '还没有启用的群')
      return send(env, uid, '<b>已启用的群</b>\n' + results.map((g) => `${esc(g.title)} <code>${g.chat_id}</code>`).join('\n'))
    }
    case '/stats':
      return send(env, uid, await statsText(env, null))
    default:
      return send(env, uid, '未知命令，发送 /help 查看用法')
  }
}

/* ================= Cron ================= */

async function cron(env) {
  await ensureSchema(env)
  const now = Date.now()

  const { results: expired } = await env.DB.prepare('SELECT * FROM pending WHERE deadline<? LIMIT 15').bind(now).all()
  for (const p of expired) {
    if (p.kind === 'group') {
      await failMember(env, p.chat_id, p.user_id, 'timeout')
    } else if (p.kind === 'req') {
      await delPending(env, p.chat_id, p.user_id)
      await tg(env, 'declineChatJoinRequest', { chat_id: p.chat_id, user_id: p.user_id })
      if (p.msg_id) await tg(env, 'editMessageText', { chat_id: p.user_id, message_id: p.msg_id, text: '⌛ 验证超时，申请已拒绝，可重新申请。' })
      await event(env, 'timeout', p.chat_id, p.user_id)
    } else {
      await delPending(env, p.chat_id, p.user_id)
    }
  }

  const { results: dq } = await env.DB.prepare('SELECT * FROM del_queue WHERE at<? LIMIT 20').bind(now).all()
  for (const d of dq) {
    await del(env, d.chat_id, d.msg_id)
    await env.DB.prepare('DELETE FROM del_queue WHERE id=?').bind(d.id).run()
  }

  await env.DB.prepare('DELETE FROM events WHERE at<?').bind(now - 30 * 86400e3).run()
}
