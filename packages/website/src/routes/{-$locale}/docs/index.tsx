import { createFileRoute } from "@tanstack/react-router";
import { RenderedDoc } from "~/components/rendered-doc";
import { loadDocsPage } from "~/docs-loader";
import { docPageMeta } from "~/docs-meta";
import { routeLocale } from "~/i18n";

export const Route = createFileRoute("/{-$locale}/docs/")({
  loader: ({ params }) => loadDocsPage({ data: { slug: "", locale: routeLocale(params) } }),
  head: ({ params, loaderData }) => docPageMeta("", routeLocale(params), loaderData?.doc),
  component: DocsIndex,
});

function DocsIndex() {
  return <RenderedDoc page={Route.useLoaderData()} />;
}
