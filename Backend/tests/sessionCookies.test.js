import assert from 'node:assert/strict'
import test from 'node:test'
import { getSessionCookieOptions } from '../services/sessionCookies.js'

test('production mode does not mark a local HTTP session cookie secure', () => {
  assert.deepEqual(
    getSessionCookieOptions({ secure: false }, true),
    {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
    },
  )
})

test('production HTTPS keeps cross-site cookie support behind the trusted proxy', () => {
  assert.deepEqual(
    getSessionCookieOptions({ secure: true }, true, true, 60000),
    {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/',
      maxAge: 60000,
    },
  )
})
