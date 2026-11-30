import type { ReactNode } from "react";
import { PublishingScope } from "../../features/publishing/session";
export default function PublishingLayout({ children }: { children: ReactNode }): React.JSX.Element {
  return <PublishingScope>{children}</PublishingScope>;
}
