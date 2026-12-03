// Cloudflare entry point. When the TURSO_DATABASE_URL secret is configured, env.DB
// is swapped for the Turso adapter (src/turso.ts) before any business code runs;
// without it the native D1 binding is used unchanged, so the same build can fall
// back to D1 by simply removing the secret.
//
// The Durable Object cannot be wrapped at the fetch layer — the platform hands env
// straight to its constructor — so MailboxHub is subclassed here and the swap
// happens before super() passes env up to the base class.
import handler from './index';
import { MailboxHub as BaseMailboxHub } from './mailbox-hub';
import type { Env } from './types';
import { tursoDatabase } from './turso';

function withTurso(env: Env): Env {
  const database = tursoDatabase(env);
  return database ? { ...env, DB: database } : env;
}

export class MailboxHub extends BaseMailboxHub {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withTurso(env));
  }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler.fetch(request, withTurso(env), ctx);
  },
} satisfies ExportedHandler<Env>;
