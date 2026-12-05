import type { JSX } from "react";
import { Ideas } from "../../features/discovery/ideas";
import { PublishingScope } from "../../features/publishing/session";

export default function Page(): JSX.Element {
  return (
    <PublishingScope>
      <Ideas />
    </PublishingScope>
  );
}
