type JourneyPreference = "offered" | "dismissed";
const preferences = new Map<string, JourneyPreference>();

export function readJourney(workspaceId: string): JourneyPreference | undefined {
  try {
    const value = localStorage.getItem(journeyKey(workspaceId));
    if (value === "offered" || value === "dismissed") return value;
  } catch {
    // The guide still works if this browser blocks local storage.
  }
  return preferences.get(workspaceId);
}

export function offerJourney(workspaceId: string): void {
  if (readJourney(workspaceId) === undefined) saveJourney(workspaceId, "offered");
}

export function saveJourney(workspaceId: string, preference: JourneyPreference): void {
  preferences.set(workspaceId, preference);
  try {
    localStorage.setItem(journeyKey(workspaceId), preference);
  } catch {
    // Remember the choice for this page session when persistence is unavailable.
  }
}

function journeyKey(workspaceId: string): string {
  return `reelforge.studioJourney.v1:${workspaceId}`;
}
