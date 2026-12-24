import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt } from '../src/agent/prompt.ts';

describe('what Bailey is told about two purchases', () => {
  it('relays the store and does not promise a second link after payment', () => {
    const prompt = buildSystemPrompt({ now: new Date('2026-12-24T10:00:00Z') });
    assert.match(prompt, /say what the store said, in its own words/i);
    assert.match(prompt, /Do not say the second link appears after they pay the first/);
    assert.match(prompt, /buy it and send its own link/);
  });
});
