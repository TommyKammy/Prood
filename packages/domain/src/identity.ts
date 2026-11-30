export type WorkspaceRole = "admin" | "member" | "viewer";

const VALID_ROLES = new Set<string>(["admin", "member", "viewer"]);

export function isValidWorkspaceRole(value: string): value is WorkspaceRole {
  return VALID_ROLES.has(value);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export type SignupMode = "invite_only" | "allowed_domains";

const VALID_SIGNUP_MODES = new Set<string>(["invite_only", "allowed_domains"]);

export function isValidSignupMode(value: string): value is SignupMode {
  return VALID_SIGNUP_MODES.has(value);
}

const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const WORKSPACE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Normalizes an allowed sign-up email domain. Domains are trimmed and
 * lower-cased, wildcards/spaces/leading dots are rejected, and every dot
 * separated label must be a valid ASCII hostname label.
 */
export function normalizeSignupDomain(raw: string): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const value = raw.trim().toLowerCase();
  if (value.length === 0 || value.length > 253) {
    return null;
  }
  if (
    value.startsWith(".") ||
    value.endsWith(".") ||
    value.includes("..") ||
    value.includes("*") ||
    /\s/.test(value)
  ) {
    return null;
  }
  const labels = value.split(".");
  if (labels.length < 2) {
    return null;
  }
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) {
      return null;
    }
    if (!DOMAIN_LABEL_PATTERN.test(label)) {
      return null;
    }
  }
  return value;
}

/**
 * Extracts and normalizes the domain portion of an email address.
 * Returns `null` when the address or domain is not syntactically valid.
 */
export function extractEmailDomain(email: string): string | null {
  if (typeof email !== "string") {
    return null;
  }
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0 || /\s/.test(normalized)) {
    return null;
  }
  const atIndex = normalized.lastIndexOf("@");
  if (atIndex <= 0 || atIndex !== normalized.indexOf("@")) {
    return null;
  }
  const localPart = normalized.slice(0, atIndex);
  if (localPart.length === 0 || atIndex === normalized.length - 1) {
    return null;
  }
  return normalizeSignupDomain(normalized.slice(atIndex + 1));
}

/**
 * Normalizes a workspace slug to lowercase ASCII letters/digits with internal
 * hyphens. Slugs are 2-64 characters long, and leading/trailing or repeated
 * hyphens are rejected.
 */
export function normalizeWorkspaceSlug(raw: string): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const value = raw.trim().toLowerCase();
  if (value.length < 2 || value.length > 64) {
    return null;
  }
  if (!WORKSPACE_SLUG_PATTERN.test(value)) {
    return null;
  }
  return value;
}
