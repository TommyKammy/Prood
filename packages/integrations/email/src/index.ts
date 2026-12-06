import nodemailer, { type Transporter } from "nodemailer";
import type {
  EmailSendResult,
  EmailTransportPort,
  OutboundEmailMessage,
} from "@prood/application";

export interface SmtpEmailTransportConfig {
  readonly host: string;
  readonly port: number;
  readonly secure?: boolean;
  readonly auth?: {
    readonly user: string;
    readonly pass: string;
  };
  readonly from: string;
  readonly connectionTimeoutMs?: number;
  readonly greetingTimeoutMs?: number;
  readonly socketTimeoutMs?: number;
  readonly rejectUnauthorized?: boolean;
}

const SMTP_AUTH_FAILURE_CODES = new Set([530, 534, 535]);
const SMTP_RECIPIENT_BOUNCE_CODES = new Set([550, 551, 553, 554]);

export class EmailSendError extends Error {
  readonly permanent: boolean;
  readonly recipientBounce: boolean;
  readonly responseCode?: number;

  constructor(
    message: string,
    options: {
      permanent: boolean;
      recipientBounce?: boolean;
      responseCode?: number;
      cause?: unknown;
    },
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "EmailSendError";
    this.permanent = options.permanent;
    this.recipientBounce =
      options.recipientBounce ??
      (options.permanent &&
        options.responseCode !== undefined &&
        SMTP_RECIPIENT_BOUNCE_CODES.has(options.responseCode));
    if (options.responseCode !== undefined) {
      this.responseCode = options.responseCode;
    }
  }
}

export function isPermanentSmtpError(error: unknown): {
  permanent: boolean;
  recipientBounce: boolean;
  responseCode?: number;
  message: string;
} {
  const message =
    error instanceof Error
      ? error.message
      : error &&
          typeof error === "object" &&
          typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : String(error ?? "SMTP send failed");
  if (error instanceof EmailSendError) {
    return {
      permanent: error.permanent,
      recipientBounce: error.recipientBounce,
      ...(error.responseCode !== undefined
        ? { responseCode: error.responseCode }
        : {}),
      message,
    };
  }
  if (error && typeof error === "object") {
    const rec = error as {
      code?: unknown;
      command?: unknown;
      responseCode?: unknown;
      permanent?: unknown;
      recipientBounce?: unknown;
      rejected?: unknown;
      rejectedErrors?: unknown;
    };
    const isAuthFailure =
      rec.code === "EAUTH" ||
      rec.command === "AUTH" ||
      (typeof rec.responseCode === "number" &&
        SMTP_AUTH_FAILURE_CODES.has(rec.responseCode));
    if (isAuthFailure) {
      return {
        permanent: false,
        recipientBounce: false,
        ...(typeof rec.responseCode === "number"
          ? { responseCode: rec.responseCode }
          : {}),
        message,
      };
    }
    if (Array.isArray(rec.rejectedErrors) && rec.rejectedErrors.length > 0) {
      const first = rec.rejectedErrors[0] as { responseCode?: unknown };
      if (typeof first?.responseCode === "number") {
        const is5xx = first.responseCode >= 500 && first.responseCode < 600;
        return {
          permanent: is5xx,
          recipientBounce: is5xx,
          responseCode: first.responseCode,
          message,
        };
      }
    }
    if (typeof rec.responseCode === "number") {
      const is5xx = rec.responseCode >= 500 && rec.responseCode < 600;
      const hasRejectedRecipients =
        Array.isArray(rec.rejected) && rec.rejected.length > 0;
      const isRecipientBounce =
        rec.recipientBounce === true ||
        (rec.recipientBounce !== false &&
          is5xx &&
          (hasRejectedRecipients ||
            SMTP_RECIPIENT_BOUNCE_CODES.has(rec.responseCode)));
      return {
        permanent: is5xx,
        recipientBounce: isRecipientBounce,
        responseCode: rec.responseCode,
        message,
      };
    }
    if (rec.permanent === true) {
      return {
        permanent: true,
        recipientBounce: rec.recipientBounce === true,
        message,
      };
    }
  }
  return { permanent: false, recipientBounce: false, message };
}

/**
 * Nodemailer SMTP transport implementing `EmailTransportPort` for Prood's
 * unified worker. Always executes outside DB transactions.
 */
export function createSmtpEmailTransport(
  config: SmtpEmailTransportConfig,
): EmailTransportPort {
  const transporter: Transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure ?? false,
    ...(config.auth ? { auth: config.auth } : {}),
    connectionTimeout: config.connectionTimeoutMs ?? 10_000,
    greetingTimeout: config.greetingTimeoutMs ?? 10_000,
    socketTimeout: config.socketTimeoutMs ?? 15_000,
    ...(config.rejectUnauthorized !== undefined
      ? { tls: { rejectUnauthorized: config.rejectUnauthorized } }
      : {}),
  });

  return {
    async sendMail(message: OutboundEmailMessage): Promise<EmailSendResult> {
      try {
        const info = await transporter.sendMail({
          from: config.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
          ...(message.headers ? { headers: { ...message.headers } } : {}),
        });
        return {
          messageId:
            typeof info.messageId === "string" ? info.messageId : "",
        };
      } catch (error) {
        const classified = isPermanentSmtpError(error);
        throw new EmailSendError(classified.message, {
          permanent: classified.permanent,
          recipientBounce: classified.recipientBounce,
          ...(classified.responseCode !== undefined
            ? { responseCode: classified.responseCode }
            : {}),
          cause: error,
        });
      }
    },

    async verify(): Promise<boolean> {
      await transporter.verify();
      return true;
    },

    async close(): Promise<void> {
      transporter.close();
    },
  };
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`Invalid boolean env value: ${raw}`);
}

function parsePortEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid PROOD_SMTP_PORT: ${raw}`);
  }
  return port;
}

export interface SmtpEnvResolution {
  readonly transport: EmailTransportPort;
  readonly appBaseUrl: string | null;
}

/**
 * Resolves an SMTP `EmailTransportPort` from environment variables.
 * Returns `undefined` when `PROOD_SMTP_HOST` is unset so unconfigured workers
 * never claim or fail email notifications.
 */
export function createSmtpEmailTransportFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SmtpEnvResolution | undefined {
  const host = env.PROOD_SMTP_HOST?.trim();
  if (!host) {
    return undefined;
  }
  const port = parsePortEnv(env.PROOD_SMTP_PORT, 587);
  const secure = parseBoolEnv(env.PROOD_SMTP_SECURE, port === 465);
  const user = env.PROOD_SMTP_USER?.trim();
  const pass = env.PROOD_SMTP_PASS;
  const from = env.PROOD_SMTP_FROM?.trim() || "Prood <no-reply@prood.local>";
  const appBaseUrl =
    env.PROOD_APP_BASE_URL?.trim() || env.PROOD_BASE_URL?.trim() || null;
  const rejectUnauthorized =
    env.PROOD_SMTP_TLS_REJECT_UNAUTHORIZED !== undefined
      ? parseBoolEnv(env.PROOD_SMTP_TLS_REJECT_UNAUTHORIZED, true)
      : undefined;

  return {
    transport: createSmtpEmailTransport({
      host,
      port,
      secure,
      ...(user ? { auth: { user, pass: pass ?? "" } } : {}),
      from,
      ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
    }),
    appBaseUrl,
  };
}

export interface MailpitMessageSummary {
  readonly ID: string;
  readonly MessageID: string;
  readonly Subject: string;
  readonly From: { readonly Name: string; readonly Address: string };
  readonly To: readonly { readonly Name: string; readonly Address: string }[];
  readonly Snippet: string;
}

export interface MailpitMessageDetail extends MailpitMessageSummary {
  readonly Text: string;
  readonly HTML: string;
}

export interface MailpitClient {
  listMessages(): Promise<MailpitMessageSummary[]>;
  getMessage(id: string): Promise<MailpitMessageDetail>;
  getHeaders(id: string): Promise<Record<string, string[]>>;
  deleteAll(): Promise<void>;
}

/**
 * Lightweight HTTP client for Mailpit's REST API (`/api/v1/*`), used in local
 * development and dual-DB Mailpit integration tests.
 */
export function createMailpitClient(
  apiBaseUrl: string,
  fetchImpl: typeof fetch = fetch,
): MailpitClient {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return {
    async listMessages(): Promise<MailpitMessageSummary[]> {
      const res = await fetchImpl(`${base}/api/v1/messages`);
      if (!res.ok) {
        throw new Error(`Mailpit listMessages failed (${res.status})`);
      }
      const body = (await res.json()) as { messages?: MailpitMessageSummary[] };
      return body.messages ?? [];
    },
    async getMessage(id: string): Promise<MailpitMessageDetail> {
      const res = await fetchImpl(
        `${base}/api/v1/message/${encodeURIComponent(id)}`,
      );
      if (!res.ok) {
        throw new Error(`Mailpit getMessage failed (${res.status})`);
      }
      return (await res.json()) as MailpitMessageDetail;
    },
    async getHeaders(id: string): Promise<Record<string, string[]>> {
      const res = await fetchImpl(
        `${base}/api/v1/message/${encodeURIComponent(id)}/headers`,
      );
      if (!res.ok) {
        throw new Error(`Mailpit getHeaders failed (${res.status})`);
      }
      return (await res.json()) as Record<string, string[]>;
    },
    async deleteAll(): Promise<void> {
      const res = await fetchImpl(`${base}/api/v1/messages`, {
        method: "DELETE",
      });
      if (!res.ok) {
        throw new Error(`Mailpit deleteAll failed (${res.status})`);
      }
    },
  };
}
