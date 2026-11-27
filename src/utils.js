import { access, mkdir, open, rename, writeFile } from 'node:fs/promises'

export const SAN_CONST = 32

async function ensureParent(dataUrl) {
  const parent = new URL('.', dataUrl)
  await mkdir(parent, { recursive: true })
}

export async function readJsonObj(dataUrl) {
  let handle
  try {
    await ensureParent(dataUrl)

    let exists = true
    try {
      await access(dataUrl)
    } catch (error) {
      if (error?.code === 'ENOENT') exists = false
      else throw error
    }

    // Never leave a zero-byte file behind: the next start would fail to parse
    // it. Seed a valid empty object instead.
    if (!exists) {
      await writeFile(dataUrl, '{}')
      return {}
    }

    handle = await open(dataUrl, 'r')
    const raw = await handle.readFile()
    return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      throw new Error(`无权限操作文件: ${dataUrl.href}`, { cause: error })
    }
    if (error?.code === 'EISDIR') {
      throw new Error(`路径是目录而非文件: ${dataUrl.href}`, { cause: error })
    }
    throw error
  } finally {
    await handle?.close()
  }
}

/**
 * logic.json is strict JSON. The file is local, operator-owned data; never
 * pass untrusted text here.
 */
export async function readLogicObj(dataUrl) {
  let handle

  try {
    handle = await open(dataUrl, 'r')

    const raw = (await handle.readFile())
      .toString('utf8')
      .replace(/^\uFEFF/, '')

    let value
    try {
      value = JSON.parse(raw)
    } catch (cause) {
      throw new Error(`逻辑配置不是合法 JSON: ${dataUrl.href}`, { cause })
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`逻辑配置必须是对象: ${dataUrl.href}`)
    }

    return value
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`缺少逻辑配置文件: ${dataUrl.href}`, { cause: error })
    }
    throw error
  } finally {
    await handle?.close()
  }
}

export async function writeJsonObj(dataUrl, obj) {
  const tmp = new URL(`${dataUrl.href}.tmp`)
  const data = JSON.stringify(obj)

  try {
    await ensureParent(dataUrl)
    await writeFile(tmp, data)
    await rename(tmp, dataUrl)
    return true
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      throw new Error(`无权限操作文件: ${dataUrl.href}`, { cause: error })
    }
    throw error
  }
}

function normalizeState(state) {
  if (!state || typeof state !== 'object') {
    return { fatigue: 0, alert: 0, stayUp: 0 }
  }

  for (const key of ['fatigue', 'alert', 'stayUp']) {
    if (!Number.isFinite(state[key])) state[key] = 0
  }
  return state
}

export function ensureState(states, id) {
  states[id] = normalizeState(states[id])
  return states[id]
}

export function cleanUp(states, ids = []) {
  const keep = new Set(ids)
  for (const sessionId of Object.keys(states)) {
    if (!keep.has(sessionId)) delete states[sessionId]
  }
}

export function reset(states, id) {
  states[id] = normalizeState(undefined)
}

export function fatigueStep(states, id, tokenNum, delta) {
  if (!Number.isFinite(tokenNum) || tokenNum <= 0) return
  if (!Number.isFinite(delta) || delta <= 0) return
  ensureState(states, id).fatigue += delta / tokenNum
}

// `alert` is a leaky integrator of recent turn intensity, not lifetime token
// usage. One 64K-token turn is one unit; `alertDecay` supplies the leak.
export function alertGrowth(states, id, tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return
  ensureState(states, id).alert += Math.trunc(tokens / 256) / 256
}

export function alertDecay(states, id) {
  ensureState(states, id).alert /= 2
}

export function stayUpStep(states, id) {
  ensureState(states, id).stayUp += 0.2
}

export function sanity(fatigue, alert) {
  return (1 / (fatigue + 1) + 1 / (alert + 1)) * SAN_CONST
}

export function drowsy(fatigue, alert, stayUp) {
  return (fatigue + stayUp) / (alert + 1)
}