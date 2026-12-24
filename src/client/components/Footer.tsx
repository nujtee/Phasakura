import { useConsent } from "../consent/ConsentProvider.tsx";
import { useI18n } from "../i18n/I18nProvider.tsx";
import { InstallAppButton } from "../pwa/InstallApp.tsx";
import { Link } from "../router/Router.tsx";
import { useSite } from "../site/SiteProvider.tsx";
import { FooterMap } from "./FooterMap.tsx";
import { LanguageSwitcher } from "./LanguageSwitcher.tsx";
import { MAIN_MENU, type NavKey } from "./navigation.ts";
import { PhoneLinks } from "./PhoneLinks.tsx";

/**
 * Footer. Name, tagline, contact details and footer text come from D1 (Settings → Website).
 */
export function Footer({ currentPage }: { currentPage: NavKey | null }) {
  const { locale, t } = useI18n();
  const { site } = useSite();
  const { manageable, openSettings } = useConsent();
  const policyPath = site?.consent?.policyPath ?? null;
  const year = new Date().getFullYear();

  return (
    <footer className="site-footer">
      <div className="container site-footer__inner">
        <div className="site-footer__brand">
          {site?.siteName && <p className="site-footer__name">{site.siteName}</p>}
          {site?.tagline && <p className="site-footer__tagline">{site.tagline}</p>}
          {site?.footerText && <p className="site-footer__text">{site.footerText}</p>}
        </div>

        {site && (site.contact.phone || site.contact.email || site.contact.lineOaUrl || site.contact.address || site.contact.mapUrl || site.contact.coordinates) && (
          <address className="site-footer__contact" aria-label={t.footer.contact}>
            <p className="site-footer__heading">{t.footer.contact}</p>
            {site.contact.address && <p>{site.contact.address}</p>}
            {(site.contact.phone || site.contact.email) && (
              <p className="site-footer__reach">
                {site.contact.phone && <span>{t.footer.phone}: <PhoneLinks value={site.contact.phone} /></span>}
                {site.contact.email && <span>{t.footer.email}: <a href={`mailto:${site.contact.email}`}>{site.contact.email}</a></span>}
              </p>
            )}
            {site.contact.lineOaUrl && <p><a href={site.contact.lineOaUrl} rel="noopener noreferrer" target="_blank">{t.footer.line}</a></p>}
            <FooterMap label={t.footer.map} mapUrl={site.contact.mapUrl} coordinates={site.contact.coordinates} />
          </address>
        )}

        <nav className="site-footer__nav" aria-label={t.footer.navigation}>
          <ul>
            {MAIN_MENU.map(({ key, href, label }) => (
              <li key={key}>
                <Link to={href(locale)} aria-current={currentPage === key ? "page" : undefined}>
                  {label(t)}
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        <div className="site-footer__end">
          <LanguageSwitcher className="lang-switcher--footer" />
          <InstallAppButton lang={locale.code} className="site-footer__install" />
        </div>
      </div>

      <div className="container site-footer__legal">
        <small>
          © {year}
          {site?.siteName ? ` ${site.siteName}` : ""} · {t.footer.rights}
        </small>
        {(policyPath || manageable) && (
          <ul className="site-footer__legal-links">
            {policyPath && <li><Link to={policyPath}>{t.footer.privacy}</Link></li>}
            {manageable && <li><button type="button" className="link-button" onClick={openSettings} aria-haspopup="dialog">{t.footer.cookieSettings}</button></li>}
          </ul>
        )}
      </div>
    </footer>
  );
}
