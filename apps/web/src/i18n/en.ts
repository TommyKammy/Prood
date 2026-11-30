import { shellEnMessages } from "./shell-en.js";
import { viewsEnMessages } from "./views-en.js";

/**
 * Complete English catalog composed at build time from the shell and view
 * catalogs. Kept as a single frozen-shape object so existing consumers and
 * `MessageKey` typing remain 100% compatible.
 */
export const enMessages = {
  ...shellEnMessages,
  ...viewsEnMessages,
} as const;

export type MessageKey = keyof typeof enMessages;
export type MessageCatalog = Record<MessageKey, string>;
export type PartialMessageCatalog = Partial<MessageCatalog>;
