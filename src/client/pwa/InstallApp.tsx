import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { INSTALL_MESSAGES } from "../../shared/i18n/install-messages.ts";
import type { LocaleCode } from "../../shared/i18n/locales.ts";
import { canPromptInstall, isStandalone, platform, promptInstall, subscribeInstall } from "./pwa.ts";

/**
 * "Install app": Chrome's own prompt where it offers one, otherwise the steps for this phone
 * (iOS has no prompt at all). Hidden once the site runs from the home screen, and on computers
 * that offer no prompt.
 */
export function InstallAppButton({ lang, admin = false, className }: { lang: LocaleCode; admin?: boolean; className?: string }) {
  const m = INSTALL_MESSAGES[lang] ?? INSTALL_MESSAGES.th;
  const promptable = useSyncExternalStore(subscribeInstall, canPromptInstall, () => false);
  const [env, setEnv] = useState<{ standalone: boolean; os: ReturnType<typeof platform> } | null>(null);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => { setEnv({ standalone: isStandalone(), os: platform() }); }, []);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal?.();
    if (!open && d.open) d.close?.();
  }, [open]);
  if (!env || env.standalone || (!promptable && env.os === "other")) return null;
  const steps = env.os === "ios" ? m.iosSteps : m.androidSteps;
  return (
    <>
      <button type="button" className={`install-app ${className ?? ""}`}
        onClick={() => { void promptInstall().then((shown) => { if (!shown) setOpen(true); }); }}>
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
          <path d="M12 3v12m0 0-4-4m4 4 4-4M5 17v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {admin ? m.installAdmin : m.install}
      </button>
      <dialog ref={ref} className="install-dlg" aria-labelledby={`${id}-h`} onClose={() => setOpen(false)} onCancel={() => setOpen(false)}>
        <h2 id={`${id}-h`} className="install-dlg__title">{m.title}</h2>
        <ol className="install-dlg__steps">{steps.map((s) => <li key={s}>{s}</li>)}</ol>
        <button type="button" className="install-dlg__close" onClick={() => setOpen(false)}>{m.close}</button>
      </dialog>
    </>
  );
}
