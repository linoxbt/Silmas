import type { ReactNode } from "react";
import "./globals.css";

export const metadata = { title: "Silmas", description: "Agent integration tests for API documentation" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
