import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from 'jose';

export const ROLES = ['sales_engineer', 'channel_partner', 'administrator'] as const;
export type Role = (typeof ROLES)[number];

export interface User {
  id: string;
  name: string;
  role: Role;
  country: string; // ISO 3166 alpha-2, picks the price list
}

// A checked token: whose it is, and until when it's valid.
export interface Verified {
  user: User;
  expiresAt: number; // Date.now() time
}

export type Verifier = (token: string) => Promise<Verified>;

export interface Discovery {
  issuer: string;
  jwksUri: string;
  tokenEndpoint?: string;
}

export class InvalidToken extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InvalidToken';
  }
}

// Where an OpenID Connect issuer keeps its signing keys and its token endpoint.
export async function discover(issuer: string): Promise<Discovery> {
  const res = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`OpenID discovery failed at ${issuer} (${res.status})`);
  const found = (await res.json()) as { issuer?: unknown; jwks_uri?: unknown; token_endpoint?: unknown };
  if (found.issuer !== issuer || typeof found.jwks_uri !== 'string') {
    throw new Error(`OpenID discovery at ${issuer} returned a different issuer or no jwks_uri`);
  }
  return {
    issuer,
    jwksUri: found.jwks_uri,
    tokenEndpoint: typeof found.token_endpoint === 'string' ? found.token_endpoint : undefined,
  };
}

// Checks tokens from the issuer: signature (with its published keys), issuer,
// audience and expiry, on every token.
export function createVerifier({ issuer, jwksUri }: Discovery, audience: string): Verifier {
  const keys = createRemoteJWKSet(new URL(jwksUri));

  return async (token) => {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer,
        audience,
        algorithms: ['ES256', 'RS256'],
        requiredClaims: ['sub', 'exp', 'iat'],
        clockTolerance: 30,
      }));
    } catch (err) {
      throw new InvalidToken(describe(err), { cause: err });
    }
    return { user: toUser(payload), expiresAt: payload.exp! * 1000 };
  };
}

function toUser(claims: JWTPayload): User {
  const { sub, name, role, country } = claims as JWTPayload & Record<string, unknown>;
  if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
    throw new InvalidToken('the token has no known role');
  }
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) {
    throw new InvalidToken('the token has no country');
  }
  return { id: sub!, name: typeof name === 'string' ? name : sub!, role: role as Role, country };
}

function describe(err: unknown): string {
  if (err instanceof errors.JWTExpired) return 'the token has expired';
  if (err instanceof errors.JWTClaimValidationFailed) return `the token's "${err.claim}" claim is wrong`;
  if (err instanceof errors.JWSSignatureVerificationFailed || err instanceof errors.JWKSNoMatchingKey) {
    return 'the token is not signed by the issuer';
  }
  return 'the token is not valid';
}
