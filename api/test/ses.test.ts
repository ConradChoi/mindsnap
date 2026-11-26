import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { describe, expect, it } from 'vitest';
import { SesMailer } from '../src/mail/ses.js';

function fakeClient() {
  const sent: SendEmailCommand[] = [];
  return { sent, client: { send: async (c: SendEmailCommand) => void sent.push(c) } as never };
}

describe('SesMailer', () => {
  it('sends the reset link from no-reply@ylia.io with a Korean body', async () => {
    const f = fakeClient();
    const link = 'https://mindsnap.ylia.io/login?reset=true&token=abc_DEF-123';
    await new SesMailer(f.client, 'MindSnap <no-reply@ylia.io>').send({ kind: 'password_reset', to: 'a@example.com', link });
    const input = f.sent[0].input;
    expect(input.FromEmailAddress).toContain('no-reply@ylia.io');
    expect(input.Destination?.ToAddresses).toEqual(['a@example.com']);
    expect(input.Content?.Simple?.Body?.Text?.Data).toContain(link);
    expect(input.Content?.Simple?.Body?.Html?.Data).toContain('token=abc_DEF-123');
    expect(input.Content?.Simple?.Body?.Html?.Data).toContain('reset=true&amp;token');
    expect(input.Content?.Simple?.Subject?.Data).toMatch(/비밀번호/);
  });

  it('password_changed carries no link', async () => {
    const f = fakeClient();
    await new SesMailer(f.client, 'MindSnap <no-reply@ylia.io>').send({ kind: 'password_changed', to: 'a@example.com' });
    expect(f.sent[0].input.Content?.Simple?.Body?.Text?.Data).not.toMatch(/https?:\/\//);
  });
});
