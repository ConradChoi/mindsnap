import { SendEmailCommand, type SESv2Client } from '@aws-sdk/client-sesv2';
import type { Mailer, MailMessage } from './mailer.js';

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

type Parts = { subject: string; intro: string[]; link?: string; after: string[] };

function parts(msg: MailMessage): Parts {
  switch (msg.kind) {
    case 'password_reset':
      return {
        subject: '[MindSnap] 비밀번호 재설정 안내',
        intro: ['아래 링크를 열고 새 비밀번호를 정해 주세요. 링크는 1시간 동안, 한 번만 쓸 수 있어요.'],
        link: msg.link,
        after: ['링크가 열리지 않으면 주소를 복사해 인터넷 창에 붙여 넣어 주세요.', '비밀번호를 바꾸면 모든 기기에서 로그아웃돼요.', '본인이 요청하지 않았다면 이 메일을 무시해 주세요. 아무것도 바뀌지 않아요.'],
      };
    case 'password_changed':
      return {
        subject: '[MindSnap] 비밀번호가 바뀌었어요',
        intro: ['회원님의 비밀번호가 바뀌었어요.', '보안을 위해 다른 기기에서는 로그아웃했어요.'],
        after: ['직접 바꾼 것이 맞다면 따로 하실 일은 없어요.', '본인이 바꾸지 않았다면 비밀번호 찾기로 새 비밀번호를 정해 주세요.'],
      };
  }
}

export class SesMailer implements Mailer {
  constructor(
    private readonly client: Pick<SESv2Client, 'send'>,
    private readonly from: string,
  ) {}

  async send(msg: MailMessage): Promise<void> {
    const p = parts(msg);
    const para = (lines: string[]) => lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('');
    const html = para(['안녕하세요. MindSnap이에요.', ...p.intro]) + (p.link ? `<p><a href="${escapeHtml(p.link)}">${escapeHtml(p.link)}</a></p>` : '') + para([...p.after, 'MindSnap']);
    const text = ['안녕하세요. MindSnap이에요.', '', ...p.intro, '', ...(p.link ? [p.link, ''] : []), ...p.after, '', 'MindSnap', ''].join('\n');
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: [msg.to] },
        Content: {
          Simple: {
            Subject: { Data: p.subject, Charset: 'UTF-8' },
            Body: { Html: { Data: html, Charset: 'UTF-8' }, Text: { Data: text, Charset: 'UTF-8' } },
          },
        },
      }),
    );
  }
}
