export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; messageKey: string };

interface ElOptions {
  cls?: string;
  text?: string;
  type?: string;
  disabled?: boolean;
  attrs?: Record<string, string | number | boolean | null | undefined>;
  on?: Record<string, (event: Event) => void>;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options?: ElOptions,
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (tag === "button") {
    node.setAttribute("type", options?.type ?? "button");
  } else if (options?.type) {
    node.setAttribute("type", options.type);
  }
  if (options?.cls) node.className = options.cls;
  if (options?.text !== undefined) node.textContent = options.text;
  if (options?.disabled !== undefined) {
    (node as unknown as { disabled: boolean }).disabled = options.disabled;
  }
  if (options?.attrs) {
    for (const [key, value] of Object.entries(options.attrs)) {
      if (value !== null && value !== undefined && value !== false) {
        node.setAttribute(key, value === true ? "" : String(value));
      }
    }
  }
  if (options?.on) {
    for (const [event, handler] of Object.entries(options.on)) {
      node.addEventListener(event, handler);
    }
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child);
    }
  }
  return node;
}

export async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<ApiResult<T>> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  try {
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      ...(body !== undefined
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    const parsed = (await response.json().catch(() => null)) as
      | (T & { error?: { code?: unknown; messageKey?: unknown } })
      | null;
    if (response.ok && parsed) {
      return { ok: true, data: parsed as T };
    }
    const error = parsed?.error;
    return {
      ok: false,
      status: response.status,
      code: typeof error?.code === "string" ? error.code : "INTERNAL_ERROR",
      messageKey:
        typeof error?.messageKey === "string"
          ? error.messageKey
          : response.status >= 500
            ? "auth.serverError"
            : "error.generic",
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
}

export function compareNullableDate(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}
