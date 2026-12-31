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
// a different user has signed in meanwhile.
export function captureSession() {
  return { userId: session.user?.id ?? null, token: session.token || "" };
}
export function isSessionCurrent(cap) {
  if (!cap || cap.userId == null) return !session.user;
  return !!session.user && Number(session.user.id) === Number(cap.userId)
    && (!cap.token || !session.token || session.token === cap.token);
}
export function currentUserId() { return session.user?.id ?? null; }
// For operations that ROTATE this session's token (change password /
// email, log out everywhere else): the token legitimately changes, so
// identity is the user id only.
export function isSameUser(cap) {
  return !!cap && cap.userId != null && !!session.user
    && Number(session.user.id) === Number(cap.userId);
}
