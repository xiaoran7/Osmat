import { describe, expect, it } from 'vitest';
import type { WireToolSchema } from '@osmat/protocol';
import { validateToolCallArguments } from '../src/index.js';

const PC_CONTROL_SCHEMA: WireToolSchema = {
  name: 'pc_control',
  description: 'Remote PC session control',
  inputSchema: {
    type: 'object',
    properties: {
      runnerId: { type: 'string' },
      action: { type: 'string', enum: ['system_status', 'dispatch_session', 'read_session', 'cancel_session'] },
      hubSessionId: { type: 'string' },
      after: { type: 'integer' },
    },
    required: ['runnerId', 'action'],
  },
};

describe('validateToolCallArguments integer schema enforcement', () => {
  it('rejects floats, strings, non-finite numbers, and booleans for type="integer" fields', () => {
    expect(
      validateToolCallArguments(
        { id: 'c1', name: 'pc_control', input: { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'h1', after: 12.5 } },
        PC_CONTROL_SCHEMA,
      ),
    ).toContain('must be an integer');

    expect(
      validateToolCallArguments(
        { id: 'c2', name: 'pc_control', input: { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'h1', after: 'not-an-int' } },
        PC_CONTROL_SCHEMA,
      ),
    ).toContain('must be an integer');

    expect(
      validateToolCallArguments(
        { id: 'c3', name: 'pc_control', input: { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'h1', after: '12' } },
        PC_CONTROL_SCHEMA,
      ),
    ).toContain('must be an integer');

    expect(
      validateToolCallArguments(
        { id: 'c4', name: 'pc_control', input: { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'h1', after: Number.NaN } },
        PC_CONTROL_SCHEMA,
      ),
    ).toContain('must be an integer');

    expect(
      validateToolCallArguments(
        { id: 'c5', name: 'pc_control', input: { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'h1', after: Number.POSITIVE_INFINITY } },
        PC_CONTROL_SCHEMA,
      ),
    ).toContain('must be an integer');

    expect(
      validateToolCallArguments(
        { id: 'c6', name: 'pc_control', input: { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'h1', after: true } },
        PC_CONTROL_SCHEMA,
      ),
    ).toContain('must be an integer');
  });

  it('accepts valid integer values for type="integer" fields', () => {
    expect(
      validateToolCallArguments(
        { id: 'c7', name: 'pc_control', input: { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'h1', after: 0 } },
        PC_CONTROL_SCHEMA,
      ),
    ).toBeNull();

    expect(
      validateToolCallArguments(
        { id: 'c8', name: 'pc_control', input: { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'h1', after: 12 } },
        PC_CONTROL_SCHEMA,
      ),
    ).toBeNull();
  });
});
