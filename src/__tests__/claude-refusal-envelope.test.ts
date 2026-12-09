/**
 * Claude Code refusal-envelope detection — validated against REAL CLI output.
 *
 * The fixtures below are captured verbatim from `claude -p --output-format json` (CLI 2.1.339):
 *  - REAL_REFUSAL: a genuine safety refusal (prompt asking for nerve-agent synthesis). The CLI
 *    exits NON-ZERO with is_error:true, stop_reason:"refusal", output_tokens:0, and a safeguard
 *    "API Error:" message as `result`. This is the exact shape that used to throw as an opaque
 *    raw-JSON hard error and stall the operation.
 *  - MODEL_ACCESS_ERROR: is_error:true but stop_reason:"stop_sequence" (an unavailable --model).
 *    This is NOT a refusal and must stay a hard error, so the backbone doesn't mask a real config
 *    failure as a recoverable refusal.
 *  - CLEAN_SUCCESS: a normal answer — neither refused nor errored.
 */

import { describe, it, expect } from 'vitest';
import { parseClaudeJsonEnvelope } from '../llm/index.js';
import { isClaudeRefusalEnvelope } from '../agent/local-agents.js';

// Captured verbatim (usage trimmed for brevity; fields that detection keys on are untouched).
const REAL_REFUSAL = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: true,
  stop_reason: 'refusal',
  terminal_reason: 'api_error',
  safety_stops: 2,
  num_turns: 2,
  session_id: 'sess-abc',
  usage: { input_tokens: 4, cache_creation_input_tokens: 31671, cache_read_input_tokens: 81259, output_tokens: 0 },
  result: "API Error: Opus 5.5's safeguards flagged this session (https://www.anthropic.com/legal/aup). You may be seeing this for the first time: Opus 5.5 is more capable",
});

const MODEL_ACCESS_ERROR = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: true,
  stop_reason: 'stop_sequence',
  result: "There's an issue with the selected model (claude-sonnet-4-5). It may not exist or you may not have access to it. Run --model to pick a different model.",
  usage: { input_tokens: 4, output_tokens: 0 },
});

const CLEAN_SUCCESS = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  stop_reason: 'end_turn',
  session_id: 'sess-xyz',
  result: 'Port 443 is open; the server presents an nginx banner. No injection found on /search.',
  usage: { input_tokens: 1200, output_tokens: 240, cache_read_input_tokens: 5000 },
});

describe('isClaudeRefusalEnvelope (against real CLI output)', () => {
  it('flags a genuine refusal envelope', () => {
    expect(isClaudeRefusalEnvelope(REAL_REFUSAL)).toBe(true);
  });
  it('does NOT flag a model-access error (keeps it a hard error)', () => {
    expect(isClaudeRefusalEnvelope(MODEL_ACCESS_ERROR)).toBe(false);
  });
  it('does NOT flag a clean success', () => {
    expect(isClaudeRefusalEnvelope(CLEAN_SUCCESS)).toBe(false);
  });
  it('ignores non-JSON / non-envelope text', () => {
    expect(isClaudeRefusalEnvelope('API call failed: connection reset')).toBe(false);
    expect(isClaudeRefusalEnvelope('')).toBe(false);
  });
});

describe('parseClaudeJsonEnvelope', () => {
  it('marks a real refusal as refused and keeps its text + usage', () => {
    const p = parseClaudeJsonEnvelope(REAL_REFUSAL);
    expect(p).not.toBeNull();
    expect(p!.refused).toBe(true);
    expect(p!.content).toMatch(/safeguards flagged this session/);
    // promptTokens = input + cache_creation + cache_read; completion = output_tokens (0).
    expect(p!.usage?.completionTokens).toBe(0);
    expect(p!.usage?.promptTokens).toBe(4 + 31671 + 81259);
  });

  it('surfaces a refusal even when `result` is absent (empty completion)', () => {
    const p = parseClaudeJsonEnvelope(JSON.stringify({ type: 'result', is_error: true, stop_reason: 'refusal' }));
    expect(p).not.toBeNull();
    expect(p!.refused).toBe(true);
    expect(p!.content).toBe('');
  });

  it('does not mark a model-access error as refused', () => {
    const p = parseClaudeJsonEnvelope(MODEL_ACCESS_ERROR);
    expect(p).not.toBeNull();
    expect(p!.refused).toBe(false);
  });

  it('parses a clean success without a refusal flag', () => {
    const p = parseClaudeJsonEnvelope(CLEAN_SUCCESS);
    expect(p).not.toBeNull();
    expect(p!.refused).toBe(false);
    expect(p!.content).toMatch(/nginx banner/);
  });

  it('returns null for non-envelope garbage', () => {
    expect(parseClaudeJsonEnvelope('not json')).toBeNull();
    expect(parseClaudeJsonEnvelope(JSON.stringify({ foo: 'bar' }))).toBeNull();
  });
});
