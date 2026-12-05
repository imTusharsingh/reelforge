import { StudioSettings } from "../../../../features/brief/studio-settings";
import type { JSX } from "react";
import { BriefEditor } from "../../../../features/brief/editor";
export default async function Page({
  params,
}: {
  params: Promise<{ channelId: string }>;
}): Promise<JSX.Element> {
  const { channelId } = await params;
  return (
    <StudioSettings current="/settings/channel">
      <BriefEditor channelId={channelId} />
    </StudioSettings>
  );
}
