/** What every route module receives. Routes return NEXT when a request is not theirs, so order stays explicit in server.ts. */
import type { Role } from '../../../../packages/identity/src/auth-service.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthService } from '../../../../packages/identity/src/auth-service.ts';
import type { SupportAccess } from '../../../../packages/identity/src/support-access-service.ts';
import type { ExtensionAuthService } from '../../../../packages/identity/src/extension-auth-service.ts';
import type { ApiTokenPrincipal } from '../../../../packages/identity/src/api-token-service.ts';

export const NEXT: unique symbol = Symbol('next-route');

export interface PublicContext {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  method: string;
  ip: string;
  requestId: string;
  sessionToken: string | undefined;
  requestOrigin: string | undefined;
  allowedExtensionOrigin: string;
}
export type Session = Awaited<ReturnType<AuthService['resolveSession']>>;
export interface SessionContext extends PublicContext { session: Session }
export interface AuthedContext extends SessionContext {
  userId: string;
  tenantId: string | undefined;
  usingExtensionToken: boolean;
  extensionPrincipal: Awaited<ReturnType<ExtensionAuthService['resolveAccessToken']>>;
  /** Set when the request used a personal access token (MCP clients, scripts); server.ts limits it to apiTokenAllows(). */
  apiTokenPrincipal: ApiTokenPrincipal | null;
  /** From the users table on every request. Extension tokens and the dev shim are always USER. */
  role: Role;
  /** Set when an admin is working in this user's account: `userId` is the user, this says who is really asking. */
  support: SupportAccess | null;
}
