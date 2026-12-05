import { StudioSettings } from "../../features/brief/studio-settings";
import type { JSX } from "react";
import { AppearanceSettings } from "../../components/theme";
import { AccountScreen } from "../../components/account-screen";

export default function AccountPage(): JSX.Element {
  return (
    <StudioSettings current="/account">
      <AppearanceSettings />
      <AccountScreen />
    </StudioSettings>
  );
}
