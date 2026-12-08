export interface D1PreparedStatement {
  bind(...values: any[]): D1PreparedStatement;
  first<T = Record<string, any>>(colName?: string): Promise<T | null>;
  run<T = Record<string, any>>(): Promise<{ success?: boolean; meta?: { changes?: number; last_row_id?: number }; results?: T[] }>;
  all<T = Record<string, any>>(): Promise<{ success?: boolean; meta?: Record<string, any>; results?: T[] }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = any>(statements: D1PreparedStatement[]): Promise<T[]>;
}

export interface R2ObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export interface R2Bucket {
  put(key: string, value: ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob, options?: Record<string, any>): Promise<any>;
  get(key: string): Promise<R2ObjectBody | null>;
  delete(keys: string | string[]): Promise<void>;
}

export interface WorkersAI {
  run(model: string, input: Record<string, any>): Promise<Record<string, any>>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<any>): void;
  passThroughOnException?(): void;
}

export interface ScheduledController {
  cron?: string;
  scheduledTime?: number;
  noRetry?(): void;
}

export interface ForwardableEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array> | string | ArrayBuffer;
  readonly rawSize?: number;
  forward(rcptTo: string, headers?: Headers): Promise<void>;
  setReject?(reason: string): void;
}

export interface CloudflareSendEmailBinding {
  send(message: Record<string, any>): Promise<{ messageId?: string } | void>;
}

export interface EdgePostEnv {
  MAIL_DB: D1Database;
  ATTACH_BUCKET?: R2Bucket;
  AI?: WorkersAI;
  SEND_EMAIL?: CloudflareSendEmailBinding;
  MAIL_DOMAIN?: string;
  MAIL_DOMAINS?: string;
  AI_LLM_MODEL?: string;
  BRAND_TITLE?: string;
  BRAND_SHORT?: string;
  BRAND_TAGLINE?: string;
  DEFAULT_FROM?: string;
  DEFAULT_FROM_NAME?: string;
  FORWARD_TARGETS?: string;
  PUBLIC_BASE_URL?: string;
  MAIL_PROVIDER?: string;
  MAIL_PROVIDER_FALLBACK?: string;
  ENABLE_TRANSLATE?: string;
  ALLOW_GOOGLE_TRANSLATE_FALLBACK?: string;
  MULTI_USER?: string;
  USERS_JSON?: string;
  WEB_PASSWORD?: string;
  MAIL_API_TOKEN?: string;
  SESSION_SECRET?: string;
  ENABLE_AGENT_API?: string;
  AGENT_RATE_LIMIT_PER_MIN?: string;
  AGENT_SANITIZE?: string;
  AGENT_WEBHOOK_URL?: string;
  AGENT_WEBHOOK_SECRET?: string;
  AGENT_DEFAULT_PREFIX_SCOPE?: string;
  MAX_ATTACHMENTS_PER_EMAIL?: string;
  MAX_ATTACHMENT_BYTES?: string;
  MAX_EMAIL_ATTACHMENT_BYTES?: string;
  TRASH_RETENTION_DAYS?: string;
  SPAM_RETENTION_DAYS?: string;
  LOGIN_MAX_FAILURES_PER_MIN?: string;
  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;
  MAILGUN_API_KEY?: string;
  MAILGUN_DOMAIN?: string;
  MAILGUN_REGION?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_REGION?: string;
  SMTP2GO_API_KEY?: string;
  [key: string]: any;
}

export interface UserConfigEntry {
  email: string;
  password: string;
  role: "admin" | "user";
  prefixes: string[] | null;
}

export interface AuthUser {
  email: string;
  role: "admin" | "user";
  prefixes: string[];
  via?: "cookie" | "bearer";
}

export interface EdgePostConfig {
  invalid: boolean;
  error?: string;
  domain: string;
  domains: string[];
  brandTitle: string;
  brandShort: string;
  brandTagline: string;
  defaultFrom: string;
  defaultFromName: string;
  forwardTargets: string[];
  publicBaseUrl: string;
  provider: string;
  r2: boolean;
  translateEnabled: boolean;
  allowGoogleTranslateFallback?: boolean;
  multiUser: boolean;
  users: UserConfigEntry[];
  agent: {
    enabled: boolean;
    rateLimitPerMin: number;
    sanitizeForLLM: boolean;
    webhookUrl: string;
    webhookSecret: string;
    defaultPrefixScope: string;
    domain: string;
  };
  retention: {
    trashDays: number;
    spamDays: number;
    usageWindowMinutes: number;
  };
  limits: {
    maxPerEmail: number;
    maxBytesPerAtt: number;
    maxBytesPerEmail: number;
  };
  features: string[];
}

export interface SanitizeResult {
  text: string;
  flags: string[];
  safe: boolean;
}

export interface AgentIdentity {
  ok: true;
  tokenId: number;
  name: string;
  prefixes: string[];
  perms: string[];
  expiresAt: number;
}

export interface AgentAuthFailure {
  ok: false;
  status: number;
  error: string;
  tokenId?: number;
}

export interface OutboundAttachment {
  filename: string;
  content: string;
  content_type?: string;
}

export interface OutboundMessage {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  scheduledAt?: string;
  attachments?: OutboundAttachment[];
  headers?: Record<string, string>;
}

export interface OutboundResult {
  ok: boolean;
  status: number;
  provider?: string;
  id?: string;
  error?: string;
  raw?: any;
  attempts?: Array<Record<string, any>>;
}

export interface MaintenanceSummary {
  ok: boolean;
  ran_at: number;
  purged_trash: number;
  purged_spam: number;
  cleaned_usage_rows: number;
  cleaned_login_attempt_rows?: number;
  cleaned_orphan_chunks: number;
  cleaned_idempotency_rows?: number;
  expired_tokens: number;
}

export interface RouteContext {
  request: Request;
  env: EdgePostEnv;
  cfg: EdgePostConfig;
  url: URL;
  path: string;
  user: AuthUser;
  scopeSql: { sql: string; binds: any[] };
  scopeWhere: string;
  scopeAnd: string;
}

declare global {
  interface HTMLRewriterElement {
    readonly tagName: string;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    remove(): HTMLRewriterElement;
    removeAndKeepContent(): HTMLRewriterElement;
    replace(content: string, options?: { html?: boolean }): HTMLRewriterElement;
    before(content: string, options?: { html?: boolean }): HTMLRewriterElement;
    after(content: string, options?: { html?: boolean }): HTMLRewriterElement;
    onEndTag(handler: (endTag: any) => void | Promise<void>): void;
  }

  interface HTMLRewriterComment {
    remove(): void;
  }

  interface HTMLRewriterInstance {
    on(
      selector: string,
      handlers: {
        element?(element: HTMLRewriterElement): void | Promise<void>;
        comments?(comment: HTMLRewriterComment): void | Promise<void>;
        text?(chunk: { text: string; lastInTextNode: boolean }): void | Promise<void>;
      }
    ): HTMLRewriterInstance;
    onDocument(handlers: {
      comments?(comment: HTMLRewriterComment): void | Promise<void>;
      text?(chunk: { text: string; lastInTextNode: boolean }): void | Promise<void>;
      end?(end: any): void | Promise<void>;
    }): HTMLRewriterInstance;
    transform(response: Response): Response;
  }

  var HTMLRewriter: (new () => HTMLRewriterInstance) | undefined;
}
