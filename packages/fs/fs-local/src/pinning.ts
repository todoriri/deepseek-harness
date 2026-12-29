/**
 * Descriptor pinning for the local backend's opt-in `verifyOpens`: content reads open the resolved canonical path
 * with `O_NOFOLLOW` and verify the descriptor's `/proc/self/fd` identity before any byte is served, and every mutation
 * runs through a `/proc/self/fd/<dirfd>/<name>` path whose directory descriptor was opened and verified first. The
 * shared file operations stay path-based; this module only chooses the paths they receive and the `node:fs/promises`
 * they open through.
 * @module @deepseek-ai/dsh-fs-local/pinning
 */

import { constants as fsConstants, existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { Mode, PathLike } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { FsError, FsTargetKey, fsErrorFromErrno } from '@deepseek-ai/dsh-fs'
import type { FileOperationHooks, FileOperationRequest, FileOperationResults } from '@deepseek-ai/dsh-util-file-operations'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { localFileOperation } from './fsio.ts'
import type { LocalTarget } from './fsio.ts'

/**
 * Whether this host can pin an already-opened descriptor. Node has no `openat`, so the only descriptor-relative names
 * are `/proc/self/fd/<fd>`, present on Linux. Elsewhere `verifyOpens` is inert and the backend reports that.
 */
export const FD_PINNING_AVAILABLE = process.platform === 'linux' && existsSync('/proc/self/fd')

/**
 * The path alias of an open descriptor: opening it re-opens the same file, and a child lookup under it resolves
 * against the descriptor's directory, whatever that directory's name is now.
 * @param fd - an open descriptor this process owns.
 * @returns the absolute `/proc/self/fd/<fd>` alias.
 */
export function descriptorPath(fd: number): string {
  return `/proc/self/fd/${fd}`
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function identityDenied(verb: string, display: string): FsError {
  return new FsError(`cannot ${verb} "${display}": the target no longer matches the resolved path`, 'FS_SANDBOX_DENIED')
}

function throwIfAborted(signal: AbortSignal | undefined, verb: string): void {
  if (signal?.aborted) throw new FsError(`${verb} aborted`, 'FS_ABORTED')
}

/**
 * Whether the kernel's path for an opened descriptor is exactly `expected`. A descriptor whose file was unlinked
 * reports a ` (deleted)` suffix and fails closed.
 */
async function descriptorIs(handle: FileHandle, expected: string): Promise<boolean> {
  try {
    return (await fs.readlink(descriptorPath(handle.fd))) === expected
  } catch (_unreadable) {
    /* v8 ignore next -- an open descriptor always has a readable /proc alias; fail closed if it does not. */
    return false
  }
}

/**
 * Open `path` read-only without following a final symlink and verify that the descriptor names `expected`.
 * A symlink at the final component (`ELOOP`) or a different opened identity is a sandbox denial; other open failures
 * propagate unchanged for the shared operation to classify.
 */
async function openVerified(path: string, expected: string, verb: string, display: string, flags = 0): Promise<FileHandle> {
  let handle: FileHandle
  try {
    handle = await fs.open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | flags)
  } catch (error: unknown) {
    if (hasCode(error, 'ELOOP')) throw identityDenied(verb, display)
    throw error
  }
  if (!(await descriptorIs(handle, expected))) {
    await handle.close()
    throw identityDenied(verb, display)
  }
  return handle
}

/**
 * `node:fs/promises` whose content opens are identity-verified: every read-only `open`, `readFile`, and `readdir`
 * opens its path with `O_NOFOLLOW` and requires the descriptor to name the canonical path, which is the path itself
 * or, for a pinned-directory alias, the path recorded in `aliases`. Writes and metadata calls pass through.
 * @param aliases - `/proc/self/fd/<dirfd>/<name>` paths and the canonical path each must open.
 * @param verb - the operation named in a refusal.
 * @param display - the caller-facing path named in a refusal.
 * @returns the verifying module object for one file operation.
 */
function verifyingFs(aliases: ReadonlyMap<string, string>, verb: string, display: string): typeof fs {
  const verifiedOpen = (path: PathLike): Promise<FileHandle> => {
    const opened = String(path)
    return openVerified(opened, aliases.get(opened) ?? opened, verb, display)
  }
  const overrides = {
    open: (path: PathLike, flags?: string | number, mode?: Mode): Promise<FileHandle> =>
      flags === undefined || flags === 'r' ? verifiedOpen(path) : fs.open(path, flags, mode),
    readFile: async (path: PathLike, options?: { signal?: AbortSignal }): Promise<Buffer> => {
      const handle = await verifiedOpen(path)
      try {
        return await handle.readFile(options)
      } finally {
        await handle.close()
      }
    },
    readdir: async (path: PathLike, options?: { encoding: BufferEncoding }): Promise<string[]> => {
      const handle = await verifiedOpen(path)
      try {
        return await fs.readdir(descriptorPath(handle.fd), options)
      } finally {
        await handle.close()
      }
    },
  }
  const base: typeof fs = { ...fs }
  // A proxy keeps every other export, with its overloads, exactly as `node:fs/promises` declares it.
  return new Proxy(base, {
    get: (target, property, receiver): unknown => Object.hasOwn(overrides, property)
      ? Reflect.get(overrides, property)
      : Reflect.get(target, property, receiver),
  })
}

/** A pinned directory: operations through {@link PinnedDirectory.path} resolve against the verified descriptor. */
export interface PinnedDirectory {
  /** `/proc/self/fd/<dirfd>`: the directory the pin opened, whatever its name is now. */
  readonly path: string
  /** The canonical path the pin verified, for child identity checks. */
  readonly directory: string
  /** Release the descriptor; call only after every operation through `path` is done. */
  close(): Promise<void>
}

function pinnedOf(handle: FileHandle, directory: string): PinnedDirectory {
  return { path: descriptorPath(handle.fd), directory, close: () => handle.close() }
}

async function openVerifiedDirectory(path: string, expected: string, verb: string, display: string): Promise<FileHandle> {
  try {
    return await openVerified(path, expected, verb, display, fsConstants.O_DIRECTORY)
  } catch (error: unknown) {
    // `O_DIRECTORY|O_NOFOLLOW` reports a swapped symlink as ENOTDIR on Linux; a plain file there is the same
    // refusal for a destination that was a canonical directory when it was resolved.
    if (hasCode(error, 'ENOTDIR')) throw identityDenied(verb, display)
    throw error
  }
}

/**
 * Pin a mutation's destination directory, creating missing intermediate directories one at a time relative to the
 * already-pinned parent and verifying each before descending, so a symlink swapped anywhere in the chain fails the pin.
 * @param directory - the canonical destination directory; a missing suffix is created.
 * @param verb - the operation named in a failure.
 * @param display - the caller-facing target path named in a failure.
 * @param signal - aborts between steps.
 * @returns the pinned directory.
 * @throws FsError `FS_SANDBOX_DENIED` for a swapped component; a kernel refusal as its `FsError` code.
 */
export async function pinDirectory(directory: string, verb: string, display: string, signal?: AbortSignal): Promise<PinnedDirectory> {
  try {
    return await pinCreating(directory, verb, display, signal)
  } catch (error: unknown) {
    throw fsErrorFromErrno(verb, display, error)
  }
}

async function pinCreating(directory: string, verb: string, display: string, signal?: AbortSignal): Promise<PinnedDirectory> {
  throwIfAborted(signal, verb)
  const missing: string[] = []
  let existing = directory
  let handle: FileHandle
  for (;;) {
    try {
      handle = await openVerifiedDirectory(existing, existing, verb, display)
      break
    } catch (error: unknown) {
      if (!hasCode(error, 'ENOENT')) throw error
      const parent = dirname(existing)
      /* v8 ignore next -- the filesystem root always opens, so the walk ends before parent === existing. */
      if (parent === existing) throw error
      missing.unshift(basename(existing))
      existing = parent
    }
  }
  let current = existing
  try {
    for (const name of missing) {
      throwIfAborted(signal, verb)
      try {
        await fs.mkdir(`${descriptorPath(handle.fd)}/${name}`)
      } catch (error: unknown) {
        // Two writers may create the same intermediate directory; the verified open below proves it is a directory.
        if (!hasCode(error, 'EEXIST')) throw error
      }
      const child = await openVerifiedDirectory(`${descriptorPath(handle.fd)}/${name}`, join(current, name), verb, display)
      await handle.close()
      handle = child
      current = join(current, name)
    }
  } catch (error: unknown) {
    await handle.close()
    throw error
  }
  return pinnedOf(handle, current)
}

/**
 * Pin the directory of a file the operation requires to exist. Nothing is created: a missing directory is the
 * operation's not-found failure, and a symlink swapped in at any component fails the identity check.
 */
async function pinExistingDirectory(directory: string, verb: string, display: string, signal?: AbortSignal): Promise<PinnedDirectory> {
  throwIfAborted(signal, verb)
  try {
    return pinnedOf(await openVerifiedDirectory(directory, directory, verb, display), directory)
  } catch (error: unknown) {
    throw fsErrorFromErrno(verb, display, error)
  }
}

/** One pinned operation: the paths it runs on, the canonical identities they must open, and the pins to release. */
interface Pinned {
  readonly aliases: Map<string, string>
  readonly pins: PinnedDirectory[]
}

/** Record `target` under `pinned` and return the descriptor-relative path the operation uses instead. */
function through(pinned: PinnedDirectory, target: string, state: Pinned): string {
  const alias = `${pinned.path}/${basename(target)}`
  state.aliases.set(alias, join(pinned.directory, basename(target)))
  state.pins.push(pinned)
  return alias
}

/**
 * Run one shared file operation with descriptor pinning. Reads verify the descriptor of the canonical path they open;
 * `write` and a move destination pin their directory, creating missing intermediates; `edit`, `load`, `store`,
 * `delete`, and a move source pin an existing directory. Metadata and decoding operations run unchanged.
 * @param request - the operation.
 * @param signal - cancels the operation at its checkpoints (`FS_ABORTED`).
 * @param hooks - native publication steps and test hooks.
 * @returns the operation's result.
 * @throws FsError for every filesystem failure, `FS_SANDBOX_DENIED` when an opened identity differs from the resolved one.
 */
export async function pinnedFileOperation<R extends FileOperationRequest>(
  request: R, signal?: AbortSignal, hooks: FileOperationHooks = {},
): Promise<FileOperationResults[R['op']]> {
  const state: Pinned = { aliases: new Map(), pins: [] }
  try {
    const { pinnedRequest, verb, display } = await pin(request, state, signal)
    return await localFileOperation(pinnedRequest, signal, hooks, verifyingFs(state.aliases, verb, display))
  } finally {
    await Promise.all(state.pins.map(pinned => pinned.close()))
  }
}

async function pin<R extends FileOperationRequest>(
  request: R, state: Pinned, signal: AbortSignal | undefined,
): Promise<{ pinnedRequest: R; verb: string; display: string }> {
  const current: FileOperationRequest = request
  switch (current.op) {
    case 'resolve':
    case 'stat':
    case 'lstat':
    case 'readRegular':
      return { pinnedRequest: request, verb: 'read', display: current.path }
    case 'text':
    case 'read':
    case 'bytes':
    case 'byteRange':
    case 'list':
      return { pinnedRequest: request, verb: 'read', display: current.display }
    case 'write': {
      const pinned = await pinDirectory(dirname(current.path), 'write', current.display, signal)
      return { pinnedRequest: { ...request, path: through(pinned, current.path, state) }, verb: 'write', display: current.display }
    }
    case 'edit':
    case 'delete': {
      const pinned = await pinExistingDirectory(dirname(current.path), current.op, current.display, signal)
      return { pinnedRequest: { ...request, path: through(pinned, current.path, state) }, verb: current.op, display: current.display }
    }
    case 'load':
    case 'store': {
      const pinned = await pinExistingDirectory(dirname(current.path), current.verb, current.display, signal)
      return { pinnedRequest: { ...request, path: through(pinned, current.path, state) }, verb: current.verb, display: current.display }
    }
    case 'move': {
      const source = await pinExistingDirectory(dirname(current.source), 'move', current.sourceDisplay, signal)
      const sourcePath = through(source, current.source, state)
      const destination = await pinDirectory(dirname(current.destination), 'move', current.destinationDisplay, signal)
      return {
        pinnedRequest: { ...request, source: sourcePath, destination: through(destination, current.destination, state) },
        verb: 'move',
        display: current.sourceDisplay,
      }
    }
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default:
      return assertNever(current, 'file operation')
  }
}

/**
 * Open `target` through the identity-verified path and return a view whose target key is the descriptor's
 * `/proc/self/fd` alias, for the local streamed and windowed reads. The caller reads through the view, then closes it.
 * @param target - the resolved target.
 * @param signal - aborts before the open.
 * @returns the descriptor view and its release.
 */
export async function openVerifiedTarget(
  target: LocalTarget, signal?: AbortSignal,
): Promise<{ target: LocalTarget; close: () => Promise<void> }> {
  throwIfAborted(signal, 'read')
  let handle: FileHandle
  try {
    handle = await openVerified(target.targetKey, target.targetKey, 'read', target.displayPath)
  } catch (error: unknown) {
    throw fsErrorFromErrno('read', target.displayPath, error)
  }
  return {
    target: { displayPath: target.displayPath, targetKey: FsTargetKey(descriptorPath(handle.fd)) },
    close: () => handle.close(),
  }
}
