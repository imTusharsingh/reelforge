"use client";
import type { JSX } from "react";
import { StaticEntityRoute } from "../../../components/static-entity-route";
import { BriefEditor } from "../../../features/brief/editor";
import { StudioSettings } from "../../../features/brief/studio-settings";

export default function Page(): JSX.Element {
  return (
    <StaticEntityRoute list="/channels" param="channelId">
      {(id) => (
        <StudioSettings current="/settings/channel">
          <BriefEditor key={id} channelId={id} />
        </StudioSettings>
      )}
    </StaticEntityRoute>
  );
}
