function storedToken() {
  try { return localStorage.getItem("sh_token") || ""; } catch { return ""; }
}
export const session = {
  user: null,
  token: storedToken(),
};
// Session identity guards (H2): capture who was signed in when an async
// operation starts; completions must no-op if that session is gone or
// a different user has signed in meanwhile. The generation bumps on
// every login/logout/identity change, so even a logged-out capture
// (login/register/reactivate/confirm submitted while signed out) is
// stale if someone signed in/out while the request was in flight.
let sessionGeneration = 0;
export function bumpSessionGeneration() { return ++sessionGeneration; }
export function captureSession() {
  return { userId: session.user?.id ?? null, token: session.token || "",
           generation: sessionGeneration };
}
export function isSessionCurrent(cap) {
  if (!cap) return false;
  if (cap.generation != null && cap.generation !== sessionGeneration) return false;
  if (cap.userId == null) return !session.user && !session.token;
  return !!session.user && Number(session.user.id) === Number(cap.userId)
    && (!cap.token || session.token === cap.token);
}
// For operations that ROTATE this session's token (change password /
// email, log out everywhere else): the token legitimately changes, so
// identity is the user id only.
export function isSameUser(cap) {
  return !!cap && cap.userId != null && !!session.user
    && Number(session.user.id) === Number(cap.userId);
}
