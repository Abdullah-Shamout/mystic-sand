import type { Metadata, Viewport } from "next";
import { hasLocale, NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Providers } from "@/components/layout/providers";
import { directionOf, routing } from "@/i18n/routing";
import { omit } from "@/lib/omit";
import { verifySession } from "@/server/auth/session";
import { orderingEnabled } from "@/server/orders/ordering";
import { getCatalogData } from "@/server/read/catalog";
import { getHomeData } from "@/server/read/home";
import { getSettingsData } from "@/server/read/settings";
import { fontStacks } from "../fonts";
import "../globals.css";

export const dynamicParams = false;

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#004225",
};

export async function generateMetadata({ params }: LayoutProps<"/[locale]">): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "common" });
  // Origin only: file-based metadata images already carry the basePath (/<repo>/...).
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL;
  return {
    ...(siteUrl ? { metadataBase: new URL(new URL(siteUrl).origin) } : {}),
    title: { default: t("meta.title"), template: `%s · ${t("brand")}` },
    description: t("meta.description"),
    // Demo site with placeholder prices and a simulated gateway: keep it out of search engines.
    robots: { index: false, follow: false },
    openGraph: { siteName: t("brand"), locale: locale === "ar" ? "ar_KW" : "en_KW", type: "website" },
  };
}

export default async function LocaleLayout({ children, params }: LayoutProps<"/[locale]">) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);

  const t = await getTranslations("common");
  const dir = directionOf(locale);
  const stacks = fontStacks(locale);
  // An Arabic-capable sans stack, exposed on every locale so the bilingual invoice renders
  // Arabic with the web font even on English pages (used by the admin receipt PDF).
  const arabicSans = fontStacks("ar").sans;
  // The admin namespace is heavy and only used by the back office; a nested provider in the
  // admin layout adds it back there, so storefront pages never ship it to the client.
  const messages = omit(await getMessages(), ["admin"]);

  // Storefront catalog / settings / home are read from Postgres at REQUEST time. connection() defers
  // this render to a real request, so these reads never run during the DB-free production build
  // (invariant 1) and the first real request reads the live DB (invariant 2). Each read is
  // tag-cached (catalog / settings / home) for later revalidateTag. The three reads are plain,
  // serializable data; <LiveProvider> (in Providers) rebuilds the indexed Catalog on the client.
  await connection();
  const [catalog, settings, home] = await Promise.all([
    getCatalogData(),
    getSettingsData(),
    getHomeData(),
  ]);
  // Optimistic admin flag for the header (Admin link vs Enter dialog). verifySession() does NO DB
  // read for cookieless storefront visitors, so this is free for shoppers; the admin area itself is
  // gated server-side by the admin layout + requireAdmin().
  const isAdmin = (await verifySession())?.role === "admin";

  return (
    <html
      lang={locale}
      dir={dir}
      data-scroll-behavior="smooth"
      style={{ "--ms-sans": stacks.sans, "--ms-serif": stacks.serif, "--ms-sans-ar": arabicSans } as React.CSSProperties}
    >
      <body>
        <a
          href="#main"
          className="sr-only z-[80] bg-ink px-4 py-3 text-paper focus:not-sr-only focus:fixed focus:start-3 focus:top-3"
        >
          {t("skipToContent")}
        </a>
        <NextIntlClientProvider messages={messages}>
          <Providers dir={dir} live={{ catalog, settings, home, orderingEnabled: orderingEnabled() }} isAdmin={isAdmin}>
            {children}
          </Providers>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
