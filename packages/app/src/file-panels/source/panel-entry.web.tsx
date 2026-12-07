import { lazy, Suspense, type ComponentProps } from "react";
import type { TextFilePanel as Panel } from "./panel";
import { FilePanelLoading } from "../loading";

export type { TextFilePreviewProps } from "./panel";

const LazyTextFilePanel = lazy(async () => {
  const { TextFilePanel: Component } = await import("./panel");
  return { default: Component };
});

const loadingPlaceholder = <FilePanelLoading />;

export function TextFilePanel(props: ComponentProps<typeof Panel>) {
  return (
    <Suspense fallback={loadingPlaceholder}>
      <LazyTextFilePanel {...props} />
    </Suspense>
  );
}
