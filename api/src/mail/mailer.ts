export type MailMessage =
  | { kind: 'password_reset'; to: string; link: string }
  | { kind: 'password_changed'; to: string };

export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

// tests and local runs: keeps messages instead of sending
export class MemoryMailer implements Mailer {
  sent: MailMessage[] = [];

  async send(msg: MailMessage): Promise<void> {
    this.sent.push(msg);
  }
}
