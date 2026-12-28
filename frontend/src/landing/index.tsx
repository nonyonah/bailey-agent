import { useEffect, useState } from "react";
import "@/landing/landing.css";
import { CopyEndpoint } from "./copy";
import { LandingBody } from "./body";
import { Receipt } from "./receipt";

const ENDPOINT = "https://bailey-commerce-production.up.railway.app/mcp";
const TITLE = "Bailey: tokenized stocks, bought by an agent that shows its work";
const DESCRIPTION =
  "Bailey buys tokenized stocks on Solana and Base from a sentence in chat. Coinbase’s stocks on Base, Coingecko’s xStocks on Solana. Caps live in code, and every refusal has a reason.";

/** The page that explains the product, with the few controls inside it as components. */
export function LandingPage() {
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    document.title = TITLE;
    const description = document.querySelector('meta[name="description"]');
    if (description) description.setAttribute("content", DESCRIPTION);
    const robots = document.querySelector('meta[name="robots"]');
    if (robots) robots.remove();

    const onScroll = () => setScrolled(window.scrollY > 8);
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // Wayfinding: mark the section the reader is in, so the nav says where they are.
  useEffect(() => {
    const links = [...document.querySelectorAll<HTMLAnchorElement>(".nav a")];
    const targets = links
      .map((link) => document.querySelector(link.getAttribute("href") ?? ""))
      .filter((target): target is Element => target !== null);
    if (targets.length === 0) return;
    const spy = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          for (const link of links) {
            if (link.getAttribute("href") === `#${entry.target.id}`) link.setAttribute("aria-current", "true");
            else link.removeAttribute("aria-current");
          }
        }
      },
      { rootMargin: "-40% 0px -55% 0px" },
    );
    for (const target of targets) spy.observe(target);
    return () => spy.disconnect();
  }, []);

  return (
    <div className="landing-page">
      <LandingBody receipt={<Receipt />} copyButton={<CopyEndpoint value={ENDPOINT} />} scrolled={scrolled} />
    </div>
  );
}
