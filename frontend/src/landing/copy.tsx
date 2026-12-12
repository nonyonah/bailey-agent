import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/** Copy the endpoint, and say so for a moment afterwards. */
export function CopyEndpoint({ value }: { value: string }) {
  const [label, setLabel] = useState("Copy");
  const [done, setDone] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  return (
    <Button
      className="copy"
      data-done={done ? "true" : "false"}
      size="xs"
      variant="outline"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setLabel("Copied");
        } catch {
          setLabel("Select it above");
        }
        setDone(true);
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          setDone(false);
          setLabel("Copy");
        }, 1600);
      }}
    >
      <span>{label}</span>
    </Button>
  );
}
