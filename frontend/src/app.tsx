import { LandingPage } from "@/landing";
import { ApprovePage } from "@/pages/approve";
import { GrantApprovePage } from "@/pages/grant";
import { StoreSigninPage } from "@/pages/store-signin";
import { LimitsPage } from "@/pages/limits";
import { OrderApprovePage } from "@/pages/order-approve";
import { PasskeyPage } from "@/pages/passkey";
import { VaultPage } from "@/pages/vault";

const path = window.location.pathname.replace(/\/+$/, "") || "/";

export function App() {
  if (path === "/") return <LandingPage />;
  if (path === "/limits") return <LimitsPage />;
  if (path === "/approve") {
    // A repeat-buy grant link carries `grant=`, an order link carries `order=`,
    // and a transfer link carries its terms.
    const params = new URLSearchParams(window.location.search);
    if (params.has("grant")) return <GrantApprovePage />;
    if (params.has("order")) return <OrderApprovePage />;
    return <ApprovePage />;
  }
  if (path === "/passkey") return <PasskeyPage />;
  if (/^\/signin\/(konga|jumia)\/[a-f0-9]{32}$/.test(path)) return <StoreSigninPage />;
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
