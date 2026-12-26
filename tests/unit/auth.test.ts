import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../apps/server/src/auth/password.js';
import { signAccessToken, verifyAccessToken } from '../../apps/server/src/auth/jwt.js';

describe('Auth Password & JWT Helpers', () => {
  it('hashes and verifies passwords with scrypt and rejects mismatches', async () => {
    const hash = await hashPassword('StrongCricketPass!2026');
    expect(hash.startsWith('scrypt:')).toBe(true);
    expect(await verifyPassword('StrongCricketPass!2026', hash)).toBe(true);
    expect(await verifyPassword('WrongPass', hash)).toBe(false);
  });

  it('signs and verifies HS256 access tokens and rejects tampered tokens', async () => {
    const secret = 'unit-test-secret-minimum-32-bytes-long';
    const user = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'fan@example.com',
      name: 'Test Fan',
      role: 'fan' as const,
    };

    const token = await signAccessToken(user, secret, '1h');
    const claims = await verifyAccessToken(token, secret);
    expect(claims.sub).toBe(user.id);
    expect(claims.role).toBe('fan');

    await expect(verifyAccessToken(`${token}tamper`, secret)).rejects.toThrow();
    await expect(verifyAccessToken(token, 'wrong-secret-key-minimum-32-bytes')).rejects.toThrow();
  });
});
