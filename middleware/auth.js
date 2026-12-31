import { getAuth, clerkClient } from "@clerk/express";

// Require any signed-in Clerk user. Attaches req.userId.
export function requireAuth(req, res, next) {
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });
  req.userId = userId;
  next();
}

// Require a signed-in user whose Clerk publicMetadata.role === "admin".
// Set this in the Clerk dashboard for your own user.
export async function requireAdmin(req, res, next) {
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });
  try {
    const user = await clerkClient.users.getUser(userId);
    if (user.publicMetadata?.role !== "admin") {
      return res.status(403).json({ error: "Admin only" });
    }
    req.userId = userId;
    req.clerkUser = user;
    next();
  } catch (e) {
    next(e);
  }
}

// Fetch the full Clerk user (for phone/email). Use after requireAuth.
// Cached in-process for 5 minutes: Clerk DEV instances rate-limit hard, and
// phone/name change rarely. Field-tested necessity (2026-12-31: a single
// player's round blew through the dev limits and 429'd the caddie).
const userCache = new Map(); // userId -> { user, at }
const USER_TTL = 5 * 60 * 1000;
export async function attachClerkUser(req, res, next) {
  try {
    if (req.userId && !req.clerkUser) {
      const hit = userCache.get(req.userId);
      if (hit && Date.now() - hit.at < USER_TTL) {
        req.clerkUser = hit.user;
      } else {
        req.clerkUser = await clerkClient.users.getUser(req.userId);
        userCache.set(req.userId, { user: req.clerkUser, at: Date.now() });
        if (userCache.size > 500) {
          const oldest = [...userCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
          if (oldest) userCache.delete(oldest[0]);
        }
      }
    }
    next();
  } catch (e) {
    // A throttled Clerk lookup shouldn't kill a request that may not need
    // the full user at all — fall through with a clear marker.
    if (e?.status === 429) { req.clerkUser = null; return next(); }
    next(e);
  }
}

export function primaryPhone(user) {
  const id = user?.primaryPhoneNumberId;
  const p =
    user?.phoneNumbers?.find((x) => x.id === id) || user?.phoneNumbers?.[0];
  return p?.phoneNumber || null;
}

export function primaryEmail(user) {
  const id = user?.primaryEmailAddressId;
  const e =
    user?.emailAddresses?.find((x) => x.id === id) ||
    user?.emailAddresses?.[0];
  return e?.emailAddress || null;
}
