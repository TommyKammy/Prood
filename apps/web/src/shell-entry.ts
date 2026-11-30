/**
 * Browser entry point for the lightweight shell.
 *
 * Deliberately registers only `prood-shell`. Login form, clipboard support,
 * OAuth consent, screen-specific i18n, and view CSS are loaded on demand by
 * the shell so the initial eager bundle stays inside the Stage 2 gzip budget.
 */
import { registerProodShell } from "./shell.js";

registerProodShell();
