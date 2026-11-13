/**
 * Tests for the writable-root derivation: the mode's meaning as a canonical
 * allow-list. Pinned here so the fs fence and the Seatbelt profile — both
 * deriving from `writableRoots` — cannot drift, and so the workspace-plus-
 * additional set stays one shared derivation across backend dialects.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalPath, workspaceWritableRoots, writableRoots } from '@deepseek-ai/dsh-sandbox'

/** Every temp root created by this file, removed after each test. */
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('canonicalPath', () => {
  it('resolves symlinks (an existing path realpaths)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-roots-'))
    roots.push(dir)
    expect(canonicalPath(dir)).toBe(realpathSync.native(dir))
  })

  it('returns the spelling as-is when the path cannot be resolved (conservative — matches nothing until it exists)', () => {
    expect(canonicalPath('/does/not/exist/anywhere-xyz')).toBe('/does/not/exist/anywhere-xyz')
  })
})

describe('workspaceWritableRoots', () => {
  it('workspace-write grants only the workspace when no extra root is configured', () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-ws-'))
    roots.push(ws)
    expect(workspaceWritableRoots({ mode: 'workspace-write', workspaceRoot: ws })).toEqual([realpathSync.native(ws)])
  })

  it('workspace-write deduplicates physical extra directories and rejects symlink aliases', () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-ws-'))
    const extra = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-extra-')))
    const alias = join(ws, 'alias')
    symlinkSync(extra, alias, 'dir')
    roots.push(ws, extra)
    const grants = workspaceWritableRoots({
      mode: 'workspace-write',
      workspaceRoot: ws,
      additionalWritableRoots: [extra, extra],
    })
    expect(grants).toEqual([realpathSync.native(ws), realpathSync.native(extra)])
    expect(() => workspaceWritableRoots({ mode: 'workspace-write', workspaceRoot: ws, additionalWritableRoots: [alias] }))
      .toThrow('use the physical directory path')
  })

  it.skipIf(process.platform !== 'win32')('accepts Windows casing and separator differences and retains the canonical directory identity', () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-roots-')))
    roots.push(ws)
    const extra = join(ws, 'Memory')
    mkdirSync(extra)
    const alias = join(ws, 'memory').replaceAll('\\', '/')
    const physical = realpathSync.native(extra)
    expect(alias).not.toBe(physical)
    const grants = workspaceWritableRoots({
      mode: 'workspace-write', workspaceRoot: ws, additionalWritableRoots: [alias, extra],
    })
    expect(grants).toEqual([ws, physical])
  })

  it('rejects invalid extra roots and checks them again on each call', () => {
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-roots-')))
    roots.push(ws)
    const file = join(ws, 'file.txt')
    const extra = join(ws, 'extra')
    writeFileSync(file, 'file')
    for (const path of [file, join(file, 'child'), extra]) {
      expect(() => workspaceWritableRoots({ mode: 'workspace-write', workspaceRoot: ws, additionalWritableRoots: [path] }))
        .toThrow('Invalid additional writable directory')
    }
    const policy = { mode: 'workspace-write' as const, workspaceRoot: ws, additionalWritableRoots: [extra] }
    mkdirSync(extra)
    expect(workspaceWritableRoots(policy)).toEqual([ws, extra])
    rmSync(extra, { recursive: true })
    expect(() => workspaceWritableRoots(policy)).toThrow('cannot read the directory')
  })

  it('reports inspection failures that do not establish a missing or non-directory path', () => {
    const inspect = vi.spyOn(realpathSync, 'native').mockImplementationOnce(() => {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    })
    try {
      expect(() => workspaceWritableRoots({ mode: 'workspace-write', workspaceRoot: '/workspace', additionalWritableRoots: ['/private'] }))
        .toThrow('cannot read the directory')
    } finally { inspect.mockRestore() }
  })

  it('read-only grants nothing even when extra roots are carried on the policy', () => {
    expect(workspaceWritableRoots({ mode: 'read-only', workspaceRoot: '/ws', additionalWritableRoots: ['/extra'] })).toEqual([])
    expect(writableRoots({ mode: 'read-only', workspaceRoot: '/ws', additionalWritableRoots: ['/extra'] })).toEqual([])
  })
})

describe('writableRoots', () => {
  it('read-only grants nothing', () => {
    expect(writableRoots({ mode: 'read-only', workspaceRoot: process.cwd() })).toEqual([])
  })

  it('workspace-write grants the workspace root plus the platform temp dir, canonical and deduplicated', () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-ws-'))
    roots.push(ws)
    const writable = writableRoots({ mode: 'workspace-write', workspaceRoot: ws })
    expect(writable).toContain(realpathSync.native(ws))
    expect(writable).toContain(realpathSync.native(tmpdir()))
    // Deduplicated after canonicalization (the workspace and os.tmpdir() may coincide).
    expect(new Set(writable).size).toBe(writable.length)
  })

  it('the literal /tmp is granted exactly when os.tmpdir() IS /tmp — relocating TMPDIR closes the host-/tmp channel (review.16.10 F2, D134)', () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-ws-'))
    roots.push(ws)
    const privateDir = mkdtempSync(join(tmpdir(), 'dsh-private-'))
    roots.push(privateDir)
    const prior = process.env.TMPDIR
    try {
      process.env.TMPDIR = privateDir
      const relocated = writableRoots({ mode: 'workspace-write', workspaceRoot: ws })
      // The caller's own temp dir is the temp area the mode promises …
      expect(relocated).toContain(realpathSync.native(privateDir))
      // … and the host's literal /tmp stops being a root the fence would admit.
      expect(relocated).not.toContain(canonicalPath('/tmp'))
    } finally {
      if (prior === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = prior
    }
    // Restored: os.tmpdir() (whatever it resolves to) is a root again, and /tmp with it whenever
    // the two are the same directory — the Linux default.
    const restored = writableRoots({ mode: 'workspace-write', workspaceRoot: ws })
    expect(restored).toContain(realpathSync.native(tmpdir()))
    expect(restored.includes(canonicalPath('/tmp'))).toBe(realpathSync.native(tmpdir()) === canonicalPath('/tmp'))
  })

  it('workspace-write includes an explicit extra directory beside the temp areas', () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-ws-'))
    const extra = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-extra-')))
    roots.push(ws, extra)
    expect(writableRoots({
      mode: 'workspace-write',
      workspaceRoot: ws,
      additionalWritableRoots: [extra],
    })).toContain(realpathSync.native(extra))
  })
})
