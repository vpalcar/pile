// The inbox designs being tried. One line each: to drop a design, delete its folder
// and its line here. Nothing else refers to a design by name.
import { lazy, type ComponentType } from "react";
import type { VariantProps } from "./shared";

interface Variant {
  /** Shown in the switcher. */
  label: string;
  /** One line on what it's for. */
  pitch: string;
  component: React.LazyExoticComponent<ComponentType<VariantProps>>;
}

const variant = (label: string, pitch: string, load: () => Promise<{ default: ComponentType<VariantProps> }>): Variant => ({ label, pitch, component: lazy(load) });

export const VARIANTS: Record<string, Variant> = {
  table: variant("Table", "Dense and sortable: rank the whole list your own way.", () => import("./table")),
  focus: variant("Focus", "Only what needs you now, as big cards with one action each.", () => import("./focus")),
  kanban: variant("Board", "Columns by who has the move: fix, review, merge, wait, draft.", () => import("./kanban")),
  chains: variant("Stacks", "Each stack drawn as a chain, with the status of every PR in it.", () => import("./chains")),
  feed: variant("Activity", "Latest change first, with what the change was.", () => import("./feed")),
  split: variant("Split", "The list beside a live preview of the selected PR.", () => import("./split")),
  composite: variant("Composite", "Next-up strip, bucket filters, stack pips and a preview in one.", () => import("./composite")),
};
