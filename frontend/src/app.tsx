import { LandingPage } from "@/landing";
import { ApprovePage } from "@/pages/approve";
import { LimitsPage } from "@/pages/limits";
import { PasskeyPage } from "@/pages/passkey";
import { VaultPage } from "@/pages/vault";

const path = window.location.pathname.replace(/\/+$/, "") || "/";

export function App() {
  if (path === "/") return <LandingPage />;
  if (path === "/limits") return <LimitsPage />;
  if (path === "/approve") return <ApprovePage />;
  if (path === "/passkey") return <PasskeyPage />;
  if (path === "/vault") return <VaultPage />;
  return (
    <main className="mx-auto w-full max-w-[720px] px-6 py-20">
      <h1 className="type-title">Nothing here</h1>
      <p className="type-lede">
        There is no page at {path}. Ask Bailey for the link you need.
      </p>
    </main>
  );
}
