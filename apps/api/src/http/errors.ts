/** Maps domain errors to HTTP responses. Never echoes raw exception messages for unexpected errors. */
import { type ServerResponse } from 'node:http';
import { ApplicationError } from '../../../../packages/applications/src/application-service.ts';
import { IdentityError } from '../../../../packages/identity/src/auth-service.ts';
import { GenerationPolicyError } from '../../../../packages/persistence/src/api-persistence.ts';
import { CvStorageError } from '../../../../packages/storage/src/cv-storage.ts';
import { OutcomeError } from '../../../../packages/outcomes/src/outcome-service.ts';
import { ExecutionSettingsError } from '../../../../packages/execution/src/execution-settings.ts';
import { CandidateProfileError } from '../../../../packages/candidate-profiles/src/candidate-profile-service.ts';
import { InstantApplyError } from '../../../../packages/instant-apply/src/instant-apply-service.ts';
import { UserAdminError } from '../../../../packages/identity/src/user-admin-service.ts';
import { ExtensionAuthError } from '../../../../packages/identity/src/extension-auth-service.ts';
import { send } from '../http/http.ts';
import { logger } from './log.ts';

export function sendError(response: ServerResponse, error: unknown, requestId: string): void {
  if (error instanceof OutcomeError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'VALIDATION' ? 400 : 409;
    return send(response, status, { error: { code: error.code, message: error.message } });
  }
  if (error instanceof ExtensionAuthError) {
    const status = error.code === 'VALIDATION' ? 400 : error.code === 'SCOPE_INVALID' ? 403 : 401;
    const code = error.code === 'SCOPE_INVALID' ? 'SCOPE_INVALID' : error.code === 'VALIDATION' ? 'VALIDATION' : 'AUTH_INVALID';
    const message = code === 'VALIDATION' ? 'The extension authorization request is invalid.'
      : code === 'SCOPE_INVALID' ? 'The requested extension permissions are not allowed.'
      : 'The extension authorization code or token is invalid or expired.';
    return send(response, status, { error: { code, message } });
  }
  if (error instanceof InstantApplyError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
    return send(response, status, { error: { code: error.code, message: error.message } });
  }
  if (error instanceof GenerationPolicyError) {
    const status = error.code === 'GENERATION_DISABLED' || error.code === 'CONSENT_REQUIRED' ? 403 : 409;
    return send(response, status, { error: { code: error.code, message: error.message } });
  }
  if (error instanceof CandidateProfileError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'VALIDATION' ? 400
      : error.code === 'GENERATION_DISABLED' || error.code === 'CONSENT_REQUIRED' ? 403 : 409;
    return send(response, status, { error: { code: error.code, message: error.message } });
  }
  if (error instanceof ExecutionSettingsError) {
    return send(response, error.code === 'NOT_FOUND' ? 404 : 400, { error: { code: error.code, message: error.message } });
  }
  if (error instanceof ApplicationError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'VALIDATION' ? 400 : 409;
    return send(response, status, { error: { code: error.code, message: error.message } });
  }
  if (error instanceof UserAdminError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'SUPERADMIN_REQUIRED' || error.code === 'FORBIDDEN' ? 403 : error.code === 'VALIDATION' ? 400 : 409;
    return send(response, status, { error: { code: error.code, message: error.message } });
  }
  if (error instanceof IdentityError && error.code === 'BUSY') {
    // Too many password checks waiting: ask the browser to try again shortly (the sign-in pages do, with jitter).
    response.setHeader('retry-after', '3');
    return send(response, 503, { error: { code: 'BUSY', message: 'Lots of people are signing in right now. Please try again in a few seconds.' } });
  }
  if (error instanceof IdentityError && error.code === 'ACCOUNT_SUSPENDED') {
    return send(response, 403, { error: { code: 'ACCOUNT_SUSPENDED', message: 'This account is suspended. Contact support if you think this is a mistake.' } });
  }
  if (error instanceof IdentityError) {
    const status = error.code === 'VALIDATION' || error.code === 'TOKEN_INVALID' ? 400 : error.code === 'EMAIL_TAKEN' ? 409 : 401;
    const message = error.code === 'VALIDATION' ? 'Provide a valid email and a password of 12–256 characters.' : error.code === 'EMAIL_TAKEN' ? 'An account with that email already exists.' : error.code === 'TOKEN_INVALID' ? 'Token is invalid or expired.' : 'Email or password is incorrect.';
    return send(response, status, { error: { code: error.code, message } });
  }
  if (error instanceof CvStorageError) {
    const status = { NOT_FOUND: 404, SCANNER_UNAVAILABLE: 503, CONVERTER_UNAVAILABLE: 503, INFECTED: 422, CONVERSION_FAILED: 422, PDF_UNAVAILABLE: 409, VALIDATION: 400 }[error.code];
    const message = {
      VALIDATION: 'Upload a PDF, DOCX or DOC CV no larger than 5 MB.',
      SCANNER_UNAVAILABLE: 'CV scanning is unavailable; upload was rejected.',
      INFECTED: 'CV was rejected by malware scanning.',
      CONVERTER_UNAVAILABLE: 'Word files cannot be turned into a PDF right now. Try again in a few minutes, or upload a PDF.',
      CONVERSION_FAILED: 'This Word file could not be turned into a PDF. It may be damaged or password-protected; save it as a PDF and upload that.',
      PDF_UNAVAILABLE: 'There is no PDF copy of this file. Upload it again, or download the original.',
      NOT_FOUND: 'CV document not found.',
    }[error.code];
    return send(response, status, { error: { code: error.code, message } });
  }
  if (error instanceof SyntaxError) return send(response, 400, { error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON.' } });
  if (error instanceof TypeError && error.message.startsWith('Invalid')) return send(response, 400, { error: { code: 'VALIDATION', message: error.message } });
  if (error instanceof Error && error.message === 'BODY_TOO_LARGE') return send(response, 413, { error: { code: 'BODY_TOO_LARGE', message: 'Request body exceeds the allowed size.' } });
  // Log correlation metadata only; exception messages/stacks may contain user or provider data.
  logger.error({ requestId, errorName: error instanceof Error ? error.name : 'UnknownError' }, 'Unhandled API error');
  return send(response, 500, { error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error.' } });
}
