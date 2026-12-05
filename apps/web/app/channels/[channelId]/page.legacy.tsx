import type { JSX } from "react";
import { ChannelOverview } from "../../../features/brief/channel-overview";
export default async function Page({
  params,
}: {
  params: Promise<{ channelId: string }>;
}): Promise<JSX.Element> {
  const { channelId } = await params;
  return <ChannelOverview channelId={channelId} />;
}
