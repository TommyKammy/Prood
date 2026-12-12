export function selectContentEncoding(
  acceptEncoding: string | undefined,
  available: "static" | "gzip-only" = "static",
): "br" | "gzip" | "identity" {
  if (!acceptEncoding) {
    return "identity";
  }
  const weights = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const [rawName, ...rawParams] = part.trim().split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name) {
      continue;
    }
    let quality = 1;
    for (const rawParam of rawParams) {
      const [rawKey, rawValue] = rawParam.trim().split("=");
      if (rawKey?.trim().toLowerCase() !== "q") {
        continue;
      }
      const parsed = Number(rawValue);
      if (Number.isFinite(parsed)) {
        quality = Math.min(1, Math.max(0, parsed));
      } else {
        quality = 0;
      }
    }
    weights.set(name, quality);
  }
  const weightFor = (name: string): number => {
    const direct = weights.get(name);
    if (direct !== undefined) {
      return direct;
    }
    return weights.get("*") ?? 0;
  };
  const brWeight = available === "static" ? weightFor("br") : 0;
  const gzipWeight = weightFor("gzip");
  if (brWeight > 0 && brWeight >= gzipWeight) {
    return "br";
  }
  if (gzipWeight > 0) {
    return "gzip";
  }
  return "identity";
}
