import { useTranslation } from "react-i18next";
import { DocsMarkdown } from "~/components/docs-markdown";
import { DocsMarkdownActions } from "~/components/docs-markdown-actions";
import { DocsSourceFooter } from "~/components/docs-source-footer";
import { UntranslatedNotice } from "~/components/untranslated-notice";
import type { Doc } from "~/docs";

export function RenderedDoc({ page }: { page: { doc: Doc; markdownHref: string } | null }) {
  const { t } = useTranslation();

  if (!page) {
    return <p className="text-muted-foreground">{t("docs.notFound")}</p>;
  }

  const { doc, markdownHref } = page;

  return (
    <>
      <UntranslatedNotice contentLocale={doc.locale} />
      <DocsMarkdownActions content={doc.content} markdownHref={markdownHref} />
      <DocsMarkdown lang={doc.locale}>{doc.content}</DocsMarkdown>
      <DocsSourceFooter doc={doc} />
    </>
  );
}
