import { SignJWT, jwtVerify } from 'jose';
import type { UserPublic, UserRole } from '@krikbuzz/contracts';

export interface AuthTokenPayload {
  sub: string;
  email: string;
  name: string;
  role: UserRole;
}

export async function signAccessToken(
  user: UserPublic,
  secret: string,
  expiresIn = '7d',
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({
    email: user.email,
    name: user.name,
    role: user.role,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);
}

export async function verifyAccessToken(
  token: string,
  secret: string,
): Promise<AuthTokenPayload> {
  const key = new TextEncoder().encode(secret);
  const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'] });
  const sub = payload.sub;
  const email = payload.email;
  const name = payload.name;
  const role = payload.role;

  if (
    typeof sub !== 'string' ||
    typeof email !== 'string' ||
    typeof name !== 'string' ||
    (role !== 'fan' && role !== 'admin')
  ) {
    throw new Error('Malformed JWT claims');
  }

  return { sub, email, name, role };
}
