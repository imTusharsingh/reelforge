import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { AuthWorkspace } from "../components/auth-workspace";
import { ThemeRuntime } from "../components/theme";
import { themeBootScript } from "../lib/theme-preference";
import { StudioNavigationGuard } from "../components/studio-link";

export const metadata: Metadata = {
  title: "ReelFurnace",
  description: "Creator studio for producing and publishing Shorts",
  icons: { icon: "/brand/reelfurnace-mark.svg" },
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>): ReactNode {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBootScript }} />
      </head>
      <body>
        <StudioNavigationGuard />
        <ThemeRuntime />
        <AuthWorkspace>{children}</AuthWorkspace>
      </body>
    </html>
  );
}
