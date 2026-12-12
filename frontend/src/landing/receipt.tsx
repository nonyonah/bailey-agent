import { useState } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";

/**
 * The example receipt. Three answers a person might get, switched by Coss tabs:
 * the tab control is the component, the panes are the landing's own design.
 */
type ExampleKey = "buy" | "refuse" | "plan";

interface Example {
  readonly tab: string;
  readonly said: string;
  readonly verdict: string;
  readonly tone: "go" | "stop" | "hold";
  readonly tool: string;
  readonly time: string;
  readonly status: { text: string; tone: "go" | "stop" };
  readonly request: string;
  readonly rows: ReadonlyArray<readonly [string, string]>;
  readonly meter: { value: string; width: string } | null;
  readonly note: string;
}

const EXAMPLES: Record<ExampleKey, Example> = {
  buy: {
    tab: "A buy",
    said: "Buy $2 of Apple on Solana.",
    verdict: "Filled at the pool price. Mock network, nothing signed.",
    tone: "go",
    tool: "buy_stock",
    time: "2.1s",
    status: { text: "done", tone: "go" },
    request: 'buy_stock { symbol: "AAPLX", amount: "2.00", chain: "solana" }',
    rows: [
      ["Symbol", "AAPLX"],
      ["Mint", "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp"],
      ["Pool", "$465,722, impact 0.00%"],
      ["Paid", "2.00 USDC"],
      ["Received", "0.00583904 AAPLX"],
    ],
    meter: { value: "0.04% of 1%", width: "6px" },
    note: "Every number here came from Coingecko or Jupiter just then. The model never picks the token; the mint does.",
  },
  refuse: {
    tab: "A refusal",
    said: "Make it $8 this time.",
    verdict: "Refused before anything was signed",
    tone: "stop",
    tool: "buy_stock",
    time: "0.4s",
    status: { text: "refused", tone: "stop" },
    request: 'buy_stock { symbol: "AAPLX", amount: "8.00", chain: "solana" }',
    rows: [
      ["Refused", "over the per-buy cap"],
      ["Buy cap", "2.00 USDC"],
      ["Hard ceiling", "$5.00"],
      ["Bought", "nothing"],
      ["Kept", "the reason and the amount"],
    ],
    meter: null,
    note: "A refusal is an answer, not a crash. It’s saved with the number that failed, so you can ask later why it didn’t buy.",
  },
  plan: {
    tab: "A plan",
    said: "Put $2 into AAPLX every Friday, but only when it’s 3% under its average.",
    verdict: "Held back this week, on your own rule",
    tone: "hold",
    tool: "create_dca_plan",
    time: "0.9s",
    status: { text: "created", tone: "go" },
    request: 'create_dca_plan { symbol: "AAPLX", amount: "2.00",\n  frequency: "weekly", rule: "dip", dip_pct: 3 }',
    rows: [
      ["Plan", "pln_…, weekly"],
      ["Next buy", "Friday 09:00 UTC"],
      ["Rule", "3% under the 7-day average"],
      ["This week", "1.2% under"],
      ["Bought", "nothing, rule not met"],
    ],
    meter: null,
    note: "The rule is yours, so the reason it waited is in your terms. Most bots buy anyway and explain afterwards.",
  },
};

const ORDER: ExampleKey[] = ["buy", "refuse", "plan"];

export function Receipt() {
  const [chosen, setChosen] = useState<ExampleKey>(() => {
    const wanted = new URLSearchParams(window.location.search).get("example");
    return wanted === "buy" || wanted === "refuse" || wanted === "plan" ? wanted : "buy";
  });
  const example = EXAMPLES[chosen];

  return (
    <Tabs
      value={chosen}
      onValueChange={(value) => setChosen(value as ExampleKey)}
      className="receipt"
      id="receipt"
    >
      <div className="receipt-head">
        <span>What comes back when you ask</span>
        <TabsList className="tabs" aria-label="Example questions" variant="underline">
          {ORDER.map((key) => (
            <TabsTab key={key} value={key} className="tab">
              {EXAMPLES[key].tab}
            </TabsTab>
          ))}
        </TabsList>
      </div>
      <TabsPanel value={chosen} className="receipt-body">
        <div className="pane">
          <p className="pane-label">You</p>
          <p className="said">{example.said}</p>
          <div className="verdict" data-tone={example.tone}>
            <span className="dot" />
            <span>{example.verdict}</span>
          </div>
          <div className="toolrow">
            <div className="left">
              <span className="label">Tool</span>
              <span className="name">
                bailey.<span>{example.tool}</span>
              </span>
            </div>
            <div className="meta">
              <span>{example.time}</span>
              <span className="done" data-tone={example.status.tone}>
                {example.status.text}
              </span>
            </div>
          </div>
          <p className="args" style={{ whiteSpace: example.request.includes("\n") ? "pre-wrap" : "normal" }}>
            {example.request}
          </p>
        </div>
        <div className="pane">
          <p className="pane-label">Bailey</p>
          <dl className="kv">
            {example.rows.map(([name, value]) => (
              <Row key={name} name={name} value={value} />
            ))}
          </dl>
          {example.meter ? (
            <div className="meter">
              <div className="railtop">
                <span>Pool headroom used</span>
                <span>{example.meter.value}</span>
              </div>
              <div className="track">
                <div className="fill" style={{ width: example.meter.width }} />
              </div>
            </div>
          ) : null}
          <p className="answer">{example.note}</p>
        </div>
      </TabsPanel>
    </Tabs>
  );
}

/** A definition row, with the mono face on the values that are addresses or ids. */
function Row({ name, value }: { name: string; value: string }) {
  const mono = name === "Mint" || name === "Error" || name === "Plan";
  return (
    <>
      <dt>{name}</dt>
      <dd className={mono ? "mono" : undefined}>{value}</dd>
    </>
  );
}
