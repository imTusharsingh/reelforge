import { StudioSettings } from "../../features/brief/studio-settings";
import type { JSX } from "react";
import { ProviderSettings } from "../../features/brief/settings";
export default function Page(): JSX.Element {
  return (
    <StudioSettings current="/settings">
      <ProviderSettings />
    </StudioSettings>
  );
}
