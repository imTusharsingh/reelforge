"use client";
import type { JSX } from "react";
import { PageHeading } from "../../components/ui/page-heading";
import { StudioLink } from "../../components/studio-link";
import { ChannelPicker } from "../../features/brief/channel-picker";
import { PublishingScope } from "../../features/publishing/session";
export default function Channels(): JSX.Element {
  return (
    <>
      <PageHeading label="05 / Workspace" title="Channels">
        Choose a channel to view its Brief and settings.
      </PageHeading>
      <PublishingScope>
        <ChannelPicker>
          {(channel) => (
            <StudioLink href={`/channels/${channel.id}`}>Open {channel.name}</StudioLink>
          )}
        </ChannelPicker>
      </PublishingScope>
    </>
  );
}
