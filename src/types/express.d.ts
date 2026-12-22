import type {AuthRole} from '@/modules/users/users.types.js';

/**
 * Express request augmentation.
 *
 * Kept deliberately small. `validated` is written by the `validate` middleware
 * and read back through the typed `handler()` wrapper; `user` is written by
 * `requireAuth`.
 *
 * Note we do NOT declare `id` here - pino-http already augments
 * `http.IncomingMessage` with it, and redeclaring would conflict.
 */
declare global {
  namespace Express {
    interface Request {
      /**
       * Output of the Zod schemas attached to this route.
       *
       * Untyped here on purpose: the per-route types are recovered by the
       * `handler()` helper in `http/middleware/validate.ts`, which is the only
       * place allowed to narrow this.
       */
      validated?: {
        body?: unknown;
        query?: unknown;
        params?: unknown;
      };

      /** Set by `requireAuth`. Absent on public routes. */
      user?: {
        id: string;
        email: string;
        role: AuthRole;
        rbacRole?: string | undefined;
        isMasterAdmin?: boolean | undefined;
      };

      /**
       * Row-level-security scope from the verified access token, set by the
       * auth middleware. Never derived from the body, query or headers.
       */
      tenantScope?: import('@/db/tenantContext.js').TenantScope;

      /** The verified session behind `req.user`, set by `requireAuth`; used to issue media tokens. */
      authSession?: import('@/modules/auth/tokens.js').MediaTokenSubject;

      /** Signed in by a media token in the URL, which opens images only. Set by `requireMediaAuth`. */
      isMediaUrlToken?: boolean;
    }
  }
}

export {};
