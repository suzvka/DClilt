import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { svsHome } from './library.js'

// Core skills are host-neutral SKILL.md bundles with two roots:
//   bundled: <package>/skills/<name>/SKILL.md (ship with the package)
//   user:    <data dir>/skills/<name>/SKILL.md (added by the user)
// A user skill with the same name overrides the bundled one.
// Hosts may surface either root natively (AstrBot reads plugin `skills/`);
// every host can also use `svs guide ...`.
const BUNDLED_ROOT = fileURLToPath(new URL('../skills/', import.meta.url))
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/
const RESERVED_NAMES = new Set(['list', 'install', 'remove'])
const MAX_SKILL_BYTES = 512 * 1024
const MAX_DESCRIPTION_CHARS = 1024
const REMOTE_TIMEOUT_MS = 15_000

function userRoot() {
  return join(svsHome(), 'skills')
}

function skillFile(root, name) {
  return join(root, name, 'SKILL.md')
}

function splitFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!match) return { hasFrontmatter: false, data: {}, body: text.trim() }
  const data = {}
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!field) continue
    let value = field[2].trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    data[field[1]] = value
  }
  return { hasFrontmatter: true, data, body: text.slice(match[0].length).trim() }
}

function normalizeName(input) {
  const name = String(input ?? '').trim().toLowerCase()
  if (!SKILL_NAME.test(name) || RESERVED_NAMES.has(name)) {
    throw new Error(`invalid guide name ${JSON.stringify(input)}; run "svs guide" to list guides`)
  }
  return name
}

function loadSkill(root, name, source, overrides = false) {
  const path = skillFile(root, name)
  const text = readFileSync(path, 'utf8')
  const { data, body } = splitFrontmatter(text)
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  const skill = { name, description, source, path, body }
  if (overrides) skill.overrides = 'bundled'
  return skill
}

/**
 * Every available guide, sorted by name. User installs shadow bundled copies.
 * @returns {{ name: string, description: string, source: 'bundled' | 'user', path: string, overrides?: 'bundled' }[]}
 */
export function listSkills() {
  const names = new Set()
  for (const root of [BUNDLED_ROOT, userRoot()]) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (!SKILL_NAME.test(entry.name) || RESERVED_NAMES.has(entry.name)) continue
      if (!existsSync(skillFile(root, entry.name))) continue
      names.add(entry.name)
    }
  }
  return [...names].sort().map((name) => {
    const inUser = existsSync(skillFile(userRoot(), name))
    const inBundled = existsSync(skillFile(BUNDLED_ROOT, name))
    const skill = loadSkill(
      inUser ? userRoot() : BUNDLED_ROOT,
      name,
      inUser ? 'user' : 'bundled',
      inUser && inBundled,
    )
    const meta = { name, description: skill.description, source: skill.source, path: skill.path }
    if (skill.overrides !== undefined) meta.overrides = skill.overrides
    return meta
  })
}

/**
 * Read one guide's SKILL.md body.
 * @param {string} input
 * @returns {{ name: string, description: string, source: 'bundled' | 'user', path: string, body: string, overrides?: 'bundled' }}
 */
export function readSkill(input) {
  const name = normalizeName(input)
  if (existsSync(skillFile(userRoot(), name))) {
    const inBundled = existsSync(skillFile(BUNDLED_ROOT, name))
    return loadSkill(userRoot(), name, 'user', inBundled)
  }
  if (existsSync(skillFile(BUNDLED_ROOT, name))) {
    return loadSkill(BUNDLED_ROOT, name, 'bundled')
  }
  const available = listSkills().map((skill) => skill.name)
  throw new Error(
    `no guide named ${JSON.stringify(input)} (available: ${available.join(', ') || 'none'})`,
  )
}

function validateSkillText(text) {
  const content = text.replace(/^\uFEFF/, '')
  const { hasFrontmatter, data } = splitFrontmatter(content)
  if (!hasFrontmatter) {
    throw new Error('SKILL.md must start with frontmatter (--- ... ---) containing name and description')
  }
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  if (description === '') {
    throw new Error('SKILL.md frontmatter needs a non-empty description (what it does and when to use it)')
  }
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new Error(`SKILL.md description is too long (max ${MAX_DESCRIPTION_CHARS} characters)`)
  }
  const declaredName = typeof data.name === 'string' ? data.name.trim() : ''
  if (declaredName !== '' && !SKILL_NAME.test(declaredName)) {
    throw new Error(`SKILL.md name ${JSON.stringify(declaredName)} must use lowercase letters, digits and hyphens`)
  }
  return { description, declaredName, text: content }
}

function chooseName({ requested, declared, fallback }) {
  const raw = String(requested ?? declared ?? fallback ?? '').trim().toLowerCase()
  if (!SKILL_NAME.test(raw)) {
    throw new Error(
      `skill name ${JSON.stringify(raw)} must use lowercase letters, digits and hyphens (pass --name <name>)`,
    )
  }
  if (RESERVED_NAMES.has(raw)) {
    throw new Error(`skill name "${raw}" is reserved; choose another with --name <name>`)
  }
  return raw
}

async function fetchSkillText(url) {
  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
      headers: { accept: 'text/plain, text/markdown;q=0.9, */*;q=0.1', 'user-agent': 'dclilt-svs' },
    })
  } catch (error) {
    throw new Error(`could not download ${url}: ${error?.message ?? 'network error'}`)
  }
  if (!response.ok) {
    throw new Error(`could not download ${url}: HTTP ${response.status}`)
  }
  const declaredLength = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLength) && declaredLength > MAX_SKILL_BYTES) {
    throw new Error(`skill at ${url} is too large (max ${MAX_SKILL_BYTES} bytes)`)
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > MAX_SKILL_BYTES) {
    throw new Error(`skill at ${url} is too large (max ${MAX_SKILL_BYTES} bytes)`)
  }
  return buffer.toString('utf8')
}

function writeSkill({ name, description, mode, dir, text, force }) {
  const user = userRoot()
  const dest = join(user, name)
  const bundled = existsSync(skillFile(BUNDLED_ROOT, name))
  const existingUser = existsSync(skillFile(user, name))
  if (existingUser && !force) {
    throw new Error(`skill "${name}" is already installed as a user skill; pass --force to replace it`)
  }
  if (!existingUser && bundled && !force) {
    throw new Error(`skill "${name}" is bundled; pass --force to override it with a user copy`)
  }

  mkdirSync(user, { recursive: true })
  const stamp = `${process.pid}.${Date.now()}`
  const staging = join(user, `.${name}.${stamp}.tmp`)
  try {
    if (mode === 'dir') {
      cpSync(dir, staging, { recursive: true })
      // Keep the validated text (BOM stripped, uniform newlines) as the entry.
      writeFileSync(join(staging, 'SKILL.md'), text.endsWith('\n') ? text : `${text}\n`)
    } else {
      mkdirSync(staging)
      writeFileSync(join(staging, 'SKILL.md'), text.endsWith('\n') ? text : `${text}\n`)
    }
    let backup
    if (existingUser) {
      backup = join(user, `.${name}.${stamp}.old`)
      renameSync(dest, backup)
    }
    try {
      renameSync(staging, dest)
    } catch (error) {
      if (backup !== undefined) {
        try {
          renameSync(backup, dest)
        } catch {
          // Keep the original rename error: the backup still sits next to it.
        }
      }
      throw error
    }
    if (backup !== undefined) rmSync(backup, { recursive: true, force: true })
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }

  const installed = { name, description, source: 'user', path: skillFile(user, name) }
  if (bundled) installed.overrides = 'bundled'
  if (existingUser) installed.replaced = true
  return installed
}

/**
 * Install a user skill from a local skill folder, a SKILL.md file, or an
 * http(s) URL returning the raw SKILL.md text.
 * @param {string} source
 * @param {{ name?: string, force?: boolean }} [options]
 * @returns {Promise<{ name: string, description: string, source: 'user', path: string, overrides?: 'bundled', replaced?: boolean }>}
 */
export async function installSkill(source, { name: requestedName, force = false } = {}) {
  const input = String(source ?? '').trim()
  if (input === '') {
    throw new Error('guide install needs a local skill folder, a SKILL.md file, or an http(s) URL to a raw SKILL.md')
  }

  if (/^https?:\/\//i.test(input)) {
    const text = await fetchSkillText(input)
    let checked
    try {
      checked = validateSkillText(text)
    } catch (error) {
      throw new Error(
        `downloaded file is not a SKILL.md (${error.message}); pass a raw SKILL.md URL or download the skill folder and install it locally`,
      )
    }
    const name = chooseName({ requested: requestedName, declared: checked.declaredName, fallback: '' })
    return writeSkill({ name, description: checked.description, mode: 'file', text: checked.text, force })
  }

  const local = resolve(input)
  if (!existsSync(local)) throw new Error(`skill source not found: ${input}`)
  const info = statSync(local)

  if (info.isDirectory()) {
    const markdown = join(local, 'SKILL.md')
    if (!existsSync(markdown)) {
      throw new Error(`skill folder ${input} has no SKILL.md at its root`)
    }
    const checked = validateSkillText(readFileSync(markdown, 'utf8'))
    const name = chooseName({
      requested: requestedName,
      declared: checked.declaredName,
      fallback: basename(local),
    })
    return writeSkill({ name, description: checked.description, mode: 'dir', dir: local, text: checked.text, force })
  }

  if (!info.isFile()) throw new Error(`skill source ${input} is neither a folder nor a file`)
  if (info.size > MAX_SKILL_BYTES) {
    throw new Error(`skill file is too large (max ${MAX_SKILL_BYTES} bytes)`)
  }
  const checked = validateSkillText(readFileSync(local, 'utf8'))
  const fallback = basename(local).replace(/\.md$/i, '')
  const name = chooseName({ requested: requestedName, declared: checked.declaredName, fallback })
  return writeSkill({ name, description: checked.description, mode: 'file', text: checked.text, force })
}

/**
 * Remove a user-installed skill. Bundled skills cannot be removed; removing a
 * user override makes the bundled copy active again.
 * @param {string} input
 * @returns {{ name: string, removed: true, revealed?: 'bundled' }}
 */
export function removeSkill(input) {
  const name = normalizeName(input)
  const user = userRoot()
  const dest = join(user, name)
  const hasUser = existsSync(skillFile(user, name))
  const bundled = existsSync(skillFile(BUNDLED_ROOT, name))
  if (!hasUser) {
    if (bundled) {
      throw new Error(`guide "${name}" is bundled and cannot be removed; install a user copy to override it instead`)
    }
    throw new Error(`no user guide named ${JSON.stringify(input)}; run "svs guide list" to see installed guides`)
  }
  rmSync(dest, { recursive: true, force: true })
  const result = { name, removed: true }
  if (bundled) result.revealed = 'bundled'
  return result
}
