import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { type BreadcrumbItem, Breadcrumbs } from "~/components/breadcrumbs";
import type { Doc } from "~/docs";

interface DocsBreadcrumbsProps {
  doc: Doc;
  groups: { label: string }[];
}

export function DocsBreadcrumbs({ doc, groups }: DocsBreadcrumbsProps) {
  const { t } = useTranslation();
  const docsLabel = t("nav.docs");
  const items = useMemo<BreadcrumbItem[]>(
    () => [{ label: docsLabel, href: "/docs" }, ...groups, { label: doc.frontmatter.nav }],
    [doc, docsLabel, groups],
  );
  return <Breadcrumbs items={items} />;
}
