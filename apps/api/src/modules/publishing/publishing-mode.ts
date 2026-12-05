export const INVALID_PUBLISHING_PACKAGE_HOLD = "PUBLISHING_PACKAGE_INVALID";

function configuredMode(): string | undefined {
  return process.env.PUBLISH_DRY_RUN?.trim().toLowerCase();
}

/** Native Studio Shorts only simulate when deliberately enabled. */
export function studioDryRunEnabled(): boolean {
  return configuredMode() === "true";
}

/** Legacy uploading is also safe by default when the setting is omitted. */
export function legacyDryRunEnabled(): boolean {
  return configuredMode() !== "false";
}
