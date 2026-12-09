export function getSessionCookieOptions(request, isProduction, rememberMe = false, durationMs) {
  const isSecure = request.secure === true
  const options = {
    httpOnly: true,
    secure: isSecure,
    sameSite: isProduction && isSecure ? 'none' : 'lax',
    path: '/',
  }

  if (rememberMe) options.maxAge = durationMs
  return options
}
