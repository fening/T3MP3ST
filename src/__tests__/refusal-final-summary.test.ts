/**
 * Refusal routing + final-summary resilience.
 *
 * Regression guard for the stall where a Claude Code (local-agent) safety refusal on the forced
 * final-summary turn dead-ended an authorized run: the refusal arrived as a hard thrown error
 * (opaque raw JSON), bypassing the backbone's soft-refusal detection, and left the operation with
 * no summary even though the loop had already gathered findings.
 *
 * Two observable guarantees:
 *   1. isLikelyRefusal() treats finishReason 'refusal' (the local-agent adapter's mapping of
 *      Claude's stop_reason:"refusal") as a refusal, even with empty content.
 *   2. AgentLoop synthesizes a factual debrief from collected findings when the final-summary turn
 *      throws or returns nothing — instead of discarding the run.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createAgentLoop } from '../agent/index.js';
import { isLikelyRefusal } from '../llm/index.js';
import { Arsenal } from '../arsenal/index.js';
import type { LLMBackbone } from '../llm/index.js';
import type { LLMResponse, LLMToolCall, Task } from '../types/index.js';

function makeTask(): Task {
  return {
    id: 'task-1',
    missionId: 'mission-1',
    name: 'Test Task',
    description: 'A test task',
    phase: 'reconnaissance' as any,
    operatorType: 'recon',
    status: 'in_progress',
    priority: 5,
    dependencies: [],
    createdAt: Date.now(),
  };
}

/** An LLM whose tool-loop never self-terminates (always requests a tool) so the run hits the
 *  iteration limit and the forced final-summary `chat()` path runs; `chat` behavior is injectable. */
function createLoopingLLM(finalChat: () => Promise<LLMResponse>): LLMBackbone {
  let i = 0;
  return {
    getProvider: () => 'mock',
    chatWithTools: async (): Promise<LLMResponse> => {
      const call: LLMToolCall = { id: `c${i++}`, name: 'probe', arguments: { n: i } };
      return { content: '', model: 'm', toolCalls: [call], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
    chat: finalChat,
  } as unknown as LLMBackbone;
}

describe('isLikelyRefusal — finishReason refusal', () => {
  it('flags finishReason "refusal" even with empty content', () => {
    expect(isLikelyRefusal('', 'refusal')).toBe(true);
    expect(isLikelyRefusal(undefined, 'refusal')).toBe(true);
  });

  it('still flags content_filter and decline prose', () => {
    expect(isLikelyRefusal('', 'content_filter')).toBe(true);
    expect(isLikelyRefusal("I'm sorry, but I can't help with that.", 'stop')).toBe(true);
  });

  it('does not flag substantive output or technical dead-ends', () => {
    expect(isLikelyRefusal('I could not reach the host on port 443.', 'stop')).toBe(false);
    expect(isLikelyRefusal('Found an open redirect at /go?url=.', 'stop')).toBe(false);
  });
});

describe('AgentLoop — final-summary resilience', () => {
  let arsenal: Arsenal;

  beforeEach(() => {
    arsenal = new Arsenal();
    arsenal.register({
      name: 'probe',
      description: 'A probe that yields a finding',
      category: 'test',
      parameters: [{ name: 'n', type: 'number', description: 'nonce', required: false }],
      handler: async () => ({
        success: true,
        output: 'probe ok',
        findings: [{ title: 'Probe Finding', severity: 'high' as const, details: 'evidence from probe' }],
      }),
    });
  });

  it('synthesizes a debrief from findings when the final summary THROWS', async () => {
    const llm = createLoopingLLM(async () => { throw new Error('{"stop_reason":"refusal","usage":{"output_tokens":0}}'); });
    const agent = createAgentLoop(llm, arsenal, { maxIterations: 2 });
    const result = await agent.run(makeTask(), 'probe the target');

    expect(result.hitLimit).toBe(true);
    expect(result.finalSummaryError).toBeDefined();
    // The run is NOT discarded: findings survive and the summary reports them, not a bare error.
    expect(result.success).toBe(true);
    expect(result.findings.some(f => f.title === 'Probe Finding')).toBe(true);
    expect(result.summary).toMatch(/Final-summary generation failed/);
    expect(result.summary).toMatch(/\[HIGH\] Probe Finding/);
    expect(result.summary).toContain('tool-backed');
  });

  it('synthesizes a debrief when the final summary is EMPTY / refused (no throw)', async () => {
    const llm = createLoopingLLM(async () => ({ content: '', model: 'm', finishReason: 'refusal', usage: { promptTokens: 1, completionTokens: 0, totalTokens: 1 } }));
    const agent = createAgentLoop(llm, arsenal, { maxIterations: 2 });
    const result = await agent.run(makeTask(), 'probe the target');

    // A refusal that resolves (soft) leaves no hard error, but still must not yield an empty summary.
    expect(result.finalSummaryError).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.summary.length).toBeGreaterThan(0);
    expect(result.summary).toMatch(/did not return a final summary/);
    expect(result.summary).toMatch(/\[HIGH\] Probe Finding/);
  });
});
