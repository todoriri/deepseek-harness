/**
 * The timing prompt section follows the suggest tool: it renders where the Agent
 * sees the tool, at its allocated order, and leaves with the plugin fiber.
 */

import { describe, expect, it } from 'vitest'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { SUGGEST_TOOL_NAME, harness } from './harness.ts'
import type { Bench } from './harness.ts'

const SECTION_NAME = 'tool:follow-up-task'
const SECTION_TEXT = 'Before your final response, if you noticed worthwhile work outside this request, offer it with suggest_follow_up_task instead of only listing it in your reply.'

/** Boot the bench; it selects the native root that the section asks for the suggest tool. */
async function assemblyBench(): Promise<Bench> {
  return harness()
}

describe('follow-up task prompt section', () => {
  it('renders the timing section between its neighbouring order slots', async () => {
    const bench = await assemblyBench()
    const { systemPrompt } = bench.ctx
    systemPrompt.section({ name: 'probe:before', order: systemPrompt.getSectionOrder('TOOL_REPORT'), text: 'BEFORE' })
    systemPrompt.section({ name: 'probe:after', order: systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'), text: 'AFTER' })
    const names = (await systemPrompt.assemble({ scope: bench.agent })).sections.map(section => section.name)
    expect(names.slice(names.indexOf('probe:before'))).toEqual(['probe:before', SECTION_NAME, 'probe:after', ...names.slice(names.indexOf('probe:after') + 1)])
    expect(renderPrompt(await systemPrompt.assemble({ scope: bench.agent }))).toContain(`BEFORE\n\n${SECTION_TEXT}\n\nAFTER`)
  })

  it('renders the section when the top-level Agent sees the suggest tool', async () => {
    const bench = await assemblyBench()
    const assembly = await bench.ctx.systemPrompt.assemble({ scope: bench.agent, agent: bench.agent })
    expect(renderPrompt(assembly)).toContain(SECTION_TEXT)
  })

  it('renders nothing for a delegated subagent, which does not see the suggest tool', async () => {
    const bench = await harness({ agentOptions: { subagentDepth: 1 } })
    // The unscoped view still lists the tool; only the Agent's own view omits it.
    expect(bench.ctx.tools.get(SUGGEST_TOOL_NAME)).toBeDefined()
    expect(bench.ctx.tools.get(SUGGEST_TOOL_NAME, bench.agent)).toBeUndefined()
    const assembly = await bench.ctx.systemPrompt.assemble({ scope: bench.agent, agent: bench.agent })
    expect(renderPrompt(assembly)).not.toContain(SECTION_TEXT)
  })

  it('renders nothing in a scope where the suggest tool is hidden', async () => {
    const bench = await assemblyBench()
    const release = bench.agent.ctx.tools.restrict({ deny: [SUGGEST_TOOL_NAME] })
    expect(renderPrompt(await bench.ctx.systemPrompt.assemble({ scope: bench.agent }))).not.toContain(SECTION_TEXT)
    release()
    expect(renderPrompt(await bench.ctx.systemPrompt.assemble({ scope: bench.agent }))).toContain(SECTION_TEXT)
  })

  it('removes the section when the plugin fiber unloads', async () => {
    const bench = await assemblyBench()
    await bench.fiber.dispose()
    const assembly = await bench.ctx.systemPrompt.assemble({ scope: bench.agent })
    expect(assembly.sections.map(section => section.name)).not.toContain(SECTION_NAME)
  })
})
