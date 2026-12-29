import { startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CrossmintPaymentMethodManagement,
  CrossmintProvider,
  type CrossmintPaymentMethod,
  type CrossmintPaymentMethodManagementRef,
  type PaymentMethodManagementAppearance,
} from "@crossmint/client-sdk-react-ui";
import { FlowButton, FlowCard, FlowDone, FlowProblem } from "@/flow/parts";
import { FlowShell } from "@/flow/shell";
import { explainVault } from "@/lib/crossmint";

/**
 * The page a person opens to manage the cards Bailey can pay with: add one,
 * pick which card pays next, or remove one.
 *
 * The card is typed into the vault's own form and never reaches our server:
 * what comes back is a payment method id, which the server registers for Order
 * Intents as the card's owner and files against the person. The passkey comes
 * first: it is what approves every charge, so the page creates it before a card
 * is saved and a card without one is never treated as ready to pay.
 */
type Stage = "loading" | "closed" | "passkey" | "cards" | "done";

interface SavedCard {
  payment_method_id: string;
  linked_at?: string;
  brand?: string | null;
  last4?: string | null;
  expiry_month?: number | null;
  expiry_year?: number | null;
  default?: boolean;
}

const linkFromQuery = () => {
  const params = new URLSearchParams(window.location.search);
  return {
    u: params.get("u")?.trim() ?? "",
    until: params.get("until")?.trim() ?? "",
    sig: params.get("sig")?.trim() ?? "",
  };
};

/** The country the vault should register the card under, before the person changes it. */
const initialCountry = (saved?: string) => {
  if (saved !== undefined && /^[A-Za-z]{2}$/.test(saved)) return saved.toUpperCase();
  const region = (navigator.language.split("-")[1] ?? "").toUpperCase();
  return /^[A-Z]{2}$/.test(region) ? region : "NG";
};

const BRANDS: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "Amex",
  "american-express": "Amex",
  discover: "Discover",
};

const brandLabel = (brand?: string | null) => {
  if (!brand) return "Card";
  const key = brand.trim().toLowerCase();
  return BRANDS[key] ?? key.charAt(0).toUpperCase() + key.slice(1);
};

const cardName = (card: SavedCard) => `${brandLabel(card.brand)} •••• ${card.last4 ?? card.payment_method_id.slice(-4)}`;

const cardMeta = (card: SavedCard) => {
  if (typeof card.expiry_month === "number" && typeof card.expiry_year === "number") {
    return `Expires ${String(card.expiry_month).padStart(2, "0")}/${String(card.expiry_year).slice(-2)}`;
  }
  return "Saved for your orders";
};

/** The vault's own form, dressed in the flow's palette so it sits in the card. */
const FORM_APPEARANCE: PaymentMethodManagementAppearance = {
  variables: {
    fontFamily: '"Allo", ui-sans-serif, system-ui, sans-serif',
    borderRadius: "10px",
    colors: {
      borderPrimary: "#f7f7f7",
      backgroundPrimary: "#ffffff",
      textPrimary: "#282624",
      textSecondary: "#848281",
      accent: "#1d54d6",
      danger: "#de3333",
    },
  },
  rules: {
    Label: {
      font: { family: '"Allo", ui-sans-serif, system-ui, sans-serif', size: "12px", weight: "500" },
      colors: { text: "#848281" },
    },
    Input: {
      borderRadius: "6px",
      colors: { text: "#282624", background: "#f7f7f7", border: "#f7f7f7", placeholder: "#848281" },
      focus: { colors: { border: "#1d54d6", boxShadow: "0 0 0 3px rgba(29, 84, 214, 0.22)" } },
    },
    PrimaryButton: {
      borderRadius: "10px",
      colors: { text: "#ffffff", background: "#1d54d6" },
      hover: { colors: { text: "#ffffff", background: "#1a4cc0" } },
      disabled: { colors: { text: "#ffffff", background: "#a9b8e8" } },
    },
  },
};

function DotsIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="3" cy="8" r="1.4" />
      <circle cx="8" cy="8" r="1.4" />
      <circle cx="13" cy="8" r="1.4" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" focusable="false">
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

export function CrossmintCardPage() {
  const form = useRef<CrossmintPaymentMethodManagementRef>(null);
  const link = linkFromQuery();
  const query = new URLSearchParams({ u: link.u, until: link.until, sig: link.sig }).toString();
  const [stage, setStage] = useState<Stage>("loading");
  const [problem, setProblem] = useState<string | null>(null);
  const [session, setSession] = useState<{ clientKey: string; jwt: string; jwksUrl?: string } | null>(null);
  const [cards, setCards] = useState<SavedCard[]>([]);
  const [email, setEmail] = useState("");
  const [countryCode, setCountryCode] = useState("NG");
  const [ready, setReady] = useState(false);
  const [complete, setComplete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [enrolling, setEnrolling] = useState(false);
  const [adding, setAdding] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [defaulting, setDefaulting] = useState<string | null>(null);
  const [otherDomains, setOtherDomains] = useState<string[]>([]);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const stored = useRef(new Set<string>());

  useEffect(() => {
    document.title = "Your cards with Bailey";
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.append(robots);
    return () => robots.remove();
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      if (link.u === "" || link.until === "" || link.sig === "") {
        setProblem("This link is missing the person it belongs to. Ask Bailey for a new one.");
        setStage("closed");
        return;
      }
      try {
        const response = await fetch(`/crossmint/session?${query}`, {
          headers: { accept: "application/json" },
        });
        const body = (await response.json().catch(() => ({}))) as {
          client_key?: string;
          jwt?: string;
          jwks_url?: string;
          email?: string;
          country_code?: string;
          enrolled?: boolean;
          passkeys?: Array<{ domain: string; current: boolean }>;
          cards?: SavedCard[];
          message?: string;
        };
        if (!live) return;
        if (!response.ok || !body.client_key || !body.jwt) {
          setProblem(body.message ?? "Card saving is not available right now.");
          setStage("closed");
          return;
        }
        const saved = Array.isArray(body.cards) ? body.cards : [];
        setSession({ clientKey: body.client_key, jwt: body.jwt, ...(body.jwks_url ? { jwksUrl: body.jwks_url } : {}) });
        setCards(saved);
        setAdding(saved.length === 0);
        if (typeof body.email === "string" && body.email !== "") setEmail(body.email);
        setCountryCode(initialCountry(body.country_code));
        setOtherDomains((body.passkeys ?? []).filter((entry) => !entry.current).map((entry) => entry.domain));
        setStage(body.enrolled === false ? "passkey" : "cards");
      } catch {
        if (live) {
          setProblem("Bailey could not be reached. Try again in a moment.");
          setStage("closed");
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [link.u, link.until, link.sig, query]);

  // One menu is open at a time; a click anywhere else or Escape closes it and
  // hands focus back to the button that opened it.
  useEffect(() => {
    if (menuFor === null) return;
    const close = () => {
      setMenuFor(null);
      setConfirming(null);
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (menuRef.current && target !== null && menuRef.current.contains(target)) return;
      if (target !== null && target.closest("[data-card-menu-trigger]") !== null) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      close();
      triggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuFor]);

  useEffect(() => {
    if (menuFor === null) return;
    const target = menuRef.current?.querySelector<HTMLButtonElement>(
      confirming === menuFor ? ".flow-menu-actions button:last-child" : '[role="menuitem"]',
    );
    target?.focus();
  }, [menuFor, confirming]);

  const createPasskey = useCallback(async () => {
    setEnrolling(true);
    setProblem(null);
    try {
      const asked = await fetch("/crossmint/passkey/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ u: link.u, until: link.until, sig: link.sig }),
      });
      const body = (await asked.json().catch(() => ({}))) as {
        challengeId?: string;
        options?: never;
        enrolled?: boolean;
        message?: string;
      };
      if (!asked.ok) {
        setProblem(body.message ?? "The passkey setup could not start.");
        return;
      }
      if (body.enrolled === true) {
        setStage("cards");
        return;
      }
      if (!body.challengeId || !body.options) {
        setProblem(body.message ?? "The passkey setup could not start.");
        return;
      }
      const response = await startRegistration({ optionsJSON: body.options });
      const verified = await fetch("/crossmint/passkey/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ u: link.u, until: link.until, sig: link.sig, challenge_id: body.challengeId, response }),
      });
      const answer = (await verified.json().catch(() => ({}))) as { enrolled?: boolean; message?: string };
      if (!verified.ok || answer.enrolled !== true) {
        setProblem(answer.message ?? "The passkey could not be saved.");
        return;
      }
      setStage("cards");
    } catch (error) {
      const dismissed = error instanceof Error && error.name === "NotAllowedError";
      setProblem(dismissed ? "The passkey prompt was dismissed." : "The passkey could not be created.");
    } finally {
      setEnrolling(false);
    }
  }, [link.u, link.until, link.sig]);

  const store = useCallback(
    async (paymentMethod: CrossmintPaymentMethod) => {
      if (session === null) return;
      if (stored.current.has(paymentMethod.paymentMethodId)) return;
      const buyerEmail = email.trim();
      const country = countryCode.trim().toUpperCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail)) {
        setProblem("Enter the email this card should be registered under, then press Save card.");
        return;
      }
      if (!/^[A-Z]{2}$/.test(country)) {
        setProblem("Enter a two-letter country code, such as NG or US.");
        return;
      }
      stored.current.add(paymentMethod.paymentMethodId);
      setSaving(true);
      setProblem(null);
      const card = paymentMethod.type === "card" ? paymentMethod.card : null;
      try {
        // The vault only mints an order intent for a card registered for Order
        // Intents. The server registers it as the card's owner with the person's
        // own token — an id alone cannot attach somebody else's card — and files
        // it against the person once the vault accepts it.
        const response = await fetch("/crossmint/cards", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            u: link.u,
            until: link.until,
            sig: link.sig,
            payment_method_id: paymentMethod.paymentMethodId,
            email: buyerEmail,
            country_code: country,
            language_code: navigator.language || "en-US",
            ...(card
              ? {
                  brand: card.brand,
                  last4: card.last4,
                  expiry_month: Number(card.expiration.month),
                  expiry_year: Number(card.expiration.year),
                }
              : {}),
          }),
        });
        const body = (await response.json().catch(() => ({}))) as { cards?: SavedCard[]; message?: string };
        if (!response.ok) {
          stored.current.delete(paymentMethod.paymentMethodId);
          setProblem(
            explainVault(
              body.message ?? "This card could not be saved for payments. Check the email and country, then try again.",
              session.jwksUrl,
            ),
          );
          return;
        }
        setCards(body.cards ?? []);
        setStage("done");
      } catch {
        stored.current.delete(paymentMethod.paymentMethodId);
        setProblem("Your card was saved, but Bailey could not be reached. Try again in a moment.");
      } finally {
        setSaving(false);
      }
    },
    [link.u, link.until, link.sig, session, email, countryCode],
  );

  const submit = useCallback(async () => {
    setProblem(null);
    const result = await form.current?.submit();
    if (result?.status === "selected" || result?.status === "saved") {
      await store(result.paymentMethod);
      return;
    }
    if (result?.status === "invalid" || result?.status === "failed" || result?.status === "unavailable") {
      setProblem(explainVault(result.message, session?.jwksUrl));
    }
  }, [store, session?.jwksUrl]);

  const removeCard = useCallback(
    async (paymentMethodId: string) => {
      setRemoving(paymentMethodId);
      setProblem(null);
      try {
        const response = await fetch("/crossmint/cards/remove", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ u: link.u, until: link.until, sig: link.sig, payment_method_id: paymentMethodId }),
        });
        const body = (await response.json().catch(() => ({}))) as { cards?: SavedCard[]; message?: string };
        if (!response.ok) {
          setProblem(body.message ?? "That card could not be removed. Try again in a moment.");
          return;
        }
        const left = Array.isArray(body.cards) ? body.cards : [];
        setCards(left);
        setMenuFor(null);
        setConfirming(null);
        if (left.length === 0) setAdding(true);
      } catch {
        setProblem("Bailey could not be reached, so the card was not removed.");
      } finally {
        setRemoving(null);
      }
    },
    [link.u, link.until, link.sig],
  );

  const makeDefault = useCallback(
    async (paymentMethodId: string) => {
      setDefaulting(paymentMethodId);
      setProblem(null);
      try {
        const response = await fetch("/crossmint/cards/default", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ u: link.u, until: link.until, sig: link.sig, payment_method_id: paymentMethodId }),
        });
        const body = (await response.json().catch(() => ({}))) as { cards?: SavedCard[]; message?: string };
        if (!response.ok) {
          setProblem(body.message ?? "That card could not be picked. Try again in a moment.");
          return;
        }
        setCards(Array.isArray(body.cards) ? body.cards : []);
        setMenuFor(null);
      } catch {
        setProblem("Bailey could not be reached, so nothing changed.");
      } finally {
        setDefaulting(null);
      }
    },
    [link.u, link.until, link.sig],
  );

  const appearance = useMemo(() => FORM_APPEARANCE, []);

  return (
    <FlowShell onDismiss={() => setStage("closed")}>
      {stage === "loading" ? (
        <FlowCard title="Your cards" lede="One moment — opening your card vault." />
      ) : null}
      {stage === "closed" ? (
        <FlowCard title="This link cannot be used" lede={problem ?? "Ask Bailey for a new link."} />
      ) : null}
      {stage === "passkey" ? (
        <FlowCard
          title="Create your passkey"
          lede="Create a passkey with your fingerprint, Face ID or screen lock. It is what approves every payment with your card — no password needed, and it stays on this device."
        >
          {problem ? <FlowProblem>{problem}</FlowProblem> : null}
          {otherDomains.length > 0 ? (
            <p className="flow-help">
              You have a passkey on {otherDomains.join(", ")}. A passkey only works on the address it was made on, so create one here to
              save a card.
            </p>
          ) : null}
          <div className="flow-buttons">
            <FlowButton onClick={() => void createPasskey()} busy={enrolling}>
              Create your passkey
            </FlowButton>
          </div>
        </FlowCard>
      ) : null}
      {stage === "cards" && session !== null ? (
        <FlowCard
          title="Your cards"
          lede={
            cards.length > 0
              ? "The cards Bailey can use for your orders. Every payment is approved with your passkey — Bailey never sees the card number."
              : "Add a card for Bailey to pay with. It goes straight to your card vault — Bailey never sees the number, and every payment is approved with your passkey."
          }
        >
          {problem !== null && !adding ? <FlowProblem>{problem}</FlowProblem> : null}
          {cards.length > 0 ? (
            <div className="flow-section">
              <span className="flow-label">Saved cards</span>
              <div className="flow-cards">
                {cards.map((card) => {
                  const open = menuFor === card.payment_method_id;
                  return (
                    <div className="flow-card-item" key={card.payment_method_id}>
                      <div className="flow-card-row">
                        <div className="flow-card-info">
                          <span className="flow-card-name">
                            {cardName(card)}
                            {card.default ? <span className="flow-tag">Default</span> : null}
                          </span>
                          <span className="flow-card-meta">{cardMeta(card)}</span>
                        </div>
                        <button
                          type="button"
                          className="flow-icon-button"
                          data-card-menu-trigger=""
                          aria-label={`Options for ${cardName(card)}`}
                          aria-haspopup="menu"
                          aria-expanded={open}
                          onClick={(event) => {
                            triggerRef.current = event.currentTarget;
                            setConfirming(null);
                            setMenuFor(open ? null : card.payment_method_id);
                          }}
                        >
                          <DotsIcon />
                        </button>
                      </div>
                      {open ? (
                        <div className="flow-menu" role="menu" aria-label={`Options for ${cardName(card)}`} ref={menuRef}>
                          {confirming === card.payment_method_id ? (
                            <div className="flow-menu-confirm">
                              <p className="flow-menu-note">Remove {cardName(card)}? Bailey will stop using it for orders.</p>
                              <div className="flow-menu-actions">
                                <FlowButton
                                  variant="danger"
                                  size="small"
                                  busy={removing === card.payment_method_id}
                                  onClick={() => void removeCard(card.payment_method_id)}
                                >
                                  Remove
                                </FlowButton>
                                <FlowButton variant="quiet" size="small" disabled={removing !== null} onClick={() => setConfirming(null)}>
                                  Keep
                                </FlowButton>
                              </div>
                            </div>
                          ) : (
                            <>
                              {card.default ? null : (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="flow-menu-item"
                                  disabled={defaulting !== null}
                                  onClick={() => void makeDefault(card.payment_method_id)}
                                >
                                  Use for next order
                                </button>
                              )}
                              <button
                                type="button"
                                role="menuitem"
                                className="flow-menu-item flow-menu-item--danger"
                                onClick={() => setConfirming(card.payment_method_id)}
                              >
                                Remove card
                              </button>
                            </>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
          {adding ? (
            <div className="flow-section">
              {cards.length > 0 ? <span className="flow-label">Add a card</span> : null}
              <div className="flow-stack">
                <label className="flow-field">
                  <span className="flow-label">Email for the card</span>
                  <span className="flow-input-shell">
                    <input
                      className="flow-input"
                      type="email"
                      name="email"
                      autoComplete="email"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="you@example.com"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      required
                    />
                  </span>
                </label>
                <label className="flow-field">
                  <span className="flow-label">Country</span>
                  <span className="flow-input-shell">
                    <input
                      className="flow-input"
                      type="text"
                      name="country"
                      autoComplete="country"
                      autoCapitalize="characters"
                      spellCheck={false}
                      placeholder="NG"
                      maxLength={2}
                      value={countryCode}
                      onChange={(event) => setCountryCode(event.target.value.replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 2))}
                      required
                    />
                  </span>
                </label>
              </div>
              <CrossmintProvider apiKey={session.clientKey}>
                <CrossmintPaymentMethodManagement
                  ref={form}
                  jwt={session.jwt}
                  allowedModes={["new"]}
                  appearance={appearance}
                  onReady={() => setReady(true)}
                  onChange={(event) => {
                    setComplete(event.complete);
                    setProblem(null);
                  }}
                  onPaymentMethodSelected={(paymentMethod) => void store(paymentMethod)}
                />
              </CrossmintProvider>
              {problem !== null ? <FlowProblem>{problem}</FlowProblem> : null}
              <div className="flow-buttons">
                <FlowButton onClick={() => void submit()} disabled={!ready || !complete} busy={saving}>
                  Save card
                </FlowButton>
                {cards.length > 0 ? (
                  <FlowButton
                    variant="quiet"
                    disabled={saving}
                    onClick={() => {
                      setAdding(false);
                      setProblem(null);
                      setReady(false);
                      setComplete(false);
                    }}
                  >
                    Cancel
                  </FlowButton>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="flow-buttons">
              <FlowButton variant="quiet" onClick={() => setAdding(true)}>
                <PlusIcon />
                Add a card
              </FlowButton>
            </div>
          )}
        </FlowCard>
      ) : null}
      {stage === "done" ? (
        <FlowCard title="Card saved">
          <FlowDone title="This card is ready">
            Your passkey is set up and the card is saved. Go back to Bailey and say done — your next order can be paid with this card.
          </FlowDone>
          <div className="flow-buttons">
            <FlowButton variant="quiet" onClick={() => window.close()}>
              Close this page
            </FlowButton>
          </div>
        </FlowCard>
      ) : null}
    </FlowShell>
  );
}
