import type { Metadata } from "next";

import WelcomePageClient from "@/components/welcome/WelcomePageClient";

export const metadata: Metadata = {
  title: "Welcome — AgentFlow",
  description: "Bring the secret code from your AI service (your AI key) and learn how to use AgentFlow in two quick steps.",
};

export default function WelcomePage() {
  return <WelcomePageClient />;
}
