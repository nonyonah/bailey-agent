import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

/**
 * The page's calls to action. The Coss button brings the states and the press
 * behaviour; the landing's own classes keep the shape the page was designed
 * with, because those styles are unlayered and win over the component's.
 */
export function Connect({ children }: { children: ReactNode }) {
  return (
    <Button className="btn btn--primary" render={<a href="#install" />}>
      {children}
    </Button>
  );
}
