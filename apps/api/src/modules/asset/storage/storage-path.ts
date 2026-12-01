const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_OBJECT_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export class StoragePathError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "StoragePathError";
  }
}

function assertSafeObjectKey(objectKey: string): void {
  if (objectKey.length === 0 || objectKey.length > 512)
    throw new StoragePathError("Object key must be between 1 and 512 characters");
  if (!SAFE_OBJECT_KEY.test(objectKey))
    throw new StoragePathError("Object key contains unsupported characters");
  if (objectKey.includes("..") || objectKey.includes("\\") || objectKey.startsWith("/"))
    throw new StoragePathError("Object key must be a relative path without traversal segments");
  if (objectKey.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))
    throw new StoragePathError("Object key must not contain empty or traversal segments");
}

export function workspaceObjectKey(workspaceId: string, objectKey: string): string {
  if (!UUID_PATTERN.test(workspaceId))
    throw new StoragePathError("Workspace ID must be a UUID before it is used in a storage path");
  assertSafeObjectKey(objectKey);

  return `${workspaceId}/${objectKey}`;
}
