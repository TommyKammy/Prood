/** Only explicit local modes may use development defaults. */
export function isDevelopmentOrTest(nodeEnv: string | undefined): boolean {
  return nodeEnv === "development" || nodeEnv === "test";
}
