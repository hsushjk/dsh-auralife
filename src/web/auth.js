import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { dataDir, readJson, writeJson, lockAndRun } from '../core/store.js'

const usersFile = () => dataDir('users.json')
const sessionsFile = () => dataDir('web-sessions.json')
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000

function hashPassword(pw, salt) {
  return scryptSync(String(pw), salt, 64).toString('hex')
}

function loadUsers() {
  return readJson(usersFile(), () => ({ owner: null, guests: {} }))
}
function saveUsers(u) {
  writeJson(usersFile(), u)
}

function loadSessions() {
  return readJson(sessionsFile(), () => ({}))
}
function saveSessions(s) {
  writeJson(sessionsFile(), s)
}

// web-sessions.json 的写操作必须进锁，否则两个进程同时读写会互相覆盖。
// 读保持同步：writeJson 是原子替换，读到的永远是完整文件。
const SESSIONS_LOCK = { staleMs: 10000, timeoutMs: 8000 }
async function updateSessions(mutator) {
  return lockAndRun('web-sessions', () => {
    const s = loadSessions()
    const out = mutator(s)
    saveSessions(s)
    return out
  }, SESSIONS_LOCK)
}

// users.json 同理：写操作统一进锁，避免多进程互相覆盖。
const USERS_LOCK = { staleMs: 10000, timeoutMs: 8000 }
async function updateUsers(mutator) {
  return lockAndRun('web-users', () => {
    const u = loadUsers()
    const out = mutator(u)
    saveUsers(u)
    return out
  }, USERS_LOCK)
}

export function needSetup() {
  return !loadUsers().owner
}

export async function setupOwner({ username, password }) {
  if (!username || !password) return { ok: false, reason: '用户名和密码都不能为空' }
  if (String(password).length < 6) return { ok: false, reason: '密码至少 6 位' }
  return updateUsers((u) => {
    if (u.owner) return { ok: false, reason: '已经有主人了' }
    const salt = randomBytes(16).toString('hex')
    u.owner = {
      subject: 'owner',
      role: 'owner',
      username: String(username),
      salt,
      hash: hashPassword(password, salt),
      createdAt: Date.now(),
    }
    return { ok: true }
  })
}

export function verify(username, password) {
  const u = loadUsers()
  const candidates = [u.owner, ...Object.values(u.guests || {})].filter(Boolean)
  const acc = candidates.find((a) => a.username === String(username))
  if (!acc) return null
  const h = hashPassword(password, acc.salt)
  if (h.length !== acc.hash.length) return null
  if (!timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(acc.hash, 'hex'))) return null
  return acc
}

export async function issueSession(account) {
  const token = randomUUID()
  await updateSessions((s) => {
    s[token] = {
      subject: account.subject,
      role: account.role,
      // full 只属于主人本人；客人登录一律 social（旧数据里的 full 也不上传）。
      level: account.role === 'owner' ? 'full' : 'social',
      at: Date.now(),
    }
  })
  return token
}

export function sessionUser(token) {
  if (!token) return null
  const s = loadSessions()
  const rec = s[token]
  if (!rec) return null
  if (Date.now() - rec.at > SESSION_TTL_MS) {
    // 过期清理是写操作，异步进锁；读接口保持同步。
    updateSessions((d) => { delete d[token] }).catch(() => {})
    return null
  }
  return rec
}

export async function dropSession(token) {
  if (!token) return
  await updateSessions((s) => { delete s[token] }).catch(() => {})
}

export function ownerInfo() {
  const o = loadUsers().owner
  if (!o) return null
  return { subject: 'owner', role: 'owner', username: o.username }
}

export function listGuests() {
  return Object.values(loadUsers().guests || {}).map((g) => ({
    subject: g.subject,
    role: g.role,
    id: g.id,
    username: g.username,
    displayName: g.displayName,
    note: g.note,
    // 客人只有一档；旧数据里的 full 显示成 social，下次保存时顺手迁移。
    level: 'social',
  }))
}

function nextGuestId(u) {
  const ids = Object.values(u.guests || {}).map((g) => g.id).filter((n) => Number.isFinite(n))
  // id 单调递增、永不复用：否则新客人会继承前一个客人（chatId 就是 subject）的
  // 聊天记录/媒体/事实。
  const max = ids.length ? Math.max(...ids) : 0
  return Math.max(Number(u.guestSeq) || 0, max) + 1
}

export async function createGuest({ username, displayName, note }) {
  if (!username) return { ok: false, reason: '用户名不能为空' }
  return updateUsers((u) => {
    if (!u.owner) return { ok: false, reason: '还没有主人' }
    const id = nextGuestId(u)
    const subject = 'guest-' + id
    const password = randomBytes(4).toString('hex')
    const salt = randomBytes(16).toString('hex')
    u.guestSeq = id
    u.guests[subject] = {
      subject,
      role: 'guest',
      id,
      username: String(username),
      displayName: String(displayName || username),
      note: String(note || ''),
      // 客人只有 social 一档；full 只属于主人，创建时不放开。
      level: 'social',
      salt,
      hash: hashPassword(password, salt),
      createdAt: Date.now(),
    }
    return { ok: true, subject, id, username: String(username), password }
  })
}

// 改密码后，该 subject 名下已签发的会话必须全部失效，否则旧 token 在 30 天 TTL 内仍可用。
// 失败要抛给调用方如实上报，不能吞掉显示成功。
async function invalidateSessions(subject) {
  await updateSessions((s) => {
    for (const [k, v] of Object.entries(s)) if (v && v.subject === subject) delete s[k]
  })
}

// 改权限要立刻作用到已登录的会话，否则客人要等重新登录才生效。
async function syncSessionLevels(subject, level) {
  // 拿不到锁就跳过锁做整份读改写，会把别的进程刚写入的会话盖回去。失败必须抛出，
  // 由调用方如实上报没同步成功，不能吞掉显示成功。
  await updateSessions((s) => {
    for (const rec of Object.values(s)) {
      if (rec && rec.subject === subject) rec.level = level
    }
  })
}

export async function updateGuest(subject, { displayName, note, username, password, level } = {}) {
  // 客人只有「只聊天和空间」一档，full 只属于主人本人，不接受把客人设成 full。
  if (level !== undefined && level !== 'social') return { ok: false, reason: '客人只有「只聊天和空间」这一档，完全权限已取消' }
  if (password && String(password).length < 6) return { ok: false, reason: '密码至少 6 位' }
  // 改客人资料/权限是整份写，进锁；会话 level 用另一把锁同步。
  const out = await updateUsers((u) => {
    const g = u.guests[subject]
    if (!g) return { ok: false, reason: '没有这个客人' }
    if (displayName !== undefined) g.displayName = String(displayName)
    if (note !== undefined) g.note = String(note)
    if (username !== undefined && username !== '') g.username = String(username)
    // 客人档位固定 social；顺手把旧数据里的 full 迁过来。
    g.level = 'social'
    if (password) {
      g.salt = randomBytes(16).toString('hex')
      g.hash = hashPassword(password, g.salt)
    }
    return { ok: true, level: g.level }
  })
  const warnings = []
  if (out.ok && password) {
    try {
      await invalidateSessions(subject)
    } catch (error) {
      warnings.push('密码已保存，但旧会话没失效（别的进程正在写会话）：' + (error?.message || error))
    }
  }
  if (out.ok && level === 'social') {
    try {
      await syncSessionLevels(subject, out.level)
    } catch (error) {
      // 资料/权限已存进 users.json，但已登录会话还是旧档位：接口语义是「已保存 + 有警告」，
      // 不能报 ok:false，否则面板会以为没生效。
      warnings.push('权限已保存，但已登录的会话没同步（别的进程正在写会话）：' + (error?.message || error) + '；请再点一次同步')
    }
  }
  const { level: _ignored, ...rest } = out
  if (warnings.length) rest.warning = warnings.join('；')
  return rest
}

export async function changePassword(subject, oldPassword, newPassword) {
  if (!newPassword) return { ok: false, reason: '新密码不能为空' }
  if (String(newPassword).length < 6) return { ok: false, reason: '密码至少 6 位' }
  // 改密码是整份写，进锁，避免和其他写操作互相覆盖。
  const out = await updateUsers((u) => {
    const acc = subject === 'owner' ? u.owner : u.guests?.[subject]
    if (!acc) return { ok: false, reason: '没有这个账号' }
    const h = hashPassword(oldPassword, acc.salt)
    if (h.length !== acc.hash.length || !timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(acc.hash, 'hex'))) {
      return { ok: false, reason: '旧密码不对' }
    }
    acc.salt = randomBytes(16).toString('hex')
    acc.hash = hashPassword(newPassword, acc.salt)
    return { ok: true }
  })
  if (out.ok) {
    try {
      await invalidateSessions(subject)
    } catch (error) {
      // 密码已改，但旧会话没清掉：如实报 warning，让前端提示用户重新登录。
      return { ok: true, warning: '密码已改，但旧会话没失效（别的进程正在写会话）：' + (error?.message || error) + '；请重新登录' }
    }
  }
  return out
}

export async function deleteGuest(subject) {
  if (!loadUsers().guests?.[subject]) return { ok: false, reason: '没有这个客人' }
  // 先清会话再删用户：反过来会话写失败会留下指向不存在客人的孤儿会话。
  try {
    await updateSessions((s) => {
      for (const [k, v] of Object.entries(s)) if (v.subject === subject) delete s[k]
    })
  } catch (error) {
    return { ok: false, reason: '清理这个客人的登录会话失败：' + (error?.message || error) }
  }
  try {
    return await updateUsers((u) => {
      if (!u.guests) return { ok: true }
      delete u.guests[subject]
      return { ok: true }
    })
  } catch (error) {
    return { ok: false, reason: '删除客人失败：' + (error?.message || error) }
  }
}

export function displayNameOf(subject) {
  const u = loadUsers()
  if (subject === 'owner') return u.owner?.username || '主人'
  const g = u.guests?.[subject]
  return g?.displayName || g?.username || subject
}
