// Picks which inbox to show (see lib/inbox-variant) and, while the flag is in use,
// floats a switcher over it. With no flag this is just the current inbox.
import { Component, Suspense, type ReactNode } from "react";
import { DEFAULT_INBOX, useInboxVariant } from "../../lib/inbox-variant";
import { cx } from "../ui";
import { InboxPage } from "../InboxPage";
import { VARIANTS } from "./registry";
import type { VariantProps } from "./shared";

const NAMES = Object.keys(VARIANTS);

export function InboxHost(props: VariantProps) {
  const [{ name, flagged }, choose] = useInboxVariant(NAMES);
  const Variant = VARIANTS[name]?.component;
  return (
    <>
      {Variant ? (
        <FallBack key={name} fallback={<InboxPage {...props} />}>
          <Suspense fallback={<div className="h-[60vh]" aria-busy />}>
            <Variant {...props} />
          </Suspense>
        </FallBack>
      ) : (
        <InboxPage {...props} />
      )}
      {flagged && <Switcher current={name} onChoose={choose} />}
    </>
  );
}

/** A design that fails to load (or to render) shouldn't take the app with it: show the current inbox. */
class FallBack extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.warn("Inbox design failed; showing the current inbox.", error);
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** A dev-only strip to flip between designs; it's the URL's ?inbox= underneath. */
function Switcher({ current, onChoose }: { current: string; onChoose: (name: string) => void }) {
  const options: Array<[string, string, string]> = [[DEFAULT_INBOX, "Current", "The inbox as it is today."], ...NAMES.map((n): [string, string, string] => [n, VARIANTS[n].label, VARIANTS[n].pitch])];
  return (
    <div
      data-inbox-switcher
      className="fixed bottom-4 right-4 z-40 flex items-center gap-0.5 rounded-xl border border-line-2 bg-panel/90 p-1 shadow-pop backdrop-blur-xl max-[900px]:left-3 max-[900px]:overflow-x-auto"
      role="radiogroup"
      aria-label="Inbox design"
    >
      <span className="px-2 text-[11px] font-medium text-fg-3">Inbox</span>
      {options.map(([id, label, pitch]) => (
        <button
          key={id}
          role="radio"
          aria-checked={current === id}
          data-variant-option={id}
          data-tip={pitch}
          onClick={() => onChoose(id)}
          className={cx("h-7 shrink-0 rounded-lg px-2.5 text-[12.5px] font-medium", current === id ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
