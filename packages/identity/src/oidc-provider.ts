/**
 * OpenID Connect provider port and its Google adapter (docs/features/google-sign-in.md).
 *
 * The port keeps the sign-in service free of any OIDC library, so it can be tested with a fake provider.
 * The adapter uses openid-client (panva, MIT), a certified OpenID relying-party library, for discovery, the
 * code exchange and ID-token validation (signature, issuer, audience, expiry, nonce, PKCE, state).
 */
import * as oidc from 'openid-client';

/** What JobPilot reads from a validated ID token. Nothing else from Google is kept. */
export interface OidcClaims {
  subject: string;
  email: string;
  /** Only an email the provider has verified may be matched to an existing JobPilot account. */
  emailVerified: boolean;
  name?: string;
}

export interface AuthorizationRequest { state: string; nonce: string; codeChallenge: string; }
export interface CallbackChecks { state: string; nonce: string; codeVerifier: string; }

export interface OidcProviderPort {
  readonly name: 'google';
  authorizationUrl(request: AuthorizationRequest): Promise<URL>;
  /** `callbackQuery` is the raw query string the provider redirected back with. Throws when anything fails validation. */
  exchange(callbackQuery: string, checks: CallbackChecks): Promise<OidcClaims>;
}

export interface GoogleOidcOptions {
  clientId: string;
  clientSecret: string;
  /** Must match an authorised redirect URI in the Google Cloud console exactly, e.g. https://app.example/api/v1/auth/google/callback. */
  redirectUri: string;
  /** Defaults to Google. Overridable only outside production, for the local fake-issuer test. */
  issuer?: string;
  allowInsecureIssuer?: boolean;
}

export class GoogleOidcProvider implements OidcProviderPort {
  readonly name = 'google' as const;
  private readonly options: GoogleOidcOptions;
  private configuration: Promise<oidc.Configuration> | undefined;

  constructor(options: GoogleOidcOptions) {
    this.options = options;
  }

  async authorizationUrl(request: AuthorizationRequest): Promise<URL> {
    return oidc.buildAuthorizationUrl(await this.config(), {
      redirect_uri: this.options.redirectUri,
      scope: 'openid email profile',
      response_type: 'code',
      state: request.state,
      nonce: request.nonce,
      code_challenge: request.codeChallenge,
      code_challenge_method: 'S256',
      // Always show Google's account chooser, so a shared computer does not silently reuse the last account.
      prompt: 'select_account',
    });
  }

  async exchange(callbackQuery: string, checks: CallbackChecks): Promise<OidcClaims> {
    // Rebuilt from the configured redirect URI (never the request's Host header): openid-client sends this,
    // minus the query, as redirect_uri, and Google rejects any mismatch.
    const currentUrl = new URL(this.options.redirectUri);
    currentUrl.search = callbackQuery;
    const tokens = await oidc.authorizationCodeGrant(await this.config(), currentUrl, {
      pkceCodeVerifier: checks.codeVerifier,
      expectedState: checks.state,
      expectedNonce: checks.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims || typeof claims.sub !== 'string' || typeof claims.email !== 'string') throw new Error('OIDC_CLAIMS_MISSING');
    // Google's access token is discarded here on purpose: JobPilot never calls Google APIs on the user's behalf.
    return {
      subject: claims.sub,
      email: claims.email,
      emailVerified: claims.email_verified === true,
      ...(typeof claims.name === 'string' ? { name: claims.name } : {}),
    };
  }

  private config(): Promise<oidc.Configuration> {
    // Discovery is cached for the process; a failed discovery is retried on the next sign-in.
    this.configuration ??= oidc.discovery(
      new URL(this.options.issuer ?? 'https://accounts.google.com'),
      this.options.clientId,
      undefined,
      oidc.ClientSecretPost(this.options.clientSecret),
      { timeout: 10, ...(this.options.allowInsecureIssuer ? { execute: [oidc.allowInsecureRequests] } : {}) },
    ).catch((error: unknown) => { this.configuration = undefined; throw error; });
    return this.configuration;
  }
}
