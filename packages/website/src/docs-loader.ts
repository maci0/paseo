import { createServerFn } from "@tanstack/react-start";
import {
  buildDocsNavTree,
  docMarkdownPath,
  getDoc,
  getDocBreadcrumbGroups,
  getDocs,
  type DocsNavNode,
} from "~/docs";
import { isLocale, type Locale } from "~/i18n/locale";

const navByLocale = new Map<Locale, DocsNavNode[]>();

function getDocsNav(locale: Locale): DocsNavNode[] {
  let tree = navByLocale.get(locale);
  if (!tree) {
    tree = buildDocsNavTree(getDocs(locale));
    navByLocale.set(locale, tree);
  }
  return tree;
}

export const loadDocsNav = createServerFn({ method: "GET" })
  .validator((locale: Locale) => {
    if (!isLocale(locale)) throw new Error("Unsupported docs locale");
    return locale;
  })
  .handler(({ data }) => getDocsNav(data));

export const loadDocsPage = createServerFn({ method: "GET" })
  .validator((input: { slug: string; locale: Locale }) => {
    if (!input || typeof input.slug !== "string" || !isLocale(input.locale)) {
      throw new Error("Invalid docs page");
    }
    return input;
  })
  .handler(({ data }) => {
    const doc = getDoc(data.slug, data.locale);
    if (!doc) return null;
    return {
      doc,
      markdownHref: docMarkdownPath(doc),
      groups: getDocBreadcrumbGroups(doc, getDocsNav(data.locale)),
    };
  });
