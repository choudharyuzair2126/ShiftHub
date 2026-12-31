export function reactive(state, onChange) {
  return new Proxy(state, {
    set(target, key, value) {
      target[key] = value;
      onChange && onChange(key, value);
      return true;
    },
    deleteProperty(target, key) {
      delete target[key];
      onChange && onChange(key, undefined);
      return true;
    },
  });
}

export const session = {
  user: null,
  token: localStorage.getItem("sh_token") || "",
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
export function currentUserId() { return session.user?.id ?? null; }
// For operations that ROTATE this session's token (change password /
// email, log out everywhere else): the token legitimately changes, so
// identity is the user id only.
export function isSameUser(cap) {
  return !!cap && cap.userId != null && !!session.user
    && Number(session.user.id) === Number(cap.userId);
}
