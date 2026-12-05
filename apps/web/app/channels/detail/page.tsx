"use client";
import type { JSX } from "react";
import { StaticEntityRoute } from "../../../components/static-entity-route";
import { ChannelOverview } from "../../../features/brief/channel-overview";

export default function Page(): JSX.Element {
  return (
    <StaticEntityRoute list="/channels" param="channelId">
      {(id) => <ChannelOverview key={id} channelId={id} />}
    </StaticEntityRoute>
  );
}
