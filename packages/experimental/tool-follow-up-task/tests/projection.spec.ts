/**
 * The `followUpTasks` projection provider: suggest-call positions in the open
 * turn and the identity of every successful suggestion, folded from committed
 * Session events so the tools never scan history. Mounted beside the registry
 * it serves the host-only key; unmounting it leaves live participation, so a
 * later Session gets no row (HMR safety).
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService, checkpointRowsOf, createLiveSession, registerTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as FollowUpTasks from '../src/index.ts'
import { SUGGEST_TOOL_NAME, followUpTasksProjection, isSuggestedMeta } from '../src/projection.ts'
import type { FollowUpTasksState } from '../src/projection.ts'

interface Bench {
  ctx: Context
  session: Session
  /** Host-side fold read through the definition's registration handle. */
  state: () => FollowUpTasksState
}

/** Boot the registry services and register the projection definition. */
async function harness(): Promise<Bench> {
  const ctx = await services()
  const handle = await ctx.sessionProjections.register(followUpTasksProjection)
  const session = await rootSession(ctx)
  return { ctx, session, state: () => handle.stateOf(session) }
}

/** Boot the services the projection and this package's plugin require. */
async function services(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionProjectionRegistry)
  return ctx
}

let sessionCount = 0

/** Create a Session with an idle root Agent. */
async function rootSession(ctx: Context): Promise<Session> {
  const session = await createLiveSession(ctx, { id: SessionId(`follow-up-task-root-${String(sessionCount++)}`) })
  await registerTestAgent(ctx, { id: session.id, options: {}, session, status: 'idle', ctx } as Agent)
  return session
}

function state(bench: Bench): FollowUpTasksState {
  return bench.state()
}

function startTurn(session: Session, turn = 1): void {
  session.append('turn/start', { turn })
}

function endTurn(session: Session, turn = 1): void {
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function callTool(session: Session, callId: ToolCallId, name: string, turn = 1): void {
  session.append('tool/call', { turn, step: 1, callId, name, arguments: '{}' })
}

function startDispatch(session: Session, subCallId: ToolCallId, name: string): void {
  session.append('tool/ptc-dispatch-start', {
    rootCallId: ToolCallId('root'),
    parentCallId: ToolCallId('root'),
    subCallId,
    name,
    arguments: {},
  })
}

function resultMessage(callId: ToolCallId) {
  return createToolResultMessage({ callId, content: [{ type: 'text', text: 'ok' }], isError: false })
}

/** Append one settled tool result, optionally carrying presentation metadata. */
function appendResult(session: Session, callId: ToolCallId, meta?: Record<string, string | number>): void {
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: resultMessage(callId),
    ...meta === undefined ? {} : { meta },
  }, { surfaceOp: 'append' })
}

/** Append one settled PTC sub-call result, optionally carrying presentation metadata. */
function appendDispatch(session: Session, subCallId: ToolCallId, meta?: Record<string, string | number>): void {
  session.append('tool/ptc-dispatch', {
    rootCallId: ToolCallId('root'),
    parentCallId: ToolCallId('root'),
    subCallId,
    name: SUGGEST_TOOL_NAME,
    arguments: {},
    isError: false,
    content: [{ type: 'text', text: 'ok' }],
    ...meta === undefined ? {} : { meta },
  })
}

/** One complete suggested record; the return type stays an object literal type so it is JSON-assignable. */
function suggestedMeta(taskId: ToolCallId) {
  return {
    type: 'follow-up-task.suggested' as const,
    taskId,
    sessionId: SessionId(`session-${taskId}`),
    title: `Task ${taskId}`,
    summary: `Summary for ${taskId}.`,
    prompt: `Do ${taskId}.`,
  }
}

/** The five text fields `isSuggestedMeta` requires on a suggested record. */
const TEXT_FIELDS = ['taskId', 'sessionId', 'title', 'summary', 'prompt'] as const

/** Build a metadata record with one field removed, emptied, or replaced. */
function metaWith(field: string, value?: string | number): Record<string, string | number> {
  const meta: Record<string, string | number> = {
    type: 'follow-up-task.suggested',
    taskId: 'task-1',
    sessionId: 'session-1',
    title: 'Title',
    summary: 'Summary.',
    prompt: 'Prompt.',
  }
  if (value === undefined) {
    return Object.fromEntries(Object.entries(meta).filter(([key]) => key !== field))
  }
  meta[field] = value
  return meta
}

describe('followUpTasks projection provider', () => {
  it('starts with no open turn calls and no suggestions', async () => {
    const bench = await harness()
    expect(state(bench)).toEqual({ openTurnCalls: null, suggested: [] })
  })

  it('opens an empty call list on turn/start and closes it on turn/end', async () => {
    const bench = await harness()
    startTurn(bench.session)
    expect(state(bench)).toEqual({ openTurnCalls: [], suggested: [] })
    callTool(bench.session, ToolCallId('call-1'), SUGGEST_TOOL_NAME)
    expect(state(bench).openTurnCalls).toEqual(['call-1'])
    endTurn(bench.session)
    expect(state(bench).openTurnCalls).toBeNull()
  })

  it('appends native suggest calls to the open turn in log order', async () => {
    const bench = await harness()
    startTurn(bench.session)
    callTool(bench.session, ToolCallId('call-a'), SUGGEST_TOOL_NAME)
    callTool(bench.session, ToolCallId('call-other'), 'read')
    callTool(bench.session, ToolCallId('call-b'), SUGGEST_TOOL_NAME)
    expect(state(bench).openTurnCalls).toEqual(['call-a', 'call-b'])
  })

  it('appends PTC suggest dispatches by sub-call id', async () => {
    const bench = await harness()
    startTurn(bench.session)
    startDispatch(bench.session, ToolCallId('root:ptc:0'), SUGGEST_TOOL_NAME)
    startDispatch(bench.session, ToolCallId('root:ptc:1'), 'read')
    expect(state(bench).openTurnCalls).toEqual(['root:ptc:0'])
  })

  it('ignores other tools and suggest calls outside an open turn, keeping the state reference', async () => {
    const bench = await harness()
    const initial = state(bench)
    endTurn(bench.session)
    callTool(bench.session, ToolCallId('call-outside'), SUGGEST_TOOL_NAME)
    startDispatch(bench.session, ToolCallId('root:ptc:0'), 'read')
    bench.session.append('step/start', { turn: 1, step: 1 })
    expect(state(bench)).toBe(initial)

    startTurn(bench.session)
    const open = state(bench)
    callTool(bench.session, ToolCallId('call-other'), 'read')
    expect(state(bench)).toBe(open)
  })

  it('records suggested task ids from native results and PTC dispatches', async () => {
    const bench = await harness()
    startTurn(bench.session)
    const nativeCall = ToolCallId('call-native')
    callTool(bench.session, nativeCall, SUGGEST_TOOL_NAME)
    appendResult(bench.session, nativeCall, suggestedMeta(nativeCall))
    const ptcCall = ToolCallId('root:ptc:0')
    startDispatch(bench.session, ptcCall, SUGGEST_TOOL_NAME)
    appendDispatch(bench.session, ptcCall, suggestedMeta(ptcCall))
    expect(state(bench).suggested).toEqual([nativeCall, ptcCall])
  })

  it('ignores results and dispatches without suggested meta', async () => {
    const bench = await harness()
    startTurn(bench.session)
    const call = ToolCallId('call-1')
    callTool(bench.session, call, SUGGEST_TOOL_NAME)
    const before = state(bench)

    appendResult(bench.session, call)
    expect(state(bench)).toBe(before)
    appendDispatch(bench.session, call)
    expect(state(bench)).toBe(before)

    appendResult(bench.session, call, { type: 'follow-up-task.dismissed', taskId: call })
    expect(state(bench)).toBe(before)
    for (const field of TEXT_FIELDS) {
      for (const value of [undefined, '', 42] as const) {
        appendResult(bench.session, call, metaWith(field, value))
        expect(state(bench)).toBe(before)
      }
    }
  })

  it('rejects arrays, null, and other non-record values', () => {
    expect(isSuggestedMeta(null)).toBe(false)
    expect(isSuggestedMeta([])).toBe(false)
    expect(isSuggestedMeta('text')).toBe(false)
    expect(isSuggestedMeta(42)).toBe(false)
  })

  it('rejects metadata whose discriminator is not a suggested task', () => {
    expect(isSuggestedMeta({ type: 'follow-up-task.dismissed', taskId: ToolCallId('call-1') })).toBe(false)
  })

  it.each(TEXT_FIELDS)('rejects suggested metadata whose %s is missing, empty, or not a string', (field) => {
    expect(isSuggestedMeta(metaWith(field))).toBe(false)
    expect(isSuggestedMeta(metaWith(field, ''))).toBe(false)
    expect(isSuggestedMeta(metaWith(field, 42))).toBe(false)
  })

  it('accepts complete suggested metadata', () => {
    expect(isSuggestedMeta(suggestedMeta(ToolCallId('call-1')))).toBe(true)
  })

  it('registers the key with the plugin and leaves live participation when its fiber unloads (HMR safety)', async () => {
    const ctx = await services()
    const session = await rootSession(ctx)
    startTurn(session)
    expect(checkpointRowsOf(ctx, session)).not.toHaveProperty('followUpTasks')
    const fiber = await ctx.plugin(FollowUpTasks)
    expect(checkpointRowsOf(ctx, session).followUpTasks?.val).toEqual({ openTurnCalls: [], suggested: [] })
    await fiber.dispose()
    expect(checkpointRowsOf(ctx, await rootSession(ctx))).not.toHaveProperty('followUpTasks')
  })
})
