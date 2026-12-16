import type { proto } from '@whiskeysockets/baileys';
import { describe, expect, it } from 'vitest';
import { extractPoll } from '../webhook.listener.js';

describe('extractPoll', () => {
  it('gives the question, the choices and whether several may be picked', () => {
    const one = {
      pollCreationMessageV3: {
        name: 'Trip on Sunday?',
        options: [{ optionName: 'Yes' }, { optionName: 'No' }],
        selectableOptionsCount: 1,
      },
    } as proto.IMessage;
    expect(extractPoll(one)).toEqual({
      question: 'Trip on Sunday?',
      options: ['Yes', 'No'],
      multiple: false,
    });
    const several = {
      pollCreationMessage: {
        name: 'Which days?',
        options: [{ optionName: 'Sat' }, { optionName: 'Sun' }],
        selectableOptionsCount: 0,
      },
    } as proto.IMessage;
    expect(extractPoll(several)?.multiple).toBe(true);
  });

  it('is null for anything that is not a poll', () => {
    expect(extractPoll({ conversation: 'hi' } as proto.IMessage)).toBeNull();
    expect(
      extractPoll({
        pollCreationMessageV2: { name: 'Empty', options: [] },
      } as proto.IMessage),
    ).toBeNull();
  });
});
